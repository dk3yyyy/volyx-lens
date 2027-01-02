const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const storePath = require.resolve('../src/store');

function loadStore(userData, safeStorage = { isEncryptionAvailable: () => false }, isReady = () => true) {
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'electron') return { app: { getPath: () => userData, isReady }, safeStorage };
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[storePath];
  try { return require(storePath); }
  finally { Module._load = originalLoad; }
}

function temporaryUserData() { return fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-lens-store-test-')); }

function workingSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`sealed:${value}`, 'utf8'),
    decryptString: (buffer) => Buffer.from(buffer).toString('utf8').replace(/^sealed:/, ''),
  };
}

test('partial nested settings patches preserve omitted preferences', () => {
  const store = loadStore(temporaryUserData());
  store.setSettings({
    provider: 'openai',
    fallbackProvider: 'anthropic',
    endpoints: { azure: 'https://one.openai.azure.com/openai/v1', azureRealtime: 'https://two.openai.azure.com/openai/v1' },
    models: { openai: { fast: 'fast-one', smart: 'smart-one' } },
    transcription: { mode: 'realtime', realtimeProvider: 'azure', language: 'en', delay: 'medium' },
    audio: { inputDeviceId: 'mic-one', micEnabled: false, systemEnabled: true, sensitivity: 'noisy', silenceMs: 700, preRollMs: 300, costWarningMinutes: 45, maxSessionMinutes: 90, echoDelayMs: 500 },
  });

  const updated = store.setSettings({
    endpoints: { azure: 'https://updated.openai.azure.com/openai/v1' },
    models: { openai: { fast: 'fast-two' } },
    transcription: { language: 'fr' },
    audio: { silenceMs: 900 },
  });

  assert.equal(updated.endpoints.azureRealtime, 'https://two.openai.azure.com/openai/v1');
  assert.equal(updated.provider, 'openai');
  assert.equal(updated.fallbackProvider, 'anthropic');
  assert.deepEqual(updated.models.openai, { fast: 'fast-two', smart: 'smart-one' });
  assert.equal(updated.transcription.realtimeProvider, 'azure');
  assert.equal(updated.transcription.delay, 'medium');
  assert.equal(updated.transcription.language, 'fr');
  assert.equal(updated.audio.inputDeviceId, 'mic-one');
  assert.equal(updated.audio.micEnabled, false);
  assert.equal(updated.audio.systemEnabled, true);
  assert.equal(updated.audio.sensitivity, 'noisy');
  assert.equal(updated.audio.silenceMs, 900);
  assert.equal(updated.audio.maxSessionMinutes, 90);
  assert.equal(updated.audio.echoDelayMs, 500);

  assert.equal(store.setSettings({ audio: { echoDelayMs: 99999 } }).audio.echoDelayMs, 2000);
  assert.equal(store.setSettings({ audio: { echoDelayMs: -40 } }).audio.echoDelayMs, 0);
  assert.equal(store.setSettings({ audio: { speakerMode: 'speakers' } }).audio.speakerMode, 'speakers');
  assert.equal(store.setSettings({ audio: { speakerMode: 'headphones' } }).audio.speakerMode, 'headphones');
  assert.equal(store.setSettings({ audio: { speakerMode: 'nonsense' } }).audio.speakerMode, 'headphones', 'invalid values are dropped, not stored');
  assert.equal(store.setSettings({ audio: { doubleTalkMode: 'envelope' } }).audio.doubleTalkMode, 'envelope');
  assert.equal(store.setSettings({ audio: { doubleTalkMode: 'residual' } }).audio.doubleTalkMode, 'residual');
  assert.equal(store.setSettings({ audio: { doubleTalkMode: 'nonsense' } }).audio.doubleTalkMode, 'residual', 'invalid values are dropped, not stored');
});

test('local GGUF selection defaults to legacy Whisper and survives an atomic settings reload', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  assert.equal(store.getSettings().transcription.localModelId, '');

  const updated = store.setSettings({ transcription: { localModelId: 'qwen3-asr-0.6b' } });
  assert.equal(updated.transcription.localModelId, 'qwen3-asr-0.6b');

  const reloaded = loadStore(userData).getSettings();
  assert.equal(reloaded.transcription.localModelId, 'qwen3-asr-0.6b');
});

