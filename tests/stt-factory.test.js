'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createSTT, resolveTranscriptionMode, resetSidecar } = require('../src/stt');

test('STT factory builds chain with OpenAI provider when key present', () => {
  const settings = {
    apiKeys: { openai: 'sk-test' },
    transcription: { mode: 'batch', offlineEnabled: false, offlineCloudFallback: false },
  };
  const stt = createSTT(settings);
  assert.ok(stt.available);
  assert.ok(stt.providers.includes('openai'));
});

test('STT factory builds chain with Groq provider when key present', () => {
  const settings = {
    apiKeys: { groq: 'gsk-test' },
    transcription: { mode: 'batch', offlineEnabled: false, offlineCloudFallback: false },
  };
  const stt = createSTT(settings);
  assert.ok(stt.available);
  assert.ok(stt.providers.includes('groq'));
});

test('STT factory builds chain with both OpenAI and Groq when both keys present', () => {
  const settings = {
    apiKeys: { openai: 'sk-test', groq: 'gsk-test' },
    transcription: { mode: 'batch', offlineEnabled: false, offlineCloudFallback: false },
  };
  const stt = createSTT(settings);
  assert.ok(stt.available);
  assert.ok(stt.providers.includes('openai'));
  assert.ok(stt.providers.includes('groq'));
});

test('STT factory skips Groq when offline mode is enabled without cloud fallback', () => {
  const settings = {
    apiKeys: { groq: 'gsk-test' },
    transcription: { mode: 'batch', offlineEnabled: true, offlineCloudFallback: false },
  };
  const stt = createSTT(settings);
  assert.ok(!stt.providers.includes('groq'));
});

test('STT factory includes Groq when offline mode has cloud fallback enabled', () => {
  const settings = {
    apiKeys: { groq: 'gsk-test' },
    transcription: { mode: 'batch', offlineEnabled: true, offlineCloudFallback: true },
  };
  const stt = createSTT(settings);
  assert.ok(stt.providers.includes('groq'));
});

test('offline-first routes a non-streaming GGUF model to local batch instead of cloud realtime', () => {
  assert.equal(resolveTranscriptionMode({
    apiKeys: { openai: 'sk-test' },
    transcription: { mode: 'realtime', offlineEnabled: true, offlineCloudFallback: false, localModelId: 'qwen3-asr-0.6b' },
    speechModels: [{ id: 'qwen3-asr-0.6b', installed: true, streaming: false }],
  }, { speechWorkerAvailable: true, hasAudioChannels: true }), 'batch');
});

test('offline-first uses native local streaming when the selected model and worker support it', () => {
  assert.equal(resolveTranscriptionMode({
    transcription: { offlineEnabled: true, localModelId: 'parakeet-unified-en' },
    speechModels: [{ id: 'parakeet-unified-en', installed: true, runtime: 'transcribe-cpp', streaming: true }],
  }, { speechWorkerAvailable: true, hasAudioChannels: true }), 'local-stream');
});

test('local streaming falls back to batch outside the memory budget or without the worker', () => {
  const settings = {
    transcription: { offlineEnabled: true, localModelId: 'parakeet-unified-en' },
    speechModels: [{ id: 'parakeet-unified-en', installed: true, runtime: 'transcribe-cpp', streaming: true, hardware: { estimatedMemoryMb: 1000 } }],
  };
  assert.equal(resolveTranscriptionMode(settings, {
    speechWorkerAvailable: true, hasAudioChannels: true, channelCount: 2, memoryLimitMb: 1999,
  }), 'batch');
  assert.equal(resolveTranscriptionMode(settings, { speechWorkerAvailable: false, hasAudioChannels: true }), 'batch');
});

test('cloud realtime remains the default when offline-first is disabled', () => {
  assert.equal(resolveTranscriptionMode({
    transcription: { offlineEnabled: false, localModelId: 'qwen3-asr-0.6b' },
  }, { speechWorkerAvailable: true, hasAudioChannels: true }), 'realtime');
});

