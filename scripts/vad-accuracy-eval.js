#!/usr/bin/env node
'use strict';

// Repeatable VAD accuracy evaluation (Milestone 2).
//
// Generates a deterministic speech test set — accents via macOS `say`,
// synthetic noise, cross-talk overlays, technical terms, numbers, long
// pauses, and empty turns — then runs Volyx Lens's VoiceActivityDetector
// over every fixture and reports:
//   - empty-turn rate   (VAD fires on silence / sub-threshold noise)
//   - false-negative    (VAD misses real speech)
//   - boundary error    (start/end offset vs the known speech region)
//   - truncation        (speech cut short by the utterance cap or a false gap)
//   - WER               (word error rate, only when a whisper adapter is
//                        configured via VOLYX_LENS_WHISPER_CLI / _MODEL)
//
// Usage:
//   npm run eval:vad                 generate fixtures if needed, then evaluate
//   npm run eval:vad -- --regenerate rebuild the cached audio fixtures
//   npm run eval:vad -- --report     only re-evaluate the existing fixtures
//   npm run eval:vad -- --check      exit 1 when metrics regress past thresholds
//   npm run eval:vad -- --neural     also evaluate the pinned Silero detector
//   npm run eval:vad -- --thresholds=file.json  override thresholds (JSON keys below)
//
// The generated WAVs live in node_modules/.cache/vad-eval (gitignored), so the
// evaluation set definition here is the repeatable artifact, not binary audio.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { VoiceActivityDetector } = require('../src/voice-activity');
const { AUDIO_SAMPLE_RATE } = require('../src/audio-config');
const { rms16, pcmToWav } = require('../src/wav');
const { validateOfflineConfig, transcribeOffline } = require('../src/offline-stt');
const {
  speechDetectorInfo, speechDetectorPaths, isSpeechDetectorInstalled,
} = require('../src/speech-model-registry');
const { createSpeechWorker, resolveSpeechWorkerBinary } = require('../src/speech-worker');

const CACHE_DIR = path.join(__dirname, '..', 'node_modules', '.cache', 'vad-eval');

// Pass/fail guards, derived from the measured baselines (whisper.cpp base.en:
// empty-turn 0%, false-negative 0%, boundary 92ms start / 634ms end, WER 17%).
// The end boundary includes the detector's inherent hangover (silenceMs 700),
// so the mean sits well above zero; the threshold allows ~2.4x headroom and
// trips on genuine end-detection regressions (double hangover, stuck-open
// detector). WER is only enforced when a whisper adapter actually ran.
const THRESHOLDS = Object.freeze({
  emptyTurnRate: 0.02,
  falseNegativeRate: 0.02,
  meanStartErrorMs: 200,
  meanEndErrorMs: 1500,
  truncationCount: 1,
  wer: 0.3,
});

