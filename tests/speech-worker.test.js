'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pcmToWav } = require('../src/wav');

const workerPath = require.resolve('../src/speech-worker');
let modelVerification = async () => true;
let detectorVerification = async () => true;
let diarizerVerification = async () => true;
let diarizerInstalled = true;

function loadSpeechWorkerModule() {
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === './speech-model-registry' && parent && parent.filename === workerPath) {
      return {
        getModel: (id) => id === 'fake-gguf' ? {
          id: 'fake-gguf',
          name: 'Fake GGUF',
          runtime: 'transcribe-cpp',
        } : (id === 'fake-stream' ? {
          id: 'fake-stream',
          name: 'Fake Stream',
          runtime: 'transcribe-cpp',
          streaming: true,
        } : null),
        isInstalled: () => true,
        modelPaths: (id) => ({ model: id === 'fake-stream' ? '/tmp/fake-stream.gguf' : '/tmp/fake-gguf.gguf' }),
        verifyModel: (...args) => modelVerification(...args),
        speechDetectorPaths: () => ({ model: '/tmp/silero-vad.gguf' }),
        isSpeechDetectorInstalled: () => true,
        verifySpeechDetector: (...args) => detectorVerification(...args),
        speechDiarizerInfo: () => ({
          id: 'fake-diarizer',
          maxSpeakers: 4,
          sampleRate: 16000,
          artifact: { sha256: 'a'.repeat(64) },
        }),
        speechDiarizerPaths: () => ({ model: '/tmp/fake-diarizer.gguf' }),
        isSpeechDiarizerInstalled: () => diarizerInstalled,
        verifySpeechDiarizer: (...args) => diarizerVerification(...args),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[workerPath];
  try { return require(workerPath); }
  finally { Module._load = originalLoad; }
}

class FakeChild extends EventEmitter {
  constructor({ respond = true, runtimeFallback = false, failWarm = false, emitDiarizeProgress = false, hangDiarizeRun = false, diarizeRunDelayMs = 0 } = {}) {
    super();
    this.respond = respond;
    this.runtimeFallback = runtimeFallback;
    this.failWarm = failWarm;
    this.emitDiarizeProgress = emitDiarizeProgress;
    this.hangDiarizeRun = hangDiarizeRun;
    this.diarizeRunDelayMs = diarizeRunDelayMs;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new EventEmitter();
    this.requests = [];
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.pid = 4242;
    this.stdin.write = (line, callback) => {
      const message = JSON.parse(String(line));
      this.requests.push(message);
      setImmediate(() => {
        if (!this.respond) return;
        if (message.command === 'load') {
          const fallback = message.backend === 'gpu' && !this.runtimeFallback;
          this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: {
            modelId: message.modelId || 'fake-gguf',
            backend: this.runtimeFallback ? 'mtl0' : 'cpu',
            backendFallback: fallback,
            capabilities: { nativeSampleRate: 16000, languages: ['en'], languageDetection: false, maxAudioMs: 30000 },
          } })}\n`);
        } else if (message.command === 'stream-start') {
          const fallback = message.backend === 'gpu' && !this.runtimeFallback;
          this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: { modelId: 'fake-stream', backend: this.runtimeFallback ? 'mtl0' : 'cpu', backendFallback: fallback, capabilities: { streaming: true } } })}
`);
        } else if (message.command === 'vad-load') {
          this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: { loaded: true } })}
`);
        } else if (message.command === 'vad-detect') {
          this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: { speech: true, segmentCount: 1 } })}
`);
        } else if (message.command === 'diarize-load') {
          this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: {
            modelId: 'fake-diarizer',
            backend: this.runtimeFallback ? 'mtl0' : 'cpu',
            backendFallback: false,
            sampleRate: 16000,
            maxSpeakers: 4,
          } })}
`);
        } else if (message.command === 'diarize-run') {
          if (this.hangDiarizeRun) return;
          const respondDiarize = () => {
            if (this.emitDiarizeProgress) {
              this.stdout.write(`${JSON.stringify({ event: true, type: 'diarize-progress', progress: 0.5 })}
`);
            }
            this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: {
              modelId: 'fake-diarizer',
              backend: 'cpu',
              sampleRate: 16000,
              maxSpeakers: 4,
              durationMs: 12,
              segments: [{ speakerId: 0, t0Ms: 0, t1Ms: 500 }, { speakerId: 1, t0Ms: 500, t1Ms: 900 }],
            } })}
`);
          };
          if (this.diarizeRunDelayMs > 0) setTimeout(respondDiarize, this.diarizeRunDelayMs);
          else respondDiarize();
        } else if (message.command === 'diarize-unload') {
          this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: { unloaded: true } })}