test('offline-first falls back to local batch when the native worker is unavailable', () => {
  assert.equal(resolveTranscriptionMode({
    transcription: { offlineEnabled: true, localModelId: 'qwen3-asr-0.6b' },
    speechModels: [{ id: 'qwen3-asr-0.6b', installed: true }],
  }, { speechWorkerAvailable: false, hasAudioChannels: true }), 'batch');
});

test('offline-first never falls back to cloud realtime for an uninstalled model without opt-in', () => {
  const settings = {
    apiKeys: { openai: 'sk-test' },
    transcription: { mode: 'realtime', offlineEnabled: true, localModelId: 'qwen3-asr-0.6b' },
    speechModels: [{ id: 'qwen3-asr-0.6b', installed: false }],
  };
  // The selected model cannot run and cloud fallback is unchecked: a distinct
  // route keeps the pipeline from opening a Realtime socket.
  assert.equal(resolveTranscriptionMode(settings, { speechWorkerAvailable: true, hasAudioChannels: true }), 'offline-unavailable');
  assert.equal(resolveTranscriptionMode({ ...settings, speechModels: [] }, {}), 'offline-unavailable');
});

test('offline-first uses cloud realtime for a missing model only with explicit fallback', () => {
  assert.equal(resolveTranscriptionMode({
    transcription: { offlineEnabled: true, offlineCloudFallback: true, localModelId: 'qwen3-asr-0.6b' },
    speechModels: [{ id: 'qwen3-asr-0.6b', installed: false }],
  }, { speechWorkerAvailable: true, hasAudioChannels: true }), 'realtime');
});

test('offline-first keeps legacy Whisper on the local batch path', () => {
  assert.equal(resolveTranscriptionMode({
    transcription: { offlineEnabled: true, whisperModel: 'base.en' },
  }, { speechWorkerAvailable: true, hasAudioChannels: true }), 'batch');
});

test('offline-first tries a local model before enabled cloud fallback', () => {
  assert.equal(resolveTranscriptionMode({
    transcription: {
      offlineEnabled: true,
      offlineCloudFallback: true,
      localModelId: 'qwen3-asr-0.6b',
    },
    speechModels: [{ id: 'qwen3-asr-0.6b', installed: true }],
  }, { speechWorkerAvailable: true, hasAudioChannels: true }), 'batch');
});

test('STT factory routes selected GGUF models through the batch worker with backend and language', async () => {
  const calls = [];
  const stt = createSTT({
    apiKeys: {},
    transcription: {
      mode: 'realtime',
      offlineEnabled: true,
      offlineCloudFallback: false,
      localModelId: 'qwen3-asr-0.6b',
      speechBackend: 'gpu',
      language: 'fr',
    },
  }, {
    env: {},
    speechWorker: {
      transcribe: async (request) => {
        calls.push(request);
        return { text: 'Bonjour', segments: [], backend: 'mtl0' };
      },
    },
  });
  assert.deepEqual(stt.providers, ['local-gguf']);
  const result = await stt.transcribe(Buffer.alloc(4000, 1));
  assert.equal(result.text, 'Bonjour');
  assert.equal(result.provider, 'local-gguf');
  assert.equal(result.modelId, 'qwen3-asr-0.6b');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].modelId, 'qwen3-asr-0.6b');
  assert.equal(calls[0].language, 'fr');
  assert.equal(calls[0].backend, 'gpu');
  assert.equal(calls[0].wav.subarray(0, 4).toString('ascii'), 'RIFF');
});

test('STT factory keeps cloud fallback after a failed local GGUF batch only when explicitly enabled', async () => {
  const settings = {
    apiKeys: { openai: 'sk-test' },
    transcription: {
      mode: 'realtime',
      offlineEnabled: true,
      offlineCloudFallback: true,
      localModelId: 'qwen3-asr-0.6b',
    },
  };
  const stt = createSTT(settings, {
    env: {},
    speechWorker: { transcribe: async () => { throw new Error('local failed'); } },
    openAITranscribe: async () => 'cloud fallback',
  });
  assert.deepEqual(stt.providers, ['local-gguf', 'openai']);
  const result = await stt.transcribe(Buffer.alloc(4000, 1));
  assert.deepEqual(result, { text: 'cloud fallback', provider: 'openai' });
});