test('local GGUF selection rejects unknown and legacy-runtime ids without overwriting a valid choice', () => {
  const store = loadStore(temporaryUserData());
  store.setSettings({ transcription: { localModelId: 'parakeet-unified-en' } });

  store.setSettings({ transcription: { localModelId: 'not-a-real-model' } });
  assert.equal(store.getSettings().transcription.localModelId, 'parakeet-unified-en');

  store.setSettings({ transcription: { localModelId: 'base.en' } });
  assert.equal(store.getSettings().transcription.localModelId, 'parakeet-unified-en');

  store.setSettings({ transcription: { localModelId: '' } });
  assert.equal(store.getSettings().transcription.localModelId, '');
});

test('local speech backend preference persists and rejects unknown values', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  assert.equal(store.getSettings().transcription.speechBackend, 'auto');
  assert.equal(store.setSettings({ transcription: { speechBackend: 'cpu' } }).transcription.speechBackend, 'cpu');
  assert.equal(loadStore(userData).getSettings().transcription.speechBackend, 'cpu');
  store.setSettings({ transcription: { speechBackend: 'quantum' } });
  assert.equal(store.getSettings().transcription.speechBackend, 'cpu');
  assert.equal(store.setSettings({ transcription: { speechBackend: 'gpu' } }).transcription.speechBackend, 'gpu');
});

test('hand-edited local model and backend values are normalized on load', () => {
  const userData = temporaryUserData();
  fs.writeFileSync(path.join(userData, 'volyx-lens-data.json'), JSON.stringify({
    transcription: { localModelId: 'not-a-real-model', speechBackend: 'quantum' },
  }));
  const transcription = loadStore(userData).getSettings().transcription;
  assert.equal(transcription.localModelId, '');
  assert.equal(transcription.speechBackend, 'auto');
});

test('custom vocabulary and transcript processing settings persist with safe defaults', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  const defaults = store.getSettings().transcription;
  assert.equal(defaults.customVocabulary, '');
  assert.equal(defaults.transcriptRules, '');
  assert.equal(defaults.postProcessTranscript, true);
  assert.equal(defaults.normalizeSpokenDigits, true);
  store.setSettings({ transcription: {
    customVocabulary: 'Volyx Lens, Parakeet',
    transcriptRules: 'volyx lens => Volyx Lens',
    postProcessTranscript: false,
    normalizeSpokenDigits: false,
  } });
  const saved = loadStore(userData).getSettings().transcription;
  assert.equal(saved.customVocabulary, 'Volyx Lens, Parakeet');
  assert.equal(saved.transcriptRules, 'volyx lens => Volyx Lens');
  assert.equal(saved.postProcessTranscript, false);
  assert.equal(saved.normalizeSpokenDigits, false);
});

test('hand-edited transcript processing settings are normalized on load', () => {
  const userData = temporaryUserData();
  fs.writeFileSync(path.join(userData, 'volyx-lens-data.json'), JSON.stringify({
    transcription: {
      customVocabulary: 123,
      transcriptRules: 'x'.repeat(5000),
      postProcessTranscript: 'no',
      normalizeSpokenDigits: null,
    },
  }));
  const transcription = loadStore(userData).getSettings().transcription;
  assert.equal(transcription.customVocabulary, '123');
  assert.equal(transcription.transcriptRules.length, 4000);
  assert.equal(transcription.postProcessTranscript, true);
  assert.equal(transcription.normalizeSpokenDigits, true);
});

test('Deepgram realtime provider, model, and credential survive the atomic Settings save', () => {
  const userData = temporaryUserData();
  // Keys only persist when secure storage works; without it they are session-only
  // (VR-22), so this test supplies a working backend.
  const store = loadStore(userData, workingSafeStorage());
  const updated = store.updateSettingsAndApiKeys({
    transcription: { realtimeProvider: 'deepgram', deepgramModel: 'nova-3' },
  }, { deepgram: 'saved-deepgram-key' });
  assert.equal(updated.transcription.realtimeProvider, 'deepgram');
  assert.equal(updated.transcription.deepgramModel, 'nova-3');
  assert.equal(updated.credentialStatus.present.deepgram, true);
  assert.equal(updated.apiKeys.deepgram, '');
  assert.doesNotMatch(JSON.stringify(updated), /saved-deepgram-key/);

  const reloaded = loadStore(userData, workingSafeStorage()).getSettings();
  assert.equal(reloaded.transcription.realtimeProvider, 'deepgram');
  assert.equal(reloaded.transcription.deepgramModel, 'nova-3');
  assert.equal(reloaded.apiKeys.deepgram, 'saved-deepgram-key');
});

