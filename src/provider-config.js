const { DEFAULT_ACCENT_THEME } = require('./appearance-themes');

const PROVIDERS = Object.freeze({
  openai: {
    label: 'OpenAI',
    models: { fast: 'gpt-4o-mini', smart: 'gpt-4o' },
    supportsVision: true,
  },
  anthropic: {
    label: 'Anthropic',
    models: { fast: 'claude-haiku-4-5', smart: 'claude-sonnet-5' },
    supportsVision: true,
  },
  gemini: {
    label: 'Gemini',
    models: { fast: 'gemini-3.5-flash', smart: 'gemini-2.5-pro' },
    supportsVision: true,
  },
  azure: {
    label: 'Azure Foundry',
    models: { fast: '', smart: '' },
    supportsVision: true,
    tokenLimitParameter: 'max_completion_tokens',
  },
  deepseek: {
    label: 'DeepSeek',
    // DeepSeek ships one multimodal model: Flash (V4.1) reads images. V4 Pro is
    // text-only, so the provider flag is narrowed per model — see visionModels.
    models: { fast: 'deepseek-flash', smart: 'deepseek-v4-pro' },
    supportsVision: true,
    visionModels: ['deepseek-flash'],
    baseURL: 'https://api.deepseek.com',
  },
  groq: {
    label: 'Groq',
    models: { fast: 'llama-3.1-8b-instant', smart: 'llama-3.3-70b-versatile' },
    supportsVision: false,
    baseURL: 'https://api.groq.com/openai/v1',
  },
  nvidia: {
    label: 'NVIDIA',
    models: { fast: 'nvidia/llama-3.1-nemotron-nano-vl-8b-v1', smart: 'meta/llama-3.2-11b-vision-instruct' },
    supportsVision: true,
    baseURL: 'https://integrate.api.nvidia.com/v1',
    // The NVIDIA hosted API accepts at most one image per prompt. Task Context
    // image selection must be capped to one screen so multi-screen requests
    // are not rejected after capture.
    maxImagesPerRequest: 1,
  },
  openrouter: {
    label: 'OpenRouter',
    models: { fast: 'meta-llama/llama-3.1-8b-instruct', smart: 'openai/gpt-4o' },
    supportsVision: true,
    // The fast default is text-only. Only ids known to accept images may be
    // sent screenshots; a trailing * matches a model family prefix.
    visionModels: [
      'openai/gpt-4o*', 'openai/gpt-4.1*', 'openai/gpt-5*', 'openai/o3', 'openai/o3-pro', 'openai/o4*',
      'anthropic/claude-3*', 'anthropic/claude-4*', 'anthropic/claude-sonnet-*', 'anthropic/claude-opus-*', 'anthropic/claude-haiku-*',
      'google/gemini-*', 'google/gemma-3-4b*', 'google/gemma-3-12b*', 'google/gemma-3-27b*',
      'meta-llama/llama-3.2-11b-vision*', 'meta-llama/llama-3.2-90b-vision*', 'meta-llama/llama-4*',
      'qwen/qwen2.5-vl*', 'qwen/qwen2.5vl*', 'qwen/qwen3-vl*', 'mistralai/pixtral*',
    ],
    baseURL: 'https://openrouter.ai/api/v1',
  },
  ollama: {
    label: 'Ollama',
    models: { fast: 'llama3.2', smart: 'llama3.3' },
    supportsVision: true,
    // Both shipped defaults (llama3.2 / llama3.3) are text-only; Ollama serves
    // vision models under separate ids.
    visionModels: [
      'llama3.2-vision*', 'llava*', 'bakllava*', 'minicpm-v*',
      // Gemma 3 is mixed: 4B/12B/27B accept images, 1B is text-only.
      'gemma3', 'gemma3:latest', 'gemma3:4b*', 'gemma3:12b*', 'gemma3:27b*',
      'qwen2.5-vl*', 'qwen2.5vl*', 'qwen3-vl*', 'granite3.2-vision*', 'moondream*',
    ],
    requiresKey: false,
    baseURL: 'http://localhost:11434/v1',
  },
  opencode: {
    label: 'Opencode',
    models: { fast: '', smart: '' },
    supportsVision: true,
    // Keyless local endpoint: resolveProvider allows HTTP loopback without a
    // key, but a pasted key is still sent (see llm.js clientOptions). Default
    // matches `opencode serve` (override per-tier in Settings when yours differs).
    requiresKey: false,
    baseURL: 'http://127.0.0.1:4096/v1',
  },
  opencodeGo: {
    label: 'Opencode Go',
    // Bare model ids: the gateway rejects the `opencode-go/` prefix the CLI
    // uses. Both defaults read screenshots; reasoning tokens count against
    // max_tokens, so llm.js keeps a larger output floor for this provider.
    models: { fast: 'deepseek-v4.1-flash', smart: 'gpt-6-luna' },
    supportsVision: true,
    // A text-only model does not reject an image — the gateway hangs — so the
    // flag is narrowed to the ids that advertise image input. Update this list
    // when the Go catalog adds a vision model; text-only ids stay text-only.
    visionModels: [
      'deepseek-v4.1-flash',
      'grok-4.7',
      'muse-spark-1.2-contributor',
      'muse-spark-1.3-contributor',
      'glm-5.3-flash',
      'gpt-5.6-luna',
      'gpt-6-luna',
      'claude-haiku-5-5',
      'kimi-k2.7-code',
      'kimi-k3',
      'mimo-v2.6-flash',
      'mimo-v2.6-pro',
      'minimax-m3',
      'minimax-m3.1-flash',
      'step-5-preview',
      'qwen3.8-max',
      'qwen3.8-flash',
      'qwen3.7-plus',
      'kimi-k3.1-pro',
      'gemini-4-argon',
    ],
    // Go-subscription keys use this base. Pay-as-you-go keys use
    // https://opencode.ai/inference/openai/v1, which is what the per-tier
    // endpoint overrides are for.
    baseURL: 'https://opencode.ai/inference/go/openai/v1',
  },
  custom: {
    label: 'Custom (OpenAI-compatible)',
    models: { fast: '', smart: '' },
    supportsVision: true,
    // Generic OpenAI-compatible server (LM Studio, vLLM, OpenRouter-compatible
    // gateways, self-hosted proxies...). No default baseURL: set per-tier
    // endpoint overrides in Settings. Key optional so plain HTTP loopback works.
    requiresKey: false,
  },
});

