// JSON settings plus main-process credential protection through Electron safeStorage.
const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');
const { getDefaultSettings, PROVIDERS, migrateModelId, modelSupportsVision } = require('./provider-config');
const { isAccentTheme, normalizeAccentTheme } = require('./appearance-themes');
const { normalizeAiRules } = require('./ai-rules');
const { resolveHistoryEnabled } = require('./history-default');
const { createCredentialVault } = require('./credential-vault');
const { sanitizeShortcutsPatch } = require('./shortcut-validator');
const { DEFAULT_SHORTCUT_DEFS } = require('./shortcut-defaults');
const { sanitizeNotifiedUpdateKeys, appendNotifiedUpdateKey } = require('./update-notifications');
const { getModel: getSpeechModel } = require('./speech-model-registry');

const FILE = path.join(app.getPath('userData'), 'volyx-lens-data.json');
const DEFAULTS = getDefaultSettings();
const vault = createCredentialVault(safeStorage);
const KEY_NAMES = Object.freeze(Object.keys(DEFAULTS.apiKeys));
const LEGACY_MODEL_DEFAULTS = Object.freeze({
  anthropic: Object.freeze({
    'claude-3-5-haiku-latest': 'claude-haiku-4-5',
    'claude-3-5-sonnet-latest': 'claude-sonnet-5',
  }),
  gemini: Object.freeze({
    'gemini-1.5-flash': 'gemini-3.5-flash',
    'gemini-1.5-pro': 'gemini-2.5-pro',
  }),
});
let data = null;
let persistedCredentialRecord = null;
let credentialRecordLocked = false;
// Electron's safeStorage cannot be used before the app is ready. Settings are
// read at module scope in the main process, so the first load happens too early
// and every decrypt would fail. Remember that the keys were skipped for this
// reason (not because the record is unreadable) and retry once ready fires.
let credentialsDeferred = false;

function appIsReady() {
  return typeof app.isReady === 'function' ? app.isReady() !== false : true;
}

function deepMerge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const key of Object.keys(over || {})) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) continue;
    if (over[key] && typeof over[key] === 'object' && !Array.isArray(over[key]) && base[key] && typeof base[key] === 'object') {
      out[key] = deepMerge(base[key], over[key]);
    } else {
      out[key] = over[key];
    }
  }
  return out;
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }

// Diarization is opt-in and bounded. A stored or patched value must never widen
// the in-memory recording past ten minutes, and an unknown preset falls back to
// the offline-accurate default instead of reaching the native worker.
const DIARIZATION_PRESETS = Object.freeze(['low_latency', 'high_latency', 'very_high_latency']);
function normalizeDiarization(value) {
  const fallback = DEFAULTS.transcription.diarization;
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const minutes = Math.floor(Number(source.maxMinutes));
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : fallback.enabled,
    preset: DIARIZATION_PRESETS.includes(source.preset) ? source.preset : fallback.preset,
    maxMinutes: Number.isFinite(minutes) ? Math.max(1, Math.min(10, minutes)) : fallback.maxMinutes,
  };
}

function migrateLegacyModelDefaults(settings) {
  let changed = false;
  for (const [provider, replacements] of Object.entries(LEGACY_MODEL_DEFAULTS)) {
    const models = settings.models && settings.models[provider];
    if (!models) continue;
    for (const tier of ['fast', 'smart']) {
      if (!Object.hasOwn(replacements, models[tier])) continue;
      models[tier] = replacements[models[tier]];
      changed = true;
    }
  }
  return changed;
}