`);
        } else if (message.command === 'hardware-info') {
          this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: { devices: [{ name: 'CPU', kind: 'cpu' }], backends: [{ name: 'cpu', available: true }] } })}\n`);
        } else if (message.command === 'warm') {
          if (this.failWarm) {
            this.stdout.write(`${JSON.stringify({ id: message.id, ok: false, error: { code: 'model_warmup_failed', message: 'CPU retry failed' } })}\n`);
          } else {
            const result = this.runtimeFallback
              ? { warmed: true, backend: 'cpu', backendFallback: true }
              : { warmed: true };
            this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result })}\n`);
          }
        } else if (message.command === 'transcribe') {
          this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: {
            text: 'transcript',
            language: 'en',
            segments: [{ t0Ms: 0, t1Ms: 500, text: 'transcript' }],
            durationMs: 1,
          } })}\n`);
        } else if (message.command === 'unload') {
          this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: { unloaded: true, loaded: false } })}\n`);
        } else {
          this.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: {} })}\n`);
        }
      });
      if (callback) callback(null);
    };
    this.stdin.end = () => {};
  }

  kill() { this.killed = true; return true; }

  exit() {
    if (this.exitCode !== null) return;
    this.exitCode = 0;
    this.emit('exit', 0, null);
  }
}

function fixture({ hangFirst = false, modelOperationTimeoutMs = 120_000, runtimeFallback = false, failWarm = false, emitDiarizeProgress = false, hangDiarizeRun = false, diarizeRunDelayMs = 0, diarizationTimeoutSlackMs } = {}) {
  const { createSpeechWorker } = loadSpeechWorkerModule();
  const children = [];
  const worker = createSpeechWorker({
    binaryPath: '/fake/volyx-speech-worker',
    stopTimeoutMs: 5,
    modelOperationTimeoutMs,
    ...(diarizationTimeoutSlackMs === undefined ? {} : { diarizationTimeoutSlackMs }),
    spawnImpl: () => {
      const child = new FakeChild({ respond: !(hangFirst && children.length === 0), runtimeFallback, failWarm, emitDiarizeProgress, hangDiarizeRun, diarizeRunDelayMs });
      children.push(child);
      return child;
    },
  });
  return { worker, children };
}

test('speech worker exposes batch, streaming, VAD, and diarization operations', () => {
  const { worker } = fixture();
  assert.deepEqual(Object.keys(worker).sort(), [
    'activeBackend', 'activeBackendFallback', 'activeDiarizerBackend', 'detectSpeech', 'diarize',
    'diarizerBackendFallback', 'diarizerLoaded', 'events', 'hardwareInfo', 'loadDiarizer',
    'loadModel', 'loadVad', 'loadedModelId', 'pid', 'runDiarizer', 'stop', 'streamBoundary',
    'streamCancel', 'streamFeed', 'streamFinish', 'streamStart', 'transcribe', 'unloadDiarizer',
    'unloadModel', 'unloadVad', 'vadLoaded', 'warmModel', 'warmedModelId',
  ]);
});

test('speech worker rejects replacement requests until stop teardown finishes', async () => {
  const { worker, children } = fixture();
  await worker.loadModel('fake-gguf');
  assert.equal(worker.pid, 4242);
  assert.equal(children.length, 1);

  const stopping = worker.stop();
  await assert.rejects(worker.loadModel('fake-gguf'), { code: 'speech_worker_stopping' });
  assert.equal(children.length, 1, 'no replacement process starts during teardown');

  await stopping;
  await worker.loadModel('fake-gguf');
  assert.equal(children.length, 2);
  await worker.stop();
});

test('a timed-out worker request kills the stuck child and permits a clean restart', async () => {
  const { worker, children } = fixture({ hangFirst: true, modelOperationTimeoutMs: 10 });
  await assert.rejects(worker.loadModel('fake-gguf'), { code: 'speech_worker_timeout' });
  assert.equal(children[0].killed, true);
  children[0].exit();
  await new Promise((resolve) => setImmediate(resolve));

  await worker.loadModel('fake-gguf');
  assert.equal(children.length, 2);
  await worker.stop();
});

test('worker stdin errors reject pending requests instead of crashing the process', async () => {
  const { worker, children } = fixture({ hangFirst: true });
  const loading = worker.loadModel('fake-gguf');
  await new Promise((resolve) => setImmediate(resolve));
  children[0].stdin.emit('error', new Error('EPIPE'));
  await assert.rejects(loading, { code: 'speech_worker_write_failed' });
  await worker.stop();
});

test('speech worker candidates use platform binary names and accept absolute overrides', () => {
  const { speechWorkerCandidates } = loadSpeechWorkerModule();
  assert.deepEqual(speechWorkerCandidates({
    env: { VOLYX_LENS_SPEECH_WORKER_BIN: '/usr/bin/true' },
    platform: 'linux',
    arch: 'x64',
    resourcesPath: '',
    projectDir: '/project',
  }), ['/usr/bin/true', path.join('/project', 'native-bin', 'volyx-speech-worker')]);
  assert.deepEqual(speechWorkerCandidates({
    env: {},
    platform: 'win32',
    arch: 'x64',
    resourcesPath: '/resources',
    projectDir: '/project',
  }), [path.join('/resources', 'native', 'volyx-speech-worker.exe'), path.join('/project', 'native-bin', 'volyx-speech-worker.exe')]);
  const relative = speechWorkerCandidates({
    env: { VOLYX_LENS_SPEECH_WORKER_BIN: 'relative/worker' },
    platform: 'darwin',
    arch: 'arm64',
    projectDir: '/project',
  });
  assert.equal(relative.includes('relative/worker'), false);
});

