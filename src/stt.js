// Speech-to-text factory. Decoupled from the LLM provider because Anthropic has
// no audio API — we transcribe with whatever audio-capable key is available, and
// fall back across providers. Returns { text, provider } or { text:'', error }.
const { pcmToWav } = require('./wav');
const { AUDIO_SAMPLE_RATE } = require('./audio-config');
const { STT_MODELS } = require('./provider-config');
const { validateOfflineConfig, transcribeOffline } = require('./offline-stt');
const { WhisperSidecar } = require('./whisper-sidecar');
const { looksLikeHallucination } = require('./transcript-hygiene');
const { createSpeechService } = require('./speech-service');
const { getModel } = require('./speech-model-registry');
const { defaultSpeechWorker } = require('./speech-worker');

// Clamp an explicit language hint to what the local model declares. English-only
// Parakeet used to receive whatever the user configured (e.g. "es") and fail or
// decode wrongly. An empty hint (Auto-detect) is passed through untouched: it is
// not an unsupported code, and the multilingual models rely on it.
function clampLocalLanguage(requested, model) {
  const code = String(requested || '').trim();
  if (!code || code.toLowerCase() === 'auto') return code;
  const languages = Array.isArray(model && model.languages)
    ? model.languages.filter((language) => typeof language === 'string' && language)
    : [];
  if (!languages.length) return code;
  if (languages.some((language) => language.toLowerCase() === code.toLowerCase())) return code;
  return languages.find((language) => language.toLowerCase() === 'en') || languages[0];
}

let sidecar = null; // lazily initialized, fully-started WhisperSidecar instance
let sidecarModelId = null; // model the running singleton actually loaded
let starting = null; // in-flight startup promise shared by concurrent requests
let startingModelId = null; // model that the in-flight startup was requested for
let startingInstance = null; // instance whose start() is still in flight
let generation = 0; // bumped on reset to invalidate in-flight startups

// Cancellation is terminal for the fallback chain: an interrupted local attempt
// must never be retried against a cloud provider, which would upload audio the
// user already stopped. These codes are emitted only by an explicit cancel or
// reset (offline-stt cancelOfflineTranscriptions, speech-worker stop).
const STT_CANCELLATION_CODES = new Set([
  'offline_cancelled',
  'speech_worker_stopped',
  'whisper_session_stopped',
]);

function isSttCancellation(error) {
  return Boolean(error) && STT_CANCELLATION_CODES.has(error.code);
}

function cancelledLocalError(message = 'Local transcription was cancelled.') {
  const error = new Error(message);
  error.code = 'offline_cancelled';
  return error;
}

// Sidecar mode is strictly opt-in via VOLYX_LENS_WHISPER_SIDECAR env var
function shouldUseSidecar(env) {
  return !!env.VOLYX_LENS_WHISPER_SIDECAR;
}

// Use the local whisper.cpp sidecar when offlineEnabled is on and the
// VOLYX_LENS_WHISPER_SIDECAR opt-in is not active. This is the new first-class
// "Local (whisper.cpp)" provider.
function shouldUseLocalWhisper(transcription, env) {
  return !!(
    transcription.offlineEnabled &&
    !env.VOLYX_LENS_WHISPER_SIDECAR &&
    !!(transcription.localModelId || transcription.whisperModel)
  );
}

// Offline-first is a routing contract, not just a batch fallback filter. When it
// is enabled, realtime cloud sockets must never bypass offlineCloudFallback.
// Native-streaming models can still stream locally; every other offline route
// uses the bounded batch pipeline, which owns local/cloud fallback ordering.
function resolveTranscriptionMode(settings, {
  speechWorkerAvailable = false,
  hasAudioChannels = true,
  channelCount = 1,
  memoryLimitMb = Infinity,
} = {}) {
  const transcription = settings && settings.transcription || {};
  if (transcription.offlineEnabled !== true) return 'realtime';
  const models = settings && Array.isArray(settings.speechModels) ? settings.speechModels : [];
  const selectedId = transcription.localModelId || '';
  if (selectedId) {
    const selected = models.find((model) => model.id === selectedId);
    // A selected local model that is not installed cannot transcribe. Offline
    // first is a privacy contract: without an explicit cloud-fallback opt-in the
    // only honest answer is a distinct "offline unavailable" route, never a
    // silent upload through the realtime provider.
    if (!selected || selected.installed !== true) {
      return transcription.offlineCloudFallback === true ? 'realtime' : 'offline-unavailable';
    }
    const estimatedMemoryMb = Number(selected.hardware && selected.hardware.estimatedMemoryMb);
    const withinMemoryBudget = !Number.isFinite(estimatedMemoryMb)
      || estimatedMemoryMb * Math.max(1, channelCount) <= memoryLimitMb;
    if (selected.runtime === 'transcribe-cpp'
        && selected.streaming === true
        && speechWorkerAvailable
        && hasAudioChannels
        && withinMemoryBudget) {
      return 'local-stream';
    }
    return 'batch';
  }
  return transcription.whisperModel ? 'batch' : 'realtime';
}