function load() {
  if (data) return data;
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  const legacyKeys = raw.apiKeys && typeof raw.apiKeys === 'object' ? raw.apiKeys : {};
  // Read before the merge: the on-disk value is user-writable and may be any
  // shape, so it is validated separately instead of being deep-merged.
  const storedUpdateKeys = raw.notifiedUpdateKeys;
  persistedCredentialRecord = raw.credentials && typeof raw.credentials === 'object' ? raw.credentials : null;
  const sealedRecord = !!(persistedCredentialRecord && persistedCredentialRecord.mode === 'safeStorage');
  // Touching safeStorage before ready both fails and can block the main process
  // behind a Keychain authorization dialog, so the record is left untouched
  // until the runtime is ready and the retry below opens it.
  credentialsDeferred = sealedRecord && !appIsReady();
  const openedCredentials = credentialsDeferred
    ? { values: {}, failedNames: [], plaintext: false }
    : vault.openWithStatus(persistedCredentialRecord);
  credentialRecordLocked = sealedRecord
    && !credentialsDeferred
    && (!vault.isSecure() || openedCredentials.failedNames.length);
  const protectedKeys = openedCredentials.values;
  const settingsOnly = { ...raw };
  delete settingsOnly.credentials;
  delete settingsOnly.credentialStatus;
  delete settingsOnly.apiKeyUpdates;
  delete settingsOnly.apiKeys;
  delete settingsOnly.notifiedUpdateKeys;
  data = deepMerge(DEFAULTS, settingsOnly);
  // appearance is a small, closed enum. Normalise it after the merge so a
  // hand-edited or removed value cannot reach the renderer or the CSS attribute.
  data.appearance = { theme: normalizeAccentTheme(data.appearance && data.appearance.theme) };
  data.aiRules = normalizeAiRules(data.aiRules);
  if (!data.transcription || typeof data.transcription !== 'object' || Array.isArray(data.transcription)) {
    data.transcription = { ...DEFAULTS.transcription };
  }
  data.transcription.speechBackend = ['auto', 'cpu', 'gpu'].includes(data.transcription.speechBackend)
    ? data.transcription.speechBackend
    : DEFAULTS.transcription.speechBackend;
  data.transcription.streamPreset = data.transcription.streamPreset === 'fast' ? 'fast' : 'default';
  const storedLocalModelId = String(data.transcription.localModelId || '').trim().toLowerCase().slice(0, 100);
  const storedLocalModel = getSpeechModel(storedLocalModelId);
  data.transcription.localModelId = storedLocalModel && storedLocalModel.runtime === 'transcribe-cpp'
    ? storedLocalModel.id
    : '';
  data.transcription.customVocabulary = String(data.transcription.customVocabulary || '').slice(0, 4000);
  data.transcription.transcriptRules = String(data.transcription.transcriptRules || '').slice(0, 4000);
  data.transcription.postProcessTranscript = typeof data.transcription.postProcessTranscript === 'boolean'
    ? data.transcription.postProcessTranscript
    : DEFAULTS.transcription.postProcessTranscript;
  data.transcription.normalizeSpokenDigits = typeof data.transcription.normalizeSpokenDigits === 'boolean'
    ? data.transcription.normalizeSpokenDigits
    : DEFAULTS.transcription.normalizeSpokenDigits;
  data.transcription.diarization = normalizeDiarization(data.transcription.diarization);
  data.notifiedUpdateKeys = sanitizeNotifiedUpdateKeys(storedUpdateKeys);
  // A profile created before history defaulted to on keeps it off unless the
  // person already stored a choice, so upgrading never starts writing
  // transcripts to disk without an explicit decision.
  const storedHistoryValue = raw.transcription && typeof raw.transcription === 'object'
    ? raw.transcription.historyEnabled
    : undefined;
  data.transcription.historyEnabled = resolveHistoryEnabled({
    hadSettingsFile: fs.existsSync(FILE),
    storedValue: storedHistoryValue,
  });
  const migratedModelDefaults = migrateLegacyModelDefaults(data);
  if (data.fallbackProvider === data.provider || (data.fallbackProvider !== '' && !Object.hasOwn(DEFAULTS.models, data.fallbackProvider))) data.fallbackProvider = '';
  if (!data.audio.micEnabled && !data.audio.systemEnabled) data.audio.micEnabled = true;
  data.apiKeys = { ...DEFAULTS.apiKeys, ...protectedKeys };
  for (const name of KEY_NAMES) {
    if (legacyKeys[name]) data.apiKeys[name] = String(legacyKeys[name]);
  }
  // An older build wrote provider keys in the clear when secure storage was missing.
  // They are read into memory so the session keeps working, then the record is
  // rewritten without them, so the file stops carrying live keys (VR-22).
  //
  // The plaintext record is unsafe on its own, regardless of the backend in use
  // now. Gating this on `!vault.isSecure()` meant a profile that once ran without
  // a keyring never got cleaned up after one became available: the keys stayed in
  // cleartext until the user happened to change an unrelated setting. save() seals
  // whatever backend is live at this moment, so an unconditional scrub either
  // writes a safeStorage record or a memory-only one, and never throws when the
  // keyring is missing.
  const scrubPlaintextCredentials = openedCredentials.plaintext === true;
  if (scrubPlaintextCredentials) {
    console.log('[store] rewriting a legacy plaintext credential record without its values');
  }
  if (Object.values(legacyKeys).some(Boolean) || migratedModelDefaults || scrubPlaintextCredentials) save();
  return data;
}