function mergeThresholds(overrides, defaults = THRESHOLDS) {
  if (overrides === undefined) return { ...defaults };
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new Error('Threshold overrides must be a JSON object.');
  }
  const merged = { ...defaults };
  for (const [name, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(defaults, name)) throw new Error(`Unknown threshold: ${name}`);
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Threshold ${name} must be a finite number.`);
    merged[name] = value;
  }
  return merged;
}

function loadThresholds(argv = []) {
  const thresholdsArg = argv.find((arg) => arg.startsWith('--thresholds='));
  if (!thresholdsArg) return { ...THRESHOLDS };
  const file = path.resolve(thresholdsArg.slice('--thresholds='.length));
  return mergeThresholds(JSON.parse(fs.readFileSync(file, 'utf8')));
}

const CHUNK_MS = 50;
const LEAD_MS = 500;
// Trailing silence must exceed the VAD hangover (silenceMs 700) so the final
// utterance closes inside the fixture; otherwise the end boundary is never
// measured and the end-error metric degrades to Math.abs(null) === 0.
const TRAIL_MS = 1500;
const DEFAULT_RATE = 150;
const TRUNCATION_TOLERANCE_MS = 1500;
const VAD_OPTIONS = { threshold: 160, silenceMs: 700, maxUtteranceMs: 20000 };
// The speech worker resamples input to 16 kHz before running Silero, and
// reports segment boundaries in samples at that rate.
const NEURAL_SAMPLE_RATE = 16000;
const NEURAL_OPTIONS = { threshold: 0.4, minSpeechMs: 160 };

// -------- deterministic PRNG (mulberry32) --------
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// -------- WAV helpers --------
function decodeWav(buffer) {
  if (!buffer || buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a WAV file.');
  }
  // Walk RIFF chunks: `say` can emit JUNK/FLLR chunks before fmt and data.
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataOffset = -1;
  let dataSize = 0;
  let cursor = 12;
  while (cursor + 8 <= buffer.length) {
    const id = buffer.toString('ascii', cursor, cursor + 4);
    const size = buffer.readUInt32LE(cursor + 4);
    if (id === 'fmt ') {
      channels = buffer.readUInt16LE(cursor + 10);
      sampleRate = buffer.readUInt32LE(cursor + 12);
      bits = buffer.readUInt16LE(cursor + 22);
    } else if (id === 'data') {
      dataOffset = cursor + 8;
      dataSize = size;
      break;
    }
    cursor += 8 + size + (size % 2); // chunks are word-aligned
  }
  if (channels !== 1 || bits !== 16) {
    throw new Error(`Expected mono 16-bit PCM, got ${channels}ch/${bits}bit.`);
  }
  return { pcm: Buffer.from(buffer.subarray(dataOffset, dataOffset + dataSize)), sampleRate };
}

function silencePcm(seconds, sampleRate = AUDIO_SAMPLE_RATE) {
  return Buffer.alloc(Math.max(0, Math.round(seconds * sampleRate)) * 2);
}

// -------- synthetic audio --------
function noisePcm(seconds, sampleRate, kind, seed, gain = 1) {
  const sampleCount = Math.max(0, Math.round(seconds * sampleRate));
  const random = mulberry32(seed);
  const pcm = Buffer.alloc(sampleCount * 2);
  let previous = 0;
  const b0 = [0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < sampleCount; i += 1) {
    let sample;
    if (kind === 'pink') {
      const white = random() * 2 - 1;
      b0[0] = 0.99886 * b0[0] + white * 0.0555179;
      b0[1] = 0.99332 * b0[1] + white * 0.0750759;
      b0[2] = 0.96900 * b0[2] + white * 0.1538520;
      b0[3] = 0.86650 * b0[3] + white * 0.3104856;
      b0[4] = 0.55000 * b0[4] + white * 0.5329522;
      b0[5] = -0.7616 * b0[5] - white * 0.0168980;
      sample = (b0[0] + b0[1] + b0[2] + b0[3] + b0[4] + b0[5] + b0[6] + white * 0.5362) * 0.11;
      b0[6] = white * 0.115926;
    } else {
      sample = random() * 2 - 1;
    }
    sample = previous * 0.2 + sample * 0.8;
    previous = sample;
    const clamped = Math.max(-1, Math.min(1, sample * gain));
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return pcm;
}

function scaleToRms(pcm, target) {
  const current = rms16(pcm);
  if (!current) return Buffer.from(pcm);
  const gain = target / current;
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i) * gain;
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample))), i);
  }
  return out;
}

function mixPcm(primary, overlay, overlayStartMs, sampleRate = AUDIO_SAMPLE_RATE) {
  const startSample = Math.max(0, Math.round((overlayStartMs / 1000) * sampleRate));
  const out = Buffer.from(primary);
  for (let i = 0; i < overlay.length; i += 2) {
    const outIndex = startSample * 2 + i;
    if (outIndex + 2 > out.length) break;
    const sum = out.readInt16LE(outIndex) + overlay.readInt16LE(i);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, sum)), outIndex);
  }
  return out;
}

function insertSilenceGap(pcm, gapMs, sampleRate = AUDIO_SAMPLE_RATE) {
  const gapSamples = Math.round((gapMs / 1000) * sampleRate);
  const gap = Buffer.alloc(gapSamples * 2);
  const midpoint = Math.floor(pcm.length / 4) * 2; // quarter point keeps a speech tail
  const head = pcm.subarray(0, midpoint);
  const tail = pcm.subarray(midpoint);
  return Buffer.concat([head, gap, tail]);
}

// -------- fixture manifest (the repeatable evaluation set) --------
// Audio-generation constants are part of the cache key: changing the lead/trail
// length or sample rate must invalidate cached WAVs, not just fixture text.
function fixtureHash(fixture) {
  const canonical = JSON.stringify({
    gen: [LEAD_MS, TRAIL_MS, AUDIO_SAMPLE_RATE].join(','),
    ...Object.keys(fixture).sort().reduce((acc, key) => {
      acc[key] = fixture[key];
      return acc;
    }, {}),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function buildFixtures() {
  const speech = (id, category, text, extra = {}) => ({ id, category, kind: 'speech', text, ...extra });
  return [
    // Accents — one short question per voice, where available.
    speech('accent-us', 'accents', 'What was the hardest reliability issue you solved?', { voice: 'Samantha' }),
    speech('accent-uk', 'accents', 'Could you walk me through the billing details one more time?', { voice: 'Daniel' }),
    speech('accent-au', 'accents', 'How does the deployment pipeline handle a failed build?', { voice: 'Karen' }),
    speech('accent-za', 'accents', 'Can you share the latest numbers from the meeting?', { voice: 'Tessa' }),
    speech('accent-ie', 'accents', 'Why did the test suite stop running overnight?', { voice: 'Moira' }),
    speech('accent-in', 'accents', 'Which document describes the new rate limiting rules?', { voice: 'Aman' }),
    // Technical terms — model names, endpoints, deployment identifiers.
    speech('tech-realtime', 'technical', 'The gpt realtime whisper endpoint uses a twenty four kilohertz stream.'),
    speech('tech-nova', 'technical', 'The nova three model streams interim results with endpointing.'),
    speech('tech-azure', 'technical', 'Set the azure deployment name to gpt dash realtime dash whisper.'),
    speech('tech-fallback', 'technical', 'The fallback model is gpt four o mini transcribe.'),
    // Numbers — budget figures, times, versions, percentages.
    speech('num-budget', 'numbers', 'The budget is forty two thousand three hundred and ten dollars.'),
    speech('num-time', 'numbers', 'Call me back at five fifteen PM.'),
    speech('num-version', 'numbers', 'Version two point one point seven fixed the issue.'),
    speech('num-uptime', 'numbers', 'We need ninety percent uptime this quarter.'),
    // Long pauses — silence gaps longer than the VAD hangover (700 ms).
    speech('pause-4s', 'long-pauses', 'Let me think about that for a moment. Okay, I think we should move forward.', { pauseMs: 4000 }),
    speech('pause-8s', 'long-pauses', 'Let me think about that for a moment. Okay, I think we should move forward.', { pauseMs: 8000 }),
    // Cross-talk — two speakers overlaid mid-utterance.
    speech('crosstalk', 'cross-talk', 'What is the plan for tomorrow?', {
      voice: 'Samantha',
      overlay: { text: 'I think we should review the numbers first.', voice: 'Daniel', overlapMs: 2200 },
    }),
    // Noise — speech with synthetic noise overlaid at a fixed SNR.
    speech('noise-white-6', 'noise', 'How does the acoustic echo filter behave with loud system audio?', { noise: 'white', snrDb: 6 }),
    speech('noise-pink-0', 'noise', 'Can you reduce the background noise in the capture?', { noise: 'pink', snrDb: 0 }),
    // Long utterance — exercises the maxUtteranceMs cap.
    speech('long-utterance', 'long-pauses', 'The quarterly review covers the reliability work, the realtime transcription pipeline, the new providers, and the remaining accuracy evaluation that still needs a repeatable test set with accents, noise, cross-talk, technical terms, numbers, and long pauses.', { rate: 90 }),
    // Empty turns — no speech at all; VAD must stay quiet.
    { id: 'empty-silence', category: 'empty', kind: 'empty', empty: 'silence' },
    { id: 'empty-quiet-noise', category: 'empty', kind: 'empty', empty: 'quiet-noise' },
    { id: 'empty-near-threshold', category: 'empty', kind: 'empty', empty: 'near-threshold' },
  ];
}

// -------- TTS generation --------
function sayToWav(text, voice, outFile, rate = DEFAULT_RATE) {
  const direct = spawnSync('say', ['-v', voice, '-o', outFile, '--data-format=LEI16@24000', '-r', String(rate), text], { timeout: 60000 });
  if (direct.status === 0 && fs.existsSync(outFile) && fs.readFileSync(outFile).toString('ascii', 0, 4) === 'RIFF') return;
  const aiff = `${outFile}.aiff`;
  const spoken = spawnSync('say', ['-v', voice, '-o', aiff, '-r', String(rate), text], { timeout: 60000 });
  const converted = spawnSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@24000', aiff, outFile], { timeout: 60000 });
  if (aiff && fs.existsSync(aiff)) fs.unlinkSync(aiff);
  if (spoken.status !== 0 || converted.status !== 0 || !fs.existsSync(outFile)) {
    throw new Error(`say/afconvert failed for voice "${voice}" (${direct.status}/${spoken.status}/${converted.status}).`);
  }
}

function buildEmptyPcm(kind) {
  if (kind === 'silence') return silencePcm(1.0);
  if (kind === 'quiet-noise') return noisePcm(1.5, AUDIO_SAMPLE_RATE, 'white', 101, 0.001);
  return noisePcm(1.5, AUDIO_SAMPLE_RATE, 'white', 202, 0.004); // near threshold (rms ~160-ish scaled)
}

function generateFixture(fixture) {
  if (fixture.kind === 'empty') return buildEmptyPcm(fixture.empty);
  const voice = fixture.voice || 'Samantha';
  const outFile = path.join(CACHE_DIR, `_tmp-${fixture.id}.wav`);
  const overlayFile = path.join(CACHE_DIR, `_tmp-${fixture.id}-overlay.wav`);
  try {
    sayToWav(fixture.text, voice, outFile, fixture.rate || DEFAULT_RATE);
    const { pcm } = decodeWav(fs.readFileSync(outFile));
    let speech = pcm;
    if (fixture.overlay) {
      sayToWav(fixture.overlay.text, fixture.overlay.voice || 'Daniel', overlayFile, DEFAULT_RATE);
      const { pcm: overlayPcm } = decodeWav(fs.readFileSync(overlayFile));
      speech = mixPcm(speech, scaleToRms(overlayPcm, rms16(speech) * 0.9), fixture.overlay.overlapMs || 0);
    }
    return buildFixtureAudio(speech, fixture);
  } finally {
    if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
    if (fs.existsSync(overlayFile)) fs.unlinkSync(overlayFile);
  }
}

function buildFixtureAudio(speech, fixture) {
  const lead = silencePcm(LEAD_MS / 1000);
  const trail = silencePcm(TRAIL_MS / 1000);
  let pcmOut = Buffer.concat([lead, speech, trail]);
  if (fixture.pauseMs) pcmOut = insertSilenceGap(pcmOut, fixture.pauseMs);
  if (fixture.noise) {
    const speechRms = rms16(speech) || 1;
    const targetNoiseRms = speechRms / Math.pow(10, (fixture.snrDb || 0) / 20);
    const noise = noisePcm(pcmOut.length / 2 / AUDIO_SAMPLE_RATE, AUDIO_SAMPLE_RATE, fixture.noise, 303, 1);
    pcmOut = mixPcm(pcmOut, scaleToRms(noise, targetNoiseRms), 0);
  }
  return pcmOut;
}

// -------- VAD evaluation --------
function evaluatePcm(pcm, { sampleRate = AUDIO_SAMPLE_RATE, vadOptions = {}, fixture = null } = {}) {
  const vad = new VoiceActivityDetector({ sampleRate, ...VAD_OPTIONS, ...vadOptions });
  const chunkBytes = Math.round((CHUNK_MS / 1000) * sampleRate) * 2;
  const events = [];
  let ms = 0;
  for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
    const chunk = pcm.subarray(offset, offset + chunkBytes);
    const result = vad.push(chunk);
    if (result.speechStarted) events.push({ type: 'start', ms });
    if (result.speechStopped) events.push({ type: result.forced ? 'forced' : 'stop', ms: ms + CHUNK_MS });
    ms += CHUNK_MS;
  }
  const starts = events.filter((e) => e.type === 'start').map((e) => e.ms);
  const stops = events.filter((e) => e.type === 'stop' || e.type === 'forced');
  const utterances = [];
  let openStart = null;
  for (const event of events) {
    if (event.type === 'start') {
      openStart = event.ms;
    } else if (openStart !== null) {
      utterances.push({ startMs: openStart, endMs: event.ms, forced: event.type === 'forced' });
      // A forced cap stops the segment but the detector stays active, so keep
      // the segment open at the cap boundary to preserve the continuing speech.
      openStart = event.type === 'forced' ? event.ms : null;
    }
  }
  if (openStart !== null) utterances.push({ startMs: openStart, endMs: ms, forced: false }); // speech still active at stream end
  return { events, starts, stops, utterances, durationMs: Math.round((pcm.length / 2 / sampleRate) * 1000) };
}

// Silero runs in the packaged speech worker, not in this process. Convert its
// 16 kHz sample boundaries into the same shape evaluatePcm() returns so
// buildRow() and summarize() score both detectors identically.
function neuralSegmentsToResult(response, { pcm, sampleRate = AUDIO_SAMPLE_RATE } = {}) {
  const segments = Array.isArray(response && response.segments) ? response.segments : [];
  const utterances = segments
    .map((segment) => ({
      startMs: Math.round((Number(segment && segment.startSample) || 0) / NEURAL_SAMPLE_RATE * 1000),
      endMs: Math.round((Number(segment && segment.endSample) || 0) / NEURAL_SAMPLE_RATE * 1000),
      forced: false,
    }))
    .filter((utterance) => utterance.startMs >= 0 && utterance.endMs > utterance.startMs);
  return {
    starts: utterances.map((utterance) => utterance.startMs),
    utterances,
    durationMs: Math.round((pcm.length / 2 / sampleRate) * 1000),
  };
}

async function evaluatePcmNeural(pcm, { worker, sampleRate = AUDIO_SAMPLE_RATE } = {}) {
  if (!worker || typeof worker.detectSpeech !== 'function') {
    throw new TypeError('Neural VAD evaluation requires a speech worker.');
  }
  const response = await worker.detectSpeech(pcm, NEURAL_OPTIONS);
  return neuralSegmentsToResult(response, { pcm, sampleRate });
}

// Returns a human-readable reason when --neural cannot run, or null when the
// detector and its worker are both installed. Checked before any fixture work
// so the failure says what to install instead of a generic spawn error.
function neuralDetectorProblem({
  installed = isSpeechDetectorInstalled,
  workerBinary = resolveSpeechWorkerBinary,
  detector = speechDetectorInfo(),
  paths = speechDetectorPaths(),
} = {}) {
  if (!installed()) {
    return `--neural requires the pinned ${detector.name} detector, which is not installed. Install it from Settings or with prepareSpeechDetector(), then re-run. Expected: ${paths.model}`;
  }
  const binary = workerBinary();
  if (!binary || !binary.available) {
    return `--neural requires the local speech worker: ${(binary && binary.reason) || 'speech worker not found'}`;
  }
  return null;
}

function fixtureRegion(fixture) {
  // Expected speech region for boundary checks (cross-talk has two speakers and
  // is only checked for detection, not precise boundaries).
  if (fixture.kind !== 'speech' || fixture.overlay) return null;
  return { startMs: LEAD_MS, endMs: null }; // end computed after generation
}

// -------- WER --------
function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function words(text) { return normalizeText(text) ? normalizeText(text).split(' ') : []; }

function wer(reference, hypothesis) {
  const ref = words(reference);
  const hyp = words(hypothesis);
  if (!ref.length) return hyp.length ? 1 : 0;
  const rows = ref.length + 1;
  const cols = hyp.length + 1;
  const d = Array.from({ length: rows }, () => new Array(cols).fill(0));
  for (let i = 0; i < rows; i += 1) d[i][0] = i;
  for (let j = 0; j < cols; j += 1) d[0][j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  return d[ref.length][hyp.length] / ref.length;
}

// -------- orchestration --------
function availableVoices() {
  const result = spawnSync('say', ['-v', '?'], { encoding: 'utf8' });
  if (result.status !== 0) return new Set();
  return new Set(String(result.stdout).split('\n').map((line) => line.split(/\s+/)[0]).filter(Boolean));
}

async function generateAll(force) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const manifestPath = path.join(CACHE_DIR, 'manifest.json');
  const fixtures = buildFixtures();
  const voices = availableVoices();
  const usable = fixtures.filter((fixture) => fixture.kind !== 'speech' || voices.has(fixture.voice || 'Samantha'));
  const cached = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : [];
  const cachedHash = new Map();
  for (const entry of cached) {
    if (entry && typeof entry === 'object' && entry.id && typeof entry.hash === 'string') {
      cachedHash.set(entry.id, entry.hash);
    }
  }
  let generated = 0;
  for (const fixture of usable) {
    const outFile = path.join(CACHE_DIR, `${fixture.id}.wav`);
    const hash = fixtureHash(fixture);
    if (!force && fs.existsSync(outFile) && cachedHash.get(fixture.id) === hash) continue;
    const pcm = generateFixture(fixture);
    fs.writeFileSync(outFile, pcmToWav(pcm, AUDIO_SAMPLE_RATE));
    generated += 1;
  }
  fs.writeFileSync(manifestPath, JSON.stringify(usable.map((f) => ({ id: f.id, hash: fixtureHash(f) }))));
  return { fixtures: usable, generated, skippedVoices: fixtures.length - usable.length };
}

// Fixture ids whose cached WAVs no longer match the current definitions
// (text, voice, rate, pause, noise, SNR, overlay, or generation constants).
// Report-only mode must refuse these: evaluating them with the current
// boundary math would produce invalid metrics from stale audio.
function staleFixtureIds(fixtures, manifestEntries = null) {
  if (manifestEntries === null) {
    const manifestPath = path.join(CACHE_DIR, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return fixtures.map((f) => f.id);
    manifestEntries = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  }
  const hashById = new Map();
  for (const entry of manifestEntries) {
    if (entry && typeof entry === 'object' && entry.id && typeof entry.hash === 'string') {
      hashById.set(entry.id, entry.hash);
    }
  }
  return fixtures.filter((f) => hashById.get(f.id) !== fixtureHash(f)).map((f) => f.id);
}

async function runEvaluation(fixtures, { neuralWorker = null } = {}) {
  const whisper = validateOfflineConfig(process.env);
  const rows = [];
  const neuralRows = [];
  for (const fixture of fixtures) {
    const wav = fs.readFileSync(path.join(CACHE_DIR, `${fixture.id}.wav`));
    const { pcm, sampleRate } = decodeWav(wav);
    const result = evaluatePcm(pcm, { sampleRate, fixture });
    const row = buildRow(fixture, result);
    if (neuralWorker) {
      const neuralResult = await evaluatePcmNeural(pcm, { worker: neuralWorker, sampleRate });
      neuralRows.push(buildRow(fixture, neuralResult));
    }
    if (whisper.ready && fixture.kind === 'speech' && !fixture.overlay) {
      try {
        const transcript = await transcribeOffline(pcmToWav(pcm, sampleRate), {
          env: process.env,
          // Optional STT seed prompt (whisper.cpp --prompt) for measuring how
          // domain-term seeding improves WER: VOLYX_LENS_WHISPER_VOCAB="...".
          prompt: process.env.VOLYX_LENS_WHISPER_VOCAB || '',
        });
        row.wer = Math.round(wer(fixture.text, transcript) * 1000) / 1000;
      } catch (error) {
        row.wer = null;
        row.werError = String(error && error.code || 'unknown');
      }
    }
    rows.push(row);
  }
  return { rows, whisperReady: whisper.ready, neuralRows };
}

// One evaluated row. The detected end is the last utterance's endMs — a number
// covering natural close, forced cap, and speech still open at stream end — not
// the raw stop events, which are {type, ms} objects (subtracting one yields NaN).
function buildRow(fixture, result) {
  const region = fixtureRegion(fixture);
  const expectedEndMs = region ? result.durationMs - TRAIL_MS : null;
  const firstStart = result.starts[0];
  const lastEndMs = result.utterances.length ? result.utterances[result.utterances.length - 1].endMs : null;
  return {
    id: fixture.id,
    category: fixture.category,
    kind: fixture.kind,
    durationMs: result.durationMs,
    utterances: result.utterances.length,
    splits: Math.max(0, result.utterances.length - (fixture.kind === 'speech' ? 1 : 0)),
    forced: result.utterances.some((u) => u.forced),
    startErrMs: region && firstStart !== undefined ? firstStart - region.startMs : null,
    endErrMs: region && lastEndMs !== null ? expectedEndMs - lastEndMs : null,
    detected: result.starts.length > 0,
  };
}

function summarize(rows) {
  const speech = rows.filter((r) => r.kind === 'speech');
  const empty = rows.filter((r) => r.kind === 'empty');
  const boundaryRows = rows.filter((r) => r.startErrMs !== null && r.startErrMs !== undefined);
  const endMeasured = boundaryRows.filter((r) => r.endErrMs !== null && r.endErrMs !== undefined);
  const werRows = speech.filter((r) => typeof r.wer === 'number');
  const emptyTurnRate = empty.length ? empty.filter((r) => r.detected).length / empty.length : 0;
  const falseNegativeRate = speech.length ? speech.filter((r) => !r.detected).length / speech.length : 0;
  const truncations = endMeasured.filter((r) => r.endErrMs > TRUNCATION_TOLERANCE_MS).length;
  const startErrs = boundaryRows.map((r) => Math.abs(r.startErrMs)).filter((v) => Number.isFinite(v));
  const endErrs = endMeasured.map((r) => Math.abs(r.endErrMs));
  const mean = (values) => (values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null);
  return {
    fixtures: rows.length,
    emptyTurnRate: Math.round(emptyTurnRate * 1000) / 1000,
    falseNegativeRate: Math.round(falseNegativeRate * 1000) / 1000,
    truncationCount: truncations,
    forcedCaps: rows.filter((r) => r.forced).length,
    meanStartErrorMs: mean(startErrs),
    meanEndErrorMs: mean(endErrs),
    werMean: werRows.length ? Math.round((werRows.reduce((a, b) => a + b.wer, 0) / werRows.length) * 1000) / 1000 : null,
    werSamples: werRows.length,
  };
}

function checkThresholds(summary, thresholds = THRESHOLDS) {
  const limits = mergeThresholds(thresholds);
  const violations = [];
  const enforce = (name, actual, limit) => {
    if (actual === null || actual === undefined || limit === null || limit === undefined) return;
    if (actual > limit) violations.push({ name, actual, limit });
  };
  enforce('emptyTurnRate', summary.emptyTurnRate, limits.emptyTurnRate);
  enforce('falseNegativeRate', summary.falseNegativeRate, limits.falseNegativeRate);
  enforce('meanStartErrorMs', summary.meanStartErrorMs, limits.meanStartErrorMs);
  enforce('meanEndErrorMs', summary.meanEndErrorMs, limits.meanEndErrorMs);
  enforce('truncationCount', summary.truncationCount, limits.truncationCount);
  enforce('wer', summary.werMean, limits.wer);
  return violations;
}

// The gate must never pass on a partial evaluation: on machines without every
// TTS voice, missing speech fixtures are skipped and the remaining metrics are
// vacuous (0% false negatives over nothing). Return a reason string when the
// evaluated set is smaller than the full manifest, or null when coverage is
// complete.
function coverageIssue(evaluatedFixtures, fullFixtures) {
  const evaluatedSpeech = evaluatedFixtures.filter((f) => f.kind === 'speech').length;
  const fullSpeech = fullFixtures.filter((f) => f.kind === 'speech').length;
  if (evaluatedSpeech < fullSpeech) {
    return `${fullSpeech - evaluatedSpeech} of ${fullSpeech} speech fixture(s) skipped (TTS voice not installed)`;
  }
  return null;
}

function printNeuralReport(label, summary, rows) {
  console.log(`\n${label} — ${summary.fixtures} fixtures`);
  console.log(`  empty-turn rate:      ${Math.round(summary.emptyTurnRate * 100)}%`);
  console.log(`  false-negative rate:  ${Math.round(summary.falseNegativeRate * 100)}%`);
  console.log(`  truncated utterances: ${summary.truncationCount}`);
  console.log(`  mean boundary error:  start ${summary.meanStartErrorMs} ms, end ${summary.meanEndErrorMs} ms`);
  for (const row of rows) {
    const markers = [
      row.kind === 'speech' && !row.detected ? 'MISSED' : null,
      row.kind === 'empty' && row.detected ? 'FALSE-POSITIVE' : null,
      row.endErrMs !== null && row.endErrMs > TRUNCATION_TOLERANCE_MS ? 'TRUNCATED' : null,
    ].filter(Boolean);
    console.log(`  ${row.id.padEnd(20)} ${row.category.padEnd(12)} ${String(row.utterances).padStart(2)} utt ${markers.length ? `[${markers.join(', ')}]` : ''}`);
  }
}

function printReport(summary, rows, whisperReady, neural = null) {
  console.log(`\nVAD accuracy evaluation — ${summary.fixtures} fixtures`);
  console.log('  detector:             RMS energy (fallback)');
  console.log(`  empty-turn rate:      ${Math.round(summary.emptyTurnRate * 100)}%`);
  console.log(`  false-negative rate:  ${Math.round(summary.falseNegativeRate * 100)}%`);
  console.log(`  truncated utterances: ${summary.truncationCount}`);
  console.log(`  forced caps:          ${summary.forcedCaps}`);
  console.log(`  mean boundary error:  start ${summary.meanStartErrorMs} ms, end ${summary.meanEndErrorMs} ms`);
  console.log(`  WER: ${summary.werMean === null ? 'skipped' : `${Math.round(summary.werMean * 100)}% over ${summary.werSamples} samples`}${whisperReady ? '' : ' (set VOLYX_LENS_WHISPER_CLI and VOLYX_LENS_WHISPER_MODEL to include WER)'}`);
  const byCategory = {};
  for (const row of rows) byCategory[row.category] = (byCategory[row.category] || 0) + 1;
  console.log(`\n  categories: ${Object.entries(byCategory).map(([k, v]) => `${k}: ${v}`).join(', ')}`);
  for (const row of rows) {
    const markers = [
      row.kind === 'speech' && !row.detected ? 'MISSED' : null,
      row.kind === 'empty' && row.detected ? 'FALSE-POSITIVE' : null,
      row.forced ? 'FORCED-CAP' : null,
      row.endErrMs !== null && row.endErrMs > TRUNCATION_TOLERANCE_MS ? 'TRUNCATED' : null,
    ].filter(Boolean);
    const werText = row.wer === undefined || row.wer === null ? '' : ` wer=${Math.round(row.wer * 100)}%`;
    console.log(`  ${row.id.padEnd(20)} ${row.category.padEnd(12)} ${String(row.utterances).padStart(2)} utt ${markers.length ? `[${markers.join(', ')}]` : ''}${werText}`);
  }
  if (neural) printNeuralReport(neural.label, neural.summary, neural.rows);
}

async function main() {
  const args = process.argv.slice(2);
  const regenerate = args.includes('--regenerate');
  const reportOnly = args.includes('--report');
  const enforce = args.includes('--check');
  const neural = args.includes('--neural');
  const thresholds = loadThresholds(args);
  if (neural) {
    const problem = neuralDetectorProblem();
    if (problem) throw new Error(problem);
  }
  const fixtures = buildFixtures().filter((fixture) => {
    if (fixture.kind !== 'speech') return true;
    const voice = fixture.voice || 'Samantha';
    return availableVoices().has(voice);
  });
  if (!reportOnly) {
    const { generated, skippedVoices } = await generateAll(regenerate);
    if (skippedVoices) console.log(`Skipped ${skippedVoices} accent fixture(s) whose voice is not installed.`);
    if (generated) console.log(`Generated ${generated} fixture(s) into ${CACHE_DIR}.`);
  } else {
    const stale = staleFixtureIds(fixtures);
    if (stale.length) {
      console.error(`[vad-eval] ${stale.length} fixture(s) cached with stale or missing definitions: ${stale.join(', ')}.`);
      console.error('Re-run without --report (or with --regenerate) so the cache is rebuilt, then report again.');
      process.exitCode = 1;
      return;
    }
  }
  let neuralWorker = null;
  try {
    if (neural) {
      neuralWorker = createSpeechWorker();
      await neuralWorker.loadVad();
    }
    const { rows, whisperReady, neuralRows } = await runEvaluation(fixtures, { neuralWorker });
    const summary = summarize(rows);
    const neuralReport = neural
      ? { label: `Silero VAD (neural) — ${speechDetectorInfo().name}`, summary: summarize(neuralRows), rows: neuralRows }
      : null;
    printReport(summary, rows, whisperReady, neuralReport);
    if (enforce) {
      const coverage = coverageIssue(fixtures, buildFixtures());
      if (coverage) {
        console.log(`\nCHECK REFUSED: ${coverage}; the gate would pass vacuously.`);
        console.log('Install the missing macOS voices (or run on a machine with the full set) before --check.');
        process.exitCode = 1;
      } else {
        const violations = checkThresholds(summary, thresholds);
        if (violations.length) {
          console.log('\nTHRESHOLD VIOLATIONS:');
          for (const violation of violations) {
            console.log(`  ${violation.name}: ${violation.actual} exceeds limit ${violation.limit}`);
          }
          process.exitCode = 1;
        } else {
          console.log('\nAll thresholds passed.');
        }
      }
    }
    const report = {
      generatedAt: new Date().toISOString(),
      summary,
      thresholds,
      rows,
      ...(neuralReport ? { neural: { summary: neuralReport.summary, rows: neuralRows } } : {}),
    };
    fs.writeFileSync(path.join(CACHE_DIR, 'report.json'), JSON.stringify(report, null, 2));
    console.log(`\nFull report: ${path.join(CACHE_DIR, 'report.json')}`);
  } finally {
    if (neuralWorker) await neuralWorker.stop();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[vad-eval] ${error && error.message ? error.message : error}`);
    process.exitCode = 1;
  });
}

module.exports = {
  mulberry32,
  decodeWav,
  silencePcm,
  noisePcm,
  scaleToRms,
  mixPcm,
  insertSilenceGap,
  buildFixtures,
  fixtureHash,
  staleFixtureIds,
  buildRow,
  evaluatePcm,
  evaluatePcmNeural,
  neuralSegmentsToResult,
  neuralDetectorProblem,
  NEURAL_SAMPLE_RATE,
  NEURAL_OPTIONS,
  normalizeText,
  wer,
  summarize,
  coverageIssue,
  THRESHOLDS,
  mergeThresholds,
  loadThresholds,
  checkThresholds,
};