// Start (or reuse) the sidecar singleton. The instance is only published to the
// singleton after start() succeeds, and concurrent requests share the same
// in-flight startup, so no caller can queue against an unstarted or failed
// instance. A published instance whose child has exited (running is false) is
// replaced here on the next request.
async function startSidecar(modelId, language, factory) {
  // A sidecar is model-specific. Reusing a running instance after the user
  // changes the model would silently transcribe with the old model.
  if (sidecar && (!sidecar.running || sidecarModelId !== modelId)) {
    if (typeof sidecar.stop === 'function') sidecar.stop().catch(() => {});
    sidecar = null;
    sidecarModelId = null;
  }
  if (!sidecar) {
    if (!starting || startingModelId !== modelId) {
      if (starting) resetSidecar(); // invalidate a startup for a different model
      const instance = factory(modelId, language);
      startingInstance = instance;
      const requestedModelId = modelId;
      const requestedGeneration = generation;
      let startup;
      startup = instance.start().then(() => {
        // If a reset happened while this startup was pending, do not publish the
        // now-stale worker; stop it so it does not overlap a replacement.
        if (requestedGeneration !== generation) {
          // resetSidecar() already stopped an in-flight instance; stop it here
          // only if it is still tracked as this startup's own instance.
          if (startingInstance === instance) {
            startingInstance = null;
            if (typeof instance.stop === 'function') instance.stop().catch(() => {});
          }
          throw cancelledLocalError('sidecar reset during startup');
        }
        sidecar = instance;
        sidecarModelId = requestedModelId;
        if (startingInstance === instance) startingInstance = null;
        if (starting === startup) {
          starting = null;
          startingModelId = null;
        }
        return instance;
      }).catch((error) => {
        if (startingInstance === instance) startingInstance = null;
        // Only the startup that currently owns the slot may clear it. A stale
        // reset must never wipe a newer startup and allow a third instance.
        if (starting === startup) {
          starting = null;
          startingModelId = null;
        }
        // A reset (New Session, quit, model replacement) aborts the startup
        // with a transport error; it is a cancellation, not a provider failure.
        throw requestedGeneration !== generation ? cancelledLocalError('sidecar reset during startup') : error;
      });
      starting = startup;
      startingModelId = modelId;
      // A reset can abandon this startup while no caller awaits it anymore;
      // keep that rejection from surfacing as an unhandled promise rejection.
      startup.catch(() => {});
    }
    await starting;
  }
  // A running singleton was constructed with the language at the time it was
  // created. Honor a language change on a subsequent call by updating the
  // instance instead of requiring a restart (stale-language fix).
  if (typeof sidecar.setLanguage === 'function') sidecar.setLanguage(language);
  return sidecar;
}

// Advanced path (VOLYX_LENS_WHISPER_SIDECAR): model comes from the env var.
async function transcribeViaSidecar(wav, env, vocab = '', language = '', sidecarFactory) {
  const modelId = env.VOLYX_LENS_WHISPER_MODEL || 'base.en';
  const factory = sidecarFactory || ((id, lang) => new WhisperSidecar({ modelId: id, language: lang }));
  const instance = await startSidecar(modelId, language, factory);
  const requestGeneration = generation;
  // Queue the WAV for in-memory transcription (no temp files on disk).
  // The language is pinned per job so a later settings change cannot
  // re-transcribe already-queued audio.
  let result;
  try {
    result = await instance.queueYou(wav, language);
  } catch (error) {
    // resetSidecar() stops the sidecar and rejects queued/in-flight requests
    // with sidecar_stopped or an aborted fetch. That is a cancellation: do not
    // let the chain fall through to another provider.
    if (requestGeneration !== generation) throw cancelledLocalError();
    throw error;
  }
  return (result.text || '').trim();
}