test('speech worker resolver accepts Windows executables without POSIX mode bits', () => {
  const { resolveSpeechWorkerBinary } = loadSpeechWorkerModule();
  const candidate = path.join('/resources', 'native', 'volyx-speech-worker.exe');
  const resolved = resolveSpeechWorkerBinary({
    env: {},
    platform: 'win32',
    arch: 'x64',
    resourcesPath: '/resources',
    projectDir: '/project',
    fsImpl: {
      statSync: () => ({ isFile: () => true, mode: 0o666 }),
      accessSync: () => {},
      realpathSync: () => candidate,
    },
  });
  assert.deepEqual(resolved, { available: true, path: candidate, reason: '' });
});

test('speech worker resolver rejects world-writable override binaries', () => {
  const { resolveSpeechWorkerBinary } = loadSpeechWorkerModule();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-worker-'));
  const binary = path.join(directory, 'worker');
  fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.chmodSync(binary, 0o777);
  try {
    const resolved = resolveSpeechWorkerBinary({
      env: { VOLYX_LENS_SPEECH_WORKER_BIN: binary },
      platform: 'darwin',
      arch: 'arm64',
      resourcesPath: '',
      projectDir: directory,
    });
    assert.equal(resolved.available, false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('speech worker verifies artifacts before loading and rejects corrupted models', async () => {
  const previous = modelVerification;
  modelVerification = async () => false;
  const { worker, children } = fixture();
  try {
    await assert.rejects(worker.loadModel('fake-gguf'), { code: 'speech_model_integrity_mismatch' });
    assert.equal(children.length, 0);
  } finally {
    modelVerification = previous;
    await worker.stop();
  }
});

test('speech worker reuses a loaded model when the backend preference is already satisfied', async () => {
  const { worker, children } = fixture();
  await worker.loadModel('fake-gguf', { backend: 'cpu' });
  await worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'fake-gguf', backend: 'cpu' });
  assert.equal(children[0].requests.filter((request) => request.command === 'load').length, 1);
  assert.equal(children[0].requests.filter((request) => request.command === 'warm').length, 1);
  await worker.stop();
});

test('speech worker reuses an Auto-selected CPU model on CPU-only systems', async () => {
  const { worker, children } = fixture();
  await worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'fake-gguf', backend: 'auto' });
  await worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'fake-gguf', backend: 'auto' });
  assert.equal(children[0].requests.filter((request) => request.command === 'load').length, 1);
  assert.equal(children[0].requests.filter((request) => request.command === 'warm').length, 1);
  await worker.stop();
});

test('speech worker remembers GPU fallback instead of retrying GPU for every utterance', async () => {
  const { worker, children } = fixture();
  const loaded = await worker.loadModel('fake-gguf', { backend: 'gpu' });
  assert.equal(loaded.backend, 'cpu');
  assert.equal(loaded.backendFallback, true);
  await worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'fake-gguf', backend: 'gpu' });
  assert.equal(children[0].requests.filter((request) => request.command === 'load').length, 1);
  await worker.stop();
});

test('speech worker records a GPU out-of-memory fallback during warm-up', async () => {
  const { worker, children } = fixture({ runtimeFallback: true });
  await worker.loadModel('fake-gguf', { backend: 'gpu' });
  assert.equal(worker.activeBackend, 'mtl0');
  await worker.warmModel('fake-gguf', { backend: 'gpu' });
  assert.equal(worker.activeBackend, 'cpu');
  assert.equal(worker.activeBackendFallback, true);
  await worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'fake-gguf', backend: 'gpu' });
  assert.equal(children[0].requests.filter((request) => request.command === 'load').length, 1);
  await worker.stop();
});

test('speech worker clears stale loaded state when warm-up fails after a native unload', async () => {
  const { worker, children } = fixture({ failWarm: true });
  await worker.loadModel('fake-gguf', { backend: 'gpu' });
  await assert.rejects(worker.warmModel('fake-gguf', { backend: 'gpu' }), { code: 'model_warmup_failed' });
  assert.equal(worker.loadedModelId, '');
  assert.equal(worker.activeBackend, '');
  assert.equal(children[0].requests.some((request) => request.command === 'unload'), true);
  await assert.rejects(worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'fake-gguf', backend: 'gpu' }), { code: 'model_warmup_failed' });
  assert.equal(children[0].requests.filter((request) => request.command === 'load').length, 2);
  await worker.stop();
});

test('speech worker reloads when a loaded CPU model must switch to GPU batch inference', async () => {
  const { worker, children } = fixture();
  await worker.loadModel('fake-gguf', { backend: 'cpu' });
  await worker.loadModel('fake-gguf', { backend: 'gpu' });
  const commands = children[0].requests.map((request) => request.command);
  assert.ok(commands.includes('unload'));
  assert.ok(commands.indexOf('unload') < commands.lastIndexOf('load'));
  assert.equal(children[0].requests.filter((request) => request.command === 'load').at(-1).backend, 'gpu');
  await worker.stop();
});