function save() {
  if (!data) return;
  const serialized = clone(data);
  delete serialized.apiKeys;
  delete serialized.credentialStatus;
  // Never replace a readable safeStorage record with an empty memory-only one
  // just because the keyring became unavailable after startup. Keep the old
  // ciphertext, and let the session-only status explain why new keys are not
  // persisted.
  let nextCredentialRecord;
  if ((credentialRecordLocked || credentialsDeferred) && persistedCredentialRecord) {
    nextCredentialRecord = persistedCredentialRecord;
  } else if (vault.isSecure()) {
    nextCredentialRecord = vault.seal(data.apiKeys);
  } else if (persistedCredentialRecord && persistedCredentialRecord.mode === 'safeStorage') {
    nextCredentialRecord = persistedCredentialRecord;
  } else {
    nextCredentialRecord = vault.seal(data.apiKeys);
  }
  serialized.credentials = nextCredentialRecord;
  const nextCredentialLocked = credentialRecordLocked
    || (!credentialsDeferred && nextCredentialRecord.mode === 'safeStorage' && !vault.isSecure());
  const temporary = `${FILE}.tmp`;
  let fd = null;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fd = fs.openSync(temporary, 'w', 0o600);
    fs.writeFileSync(fd, JSON.stringify(serialized, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temporary, FILE);
    try { fs.chmodSync(FILE, 0o600); } catch {}
    persistedCredentialRecord = nextCredentialRecord;
    credentialRecordLocked = nextCredentialLocked;
  } catch (error) {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(temporary); } catch {}
    console.log('[store] settings save failed', error && error.code ? error.code : 'unknown');
    throw new Error('Settings could not be saved to disk. Check available storage and file permissions.');
  }
}

// Electron only exposes safeStorage after the ready event. The main process
// reads settings earlier than that, so the first attempt to open the sealed
// record always fails; retrying here turns that false "locked" state back into
// the readable keys as soon as the runtime is ready.
function unlockDeferredCredentials() {
  if (!credentialsDeferred) return false;
  load();
  if (!appIsReady() || !vault.isSecure()) return false;
  const opened = vault.openWithStatus(persistedCredentialRecord);
  credentialsDeferred = false;
  credentialRecordLocked = opened.failedNames.length > 0;
  for (const [name, value] of Object.entries(opened.values)) {
    if (value) data.apiKeys[name] = value;
  }
  return true;
}

function publicSettings() {
  unlockDeferredCredentials();
  const full = load();
  const result = clone(full);
  result.apiKeys = Object.fromEntries(KEY_NAMES.map((name) => [name, '']));
  // Main-process bookkeeping; the renderer never needs it and must not be able
  // to round-trip it back through a settings patch.
  delete result.notifiedUpdateKeys;
  const persistedNames = (persistedCredentialRecord && persistedCredentialRecord.values) || {};
  const securityStatus = vault.getSecurityStatus();
  result.credentialStatus = {
    present: Object.fromEntries(KEY_NAMES.map((name) => [name, !!full.apiKeys[name] || !!persistedNames[name]])),
    secure: vault.isSecure() && !credentialRecordLocked,
    // Whether the keys survive a restart. False means they are session-only.
    persisted: securityStatus.persisted === true && !credentialRecordLocked && !credentialsDeferred,
    backend: credentialRecordLocked
      ? 'locked-safeStorage'
      : (credentialsDeferred ? 'safeStorage' : vault.backend()),
    warning: credentialsDeferred ? '' : securityStatus.warning,
  };
  // Read-only capability metadata so the renderer can derive UI (e.g. which
  // providers are text-only) instead of hardcoding provider lists.
  result.providerCapabilities = Object.fromEntries(
    Object.entries(PROVIDERS).map(([id, definition]) => {
      const models = (result.models || {})[id] || {};
      const tierEndpoints = (result.endpointByTier || {})[id] || {};
      // Judge the model a request will actually use: saved ids migrate first, and
      // a custom endpoint keeps its own names untouched (same rule as resolveProvider).
      const resolvedModel = (tier) => {
        const raw = String(models[tier] || '').trim();
        return String(tierEndpoints[tier] || '').trim() ? raw : migrateModelId(id, raw, tier);
      };
      return [id, {
        label: definition.label,
        supportsVision: definition.supportsVision === true,
        visionModels: Array.isArray(definition.visionModels) ? [...definition.visionModels] : null,
        visionByTier: {
          fast: modelSupportsVision(definition, resolvedModel('fast')),
          smart: modelSupportsVision(definition, resolvedModel('smart')),
        },
        requiresKey: definition.requiresKey !== false,
      }];
    }),
  );
  return result;
}