// Local (whisper.cpp) provider: model comes from the Settings UI.
async function transcribeViaLocalWhisper(wav, env, language, whisperModel, sidecarFactory) {
  const modelId = whisperModel || 'base.en';
  const factory = sidecarFactory || ((id, lang) => new WhisperSidecar({ modelId: id, language: lang }));
  const instance = await startSidecar(modelId, language, factory);
  const requestGeneration = generation;
  // Queue the WAV for in-memory transcription (no temp files on disk).
  // The language is pinned per job so a later settings change cannot
  // re-transcribe already-queued audio.
  let result;
  try {
    result = await instance.queueYou(wav, language);
  } catch (error) {
    // A reset stopped this sidecar while the utterance was queued; treat the
    // stopped/aborted request as terminal instead of trying the next provider.
    if (requestGeneration !== generation) throw cancelledLocalError();
    throw error;
  }
  return (result.text || '').trim();
}

// Reset the lazily initialized sidecar (config changes, shutdown, tests).
// Stops the underlying whisper.cpp child before discarding the singleton so a
// model-loaded process is not leaked into the next session.
function resetSidecar() {
  generation += 1; // invalidate any in-flight startup
  if (sidecar) {
    if (typeof sidecar.stop === 'function') sidecar.stop().catch(() => {});
    sidecar = null;
  }
  sidecarModelId = null;
  // Stop a startup that is still loading its model instead of waiting for it
  // to finish; a replacement must not compete with the old model load.
  if (startingInstance && typeof startingInstance.stop === 'function') {
    startingInstance.stop().catch(() => {});
  }
  startingInstance = null;
  starting = null;
  startingModelId = null;
}

async function transcribeOpenAI(apiKey, wav, model, prompt = '', baseURL) {
  const OpenAI = require('openai');
  const toFile = OpenAI.toFile || require('openai/uploads').toFile;
  const client = new OpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) });
  const file = await toFile(wav, 'audio.wav', { type: 'audio/wav' });
  const body = { file, model: model || 'whisper-1' };
  if (prompt) body.prompt = prompt;
  const res = await client.audio.transcriptions.create(body);
  return (res.text || '').trim();
}

async function transcribeGemini(apiKey, wav, model) {
  const { GoogleGenAI } = require('@google/genai');
  const ai = new GoogleGenAI({ apiKey });
  const res = await ai.models.generateContent({
    model: model || STT_MODELS.geminiFallback,
    contents: [{ role: 'user', parts: [
      { text: 'Transcribe this audio verbatim. Return only the spoken words with no commentary. If there is no clear speech, return an empty response.' },
      { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }
    ] }]
  });
  return ((res && res.text) || '').trim();
}