test('cloud fallback is skipped when the local speech worker was stopped', async () => {
  let uploads = 0;
  const stt = createSTT({
    apiKeys: { openai: 'sk-test' },
    transcription: {
      offlineEnabled: true,
      offlineCloudFallback: true,
      localModelId: 'qwen3-asr-0.6b',
    },
  }, {
    env: {},
    speechWorker: {
      transcribe: async () => {
        const error = new Error('Speech worker was stopped.');
        error.code = 'speech_worker_stopped';
        throw error;
      },
    },
    openAITranscribe: async () => { uploads += 1; return 'cloud fallback'; },
  });
  assert.deepEqual(stt.providers, ['local-gguf', 'openai']);
  const result = await stt.transcribe(Buffer.alloc(4000, 1));
  assert.equal(uploads, 0, 'audio stopped mid-transcription must not be uploaded');
  assert.equal(result.error && result.error.code, 'speech_worker_stopped');
});

test('a sidecar reset during an in-flight transcription stops the chain before cloud fallback', async () => {
  resetSidecar();
  let enteredQueue;
  const queued = new Promise((resolve) => { enteredQueue = resolve; });
  let rejectQueue;
  let stops = 0;
  const factory = () => {
    const instance = {
      running: false,
      async start() { instance.running = true; },
      async stop() {
        stops += 1;
        instance.running = false;
        if (rejectQueue) rejectQueue(new Error('sidecar_stopped'));
      },
      setLanguage() {},
      queueYou() {
        enteredQueue();
        return new Promise((_resolve, reject) => { rejectQueue = reject; });
      },
    };
    return instance;
  };
  let uploads = 0;
  try {
    const stt = createSTT({
      apiKeys: { openai: 'sk-test' },
      transcription: { offlineEnabled: true, offlineCloudFallback: true, whisperModel: 'base.en', language: 'en' },
    }, {
      env: {},
      sidecarFactory: factory,
      openAITranscribe: async () => { uploads += 1; return 'cloud'; },
    });
    assert.deepEqual(stt.providers, ['local-whisper', 'openai']);
    const pending = stt.transcribe(Buffer.alloc(4000, 1));
    await queued;
    resetSidecar();
    const result = await pending;
    assert.ok(stops >= 1, 'the reset stops the sidecar');
    assert.equal(uploads, 0, 'a reset cancels the request instead of uploading it');
    assert.equal(result.error && result.error.code, 'offline_cancelled');
  } finally {
    resetSidecar();
  }
});

test('a sidecar reset during startup stops the chain before cloud fallback', async () => {
  resetSidecar();
  let releaseStart;
  const startGate = new Promise((resolve) => { releaseStart = resolve; });
  const factory = () => {
    const instance = {
      running: false,
      start: () => startGate.then(() => { instance.running = true; }),
      async stop() { instance.running = false; },
      setLanguage() {},
      async queueYou() { return { text: 'unused' }; },
    };
    return instance;
  };
  let uploads = 0;
  try {
    const stt = createSTT({
      apiKeys: { openai: 'sk-test' },
      transcription: {},
    }, {
      env: { VOLYX_LENS_WHISPER_SIDECAR: '1' },
      sidecarFactory: factory,
      openAITranscribe: async () => { uploads += 1; return 'cloud'; },
    });
    assert.deepEqual(stt.providers, ['sidecar', 'openai']);
    const pending = stt.transcribe(Buffer.alloc(4000, 1));
    await new Promise((resolve) => setImmediate(resolve));
    resetSidecar();
    releaseStart();
    const result = await pending;
    assert.equal(uploads, 0, 'a superseded startup must not upload captured audio');
    assert.equal(result.error && result.error.code, 'offline_cancelled');
  } finally {
    resetSidecar();
  }
});