function sanitizeSettingsPatch(patch = {}) {
  const safe = {};
  if (typeof patch.provider === 'string' && Object.hasOwn(DEFAULTS.models, patch.provider)) safe.provider = patch.provider;
  if (typeof patch.fallbackProvider === 'string' && (patch.fallbackProvider === '' || Object.hasOwn(DEFAULTS.models, patch.fallbackProvider))) safe.fallbackProvider = patch.fallbackProvider;
  if (typeof patch.smart === 'boolean') safe.smart = patch.smart;
  if (typeof patch.questionDetection === 'boolean') safe.questionDetection = patch.questionDetection;
  if (typeof patch.autoAnswer === 'boolean') safe.autoAnswer = patch.autoAnswer;
  if (Object.hasOwn(patch, 'autoAnswerConfidence')) {
    // 0 is a real value (never auto-answer on confidence), so `Number(value) || 0.5`
    // silently replaced it with the default and made the slider's floor unreachable
    // (VR-16).
    const confidence = Number(patch.autoAnswerConfidence);
    safe.autoAnswerConfidence = Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5;
  }
  if (Object.hasOwn(patch, 'autoAnswerCooldownSec')) safe.autoAnswerCooldownSec = Math.max(5, Math.min(600, Number(patch.autoAnswerCooldownSec) || 60));
  if (typeof patch.onboarded === 'boolean') safe.onboarded = patch.onboarded;
  if (patch.appearance && typeof patch.appearance === 'object' && !Array.isArray(patch.appearance)
    && isAccentTheme(patch.appearance.theme)) {
    safe.appearance = { theme: patch.appearance.theme };
  }
  if (patch.aiRules && typeof patch.aiRules === 'object' && !Array.isArray(patch.aiRules)) {
    const normalized = normalizeAiRules(patch.aiRules);
    const rules = {};
    if (typeof patch.aiRules.text === 'string') rules.text = normalized.text;
    if (typeof patch.aiRules.enabled === 'boolean') rules.enabled = patch.aiRules.enabled;
    if (Object.keys(rules).length) safe.aiRules = rules;
  }
  if (['both', 'screen', 'conversation'].includes(patch.assistContext)) safe.assistContext = patch.assistContext;
  if (patch.endpoints && typeof patch.endpoints === 'object') {
    const endpoints = {};
    if (Object.hasOwn(patch.endpoints, 'azure') && typeof patch.endpoints.azure === 'string') endpoints.azure = patch.endpoints.azure.slice(0, 2048);
    if (Object.hasOwn(patch.endpoints, 'azureRealtime') && typeof patch.endpoints.azureRealtime === 'string') endpoints.azureRealtime = patch.endpoints.azureRealtime.slice(0, 2048);
    if (Object.keys(endpoints).length) safe.endpoints = endpoints;
  }
  if (patch.endpointByTier && typeof patch.endpointByTier === 'object') {
    const endpointByTier = {};
    for (const provider of Object.keys(DEFAULTS.models)) {
      const supplied = patch.endpointByTier[provider];
      if (!supplied || typeof supplied !== 'object') continue;
      const tierPatch = {};
      if (Object.hasOwn(supplied, 'fast')) tierPatch.fast = String(supplied.fast || '').slice(0, 2048);
      if (Object.hasOwn(supplied, 'smart')) tierPatch.smart = String(supplied.smart || '').slice(0, 2048);
      if (Object.keys(tierPatch).length) endpointByTier[provider] = tierPatch;
    }
    if (Object.keys(endpointByTier).length) safe.endpointByTier = endpointByTier;
  }
  if (patch.notifications && typeof patch.notifications === 'object') {
    const notifications = {};
    if (Object.hasOwn(patch.notifications, 'updates') && typeof patch.notifications.updates === 'boolean') {
      notifications.updates = patch.notifications.updates;
    }
    if (Object.keys(notifications).length) safe.notifications = notifications;
  }
  if (patch.models && typeof patch.models === 'object') {
    const models = {};
    for (const provider of Object.keys(DEFAULTS.models)) {
      const supplied = patch.models[provider];
      if (!supplied || typeof supplied !== 'object') continue;
      const modelPatch = {};
      if (Object.hasOwn(supplied, 'fast')) modelPatch.fast = String(supplied.fast || '').slice(0, 200);
      if (Object.hasOwn(supplied, 'smart')) modelPatch.smart = String(supplied.smart || '').slice(0, 200);
      if (Object.keys(modelPatch).length) models[provider] = modelPatch;
    }
    if (Object.keys(models).length) safe.models = models;
  }
  if (patch.transcription && typeof patch.transcription === 'object') {
    const value = patch.transcription;
    const transcription = {};
    if (Object.hasOwn(value, 'mode') && ['realtime', 'batch'].includes(value.mode)) transcription.mode = value.mode;
    if (Object.hasOwn(value, 'realtimeProvider') && ['openai', 'azure', 'deepgram', 'azureSpeech'].includes(value.realtimeProvider)) transcription.realtimeProvider = value.realtimeProvider;
    if (Object.hasOwn(value, 'realtimeModel')) transcription.realtimeModel = String(value.realtimeModel || DEFAULTS.transcription.realtimeModel).slice(0, 200);
    if (Object.hasOwn(value, 'deepgramModel')) transcription.deepgramModel = String(value.deepgramModel || DEFAULTS.transcription.deepgramModel).slice(0, 200);
    if (Object.hasOwn(value, 'azureRealtimeDeployment')) transcription.azureRealtimeDeployment = String(value.azureRealtimeDeployment || '').slice(0, 200);
    if (Object.hasOwn(value, 'azureSpeechRegion')) transcription.azureSpeechRegion = String(value.azureSpeechRegion || '').slice(0, 200);
    if (Object.hasOwn(value, 'azureSpeechPhrases')) transcription.azureSpeechPhrases = String(value.azureSpeechPhrases || '').slice(0, 2000);
    if (Object.hasOwn(value, 'fallbackModel')) transcription.fallbackModel = String(value.fallbackModel || DEFAULTS.transcription.fallbackModel).slice(0, 200);
    if (Object.hasOwn(value, 'geminiFallbackModel')) transcription.geminiFallbackModel = String(value.geminiFallbackModel || DEFAULTS.transcription.geminiFallbackModel).slice(0, 200);
    if (Object.hasOwn(value, 'offlineEnabled') && typeof value.offlineEnabled === 'boolean') transcription.offlineEnabled = value.offlineEnabled;
    if (Object.hasOwn(value, 'offlineCloudFallback') && typeof value.offlineCloudFallback === 'boolean') transcription.offlineCloudFallback = value.offlineCloudFallback;
    if (Object.hasOwn(value, 'speechBackend') && ['auto', 'cpu', 'gpu'].includes(value.speechBackend)) transcription.speechBackend = value.speechBackend;
    if (Object.hasOwn(value, 'streamPreset') && ['fast', 'default'].includes(value.streamPreset)) transcription.streamPreset = value.streamPreset;
    if (Object.hasOwn(value, 'language')) transcription.language = String(value.language || '').slice(0, 20);
    if (Object.hasOwn(value, 'customVocabulary')) transcription.customVocabulary = String(value.customVocabulary || '').slice(0, 4000);
    if (Object.hasOwn(value, 'transcriptRules')) transcription.transcriptRules = String(value.transcriptRules || '').slice(0, 4000);
    if (Object.hasOwn(value, 'postProcessTranscript') && typeof value.postProcessTranscript === 'boolean') transcription.postProcessTranscript = value.postProcessTranscript;
    if (Object.hasOwn(value, 'normalizeSpokenDigits') && typeof value.normalizeSpokenDigits === 'boolean') transcription.normalizeSpokenDigits = value.normalizeSpokenDigits;
    if (Object.hasOwn(value, 'diarization') && value.diarization && typeof value.diarization === 'object' && !Array.isArray(value.diarization)) {
      transcription.diarization = normalizeDiarization(value.diarization);
    }
    if (Object.hasOwn(value, 'historyEnabled') && typeof value.historyEnabled === 'boolean') transcription.historyEnabled = value.historyEnabled;
    if (Object.hasOwn(value, 'meetingMemory') && typeof value.meetingMemory === 'boolean') transcription.meetingMemory = value.meetingMemory;
    if (Object.hasOwn(value, 'historyRetentionDays')) {
      const days = Math.floor(Number(value.historyRetentionDays));
      // 0 means keep everything; anything unusable falls back to that rather
      // than to a window that would quietly delete transcripts.
      transcription.historyRetentionDays = Number.isFinite(days) && days > 0 ? Math.min(days, 3650) : 0;
    }
    if (Object.hasOwn(value, 'meetingDetection') && typeof value.meetingDetection === 'boolean') transcription.meetingDetection = value.meetingDetection;
    if (Object.hasOwn(value, 'slideTracking') && typeof value.slideTracking === 'boolean') transcription.slideTracking = value.slideTracking;
    if (Object.hasOwn(value, 'delay') && ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(value.delay)) transcription.delay = value.delay;
    if (Object.hasOwn(value, 'whisperModel')) transcription.whisperModel = String(value.whisperModel || DEFAULTS.transcription.whisperModel).slice(0, 50);
    if (Object.hasOwn(value, 'localModelId')) {
      const localModelId = String(value.localModelId || '').trim().toLowerCase().slice(0, 100);
      const localModel = getSpeechModel(localModelId);
      if (!localModelId) transcription.localModelId = '';
      else if (localModel && localModel.runtime === 'transcribe-cpp') transcription.localModelId = localModel.id;
    }
    if (Object.keys(transcription).length) safe.transcription = transcription;
  }
  if (patch.audio && typeof patch.audio === 'object') {
    const value = patch.audio;
    const audio = {};
    if (Object.hasOwn(value, 'inputDeviceId')) audio.inputDeviceId = String(value.inputDeviceId || '').slice(0, 500);
    if (Object.hasOwn(value, 'micEnabled') && typeof value.micEnabled === 'boolean') audio.micEnabled = value.micEnabled;
    if (Object.hasOwn(value, 'systemEnabled') && typeof value.systemEnabled === 'boolean') audio.systemEnabled = value.systemEnabled;
    if (Object.hasOwn(value, 'browserMicProcessing') && typeof value.browserMicProcessing === 'boolean') audio.browserMicProcessing = value.browserMicProcessing;
    if (Object.hasOwn(value, 'sensitivity') && ['quiet', 'balanced', 'noisy'].includes(value.sensitivity)) audio.sensitivity = value.sensitivity;
    if (Object.hasOwn(value, 'speakerMode') && ['auto', 'speakers', 'headphones'].includes(value.speakerMode)) audio.speakerMode = value.speakerMode;
    if (Object.hasOwn(value, 'doubleTalkMode') && ['residual', 'envelope'].includes(value.doubleTalkMode)) audio.doubleTalkMode = value.doubleTalkMode;
    if (Object.hasOwn(value, 'echoDelayMs')) audio.echoDelayMs = Math.max(0, Math.min(2000, Number(value.echoDelayMs) || 0));
    if (Object.hasOwn(value, 'silenceMs')) audio.silenceMs = Math.max(300, Math.min(2000, Number(value.silenceMs) || 700));
    if (Object.hasOwn(value, 'preRollMs')) audio.preRollMs = Math.max(0, Math.min(1000, Number(value.preRollMs) || 250));
    if (Object.hasOwn(value, 'costWarningMinutes')) audio.costWarningMinutes = Math.max(5, Math.min(240, Number(value.costWarningMinutes) || 30));
    if (Object.hasOwn(value, 'maxSessionMinutes')) audio.maxSessionMinutes = Math.max(10, Math.min(480, Number(value.maxSessionMinutes) || 60));
    if (Object.keys(audio).length) safe.audio = audio;
  }
  if (patch.shortcuts && typeof patch.shortcuts === 'object') {
    // Validate against default shortcut definitions so only known,
    // non-conflicting accelerators are persisted. Invalid entries are dropped.
    const sanitized = sanitizeShortcutsPatch({ patch: patch.shortcuts, defaultDefinitions: DEFAULT_SHORTCUT_DEFS, platform: process.platform });
    safe.shortcuts = sanitized.valid || {};
  }
  return safe;
}