test('per-tier API keys survive the atomic Settings save and reload', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData, workingSafeStorage());
  const updated = store.updateSettingsAndApiKeys({}, {
    nvidia: 'nvapi-shared-key',
    'nvidia.fast': 'nvapi-fast-key',
    'nvidia.smart': 'nvapi-smart-key',
  });
  assert.equal(updated.credentialStatus.present.nvidia, true);
  assert.equal(updated.credentialStatus.present['nvidia.fast'], true);
  assert.equal(updated.credentialStatus.present['nvidia.smart'], true);
  assert.doesNotMatch(JSON.stringify(updated), /nvapi-fast-key/);
  assert.doesNotMatch(JSON.stringify(updated), /nvapi-smart-key/);

  const reloaded = loadStore(userData, workingSafeStorage()).getSettings();
  assert.equal(reloaded.apiKeys['nvidia.fast'], 'nvapi-fast-key');
  assert.equal(reloaded.apiKeys['nvidia.smart'], 'nvapi-smart-key');

  const cleared = loadStore(userData, workingSafeStorage()).clearApiKey('nvidia.smart');
  assert.equal(cleared.credentialStatus.present['nvidia.smart'], false);
  assert.equal(loadStore(userData, workingSafeStorage()).getSettings().apiKeys['nvidia.smart'], '');
});

test('Opencode Go per-tier keys survive the atomic Settings save and reload', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData, workingSafeStorage());
  const updated = store.updateSettingsAndApiKeys({}, {
    'opencodeGo.fast': 'oc_sk_fast-test',
    'opencodeGo.smart': 'oc_sk_smart-test',
  });
  assert.equal(updated.credentialStatus.present['opencodeGo.fast'], true);
  assert.equal(updated.credentialStatus.present['opencodeGo.smart'], true);
  assert.doesNotMatch(JSON.stringify(updated), /oc_sk_(fast|smart)-test/);

  const reloaded = loadStore(userData, workingSafeStorage()).getSettings();
  assert.equal(reloaded.apiKeys['opencodeGo.fast'], 'oc_sk_fast-test');
  assert.equal(reloaded.apiKeys['opencodeGo.smart'], 'oc_sk_smart-test');
});

test('per-tier endpoint overrides survive the atomic Settings save and reload', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  const updated = store.updateSettingsAndApiKeys({
    endpointByTier: {
      nvidia: { fast: 'https://fast.api.example.com/v1', smart: 'https://smart.api.example.com/v1' },
      groq: { fast: 'https://fast.groq.example/v1' },
    },
  }, {});
  assert.deepEqual(updated.endpointByTier.nvidia, { fast: 'https://fast.api.example.com/v1', smart: 'https://smart.api.example.com/v1' });
  assert.equal(updated.endpointByTier.groq.fast, 'https://fast.groq.example/v1');
  assert.equal(updated.endpointByTier.openai, undefined);

  const reloaded = loadStore(userData).getSettings();
  assert.deepEqual(reloaded.endpointByTier.nvidia, { fast: 'https://fast.api.example.com/v1', smart: 'https://smart.api.example.com/v1' });
  assert.equal(reloaded.endpointByTier.groq.smart, undefined);
});

test('cleared per-tier endpoint overrides stay cleared after reload while other providers keep theirs', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  store.updateSettingsAndApiKeys({
    endpointByTier: {
      nvidia: { fast: 'https://fast.api.example.com/v1', smart: 'https://smart.api.example.com/v1' },
      groq: { fast: 'https://fast.groq.example/v1' },
    },
  }, {});

  // Renderer stashes cleared fields as empty-string tier values (never by
  // deleting the provider entry) because patches deep-merge and a missing key
  // would keep the old value. Empty strings must persist and read back as unset.
  const snapshot = JSON.parse(JSON.stringify(loadStore(userData).getSettings()));
  snapshot.endpointByTier.nvidia = { fast: '', smart: '' };
  loadStore(userData).updateSettingsAndApiKeys(snapshot, {});

  const reloaded = loadStore(userData).getSettings();
  assert.equal(reloaded.endpointByTier.nvidia.fast, '');
  assert.equal(reloaded.endpointByTier.nvidia.smart, '');
  assert.equal(reloaded.endpointByTier.groq.fast, 'https://fast.groq.example/v1');
});