test('speech worker transcribes WAV batches, forwards language, and unloads explicitly', async () => {
  const { worker, children } = fixture();
  const result = await worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'fake-gguf', language: 'fr', backend: 'cpu' });
  assert.equal(result.text, 'transcript');
  assert.equal(result.provider, 'local-gguf');
  assert.equal(result.modelId, 'fake-gguf');
  const request = children[0].requests.find((entry) => entry.command === 'transcribe');
  assert.equal(request.language, 'fr');
  assert.equal(request.wavBase64, Buffer.from('RIFF-test').toString('base64'));
  assert.equal(worker.warmedModelId, 'fake-gguf');
  assert.deepEqual(await worker.unloadModel('fake-gguf'), { unloaded: true, loaded: false });
  assert.equal(worker.loadedModelId, '');
  assert.equal(worker.warmedModelId, '');
  await worker.stop();
});

test('speech worker rejects invalid batch inputs and unsupported models', async () => {
  const { worker, children } = fixture();
  await assert.rejects(worker.transcribe({ wav: 'not-a-buffer', modelId: 'fake-gguf' }), TypeError);
  await assert.rejects(worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'unknown' }), { code: 'speech_model_unsupported' });
  await assert.rejects(worker.loadModel('base.en'), { code: 'speech_model_unsupported' });
  assert.equal(children.length, 0);
  await worker.stop();
});

test('speech worker sanitises vocabulary before sending it to the native worker', async () => {
  const { worker, children } = fixture();
  const vocabulary = ['  Volyx  ', 'volyx', '', '   ', 'Parakeet', 'x'.repeat(41), 7];
  for (let index = 0; index < 50; index += 1) vocabulary.push(`term-${index}`);
  await worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'fake-gguf', backend: 'cpu', vocabulary });
  const request = children[0].requests.find((entry) => entry.command === 'transcribe');
  assert.deepEqual(request.vocabulary.slice(0, 2), ['Volyx', 'Parakeet']);
  assert.equal(request.vocabulary.length, 40);
  assert.equal(request.vocabulary.some((term) => term === 'volyx' || term === '' || term.length > 40), false);
  await worker.stop();
});

test('speech worker omits an empty vocabulary instead of sending an empty array', async () => {
  const { worker, children } = fixture();
  await worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'fake-gguf', vocabulary: ['   ', 7] });
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you', vocabulary: [] });
  const transcribe = children[0].requests.find((entry) => entry.command === 'transcribe');
  const start = children[0].requests.find((entry) => entry.command === 'stream-start');
  assert.equal(Object.hasOwn(transcribe, 'vocabulary'), false);
  assert.equal(Object.hasOwn(start, 'vocabulary'), false);
  await worker.streamCancel('you');
  await worker.stop();
});

test('speech worker forwards vocabulary when starting a stream', async () => {
  const { worker, children } = fixture();
  await worker.streamStart({
    modelId: 'fake-stream',
    channel: 'you',
    language: 'en',
    vocabulary: ['Volyx', 'Kubernetes', 'volyx'],
  });
  const start = children[0].requests.find((entry) => entry.command === 'stream-start');
  assert.deepEqual(start.vocabulary, ['Volyx', 'Kubernetes']);
  await worker.streamCancel('you');
  await worker.stop();
});

test('speech worker forwards streaming latency presets to the native worker', async () => {
  const { worker, children } = fixture();
  const result = await worker.streamStart({
    modelId: 'fake-stream',
    channel: 'you',
    chunkMs: 240,
    rightMs: 400,
  });
  const start = children[0].requests.find((entry) => entry.command === 'stream-start');
  assert.equal(start.chunkMs, 240);
  assert.equal(start.rightMs, 400);
  assert.equal(Object.hasOwn(start, 'preset'), false);
  assert.equal(result.appliedTuning, 'default');
  await worker.streamCancel('you');

  await worker.streamStart({ modelId: 'fake-stream', channel: 'them', preset: 'fast' });
  const presetStart = children[0].requests.filter((entry) => entry.command === 'stream-start')[1];
  assert.equal(presetStart.preset, 'fast');
  assert.equal(Object.hasOwn(presetStart, 'chunkMs'), false);
  await worker.streamCancel('them');
  await worker.stop();
});

test('speech worker sends no tuning keys when no preset was requested', async () => {
  const { worker, children } = fixture();
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you' });
  const start = children[0].requests.find((entry) => entry.command === 'stream-start');
  for (const key of ['preset', 'chunkMs', 'rightMs']) {
    assert.equal(Object.hasOwn(start, key), false, `${key} must not be sent by default`);
  }
  await worker.streamCancel('you');
  await worker.stop();
});

test('speech worker rejects off-menu latency values before sending a request', async () => {
  const { worker, children } = fixture();
  for (const options of [
    { chunkMs: 100 },
    { rightMs: 100 },
    { chunkMs: 0 },
    { chunkMs: 4_080 },
    { chunkMs: 240.5 },
    { chunkMs: '240' },
    { rightMs: false },
    { preset: 'slow' },
    { preset: 560 },
  ]) {
    await assert.rejects(
      worker.streamStart({ modelId: 'fake-stream', channel: 'you', ...options }),
      (error) => error instanceof TypeError
        && error.code === 'invalid_stream_tuning'
        && /chunkMs|rightMs|preset/.test(error.message),
      `expected ${JSON.stringify(options)} to be refused`,
    );
  }
  assert.equal(children.length, 0, 'invalid tuning must not spawn the native worker');
});