// Single source of truth for speech-to-text model defaults shared by the
// transcription pipeline (realtime-stt, deepgram-realtime, stt) and Settings.
const STT_MODELS = Object.freeze({
  realtime: 'gpt-realtime-whisper',
  deepgram: 'nova-3',
  openaiFallback: 'gpt-4o-mini-transcribe',
  geminiFallback: 'gemini-3.5-flash',
  groq: 'whisper-large-v3-turbo',
});

// Azure AI Speech is configured with a region (its Speech resource has no
// deployment name), so a dedicated key slot keeps it independent of the Azure
// Foundry / Azure Realtime credentials used by the OpenAI-compatible paths.
const REALTIME_PROVIDERS = Object.freeze(['openai', 'azure', 'deepgram', 'azureSpeech']);

// OpenAI-compatible providers where the fast and smart tiers may use different
// APIs. These get optional per-tier API key slots (provider.fast / provider.smart)
// and per-tier endpoint overrides in Settings. `opencode` and `custom` are here
// so any OpenAI-compatible server can be pointed at per tier.
const TIER_KEY_PROVIDERS = Object.freeze(['azure', 'deepseek', 'groq', 'nvidia', 'openrouter', 'opencode', 'opencodeGo', 'custom']);

function getDefaultSettings() {
  const apiKeys = {};
  const models = {};
  for (const [id, provider] of Object.entries(PROVIDERS)) {
    apiKeys[id] = '';
    models[id] = { ...provider.models };
    if (TIER_KEY_PROVIDERS.includes(id)) {
      apiKeys[`${id}.fast`] = '';
      apiKeys[`${id}.smart`] = '';
    }
  }

  return {
    appearance: { theme: DEFAULT_ACCENT_THEME },
    aiRules: { text: '', enabled: true },
    provider: 'openai',
    fallbackProvider: '',
    smart: false,
    questionDetection: true,
    autoAnswer: false,
    autoAnswerConfidence: 0.5,
    autoAnswerCooldownSec: 60,
    assistContext: 'both',
    notifications: { updates: true },
    // Announcement bookkeeping, not a user preference: main-process state kept
    // here so the existing atomic settings store persists it without a new file.
    // The renderer neither reads nor writes it (see sanitizeSettingsPatch).
    notifiedUpdateKeys: [],
    apiKeys: { ...apiKeys, deepgram: '', azureRealtime: '', azureSpeech: '' },
    models,
    endpoints: { azure: '', azureRealtime: '' },
    endpointByTier: {},
    audio: {
      inputDeviceId: '',
      micEnabled: true,
      systemEnabled: true,
      browserMicProcessing: true,
      sensitivity: 'balanced',
      silenceMs: 700,
      preRollMs: 250,
      costWarningMinutes: 30,
      maxSessionMinutes: 60,
    },
    transcription: {
      mode: 'realtime',
      realtimeProvider: 'openai',
      realtimeModel: STT_MODELS.realtime,
      deepgramModel: STT_MODELS.deepgram,
      azureRealtimeDeployment: '',
      azureSpeechRegion: '',
      azureSpeechPhrases: '',
      fallbackModel: STT_MODELS.openaiFallback,
      geminiFallbackModel: STT_MODELS.geminiFallback,
      offlineEnabled: false,
      offlineCloudFallback: false,
      speechBackend: 'auto',
      language: '',
      customVocabulary: '',
      transcriptRules: '',
      postProcessTranscript: true,
      normalizeSpokenDigits: true,
      // Opt-in post-session speaker attribution for the Them/system channel.
      // maxMinutes bounds the in-memory recording (1-10); nothing is persisted.
      diarization: { enabled: false, preset: 'very_high_latency', maxMinutes: 5 },
      delay: 'low',
      whisperModel: 'base.en',
      localModelId: '',
      historyEnabled: true,
      // Days to keep saved meetings. 0 keeps everything up to the store cap.
      historyRetentionDays: 0,
      // Explicit opt-in: include summaries from saved meetings in live requests.
      meetingMemory: false,
      meetingDetection: false,
      slideTracking: false,
    },
  };
}