test('auto-assist preferences survive the atomic Settings save and reload', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  const updated = store.updateSettingsAndApiKeys({
    autoAnswer: true,
    autoAnswerConfidence: 0.8,
    autoAnswerCooldownSec: 90,
  }, {});
  assert.equal(updated.autoAnswer, true);
  assert.equal(updated.autoAnswerConfidence, 0.8);
  assert.equal(updated.autoAnswerCooldownSec, 90);

  const reloaded = loadStore(userData).getSettings();
  assert.equal(reloaded.autoAnswer, true);
  assert.equal(reloaded.autoAnswerConfidence, 0.8);
  assert.equal(reloaded.autoAnswerCooldownSec, 90);
});

test('auto-assist thresholds are clamped to valid ranges', () => {
  const store = loadStore(temporaryUserData());
  const updated = store.setSettings({ autoAnswerConfidence: 2, autoAnswerCooldownSec: 1 });
  assert.equal(updated.autoAnswerConfidence, 1);
  assert.equal(updated.autoAnswerCooldownSec, 5);
});

test('slide tracking remains opt-in and survives settings save and reload', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  assert.equal(store.getSettings().transcription.slideTracking, false);

  store.setSettings({ transcription: { slideTracking: true } });

  assert.equal(loadStore(userData).getSettings().transcription.slideTracking, true);
  assert.equal(store.setSettings({ transcription: { slideTracking: 'yes' } }).transcription.slideTracking, true);
});

test('legacy bundled model defaults migrate without replacing custom model names', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  fs.writeFileSync(file, JSON.stringify({
    models: {
      anthropic: { fast: 'claude-3-5-haiku-latest', smart: 'my-private-claude-deployment' },
      gemini: { fast: 'gemini-1.5-flash', smart: 'gemini-1.5-pro' },
    },
  }));
  const settings = loadStore(userData).getSettings();
  assert.deepEqual(settings.models.anthropic, { fast: 'claude-haiku-4-5', smart: 'my-private-claude-deployment' });
  assert.deepEqual(settings.models.gemini, { fast: 'gemini-3.5-flash', smart: 'gemini-2.5-pro' });
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(persisted.models.anthropic.smart, 'my-private-claude-deployment');
  assert.equal(persisted.models.gemini.fast, 'gemini-3.5-flash');
});

test('response fallback cannot equal the default or use an unknown provider', () => {
  const store = loadStore(temporaryUserData());
  const same = store.setSettings({ provider: 'gemini', fallbackProvider: 'gemini' });
  assert.equal(same.provider, 'gemini');
  assert.equal(same.fallbackProvider, '');
  const unknown = store.setSettings({ fallbackProvider: 'unknown-provider' });
  assert.equal(unknown.fallbackProvider, '');
});

test('at least one audio channel remains enabled', () => {
  const store = loadStore(temporaryUserData());
  const updated = store.setSettings({ audio: { micEnabled: false, systemEnabled: false } });
  assert.equal(updated.audio.micEnabled, true);
  assert.equal(updated.audio.systemEnabled, false);

  const userData = temporaryUserData();
  fs.writeFileSync(path.join(userData, 'volyx-lens-data.json'), JSON.stringify({ audio: { micEnabled: false, systemEnabled: false } }));
  const loaded = loadStore(userData).getSettings();
  assert.equal(loaded.audio.micEnabled, true);
  assert.equal(loaded.audio.systemEnabled, false);
});

test('browser microphone processing mode persists as an explicit boolean', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  assert.equal(store.getSettings().audio.browserMicProcessing, true);
  store.setSettings({ audio: { browserMicProcessing: false } });
  assert.equal(loadStore(userData).getSettings().audio.browserMicProcessing, false);
});

test('settings and credential updates commit in one atomic write and roll back together on failure', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  const store = loadStore(userData);
  store.updateSettingsAndApiKeys({ smart: false }, { openai: 'old-key' });
  const before = fs.readFileSync(file, 'utf8');

  const originalRename = fs.renameSync;
  let renames = 0;
  fs.renameSync = (...args) => { renames += 1; return originalRename(...args); };
  try {
    store.updateSettingsAndApiKeys({ smart: true }, { openai: 'new-key' });
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(renames, 1);
  assert.equal(store.getSettings().smart, true);

  const committed = fs.readFileSync(file, 'utf8');
  const externallyHeldSettings = store.getSettings();
  const externallyHeldSnapshot = JSON.stringify(externallyHeldSettings);
  fs.renameSync = () => { throw new Error('simulated disk failure'); };
  try {
    assert.throws(() => store.updateSettingsAndApiKeys({ smart: false }, { openai: 'third-key' }), /could not be saved/i);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), committed);
  assert.equal(store.getSettings().smart, true);
  assert.equal(JSON.stringify(externallyHeldSettings), externallyHeldSnapshot);
  assert.notEqual(before, committed);
});