test('normalizeStreamTuning validates presets and merges explicit slots', () => {
  const { normalizeStreamTuning } = loadSpeechWorkerModule();
  assert.deepEqual(normalizeStreamTuning({}), {});
  assert.deepEqual(normalizeStreamTuning({ preset: 'fast' }), { preset: 'fast' });
  assert.deepEqual(normalizeStreamTuning({ chunkMs: 240 }), { chunkMs: 240 });
  assert.deepEqual(normalizeStreamTuning({ preset: 'fast', chunkMs: 240 }), { preset: 'fast', chunkMs: 240 });
  assert.deepEqual(normalizeStreamTuning({ chunkMs: 80, rightMs: 4_000 }), { chunkMs: 80, rightMs: 4_000 });
  // Nulls are absent knobs, not zero values.
  assert.deepEqual(normalizeStreamTuning({ chunkMs: null, rightMs: null }), {});
  assert.throws(() => normalizeStreamTuning({ rightMs: 120 }), { code: 'invalid_stream_tuning' });
});

test('sanitizeVocabulary accepts only strings and never widens the provider caps', () => {
  const { sanitizeVocabulary } = loadSpeechWorkerModule();
  assert.deepEqual(sanitizeVocabulary(null), []);
  assert.deepEqual(sanitizeVocabulary('Volyx'), []);
  assert.deepEqual(sanitizeVocabulary([' a ', 'A', 'b']), ['a', 'b']);
  assert.deepEqual(sanitizeVocabulary(['x'.repeat(40)]), ['x'.repeat(40)]);
  assert.deepEqual(sanitizeVocabulary(['x'.repeat(41)]), []);
});

test('speech worker environment preserves Windows runtime variables without forwarding secrets', () => {
  const { speechWorkerEnvironment } = loadSpeechWorkerModule();
  const env = speechWorkerEnvironment({
    Path: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    TEMP: 'C:\\Temp',
    SECRET_TOKEN: 'do-not-forward',
  });
  assert.equal(env.PATH, 'C:\\Windows\\System32');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.TEMP, 'C:\\Temp');
  assert.equal(env.SECRET_TOKEN, undefined);
});

test('speech worker forwards backend preference and reports hardware', async () => {
  const { worker, children } = fixture();
  await worker.loadModel('fake-gguf', { backend: 'cpu' });
  assert.equal(worker.activeBackend, 'cpu');
  assert.equal(children[0].requests.find((request) => request.command === 'load').backend, 'cpu');
  const hardware = await worker.hardwareInfo();
  assert.equal(hardware.devices[0].name, 'CPU');
  assert.equal(hardware.backends[0].available, true);
  await worker.stop();
});

test('a late exit from an old speech worker cannot destroy replacement model state', async () => {
  const { worker, children } = fixture();
  await worker.loadModel('fake-gguf');
  const oldChild = children[0];

  await worker.stop();
  await worker.loadModel('fake-gguf');
  const replacement = children[1];
  assert.equal(replacement.requests.some((request) => request.command === 'load'), true);

  oldChild.exit();
  assert.equal(worker.loadedModelId, 'fake-gguf');
  await worker.transcribe({ wav: Buffer.from('RIFF-test'), modelId: 'fake-gguf' });
  assert.equal(replacement.requests.some((request) => request.command === 'transcribe'), true);
  await worker.stop();
});

test('an immediate stop during artifact verification prevents a late spawn', async () => {
  const previous = modelVerification;
  let releaseVerification;
  const verificationGate = new Promise((resolve) => { releaseVerification = resolve; });
  modelVerification = async () => { await verificationGate; return true; };
  const { worker, children } = fixture();
  try {
    const loading = worker.loadModel('fake-gguf');
    await new Promise((resolve) => setImmediate(resolve));
    await worker.stop();
    releaseVerification();
    await assert.rejects(loading, { code: 'speech_worker_stopped' });
    assert.equal(children.length, 0, 'no worker may start after the stop');
  } finally {
    modelVerification = previous;
  }
});

test('concurrent cold loads share one worker start', async () => {
  const previous = modelVerification;
  let verifyCalls = 0;
  modelVerification = async () => {
    verifyCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return true;
  };
  const { worker, children } = fixture();
  try {
    const [first, second] = await Promise.all([
      worker.loadModel('fake-gguf'),
      worker.loadModel('fake-gguf'),
    ]);
    assert.equal(first.modelId, 'fake-gguf');
    assert.equal(second.modelId, 'fake-gguf');
    assert.equal(children.length, 1, 'one channel start serves both flushes');
    assert.equal(verifyCalls, 1, 'the artifact is verified once per cold load');
  } finally {
    modelVerification = previous;
  }
});