test('a genuine sidecar failure still uses the opt-in cloud fallback', async () => {
  resetSidecar();
  // No reset happened, so sidecar_stopped is an ordinary local failure: with
  // explicit cloud fallback the chain may continue.
  const factory = () => ({
    running: false,
    async start() { this.running = true; },
    async stop() { this.running = false; },
    setLanguage() {},
    async queueYou() {
      const error = new Error('sidecar_stopped');
      throw error;
    },
  });
  let uploads = 0;
  try {
    const stt = createSTT({
      apiKeys: { openai: 'sk-test' },
      transcription: { offlineEnabled: true, offlineCloudFallback: true, whisperModel: 'base.en', language: 'en' },
    }, {
      env: {},
      sidecarFactory: factory,
      openAITranscribe: async () => { uploads += 1; return 'cloud fallback'; },
    });
    assert.deepEqual(stt.providers, ['local-whisper', 'openai']);
    const result = await stt.transcribe(Buffer.alloc(4000, 1));
    assert.equal(uploads, 1, 'a non-cancelled local failure may still fall back when opted in');
    assert.deepEqual(result, { text: 'cloud fallback', provider: 'openai' });
  } finally {
    resetSidecar();
  }
});

test('STT factory returns empty chain when no keys present', () => {
  const settings = {
    apiKeys: {},
    transcription: { mode: 'batch', offlineEnabled: false, offlineCloudFallback: false },
  };
  const stt = createSTT(settings);
  assert.ok(!stt.available);
  assert.equal(stt.providers.length, 0);
});

test('STT factory forwards vocabulary terms to a local GGUF model', async () => {
  const calls = [];
  const stt = createSTT({
    apiKeys: {},
    transcription: {
      offlineEnabled: true,
      offlineCloudFallback: false,
      localModelId: 'parakeet-unified-en',
      language: 'en',
    },
  }, {
    env: {},
    terms: ['Volyx', 'Kubernetes'],
    speechWorker: {
      transcribe: async (request) => {
        calls.push(request);
        return { text: 'ok' };
      },
    },
  });
  assert.deepEqual(stt.providers, ['local-gguf']);
  await stt.transcribe(Buffer.alloc(4000, 1));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].vocabulary, ['Volyx', 'Kubernetes']);
});

test('STT factory clamps an unsupported language for an English-only local model', async () => {
  const calls = [];
  const stt = createSTT({
    apiKeys: {},
    transcription: {
      offlineEnabled: true,
      offlineCloudFallback: false,
      localModelId: 'parakeet-unified-en',
      language: 'es',
    },
  }, {
    env: {},
    speechWorker: {
      transcribe: async (request) => {
        calls.push(request);
        return { text: 'ok' };
      },
    },
  });
  await stt.transcribe(Buffer.alloc(4000, 1));
  assert.equal(calls[0].language, 'en');
});

test('STT factory keeps a supported language on a multilingual local model', async () => {
  const calls = [];
  const stt = createSTT({
    apiKeys: {},
    transcription: {
      offlineEnabled: true,
      offlineCloudFallback: false,
      localModelId: 'qwen3-asr-0.6b',
      language: 'es',
    },
  }, {
    env: {},
    speechWorker: {
      transcribe: async (request) => {
        calls.push(request);
        return { text: 'ok' };
      },
    },
  });
  await stt.transcribe(Buffer.alloc(4000, 1));
  assert.equal(calls[0].language, 'es');
});