function setSettings(patch) {
  load();
  const previous = data;
  data = clone(data);
  try {
    const safe = sanitizeSettingsPatch(patch);
    data = deepMerge(data, safe);
    // An empty shortcut patch is an explicit "none", so it replaces the stored
    // set; merging `{}` left the old overrides alive after a reset and they came
    // back on the next launch (VR-09). A partial patch still merges, because the
    // rebind flow sends one override at a time.
    if (Object.hasOwn(safe, 'shortcuts')) {
      const incoming = safe.shortcuts || {};
      data.shortcuts = Object.keys(incoming).length === 0
        ? {}
        : { ...(data.shortcuts || {}), ...incoming };
    }
    if (data.fallbackProvider === data.provider) data.fallbackProvider = '';
    if (!data.audio.micEnabled && !data.audio.systemEnabled) data.audio.micEnabled = true;
    save();
  } catch (error) {
    data = previous;
    throw error;
  }
  return data;
}

function applyApiKeyUpdates(updates) {
  unlockDeferredCredentials();
  const accepted = Object.entries(updates || {}).filter(([name]) => KEY_NAMES.includes(name));
  if (credentialRecordLocked && accepted.length) {
    // The sealed record cannot be opened (most often after an app update changes
    // the signing identity). The person has just typed a key, so replace the
    // unreadable record instead of dead-ending the Done button. Keys that could
    // still be decrypted stay in memory and are sealed into the new record.
    credentialRecordLocked = false;
    persistedCredentialRecord = null;
  }
  for (const [name, value] of accepted) {
    data.apiKeys[name] = value == null ? '' : String(value).trim();
  }
}