function normalizeAzureEndpoint(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    throw new Error('Azure Foundry endpoint must be a valid URL.');
  }

  const host = url.hostname.toLowerCase();
  const officialHost = host.endsWith('.services.ai.azure.com') || host.endsWith('.openai.azure.com');
  let path = url.pathname.replace(/\/+$/, '');
  if (!path) path = '/openai/v1';
  const resourceRoute = path === '/openai/v1';
  const projectRoute = host.endsWith('.services.ai.azure.com')
    && /^\/api\/projects\/[^/]+\/openai\/v1$/.test(path);
  if (
    url.protocol !== 'https:' ||
    !officialHost ||
    (!resourceRoute && !projectRoute) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error('Azure Foundry endpoint must be an official resource or project-scoped HTTPS /openai/v1 endpoint.');
  }

  return `https://${host}${path}`;
}

function normalizeTranscriptionLanguage(value) {
  const language = String(value || '').trim().toLowerCase();
  return ['auto', 'automatic'].includes(language) ? '' : language;
}

// A Speech resource region is a short lowercase identifier (e.g. eastus,
// westeurope). It builds the wss://<region>.stt.speech.microsoft.com host, so
// it must be a bare region, not a URL.
function normalizeAzureSpeechRegion(value) {
  const region = String(value || '').trim().toLowerCase();
  if (!region) return '';
  if (/^[a-z0-9][a-z0-9-]{1,62}$/.test(region)) return region;
  throw new Error('Azure AI Speech region must be a bare region name (e.g. "eastus"), not a URL.');
}

// The phrase list is an optional comma- or newline-separated string of words
// Azure AI Speech should prioritize recognizing (product names, names, jargon).
function normalizePhraseList(value) {
  return String(value || '')
    .split(/[\n,]+/)
    .map((phrase) => phrase.trim())
    .filter(Boolean)
    .slice(0, 50);
}