test('a failed credential replacement keeps the locked sealed record recoverable', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  const lockedRecord = { version: 1, mode: 'safeStorage', values: { openai: 'opaque-one' } };
  fs.writeFileSync(file, JSON.stringify({ smart: false, credentials: lockedRecord }));
  const brokenIdentity = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`sealed:${value}`, 'utf8'),
    decryptString: () => { throw new Error('wrong application identity'); },
  };
  const store = loadStore(userData, brokenIdentity);
  assert.equal(store.getPublicSettings().credentialStatus.backend, 'locked-safeStorage');

  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('simulated disk failure'); };
  try {
    assert.throws(() => store.updateSettingsAndApiKeys({ smart: true }, { openai: 'replacement-key' }), /could not be saved/i);
  } finally {
    fs.renameSync = originalRename;
  }

  const status = store.getPublicSettings().credentialStatus;
  assert.equal(status.backend, 'locked-safeStorage', 'the locked credential state is restored after the failed save');
  assert.equal(status.present.openai, true);

  // A later unrelated save must keep the recoverable sealed record instead of
  // sealing an empty/keyless in-memory key set over it.
  store.setSettings({ provider: 'openai' });
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(persisted.credentials, lockedRecord);
  assert.equal(persisted.provider, 'openai');
});

test('a new key replaces an unreadable locked record instead of dead-ending Done', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  const lockedRecord = { version: 1, mode: 'safeStorage', values: { openai: 'opaque-one', azure: 'opaque-two' } };
  fs.writeFileSync(file, JSON.stringify({ smart: false, credentials: lockedRecord }));
  const store = loadStore(userData);

  const status = store.getPublicSettings().credentialStatus;
  assert.equal(status.backend, 'locked-safeStorage');
  assert.equal(status.present.openai, true);
  store.updateApiKeys({ deepseek: 'replacement' });

  assert.equal(store.getSettings().apiKeys.deepseek, 'replacement');
  assert.equal(store.getPublicSettings().credentialStatus.backend, 'plaintext-fallback');
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.notDeepEqual(persisted.credentials, lockedRecord, 'the unreadable record is replaced');
});

test('a new key keeps the decryptable credentials and drops the unreadable ones', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  const lockedRecord = { version: 1, mode: 'safeStorage', values: {
    openai: Buffer.from('compatible').toString('base64'),
    azure: Buffer.from('old-app-ciphertext').toString('base64'),
  } };
  fs.writeFileSync(file, JSON.stringify({ credentials: lockedRecord }));
  const incompatibleStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => {
      if (value.toString() === 'compatible') return 'still-readable-key';
      throw new Error('wrong application identity');
    },
  };
  const store = loadStore(userData, incompatibleStorage);
  const status = store.getPublicSettings().credentialStatus;
  assert.equal(status.backend, 'locked-safeStorage');
  assert.equal(status.present.openai, true);
  assert.equal(status.present.azure, true);
  store.setSettings({ smart: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).credentials, lockedRecord);
  store.updateApiKeys({ deepseek: 'must-not-reseal' });
  const sealed = JSON.parse(fs.readFileSync(file, 'utf8')).credentials;
  assert.notDeepEqual(sealed, lockedRecord);
  assert.equal(Buffer.from(sealed.values.openai, 'base64').toString(), 'still-readable-key');
  assert.equal(Buffer.from(sealed.values.deepseek, 'base64').toString(), 'must-not-reseal');
  assert.equal(sealed.values.azure, undefined, 'the unreadable key is gone');
});

test('a keyring that disappears after load cannot erase the persisted credentials', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  const record = { version: 1, mode: 'safeStorage', values: { openai: Buffer.from('sealed:sk-live').toString('base64') } };
  fs.writeFileSync(file, JSON.stringify({ credentials: record }));
  const safeStorage = workingSafeStorage();
  safeStorage.isEncryptionAvailable = () => true;
  const store = loadStore(userData, safeStorage);
  assert.equal(store.getPublicSettings().credentialStatus.secure, true);
  safeStorage.isEncryptionAvailable = () => false;
  store.setSettings({ appearance: { theme: 'sage' } });
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(persisted.credentials, record, 'the readable ciphertext is preserved');
  assert.equal(persisted.appearance.theme, 'sage', 'the unrelated settings save still lands');
});