test('speech worker streams a channel and clears model state when the last stream ends', async () => {
  const { worker, children } = fixture();
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you', language: 'en', backend: 'cpu' });
  assert.equal(worker.loadedModelId, 'fake-stream');
  await worker.streamFeed('you', Buffer.from([1, 0, 2, 0]));
  await worker.streamBoundary('you');
  const finished = await worker.streamFinish('you');

  const commands = children[0].requests.map((request) => request.command);
  for (const command of ['stream-start', 'stream-feed', 'stream-boundary', 'stream-finish']) {
    assert.ok(commands.includes(command), `${command} reaches the worker`);
  }
  const start = children[0].requests.find((request) => request.command === 'stream-start');
  assert.equal(start.channel, 'you');
  assert.equal(start.language, 'en');
  assert.equal(start.pcm16Base64, undefined);
  const feed = children[0].requests.find((request) => request.command === 'stream-feed');
  assert.equal(feed.pcm16Base64, Buffer.from([1, 0, 2, 0]).toString('base64'));
  assert.deepEqual(finished, {});
  assert.equal(worker.loadedModelId, '', 'the last stream release also releases model bookkeeping');
  await worker.stop();
});

test('speech worker refuses to stream a model without native streaming support', async () => {
  const { worker } = fixture();
  await assert.rejects(worker.streamStart({ modelId: 'fake-gguf', channel: 'you' }), { code: 'speech_model_streaming_unsupported' });
  await assert.rejects(worker.streamStart({ modelId: 'fake-stream', channel: 'sidecar' }), TypeError);
  await assert.rejects(worker.streamFeed('you', Buffer.from([1, 0])), { code: 'speech_stream_not_started' });
  await assert.rejects(worker.streamFeed('you', Buffer.alloc(0)), { code: 'speech_stream_not_started' });
});

test('speech worker rejects a second stream on the same channel', async () => {
  const { worker } = fixture();
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you' });
  await assert.rejects(worker.streamStart({ modelId: 'fake-stream', channel: 'you' }), { code: 'speech_stream_already_started' });
  await assert.rejects(worker.streamStart({ modelId: 'fake-stream', channel: 'you', backend: 'gpu' }), { code: 'speech_stream_already_started' });
  await worker.streamCancel('you');
  await worker.stop();
});

test('speech worker reuses a CPU fallback when GPU-preferring streaming starts', async () => {
  const { worker, children } = fixture();
  await worker.loadModel('fake-stream', { backend: 'gpu' });
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you', backend: 'gpu' });
  const start = children[0].requests.find((request) => request.command === 'stream-start');
  assert.equal(start.backend, 'cpu');
  assert.equal(worker.activeBackendFallback, true);
  assert.equal(children[0].requests.some((request) => request.command === 'unload'), false);
  await worker.stop();
});

test('speech worker reloads when a loaded CPU model must switch to GPU streaming', async () => {
  const { worker, children } = fixture();
  await worker.loadModel('fake-stream', { backend: 'cpu' });
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you', backend: 'gpu' });
  const commands = children[0].requests.map((request) => request.command);
  assert.ok(commands.includes('unload'));
  assert.ok(commands.indexOf('unload') < commands.indexOf('stream-start'));
  assert.equal(children[0].requests.find((request) => request.command === 'stream-start').backend, 'gpu');
  await worker.stop();
});

test('speech worker loads, runs, and unloads the neural VAD detector', async () => {
  const { worker, children } = fixture();
  await worker.loadVad();
  assert.equal(worker.vadLoaded, true);
  const result = await worker.detectSpeech(Buffer.from([1, 0, 2, 0]));
  assert.equal(result.speech, true);
  assert.equal(result.segmentCount, 1);
  const detect = children[0].requests.find((request) => request.command === 'vad-detect');
  assert.equal(detect.pcm16Base64, Buffer.from([1, 0, 2, 0]).toString('base64'));
  assert.equal(detect.threshold, 0.4);
  assert.equal(detect.minSpeechMs, 160);
  await worker.unloadVad();
  assert.equal(worker.vadLoaded, false);
  await worker.stop();
});

test('speech worker rejects VAD inference before the detector is loaded', async () => {
  const { worker } = fixture();
  await assert.rejects(worker.detectSpeech(Buffer.from([1, 0])), { code: 'speech_vad_not_loaded' });
  await worker.stop();
});

test('cancelling a stream frees the channel slot for a new stream', async () => {
  const { worker, children } = fixture();
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you' });
  assert.deepEqual(await worker.streamCancel('you'), {});
  assert.equal(worker.loadedModelId, '', 'cancel releases the model bookkeeping for the slot');
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you' });
  assert.equal(children[0].requests.filter((request) => request.command === 'stream-start').length, 2);
  await worker.streamCancel('you');
  await worker.stop();
});

test('a late exit from an old speech worker cannot destroy replacement stream state', async () => {
  const { worker, children } = fixture();
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you' });
  const oldChild = children[0];

  await worker.stop();
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you' });
  const replacement = children[1];
  assert.equal(replacement.requests.some((request) => request.command === 'stream-start'), true);

  oldChild.exit();
  await worker.streamFeed('you', Buffer.from([1, 0]));
  assert.equal(replacement.requests.some((request) => request.command === 'stream-feed'), true);
  await worker.stop();
});