// Model ids a provider has retired. A settings file saved under an old default
// keeps that id on disk, so every request 404s until the user edits Settings.
// Migrate at read time, and only for ids we know are gone; anything else is
// left alone so custom deployments survive. Gemini 2.5 is deliberately absent
// because this app still ships it as the smart-tier default.
const RETIRED_MODELS = Object.freeze({
  openai: [
    [/^gpt-3\.5/i, { fast: 'gpt-4o-mini', smart: 'gpt-4o' }],
    [/^gpt-4-(0314|0613|32k|turbo)/i, { fast: 'gpt-4o-mini', smart: 'gpt-4o' }],
  ],
  anthropic: [
    [/^claude-(2(?:\.\d+)?|3-)/i, { fast: 'claude-haiku-4-5', smart: 'claude-sonnet-5' }],
  ],
  gemini: [
    [/^gemini-(1\.0|1\.5|2\.0)(?:-|$)/i, { fast: 'gemini-3.5-flash', smart: 'gemini-3.5-flash' }],
  ],
  deepseek: [
    [/^deepseek-(chat|reasoner)$/i, { fast: 'deepseek-flash', smart: 'deepseek-v4-pro' }],
    // V4 Flash was renamed to deepseek-flash, and the experimental vision id
    // resolves to the same model now.
    [/^deepseek-v4-flash(?:-vision-exp)?$/i, { fast: 'deepseek-flash', smart: 'deepseek-flash' }],
  ],
});

// A provider catalogue can mix capabilities across tiers: DeepSeek's Flash reads
// images while V4 Pro is text-only. `visionModels` narrows the provider-wide
// flag to the ids that actually accept pixels; without it every model inherits
// the flag.
function modelSupportsVision(definition, model) {
  if (!definition || definition.supportsVision !== true) return false;
  const allowed = definition.visionModels;
  if (!Array.isArray(allowed) || allowed.length === 0) return true;
  const name = String(model || '').trim().toLowerCase();
  return allowed.some((entry) => {
    const pattern = String(entry).toLowerCase();
    if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1));
    return pattern === name;
  });
}

function migrateModelId(provider, model, tier) {
  const rules = RETIRED_MODELS[provider];
  if (!rules || !model) return model;
  for (const [pattern, replacement] of rules) {
    if (pattern.test(model)) return replacement[tier] || replacement.fast || model;
  }
  return model;
}

// A provider may expose different base URLs per tier (e.g. a fast model on one
// API and a smart model on another). Settings can override either tier with a
// custom endpoint; otherwise the tier-specific default or the shared baseURL
// is used. Azure endpoints always pass through official-endpoint validation.
function resolveProvider(settings) {
  const provider = settings.provider;
  const definition = PROVIDERS[provider];
  if (!definition) {
    return {
      provider,
      ready: false,
      configurationError: `Unknown provider: ${provider}`,
      supportsVision: false,
    };
  }

  const tier = settings.smart ? 'smart' : 'fast';
  const apiKey = ((settings.apiKeys || {})[`${provider}.${tier}`] || (settings.apiKeys || {})[provider] || '').trim();
  const requiresKey = definition.requiresKey !== false;
  const tierOverrides = (settings.endpointByTier || {})[provider] || {};
  const tierEndpoint = String(tierOverrides[tier] || '').trim();
  // Retirement rules describe the vendor's own catalogue. A user pointing this
  // provider at their own server keeps whatever model name that server serves.
  const configuredModel = ((settings.models || {})[provider] || {})[tier] || '';
  const model = tierEndpoint ? configuredModel : migrateModelId(provider, configuredModel, tier);
  let baseURL = null;
  let configurationError = null;

  if (provider === 'azure') {
    try {
      baseURL = normalizeAzureEndpoint(tierEndpoint || ((settings.endpoints || {}).azure || ''));
    } catch (error) {
      configurationError = error.message;
    }
  } else if (tierEndpoint) {
    let url = null;
    try { url = new URL(tierEndpoint); } catch { url = null; }
    const host = url ? url.hostname.replace(/^\[|\]$/g, '').toLowerCase() : '';
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    const secure = Boolean(url) && url.protocol === 'https:';
    // Keyed providers must never send their API key over plaintext HTTP.
    // Keyless local endpoints (Ollama) may use HTTP only on loopback.
    const insecureLoopback = Boolean(url) && !requiresKey && url.protocol === 'http:' && loopback;
    if (!url || (!secure && !insecureLoopback)) {
      configurationError = requiresKey
        ? `${definition.label} ${tier} endpoint must be a valid HTTPS URL.`
        : `${definition.label} ${tier} endpoint must be a valid HTTPS URL or an HTTP URL on localhost.`;
    } else if (url.hash || tierEndpoint.includes('#') || url.username || url.password) {
      // The SDK appends the request path after the base URL, so a fragment
      // silently drops /chat/completions and requests the wrong path. Embedded
      // credentials also travel in the URL; reject both instead of accepting a
      // configuration that cannot work.
      configurationError = `${definition.label} ${tier} endpoint must not include a URL fragment, username, or password.`;
    } else {
      baseURL = tierEndpoint.replace(/\/+$/, '');
    }
  } else {
    baseURL = (definition.baseURLByTier && definition.baseURLByTier[tier]) || definition.baseURL || null;
  }

  if (requiresKey && !apiKey) configurationError = `${definition.label} API key is required.`;
  else if (!model) configurationError = `${definition.label} ${tier} model or deployment name is required.`;
  else if (!configurationError && !baseURL && provider !== 'openai' && provider !== 'anthropic' && provider !== 'gemini' && provider !== 'azure') configurationError = `${definition.label} ${tier} endpoint URL is required.`;

  return {
    provider,
    label: definition.label,
    apiKey,
    model,
    tier,
    baseURL,
    supportsVision: modelSupportsVision(definition, model),
    maxImagesPerRequest: definition.maxImagesPerRequest || null,
    tokenLimitParameter: definition.tokenLimitParameter || 'max_tokens',
    configurationError,
    ready: !configurationError,
  };
}