test('settings read before the app is ready keep the sealed keys instead of calling them locked', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  let ready = false;
  let decryptCalls = 0;
  const storage = {
    isEncryptionAvailable: () => ready,
    encryptString: (value) => Buffer.from(`sealed:${value}`, 'utf8'),
    decryptString: (buffer) => {
      decryptCalls += 1;
      if (!ready) throw new Error('safeStorage cannot be used before app is ready');
      return Buffer.from(buffer).toString('utf8').replace(/^sealed:/, '');
    },
  };
  const record = { version: 1, mode: 'safeStorage', values: {
    openai: Buffer.from('sealed:sk-live-key', 'utf8').toString('base64'),
  } };
  fs.writeFileSync(file, JSON.stringify({ credentials: record }));

  const store = loadStore(userData, storage, () => ready);
  const early = store.getPublicSettings().credentialStatus;
  assert.equal(early.backend, 'safeStorage', 'a pre-ready read is not a locked record');
  assert.equal(early.present.openai, true);
  assert.equal(early.secure, false, 'readable only after the retry');
  assert.equal(decryptCalls, 0, 'safeStorage is never touched before ready');

  ready = true;
  assert.equal(store.unlockDeferredCredentials(), true);
  assert.equal(decryptCalls, 1);
  const unlocked = store.getPublicSettings().credentialStatus;
  assert.equal(unlocked.backend, 'safeStorage');
  assert.equal(unlocked.secure, true);
  assert.equal(unlocked.persisted, true);
  assert.equal(store.getSettings().apiKeys.openai, 'sk-live-key');
});

test('a settings write before the app is ready does not clobber the sealed record', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  let ready = false;
  const storage = {
    isEncryptionAvailable: () => ready,
    encryptString: (value) => Buffer.from(`sealed:${value}`, 'utf8'),
    decryptString: (buffer) => {
      if (!ready) throw new Error('safeStorage cannot be used before app is ready');
      return Buffer.from(buffer).toString('utf8').replace(/^sealed:/, '');
    },
  };
  const record = { version: 1, mode: 'safeStorage', values: {
    deepgram: Buffer.from('sealed:dg-live-key', 'utf8').toString('base64'),
  } };
  fs.writeFileSync(file, JSON.stringify({ credentials: record }));

  const store = loadStore(userData, storage, () => ready);
  store.setSettings({ smart: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).credentials, record, 'the sealed record survives');

  ready = true;
  assert.equal(store.unlockDeferredCredentials(), true);
  assert.equal(store.getSettings().apiKeys.deepgram, 'dg-live-key');
  assert.equal(store.getPublicSettings().credentialStatus.secure, true);
});

test('a null transcription object cannot crash settings load', () => {  const userData = temporaryUserData();
  fs.writeFileSync(path.join(userData, 'volyx-lens-data.json'), JSON.stringify({ transcription: null }));
  const store = loadStore(userData);
  assert.equal(store.getSettings().transcription.mode, 'realtime');
});

test('resetting shortcuts replaces the stored overrides instead of merging an empty set', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  const withOverride = store.setSettings({ shortcuts: { assist: 'CommandOrControl+Shift+A' } });
  assert.equal(withOverride.shortcuts.assist, 'CommandOrControl+Shift+A', 'the override is stored');

  // The reset path sends { shortcuts: {} } and relies on the store to treat the
  // override set as a whole value. Merging {} left the old override alive and it
  // came back on the next launch (VR-09).
  const cleared = store.setSettings({ shortcuts: {} });
  assert.deepEqual(cleared.shortcuts, {}, 'an empty set replaces the stored overrides');
  const onDisk = JSON.parse(fs.readFileSync(path.join(userData, 'volyx-lens-data.json'), 'utf8'));
  assert.deepEqual(onDisk.shortcuts || {}, {}, 'the file no longer carries the override');

  // A fresh load of the same data agrees.
  const reloaded = loadStore(userData);
  assert.equal(reloaded.getSettings().shortcuts.assist, undefined);
});

test('a partial shortcut patch still merges normally', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  store.setSettings({ shortcuts: { assist: 'CommandOrControl+Shift+A', solve: 'CommandOrControl+Shift+S' } });
  const afterPartial = store.setSettings({ shortcuts: { assist: 'CommandOrControl+Shift+D' } });
  assert.equal(afterPartial.shortcuts.solve, 'CommandOrControl+Shift+S', 'the untouched override survives a partial patch');
  assert.equal(afterPartial.shortcuts.assist, 'CommandOrControl+Shift+D');
});