test('speech worker loads, runs, and unloads the diarizer and forwards progress', async () => {
  const { worker, children } = fixture({ emitDiarizeProgress: true });
  const progress = [];
  const result = await worker.runDiarizer({
    wav: Buffer.from('RIFF-diar'),
    preset: 'high_latency',
    backend: 'cpu',
    onProgress: (event) => progress.push(event),
  });
  assert.equal(worker.diarizerLoaded, true);
  assert.equal(worker.activeDiarizerBackend, 'cpu');
  assert.equal(result.segments.length, 2);
  const load = children[0].requests.find((request) => request.command === 'diarize-load');
  assert.equal(load.modelId, 'fake-diarizer');
  assert.equal(load.path, '/tmp/fake-diarizer.gguf');
  assert.equal(load.backend, 'cpu');
  const run = children[0].requests.find((request) => request.command === 'diarize-run');
  assert.equal(run.preset, 'high_latency');
  assert.equal(run.wavBase64, Buffer.from('RIFF-diar').toString('base64'));
  assert.equal(progress.length, 1);
  assert.equal(progress[0].type, 'diarize-progress');
  assert.equal(progress[0].progress, 0.5);

  await worker.unloadDiarizer();
  assert.equal(worker.diarizerLoaded, false);
  assert.equal(worker.activeDiarizerBackend, '');
  assert.equal(children[0].requests.filter((request) => request.command === 'diarize-unload').length, 1);
  await worker.stop();
});

test('speech worker reuses a loaded diarizer for the same backend preference', async () => {
  const { worker, children } = fixture();
  await worker.loadDiarizer({ backend: 'cpu' });
  const cached = await worker.loadDiarizer({ backend: 'cpu' });
  assert.equal(cached.cached, true);
  await worker.runDiarizer({ wav: Buffer.from('RIFF-diar'), backend: 'cpu' });
  assert.equal(children[0].requests.filter((request) => request.command === 'diarize-load').length, 1);
  assert.equal(children[0].requests.filter((request) => request.command === 'diarize-run').length, 1);
  await worker.stop();
});

test('speech worker rejects diarization without an installed or intact artifact', async () => {
  diarizerInstalled = false;
  try {
    const { worker, children } = fixture();
    await assert.rejects(worker.loadDiarizer(), { code: 'speech_diarizer_not_installed' });
    assert.equal(children.length, 0, 'no worker starts without the artifact');
    await worker.stop();
  } finally {
    diarizerInstalled = true;
  }

  diarizerVerification = async () => false;
  try {
    const { worker, children } = fixture();
    await assert.rejects(worker.loadDiarizer(), { code: 'speech_diarizer_integrity_mismatch' });
    assert.equal(children.length, 0, 'no worker starts with a corrupt artifact');
    await worker.stop();
  } finally {
    diarizerVerification = async () => true;
  }
});