function resolveRealtimeTranscription(settings) {
  const transcription = settings.transcription || {};
  const provider = transcription.realtimeProvider || 'openai';
  const isAzure = provider === 'azure';
  const isDeepgram = provider === 'deepgram';
  const isAzureSpeech = provider === 'azureSpeech';
  const label = isAzure ? 'Azure Foundry' : (isDeepgram ? 'Deepgram' : (isAzureSpeech ? 'Azure AI Speech' : 'OpenAI'));
  const keys = settings.apiKeys || {};
  const endpoints = settings.endpoints || {};
  const apiKey = String(isAzureSpeech
    ? (keys.azureSpeech || '')
    : (isAzure ? (keys.azureRealtime || keys.azure || '') : (keys[provider] || ''))).trim();
  const model = String(isAzure
    ? (transcription.azureRealtimeDeployment || '')
    : (isAzureSpeech ? ''
      : (isDeepgram ? (transcription.deepgramModel || STT_MODELS.deepgram) : (transcription.realtimeModel || STT_MODELS.realtime)))).trim();
  let endpoint = null;
  let region = null;
  let phrases = [];
  let configurationError = null;

  if (!REALTIME_PROVIDERS.includes(provider)) {
    configurationError = `Unsupported realtime transcription provider: ${provider}`;
  } else if (isAzureSpeech) {
    try {
      region = normalizeAzureSpeechRegion(transcription.azureSpeechRegion || '');
      phrases = normalizePhraseList(transcription.azureSpeechPhrases || '');
    } catch (error) { configurationError = error.message; }
  } else if (isAzure) {
    try { endpoint = normalizeAzureEndpoint((endpoints.azureRealtime || endpoints.azure || '')); }
    catch (error) { configurationError = error.message; }
  }

  if (!apiKey) configurationError = `${label} API key is required for realtime transcription.`;
  else if (isAzureSpeech && !region) configurationError = `${label} region is required for realtime transcription.`;
  else if (!isAzureSpeech && !model) configurationError = `${label} realtime deployment or model name is required.`;

  return {
    provider,
    label,
    apiKey,
    endpoint,
    region,
    phrases,
    model,
    ready: !configurationError,
    configurationError,
  };
}

module.exports = {
  PROVIDERS,
  STT_MODELS,
  REALTIME_PROVIDERS,
  TIER_KEY_PROVIDERS,
  getDefaultSettings,
  normalizeAzureEndpoint,
  normalizeTranscriptionLanguage,
  normalizeAzureSpeechRegion,
  normalizePhraseList,
  resolveProvider,
  resolveRealtimeTranscription,
  migrateModelId,
  modelSupportsVision,
};