test('a confidence of zero is stored as zero, not as the default', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  const saved = store.setSettings({ autoAnswerConfidence: 0 });
  assert.equal(saved.autoAnswerConfidence, 0, 'zero means never auto-answer and must survive');
  const reloaded = loadStore(userData);
  assert.equal(reloaded.getSettings().autoAnswerConfidence, 0, 'and it survives a reload');
  // Nonsense still falls back to the default rather than pinning the slider.
  const fallback = store.setSettings({ autoAnswerConfidence: 'not a number' });
  assert.equal(fallback.autoAnswerConfidence, 0.5);
  // The slider's floor and ceiling still clamp.
  assert.equal(store.setSettings({ autoAnswerConfidence: -3 }).autoAnswerConfidence, 0);
  assert.equal(store.setSettings({ autoAnswerConfidence: 9 }).autoAnswerConfidence, 1);
});

test('the confidence control does not treat zero as "unset" either', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  // Both the display and the save path used `Number(x) || default`, which turned a
  // stored 0 back into 50% on screen and 0.5 on save.
  assert.match(renderer, /const confidencePercent = Number\(settings\.autoAnswerConfidence\);\s*\n\s*\$\('#auto-answer-confidence'\)\.value = String\(Number\.isFinite\(confidencePercent\)/);
  assert.match(renderer, /const savedPercent = Number\(\$\('#auto-answer-confidence'\)\.value\);\s*\n\s*settings\.autoAnswerConfidence = Number\.isFinite\(savedPercent\)/);
});

test('a swap of two real shortcuts persists both overrides', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  // assist defaults to Command+Return, task-context to Command+Shift+C; neither key
  // is reserved on macOS, so a user may legitimately swap them.
  const saved = store.setSettings({
    shortcuts: { assist: 'CommandOrControl+Shift+C', 'task-context': 'CommandOrControl+Return' },
  });
  assert.equal(saved.shortcuts.assist, 'CommandOrControl+Shift+C', 'the first half of the swap persists');
  assert.equal(saved.shortcuts['task-context'], 'CommandOrControl+Return', 'the second half persists too');
});

test('without secure storage a saved key never reaches the file', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData); // insecure backend, the default fixture
  const updated = store.updateApiKeys({ openai: 'fixture-key-not-a-real-secret' });
  assert.equal(updated.credentialStatus.present.openai, true, 'the session can still use it');
  assert.equal(updated.credentialStatus.persisted, false, 'and the UI is told it is session-only');

  const onDisk = fs.readFileSync(path.join(userData, 'volyx-lens-data.json'), 'utf8');
  assert.doesNotMatch(onDisk, /fixture-key-not-a-real-secret/, 'no key in the settings file');
  assert.doesNotMatch(onDisk, /plaintext-fallback/, 'and no plaintext mode recorded');
});

test('a legacy plaintext record is read for the session then rewritten without its keys', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    credentials: { version: 1, mode: 'plaintext-fallback', values: { openai: 'legacy-fixture-key' } },
  }, null, 2), { mode: 0o600 });

  const store = loadStore(userData);
  assert.equal(store.getSettings().apiKeys.openai, 'legacy-fixture-key', 'the session still has the key');
  const rewritten = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(rewritten, /legacy-fixture-key/, 'the file no longer carries it');
  assert.match(rewritten, /"mode": "memory-only"/);
  // Rewriting must not depend on a working keyring, and a later settings save
  // must stay successful while keeping the key out of the file.
  assert.doesNotThrow(() => store.setSettings({ smart: true }));
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /legacy-fixture-key/);
  assert.equal(store.getPublicSettings().credentialStatus.persisted, false, 'the key is session-only');
});

test('a plaintext record under a secure vault is sealed and still serves the session', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    credentials: { version: 1, mode: 'plaintext-fallback', values: { openai: 'legacy-secure-fixture-key' } },
  }, null, 2), { mode: 0o600 });

  // The keyring became available after the plaintext record was written. That
  // must not leave the old clear-text record on disk until some unrelated
  // setting changes.
  const store = loadStore(userData, workingSafeStorage());
  assert.equal(store.getSettings().apiKeys.openai, 'legacy-secure-fixture-key', 'the session still has the key');
  const rewritten = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(rewritten, /legacy-secure-fixture-key/, 'the plaintext value is gone immediately');
  assert.match(rewritten, /"mode": "safeStorage"/, 'the record is re-sealed with the working keyring');

  const reloaded = loadStore(userData, workingSafeStorage());
  assert.equal(reloaded.getSettings().apiKeys.openai, 'legacy-secure-fixture-key', 'the sealed record restores the key');
  assert.equal(reloaded.getPublicSettings().credentialStatus.secure, true);
});