function updateSettingsAndApiKeys(patch, updates) {
  load();
  const previous = data;
  // applyApiKeyUpdates() may clear a locked credential record so the newly typed
  // key can replace it. Restore that bookkeeping too when the write fails, or a
  // later unrelated save would overwrite a still-recoverable sealed record.
  const previousCredentialRecord = persistedCredentialRecord;
  const previousCredentialLocked = credentialRecordLocked;
  const previousCredentialsDeferred = credentialsDeferred;
  data = clone(data);
  try {
    applyApiKeyUpdates(updates);
    data = deepMerge(data, sanitizeSettingsPatch(patch));
    if (data.fallbackProvider === data.provider) data.fallbackProvider = '';
    if (!data.audio.micEnabled && !data.audio.systemEnabled) data.audio.micEnabled = true;
    save();
  } catch (error) {
    data = previous;
    persistedCredentialRecord = previousCredentialRecord;
    credentialRecordLocked = previousCredentialLocked;
    credentialsDeferred = previousCredentialsDeferred;
    throw error;
  }
  return publicSettings();
}

function updateApiKeys(updates) {
  return updateSettingsAndApiKeys({}, updates);
}

// Persists the key of a version that has actually been announced. Called only on
// announce, so the whole-settings write stays rare; the append sanitizes and
// bounds the list so a corrupted file cannot grow it without limit. It is
// idempotent: re-recording the newest key skips the disk write entirely.
function recordNotifiedUpdateKey(key) {
  const settings = load();
  const current = settings.notifiedUpdateKeys;
  const next = appendNotifiedUpdateKey(current, key);
  const unchanged = next.length === current.length && next.every((value, index) => value === current[index]);
  if (unchanged) return current;
  const previous = data;
  data = clone(data);
  data.notifiedUpdateKeys = next;
  try {
    save();
  } catch (error) {
    data = previous;
    throw error;
  }
  return data.notifiedUpdateKeys;
}

module.exports = {
  getSettings() { unlockDeferredCredentials(); return load(); },
  getPublicSettings: () => publicSettings(),
  unlockDeferredCredentials,
  setSettings,
  recordNotifiedUpdateKey,
  updateSettingsAndApiKeys,
  updateApiKeys,
  clearApiKey(name) { return updateApiKeys({ [name]: '' }); },
  credentialStorageStatus() { return publicSettings().credentialStatus; },
  sanitizeSettingsPatch,
};