test('clampLocalLanguage leaves auto-detect and undeclared language lists alone', () => {
  const { clampLocalLanguage } = require('../src/stt');
  const englishOnly = { languages: ['en'] };
  const undeclared = { languages: [] };
  assert.equal(clampLocalLanguage('', englishOnly), '');
  assert.equal(clampLocalLanguage('auto', englishOnly), 'auto');
  assert.equal(clampLocalLanguage('es', englishOnly), 'en');
  assert.equal(clampLocalLanguage('EN', englishOnly), 'EN');
  assert.equal(clampLocalLanguage('fr', undeclared), 'fr');
  assert.equal(clampLocalLanguage('fr', { languages: ['de', 'fr'] }), 'fr');
  assert.equal(clampLocalLanguage('ja', { languages: ['de', 'fr'] }), 'de');
  assert.equal(clampLocalLanguage('ja', { languages: ['de', 'en', 'fr'] }), 'en');
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeSidecarFactory(created, starts = {}) {
  return (modelId, language) => {
    const instance = {
      modelId,
      language,
      running: false,
      stopped: 0,
      start() {
        const release = starts[modelId];
        return (release ? release.promise : Promise.resolve()).then(() => { instance.running = true; });
      },
      async stop() { instance.running = false; instance.stopped += 1; },
      setLanguage(next) { instance.language = next; },
      async queueYou() { return { text: `from-${modelId}` }; },
    };
    created.push(instance);
    return instance;
  };
}

function localWhisperSettings(model) {
  return { apiKeys: {}, transcription: { offlineEnabled: true, whisperModel: model, language: 'en' } };
}

test('changing the local whisper model replaces the running sidecar', async () => {
  resetSidecar();
  const created = [];
  const factory = fakeSidecarFactory(created);
  const base = createSTT(localWhisperSettings('base.en'), { env: {}, sidecarFactory: factory });
  const small = createSTT(localWhisperSettings('small'), { env: {}, sidecarFactory: factory });

  const first = await base.transcribe(Buffer.alloc(4000, 1));
  assert.equal(first.text, 'from-base.en');
  assert.equal(created.length, 1);
  assert.equal(created[0].modelId, 'base.en');

  const second = await small.transcribe(Buffer.alloc(4000, 1));
  assert.equal(second.text, 'from-small');
  assert.equal(created.length, 2, 'a different model starts a new sidecar');
  assert.equal(created[1].modelId, 'small');
  assert.equal(created[0].stopped, 1, 'the old model is stopped before the new one is used');
  assert.equal(created[1].running, true);
  resetSidecar();
});

test('a stale sidecar startup cannot clear a newer startup and leak an extra child', async () => {
  resetSidecar();
  const created = [];
  const starts = { 'base.en': deferred(), small: deferred() };
  const factory = fakeSidecarFactory(created, starts);
  const a = createSTT(localWhisperSettings('base.en'), { env: {}, sidecarFactory: factory });
  const b = createSTT(localWhisperSettings('small'), { env: {}, sidecarFactory: factory });

  const first = a.transcribe(Buffer.alloc(4000, 1));
  resetSidecar();
  const second = b.transcribe(Buffer.alloc(4000, 1));
  starts['base.en'].resolve();
  await new Promise((done) => setTimeout(done, 0));
  const third = b.transcribe(Buffer.alloc(4000, 1));
  starts.small.resolve();
  const [firstResult, secondResult, thirdResult] = await Promise.all([first, second, third]);

  assert.equal(created.filter((instance) => instance.modelId === 'small').length, 1,
    'concurrent requests share one replacement startup');
  assert.equal(secondResult.text, 'from-small');
  assert.equal(thirdResult.text, 'from-small');
  assert.ok(firstResult.error, 'the reset request fails instead of publishing a stale sidecar');
  resetSidecar();
});

test('a model change during startup stops the superseded sidecar immediately', async () => {
  resetSidecar();
  const created = [];
  const starts = { 'base.en': deferred(), small: deferred() };
  const factory = fakeSidecarFactory(created, starts);
  const a = createSTT(localWhisperSettings('base.en'), { env: {}, sidecarFactory: factory });
  const b = createSTT(localWhisperSettings('small'), { env: {}, sidecarFactory: factory });

  const first = a.transcribe(Buffer.alloc(4000, 1));
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(created.length, 1);
  assert.equal(created[0].modelId, 'base.en');

  const second = b.transcribe(Buffer.alloc(4000, 1));
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(created.length, 2, 'the new model starts while the old startup is still pending');
  assert.equal(created[0].stopped, 1, 'the superseded startup is stopped before its start() resolves');

  starts['base.en'].resolve();
  starts.small.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.ok(firstResult.error, 'the superseded request does not publish its stale sidecar');
  assert.equal(secondResult.text, 'from-small');
  resetSidecar();
});