test('speech worker validates diarization inputs and worker responses', async () => {
  const { worker } = fixture();
  await assert.rejects(worker.runDiarizer({ wav: 'not-a-buffer' }), TypeError);
  await assert.rejects(worker.runDiarizer({ wav: Buffer.from('RIFF-diar'), preset: 'fastest' }), TypeError);
  assert.equal(worker.diarizerLoaded, false);
  await worker.stop();

  const { createSpeechWorker } = loadSpeechWorkerModule();
  const children = [];
  const malformed = createSpeechWorker({
    binaryPath: '/fake/volyx-speech-worker',
    stopTimeoutMs: 5,
    spawnImpl: () => {
      const child = new FakeChild();
      child.stdin.write = (line, callback) => {
        const message = JSON.parse(String(line));
        setImmediate(() => {
          if (message.command === 'diarize-load') {
            child.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: { modelId: 'other-model', maxSpeakers: 4, sampleRate: 16000 } })}\n`);
          } else if (message.command === 'diarize-unload') {
            child.stdout.write(`${JSON.stringify({ id: message.id, ok: true, result: { unloaded: true } })}\n`);
          }
        });
        if (callback) callback(null);
      };
      children.push(child);
      return child;
    },
  });
  await assert.rejects(malformed.loadDiarizer(), { code: 'speech_worker_protocol_error' });
  await malformed.stop();
});

test('cancelling diarization before or after the load never runs inference', async () => {
  const preCancelled = fixture();
  await assert.rejects(preCancelled.worker.runDiarizer({
    wav: Buffer.from('RIFF-diar'),
    isCancelled: () => true,
  }), { code: 'diarization_cancelled' });
  assert.equal(preCancelled.children.length, 0, 'a cancelled analysis never spawns a worker');
  await preCancelled.worker.stop();

  const { worker, children } = fixture();
  let calls = 0;
  await assert.rejects(worker.runDiarizer({
    wav: Buffer.from('RIFF-diar'),
    // 1: entry, 2: load entry, 3: after artifact verification, 4: after load.
    isCancelled: () => { calls += 1; return calls > 3; },
  }), { code: 'diarization_cancelled' });
  assert.equal(children[0].requests.some((request) => request.command === 'diarize-load'), true);
  assert.equal(children[0].requests.some((request) => request.command === 'diarize-run'), false,
    'cancellation after the weights load must not analyze the meeting');
  await worker.stop();
});

test('stopping the speech worker clears diarizer bookkeeping and progress listeners', async () => {
  const { worker } = fixture({ emitDiarizeProgress: true });
  const progress = [];
  await worker.runDiarizer({ wav: Buffer.from('RIFF-diar'), onProgress: (event) => progress.push(event) });
  assert.equal(worker.diarizerLoaded, true);
  await worker.stop();
  assert.equal(worker.diarizerLoaded, false);
  assert.equal(worker.activeDiarizerBackend, '');
  assert.equal(worker.diarizerBackendFallback, false);
  worker.events.emit('event', { event: true, type: 'diarize-progress', progress: 0.9 });
  assert.equal(progress.length, 1, 'the run-scoped listener is removed when the run ends');
});

test('diarization timeout scales with the audio instead of the load budget', async () => {
  const { diarizationTimeoutMs, wavAudioMs } = loadSpeechWorkerModule();
  const seconds = (value) => pcmToWav(Buffer.alloc(24_000 * 2 * value), 24_000, 1);

  assert.equal(wavAudioMs(seconds(60)), 60_000);
  assert.equal(diarizationTimeoutMs(seconds(1), 120_000), 120_000, 'short audio keeps the load floor');
  assert.equal(diarizationTimeoutMs(seconds(60), 120_000), 270_000, '4x audio plus 30 s');
  assert.equal(diarizationTimeoutMs(seconds(600), 120_000), 15 * 60 * 1000, 'hard 15-minute ceiling');

  // A response that outlives the model-load budget but not the audio-scaled
  // budget must not be killed: this is the H2 regression.
  const { worker, children } = fixture({ modelOperationTimeoutMs: 50, diarizeRunDelayMs: 150 });
  const result = await worker.runDiarizer({ wav: seconds(10), backend: 'cpu' });
  assert.equal(result.segments.length, 2);
  assert.equal(children[0].killed, false, 'a legitimate multi-second run is not SIGKILLed');
  await worker.stop();
});

test('a diarization timeout is not reported as a worker crash while the process is alive', async () => {
  const { worker, children } = fixture({ modelOperationTimeoutMs: 50, diarizationTimeoutSlackMs: 10, hangDiarizeRun: true });
  await assert.rejects(worker.runDiarizer({
    wav: pcmToWav(Buffer.alloc(2400), 24_000, 1),
  }), (error) => {
    assert.equal(error.code, 'speech_diarizer_timeout');
    assert.notEqual(error.code, 'speech_worker_exited');
    return true;
  });
  assert.equal(children[0].killed, false, 'a live process is drained, not labelled a crash');
  children[0].exit();
  await worker.stop();
});

test('a diarization timeout leaves the shared worker alive for other work', async () => {
  const { worker, children } = fixture({ modelOperationTimeoutMs: 50, diarizationTimeoutSlackMs: 10, hangDiarizeRun: true });
  const hardware = worker.hardwareInfo();
  await assert.rejects(worker.runDiarizer({
    wav: pcmToWav(Buffer.alloc(2400), 24_000, 1),
  }), { code: 'speech_diarizer_timeout' });
  const info = await hardware;
  assert.equal(info.devices.length, 1, 'an unrelated command still completes');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(children[0].killed, false, 'the worker is not killed after the stop timer');
  assert.equal(children.length, 1, 'no replacement worker spawns');
  children[0].exit();
  await worker.stop();
});

test('a stop during stream model verification does not spawn a worker', async () => {
  let release;
  modelVerification = () => new Promise((resolve) => { release = resolve; });
  try {
    const { worker, children } = fixture();
    const starting = worker.streamStart({ modelId: 'fake-stream', channel: 'you' });
    await worker.stop();
    release(true);
    await assert.rejects(starting, { code: 'speech_worker_stopped' });
    assert.equal(children.length, 0, 'no worker spawns after the stop');
  } finally {
    modelVerification = async () => true;
  }
});

test('a stop during VAD verification does not spawn a worker', async () => {
  let release;
  detectorVerification = () => new Promise((resolve) => { release = resolve; });
  try {
    const { worker, children } = fixture();
    const loading = worker.loadVad();
    await worker.stop();
    release(true);
    await assert.rejects(loading, { code: 'speech_worker_stopped' });
    assert.equal(children.length, 0, 'no worker spawns after the stop');
    assert.equal(worker.vadLoaded, false);
  } finally {
    detectorVerification = async () => true;
  }
});

test('rejects audio payloads above the recorder bound before encoding them', async () => {
  const { worker, children } = fixture();
  await assert.rejects(
    worker.runDiarizer({ wav: Buffer.alloc(28_800_045) }),
    { code: 'speech_audio_payload_too_large' },
  );
  assert.equal(children.length, 0, 'no worker starts for an over-limit payload');

  await worker.loadVad();
  await assert.rejects(
    worker.detectSpeech(Buffer.alloc(1024 * 1024 + 2)),
    { code: 'speech_audio_payload_too_large' },
  );
  await worker.streamStart({ modelId: 'fake-stream', channel: 'you', backend: 'cpu' });
  await assert.rejects(
    worker.streamFeed('you', Buffer.alloc(1024 * 1024 + 2)),
    { code: 'speech_audio_payload_too_large' },
  );
  await worker.stop();
});