// Speech-to-text factory. Decoupled from the LLM provider because Anthropic has
// no audio API — we transcribe with whatever audio-capable key is available, and
// fall back across providers. Returns { text, provider } or { text:'', error }.
function createSTT(settings, {
  env = process.env,
  vocab = '',
  terms = [],
  offlineTranscribe = transcribeOffline,
  openAITranscribe = transcribeOpenAI,
  geminiTranscribe = transcribeGemini,
  sidecarFactory = (modelId, language) => new WhisperSidecar({ modelId, language }),
  speechWorker = defaultSpeechWorker,
} = {}) {
  const keys = settings.apiKeys || {};
  const chain = [];
  const transcription = settings.transcription || {};
  const fallbackModel = transcription.fallbackModel || settings.sttModel || STT_MODELS.openaiFallback;
  const geminiFallbackModel = transcription.geminiFallbackModel || STT_MODELS.geminiFallback;
  // Initial-prompt seed: explicit vocab wins, otherwise an optional setting.
  const prompt = vocab || transcription.vocabPrompt || '';
  const offline = validateOfflineConfig(env);
  const localModelId = transcription.localModelId || transcription.whisperModel || 'base.en';
  // Keep local model execution behind one replaceable service boundary.
  const localSpeech = createSpeechService({
    transcribe: ({ wav, modelId, language }) => {
      const model = getModel(modelId);
      if (model && model.runtime === 'transcribe-cpp') {
        // The GGUF runtime applies Parakeet vocabulary rescoring; whisper.cpp
        // and the cloud providers keep their own prompt-based seeding.
        return speechWorker.transcribe({
          wav,
          modelId,
          language: clampLocalLanguage(language, model),
          backend: transcription.speechBackend || 'auto',
          vocabulary: terms,
        });
      }
      return transcribeViaLocalWhisper(wav, env, language, modelId, sidecarFactory);
    },
    warm: (modelId) => speechWorker.warmModel(modelId),
    unload: (modelId) => speechWorker.unloadModel(modelId),
  });
  // Sidecar mode: strictly opt-in via VOLYX_LENS_WHISPER_SIDECAR env var
  const useSidecar = shouldUseSidecar(env);
  if (useSidecar) {
    chain.push({ p: 'sidecar', fn: (wav) => transcribeViaSidecar(wav, env, vocab, transcription.language || '', sidecarFactory) });
  }
  // Local whisper.cpp: first-class "Local (whisper.cpp)" provider, enabled when
  // offlineEnabled is on and the VOLYX_LENS_WHISPER_SIDECAR opt-in is not active.
  // The model is selected from the Settings UI (base.en, small, medium, large-v3,
  // quantized variants, etc.) and downloaded in-app if not already cached.
  const useLocalWhisper = shouldUseLocalWhisper(transcription, env);
  if (useLocalWhisper) {
    const model = getModel(localModelId);
    const provider = model && model.runtime === 'transcribe-cpp' ? 'local-gguf' : 'local-whisper';
    chain.push({ p: provider, fn: (wav) => localSpeech.transcribe({ wav, modelId: localModelId, language: transcription.language || '' }) });
  }
  if (transcription.offlineEnabled && offline.ready) {
    chain.push({ p: 'offline', fn: (wav) => offlineTranscribe(wav, { env, language: transcription.language || '', prompt }) });
  }
  const allowCloud = !transcription.offlineEnabled || transcription.offlineCloudFallback === true;
  if (allowCloud && keys.openai) chain.push({ p: 'openai', fn: (wav) => openAITranscribe(keys.openai, wav, fallbackModel, prompt) });
  if (allowCloud && keys.gemini) chain.push({ p: 'gemini', fn: (wav) => geminiTranscribe(keys.gemini, wav, geminiFallbackModel) });
  if (allowCloud && keys.groq) chain.push({ p: 'groq', fn: (wav) => openAITranscribe(keys.groq, wav, STT_MODELS.groq, prompt, 'https://api.groq.com/openai/v1') });

  // Determine offline error: show if offlineEnabled is on but no path is available.
  // Paths available: sidecar (opt-in via env), local-whisper (in-app model picker),
  // CLI (VOLYX_LENS_WHISPER_CLI + VOLYX_LENS_WHISPER_MODEL env vars).
  const hasAnyOfflinePath =
    useSidecar || useLocalWhisper || (transcription.offlineEnabled && offline.ready);
  const offlineError = transcription.offlineEnabled && !hasAnyOfflinePath ? offline.error : '';

  return {
    available: chain.length > 0,
    providers: chain.map((c) => c.p),
    offlineError,
    localModels: localSpeech.listModels(),
    localModelStatus(modelId) { return localSpeech.getModelStatus(modelId); },
    prepareLocalModel(modelId, onProgress, options) { return localSpeech.prepareModel(modelId, onProgress, options); },
    removeLocalModel(modelId) { return localSpeech.removeModel(modelId); },
    warmLocalModel(modelId) { return localSpeech.warmModel(modelId); },
    unloadLocalModel(modelId) { return localSpeech.unloadModel(modelId); },
    async transcribe(pcm) {
      if (!chain.length || !pcm || pcm.length < 3200) return { text: '' };
      const wav = pcmToWav(pcm, AUDIO_SAMPLE_RATE, 1);
      let lastErr = null;
      for (const c of chain) {
        try {
          const result = await c.fn(wav);
          const text = result && typeof result === 'object' ? result.text : result;
          // Drop whisper silence artifacts before they reach the transcript;
          // a phantom "Thank you for watching." row is worse than no row.
          if (looksLikeHallucination(text)) return { text: '', provider: c.p };
          return { text, provider: c.p, ...(result && result.modelId ? { modelId: result.modelId } : {}) };
        } catch (e) {
          lastErr = { status: e && e.status, code: e && e.code, message: (e && e.message) || String(e), provider: c.p };
          // A cancellation ends the chain here. Falling through would upload
          // the already-cancelled audio to the next (cloud) provider.
          if (isSttCancellation(e)) return { text: '', error: lastErr };
        }
      }
      return { text: '', error: lastErr };
    }
  };
}

module.exports = { createSTT, resetSidecar, resolveTranscriptionMode, clampLocalLanguage, isSttCancellation };