test('a locked safeStorage record is never destroyed by the plaintext scrub', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');
  const lockedRecord = { version: 1, mode: 'safeStorage', values: { openai: 'opaque-ciphertext' } };
  fs.writeFileSync(file, JSON.stringify({ credentials: lockedRecord }));

  // No keyring: the record cannot be opened or re-sealed, so it must survive
  // both the load path and a later settings write byte for byte.
  const store = loadStore(userData);
  assert.equal(store.getPublicSettings().credentialStatus.backend, 'locked-safeStorage');
  assert.equal(store.getSettings().apiKeys.openai, '', 'nothing is invented for the session');
  store.setSettings({ smart: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).credentials, lockedRecord);
  store.updateApiKeys({ deepseek: 'must-not-reseal' });
  assert.equal(store.getSettings().apiKeys.deepseek, 'must-not-reseal');
  const replaced = JSON.parse(fs.readFileSync(file, 'utf8')).credentials;
  assert.equal(replaced.mode, 'memory-only');
  assert.deepEqual(replaced.values, {});
});

test('the update notification preference defaults on, persists, and rejects non-booleans', () => {
  const store = loadStore(temporaryUserData());
  assert.equal(store.getSettings().notifications.updates, true, 'on by default');
  assert.equal(store.getPublicSettings().notifications.updates, true, 'the renderer can read it');

  store.setSettings({ notifications: { updates: false } });
  assert.equal(store.getSettings().notifications.updates, false);
  assert.equal(store.getPublicSettings().notifications.updates, false);

  // A stray value must not silently turn the switch back on.
  store.setSettings({ notifications: { updates: 'no' } });
  assert.equal(store.getSettings().notifications.updates, false);
});

test('announced update keys persist across a relaunch so a version is announced once per install', () => {
  const userData = temporaryUserData();
  const store = loadStore(userData);
  assert.deepEqual(store.getSettings().notifiedUpdateKeys, [], 'a fresh install has announced nothing');
  assert.equal(Object.hasOwn(store.getPublicSettings(), 'notifiedUpdateKeys'), false, 'the renderer never sees main-process bookkeeping');

  store.recordNotifiedUpdateKey('available:0.8.0');
  store.recordNotifiedUpdateKey('ready:0.8.0');

  // A new process means a fresh module instance reading the same userData dir.
  const reloaded = loadStore(userData).getSettings().notifiedUpdateKeys;
  assert.deepEqual(reloaded, ['available:0.8.0', 'ready:0.8.0']);

  // Re-recording the newest key is idempotent: no duplicate and no reordering.
  assert.deepEqual(store.recordNotifiedUpdateKey('ready:0.8.0'), ['available:0.8.0', 'ready:0.8.0']);

  // The renderer must not be able to inject or clear the list through a patch.
  store.setSettings({ notifiedUpdateKeys: ['available:9.9.9'] });
  assert.deepEqual(store.getSettings().notifiedUpdateKeys, ['available:0.8.0', 'ready:0.8.0']);

  // An invalid key is ignored on the way in, not written in the hope a reader
  // will drop it later.
  assert.deepEqual(store.recordNotifiedUpdateKey('not-a-key'), ['available:0.8.0', 'ready:0.8.0']);

  // The cap holds across relaunches too: only the newest announcements survive.
  for (let index = 0; index < 12; index += 1) store.recordNotifiedUpdateKey(`available:0.1.${index}`);
  assert.deepEqual(
    loadStore(userData).getSettings().notifiedUpdateKeys,
    Array.from({ length: 10 }, (_, index) => `available:0.1.${index + 2}`),
  );
});

test('a persisted update-key list of the wrong shape or with unknown keys is ignored', () => {
  const userData = temporaryUserData();
  const file = path.join(userData, 'volyx-lens-data.json');

  fs.writeFileSync(file, JSON.stringify({ version: 1, notifiedUpdateKeys: 'available:0.8.0' }, null, 2), { mode: 0o600 });
  assert.deepEqual(loadStore(userData).getSettings().notifiedUpdateKeys, [], 'a non-array is not coerced');

  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    notifiedUpdateKeys: [null, 7, {}, 'nope:0.8.0', 'available:', 'ready:0.8.0'],
  }, null, 2), { mode: 0o600 });
  assert.deepEqual(loadStore(userData).getSettings().notifiedUpdateKeys, ['ready:0.8.0'], 'only valid keys survive');
});
