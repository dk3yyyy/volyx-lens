const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getDefaultSettings,
  normalizeAzureEndpoint,
  normalizeTranscriptionLanguage,
  resolveProvider,
  resolveRealtimeTranscription,
} = require('../src/provider-config');

test('automatic transcription language aliases are omitted', () => {
  assert.equal(normalizeTranscriptionLanguage('auto'), '');
  assert.equal(normalizeTranscriptionLanguage(' Automatic '), '');
  assert.equal(normalizeTranscriptionLanguage('EN'), 'en');
});

test('defaults include Azure Foundry and DeepSeek without changing the app name', () => {
  const settings = getDefaultSettings();

  assert.equal(settings.apiKeys.azure, '');
  assert.equal(settings.apiKeys.deepseek, '');
  assert.equal(settings.apiKeys.ollama, '');
  assert.equal(settings.autoAnswer, false);
  assert.equal(settings.autoAnswerConfidence, 0.5);
  assert.equal(settings.autoAnswerCooldownSec, 60);
  assert.equal(settings.apiKeys.groq, '');
  assert.equal(settings.apiKeys.openrouter, '');
  assert.deepEqual(settings.models.azure, { fast: '', smart: '' });
  assert.deepEqual(settings.models.anthropic, { fast: 'claude-haiku-4-5', smart: 'claude-sonnet-5' });
  assert.deepEqual(settings.models.gemini, { fast: 'gemini-3.5-flash', smart: 'gemini-2.5-pro' });
  assert.deepEqual(settings.models.deepseek, {
    fast: 'deepseek-flash',
    smart: 'deepseek-v4-pro',
  });
  assert.deepEqual(settings.models.groq, {
    fast: 'llama-3.1-8b-instant',
    smart: 'llama-3.3-70b-versatile',
  });
  assert.deepEqual(settings.models.openrouter, {
    fast: 'meta-llama/llama-3.1-8b-instruct',
    smart: 'openai/gpt-4o',
  });
  assert.equal(settings.endpoints.azure, '');
});

test('Azure Foundry endpoint normalization accepts only official HTTPS OpenAI v1 endpoints', () => {
  assert.equal(
    normalizeAzureEndpoint('https://demo.services.ai.azure.com'),
    'https://demo.services.ai.azure.com/openai/v1'
  );
  assert.equal(
    normalizeAzureEndpoint('https://demo.openai.azure.com/'),
    'https://demo.openai.azure.com/openai/v1'
  );
  assert.equal(
    normalizeAzureEndpoint('https://demo.services.ai.azure.com/openai/v1/'),
    'https://demo.services.ai.azure.com/openai/v1',
  );
  assert.equal(
    normalizeAzureEndpoint('https://demo.openai.azure.com/openai/v1'),
    'https://demo.openai.azure.com/openai/v1',
  );
  assert.equal(
    normalizeAzureEndpoint('https://demo.services.ai.azure.com/api/projects/my-project/openai/v1/'),
    'https://demo.services.ai.azure.com/api/projects/my-project/openai/v1',
  );

  for (const endpoint of [
    'http://demo.services.ai.azure.com/openai/v1',
    'https://demo.services.ai.azure.com/api/projects/volyx-lens',
    'https://demo.services.ai.azure.com/arbitrary/openai/v1',
    'https://evil.example/openai/v1',
    'https://demo.services.ai.azure.com/openai/v1?redirect=evil',
  ]) {
    assert.throws(() => normalizeAzureEndpoint(endpoint), /Azure Foundry endpoint/);
  }
});

test('Azure Foundry requires an API key, deployment name, and valid endpoint', () => {
  const settings = getDefaultSettings();
  settings.provider = 'azure';
  settings.apiKeys.azure = 'test-key';
  settings.models.azure.fast = 'gpt-4o-deployment';

  let resolved = resolveProvider(settings);
  assert.equal(resolved.ready, false);
  assert.match(resolved.configurationError, /endpoint/i);

  settings.endpoints.azure = 'https://demo.services.ai.azure.com/openai/v1';
  resolved = resolveProvider(settings);
  assert.equal(resolved.ready, true);
  assert.equal(resolved.model, 'gpt-4o-deployment');
  assert.equal(resolved.baseURL, settings.endpoints.azure);
  assert.equal(resolved.supportsVision, true);
});

test('DeepSeek exposes its multimodal Flash model on the official endpoint', () => {
  const settings = getDefaultSettings();
  settings.provider = 'deepseek';
  settings.apiKeys.deepseek = 'test-key';

  const resolved = resolveProvider(settings);
  assert.equal(resolved.ready, true);
  assert.equal(resolved.baseURL, 'https://api.deepseek.com');
  assert.equal(resolved.model, 'deepseek-flash');
  assert.equal(resolved.supportsVision, true);
});

test('DeepSeek vision follows the selected tier: Pro is text-only', () => {
  const settings = getDefaultSettings();
  settings.provider = 'deepseek';
  settings.apiKeys.deepseek = 'test-key';

  settings.smart = true;
  const smart = resolveProvider(settings);
  assert.equal(smart.model, 'deepseek-v4-pro');
  assert.equal(smart.supportsVision, false);

  settings.smart = false;
  const fast = resolveProvider(settings);
  assert.equal(fast.supportsVision, true);
});

test('retired DeepSeek ids migrate to the current catalogue', () => {
  const settings = getDefaultSettings();
  settings.provider = 'deepseek';
  settings.apiKeys.deepseek = 'test-key';
  settings.models.deepseek.fast = 'deepseek-v4-flash-vision-exp';

  const resolved = resolveProvider(settings);
  assert.equal(resolved.model, 'deepseek-flash');
  assert.equal(resolved.supportsVision, true);
});

test('a saved Flash id stays Flash even in the Smart slot', () => {
  const { migrateModelId } = require('../src/provider-config');
  assert.equal(migrateModelId('deepseek', 'deepseek-v4-flash', 'smart'), 'deepseek-flash');
  assert.equal(migrateModelId('deepseek', 'deepseek-v4-flash-vision-exp', 'smart'), 'deepseek-flash');
  // The retired text-only pair still escalates the Smart slot to Pro.
  assert.equal(migrateModelId('deepseek', 'deepseek-reasoner', 'smart'), 'deepseek-v4-pro');
});

test('provider definitions carry the per-model vision allow list', () => {
  const { PROVIDERS } = require('../src/provider-config');
  assert.equal(PROVIDERS.deepseek.supportsVision, true);
  assert.deepEqual(PROVIDERS.deepseek.visionModels, ['deepseek-flash']);
  assert.equal(PROVIDERS.groq.supportsVision, false);
  assert.equal(PROVIDERS.groq.visionModels, undefined);
});

test('Groq uses its OpenAI-compatible endpoint and is marked text-only', () => {
  const settings = getDefaultSettings();
  settings.provider = 'groq';
  settings.apiKeys.groq = 'test-key';

  const resolved = resolveProvider(settings);
  assert.equal(resolved.ready, true);
  assert.equal(resolved.baseURL, 'https://api.groq.com/openai/v1');
  assert.equal(resolved.model, 'llama-3.1-8b-instant');
  assert.equal(resolved.supportsVision, false);

  settings.smart = true;
  assert.equal(resolveProvider(settings).model, 'llama-3.3-70b-versatile');
});

test('OpenRouter uses its OpenAI-compatible endpoint and only vision models accept screenshots', () => {
  const settings = getDefaultSettings();
  settings.provider = 'openrouter';
  settings.apiKeys.openrouter = 'test-key';

  const resolved = resolveProvider(settings);
  assert.equal(resolved.ready, true);
  assert.equal(resolved.baseURL, 'https://openrouter.ai/api/v1');
  assert.equal(resolved.model, 'meta-llama/llama-3.1-8b-instruct');
  assert.equal(resolved.supportsVision, false, 'the default fast model is text-only');

  settings.smart = true;
  const smart = resolveProvider(settings);
  assert.equal(smart.model, 'openai/gpt-4o');
  assert.equal(smart.supportsVision, true);
});

test('Ollama resolves ready without any API key against its local endpoint', () => {
  const settings = getDefaultSettings();
  settings.provider = 'ollama';

  const resolved = resolveProvider(settings);
  assert.equal(resolved.ready, true);
  assert.equal(resolved.baseURL, 'http://localhost:11434/v1');
  assert.equal(resolved.model, 'llama3.2');
  assert.equal(resolved.supportsVision, false, 'llama3.2 is text-only');

  settings.smart = true;
  const smart = resolveProvider(settings);
  assert.equal(smart.model, 'llama3.3');
  assert.equal(smart.supportsVision, false, 'llama3.3 is text-only');

  settings.smart = false;
  settings.models.ollama.fast = 'llama3.2-vision:11b';
  assert.equal(resolveProvider(settings).supportsVision, true, 'Ollama vision ids are matched by family');
});

test('text-only variants inside a vision-capable family are not treated as vision models', () => {
  const settings = getDefaultSettings();
  settings.provider = 'openrouter';
  settings.apiKeys.openrouter = 'test-key';
  settings.models.openrouter = { fast: 'openai/o1-mini', smart: 'openai/o1-preview' };
  for (const smart of [false, true]) {
    settings.smart = smart;
    assert.equal(resolveProvider(settings).supportsVision, false, 'o1 variants are text-only');
  }
  settings.smart = false;
  settings.models.openrouter = { fast: 'openai/o3-mini', smart: 'openai/o3-mini' };
  assert.equal(resolveProvider(settings).supportsVision, false, 'o3-mini is text-only');
  settings.models.openrouter = { fast: 'openai/o3', smart: 'openai/o3-pro' };
  assert.equal(resolveProvider(settings).supportsVision, true, 'o3 and o3-pro accept images');
  settings.models.openrouter = { fast: 'google/gemma-3-1b-it', smart: 'google/gemma-3-27b-it' };
  settings.smart = false;
  assert.equal(resolveProvider(settings).supportsVision, false, 'Gemma 3 1B is text-only');
  settings.smart = true;
  assert.equal(resolveProvider(settings).supportsVision, true, 'Gemma 3 27B accepts images');

  settings.provider = 'ollama';
  settings.models.ollama = { fast: 'gemma3:1b', smart: 'gemma3:4b' };
  settings.smart = false;
  assert.equal(resolveProvider(settings).supportsVision, false, 'gemma3:1b is text-only');
  settings.smart = true;
  assert.equal(resolveProvider(settings).supportsVision, true, 'gemma3:4b accepts images');
  settings.models.ollama = { fast: 'gemma3:latest', smart: 'llama3.3' };
  settings.smart = false;
  assert.equal(resolveProvider(settings).supportsVision, true);
});

test('Ollama still requires a model name before it is ready', () => {
  const settings = getDefaultSettings();
  settings.provider = 'ollama';
  settings.models.ollama = { fast: '', smart: '' };

  const resolved = resolveProvider(settings);
  assert.equal(resolved.ready, false);
  assert.match(resolved.configurationError, /model or deployment name is required/);
});

test('Opencode Go resolves against the hosted Go endpoint with bare model ids', () => {
  const settings = getDefaultSettings();
  settings.provider = 'opencodeGo';
  settings.apiKeys.opencodeGo = 'oc_sk_test-key';

  let resolved = resolveProvider(settings);
  assert.equal(resolved.ready, true);
  assert.equal(resolved.baseURL, 'https://opencode.ai/inference/go/openai/v1');
  assert.equal(resolved.model, 'deepseek-v4.1-flash');
  assert.equal(resolved.supportsVision, true);

  settings.smart = true;
  resolved = resolveProvider(settings);
  assert.equal(resolved.model, 'gpt-6-luna');
  assert.equal(resolved.supportsVision, true);

  // A text-only model keeps the provider ready but loses image support; the
  // gateway hangs rather than rejecting an image, so this must be local.
  settings.smart = false;
  settings.models.opencodeGo.fast = 'deepseek-v4-pro';
  resolved = resolveProvider(settings);
  assert.equal(resolved.ready, true);
  assert.equal(resolved.supportsVision, false);
});

test('Opencode Go requires a key and only accepts HTTPS endpoint overrides', () => {
  const settings = getDefaultSettings();
  settings.provider = 'opencodeGo';

  let resolved = resolveProvider(settings);
  assert.equal(resolved.ready, false);
  assert.match(resolved.configurationError, /Opencode Go API key is required/);

  settings.apiKeys.opencodeGo = 'oc_sk_test-key';
  settings.endpointByTier.opencodeGo = { fast: 'http://localhost:4096/v1', smart: '' };
  resolved = resolveProvider(settings);
  assert.equal(resolved.ready, false);
  assert.match(resolved.configurationError, /must be a valid HTTPS URL/);
});

test('Groq and OpenRouter require an API key and model before they are ready', () => {
  const settings = getDefaultSettings();
  settings.provider = 'groq';
  let resolved = resolveProvider(settings);
  assert.equal(resolved.ready, false);
  assert.match(resolved.configurationError, /Groq API key is required/);

  settings.provider = 'openrouter';
  resolved = resolveProvider(settings);
  assert.equal(resolved.ready, false);
  assert.match(resolved.configurationError, /OpenRouter API key is required/);
});

test('per-tier endpoint overrides route fast and smart tiers to different APIs', () => {
  const settings = getDefaultSettings();
  settings.provider = 'nvidia';
  settings.apiKeys.nvidia = 'nvapi-test-key';
  settings.endpointByTier.nvidia = {
    fast: 'https://fast.api.example.com/v1/',
    smart: 'https://smart.api.example.com/v1',
  };

  const fast = resolveProvider(settings);
  assert.equal(fast.ready, true);
  assert.equal(fast.tier, 'fast');
  assert.equal(fast.baseURL, 'https://fast.api.example.com/v1');

  settings.smart = true;
  const smart = resolveProvider(settings);
  assert.equal(smart.ready, true);
  assert.equal(smart.tier, 'smart');
  assert.equal(smart.baseURL, 'https://smart.api.example.com/v1');
});

test('per-tier API keys override the shared provider key for each tier', () => {
  const settings = getDefaultSettings();
  settings.provider = 'nvidia';
  settings.apiKeys.nvidia = 'nvapi-shared-key';
  settings.apiKeys['nvidia.fast'] = 'nvapi-fast-key';
  settings.apiKeys['nvidia.smart'] = 'nvapi-smart-key';

  const fast = resolveProvider(settings);
  assert.equal(fast.apiKey, 'nvapi-fast-key');

  settings.smart = true;
  const smart = resolveProvider(settings);
  assert.equal(smart.apiKey, 'nvapi-smart-key');
});

test('per-tier API key falls back to the shared provider key when unset', () => {
  const settings = getDefaultSettings();
  settings.provider = 'nvidia';
  settings.apiKeys.nvidia = 'nvapi-shared-key';

  const fast = resolveProvider(settings);
  assert.equal(fast.apiKey, 'nvapi-shared-key');

  settings.smart = true;
  const smart = resolveProvider(settings);
  assert.equal(smart.apiKey, 'nvapi-shared-key');
});

test('NVIDIA caps images per prompt to 1 while other vision providers do not', () => {
  const settings = getDefaultSettings();
  settings.provider = 'nvidia';
  settings.apiKeys.nvidia = 'nvapi-test-key';
  assert.equal(resolveProvider(settings).maxImagesPerRequest, 1);

  settings.provider = 'openai';
  settings.apiKeys.nvidia = '';
  settings.apiKeys.openai = 'openai-test-key';
  assert.equal(resolveProvider(settings).maxImagesPerRequest, null);

  settings.provider = 'anthropic';
  settings.apiKeys.openai = '';
  settings.apiKeys.anthropic = 'ant-test-key';
  assert.equal(resolveProvider(settings).maxImagesPerRequest, null);
});

test('an invalid per-tier endpoint reports an actionable configuration error', () => {
  const settings = getDefaultSettings();
  settings.provider = 'groq';
  settings.apiKeys.groq = 'gsk-test';
  settings.endpointByTier.groq = { fast: 'not a url', smart: '' };

  const resolved = resolveProvider(settings);
  assert.equal(resolved.ready, false);
  assert.match(resolved.configurationError, /Groq fast endpoint must be a valid HTTPS URL/);
});

test('http per-tier endpoints are rejected for keyed providers and allowed only for keyless loopback', () => {
  const keyed = getDefaultSettings();
  keyed.provider = 'groq';
  keyed.apiKeys.groq = 'gsk-test';
  keyed.endpointByTier.groq = { fast: 'http://fast.groq.example/v1' };
  const resolvedKeyed = resolveProvider(keyed);
  assert.equal(resolvedKeyed.ready, false);
  assert.match(resolvedKeyed.configurationError, /Groq fast endpoint must be a valid HTTPS URL/);

  const loopback = getDefaultSettings();
  loopback.provider = 'ollama';
  loopback.endpointByTier.ollama = { fast: 'http://localhost:11434/v1' };
  const resolvedLoopback = resolveProvider(loopback);
  assert.equal(resolvedLoopback.ready, true);
  assert.equal(resolvedLoopback.baseURL, 'http://localhost:11434/v1');

  const remote = getDefaultSettings();
  remote.provider = 'ollama';
  remote.endpointByTier.ollama = { fast: 'http://192.168.1.50:11434/v1' };
  const resolvedRemote = resolveProvider(remote);
  assert.equal(resolvedRemote.ready, false);
});

test('OpenAI-compatible endpoints reject URL fragments and embedded credentials', () => {
  for (const endpoint of [
    'https://api.example.com/v1#frag',
    'https://api.example.com/v1#',
    'https://user:pass@api.example.com/v1',
    'https://user@api.example.com/v1',
    'https://:pass@api.example.com/v1',
    'http://user:pass@localhost:1234/v1',
  ]) {
    const settings = getDefaultSettings();
    settings.provider = 'custom';
    settings.models.custom.fast = 'local-model';
    settings.endpointByTier.custom = { fast: endpoint, smart: '' };
    const resolved = resolveProvider(settings);
    assert.equal(resolved.ready, false, endpoint);
    assert.match(resolved.configurationError, /must not include a URL fragment, username, or password/, endpoint);
  }

  // Keyed OpenAI-compatible tier overrides get the same validation.
  const keyed = getDefaultSettings();
  keyed.provider = 'groq';
  keyed.apiKeys.groq = 'gsk-test';
  keyed.endpointByTier.groq = { fast: 'https://gsk-test@fast.groq.example/v1', smart: '' };
  const resolvedKeyed = resolveProvider(keyed);
  assert.equal(resolvedKeyed.ready, false);
  assert.match(resolvedKeyed.configurationError, /Groq fast endpoint must not include/);
});

test('OpenAI-compatible endpoints keep accepting valid HTTPS URLs and query strings', () => {
  const settings = getDefaultSettings();
  settings.provider = 'custom';
  settings.models.custom.fast = 'local-model';
  settings.endpointByTier.custom = { fast: 'https://api.example.com/v1?tenant=abc', smart: '' };
  const resolved = resolveProvider(settings);
  assert.equal(resolved.ready, true);
  assert.equal(resolved.baseURL, 'https://api.example.com/v1?tenant=abc');

  settings.endpointByTier.custom.fast = 'http://127.0.0.1:1234/v1';
  const loopback = resolveProvider(settings);
  assert.equal(loopback.ready, true);
  assert.equal(loopback.baseURL, 'http://127.0.0.1:1234/v1');
});

test('Azure per-tier endpoints still pass official endpoint normalization', () => {
  const settings = getDefaultSettings();
  settings.provider = 'azure';
  settings.apiKeys.azure = 'test-key';
  settings.models.azure.fast = 'gpt-4o-deployment';
  settings.endpointByTier.azure = {
    fast: 'https://fast.openai.azure.com/openai/v1/',
    smart: 'https://smart.services.ai.azure.com/openai/v1/',
  };
  settings.models.azure.smart = 'gpt-4o-smart-deployment';

  const fast = resolveProvider(settings);
  assert.equal(fast.ready, true);
  assert.equal(fast.baseURL, 'https://fast.openai.azure.com/openai/v1');

  settings.smart = true;
  const smart = resolveProvider(settings);
  assert.equal(smart.ready, true);
  assert.equal(smart.baseURL, 'https://smart.services.ai.azure.com/openai/v1');
});

test('fallback to provider default baseURL when no per-tier endpoint is set', () => {
  const settings = getDefaultSettings();
  settings.provider = 'nvidia';
  settings.apiKeys.nvidia = 'nvapi-test-key';

  const fast = resolveProvider(settings);
  assert.equal(fast.baseURL, 'https://integrate.api.nvidia.com/v1');

  settings.smart = true;
  assert.equal(resolveProvider(settings).baseURL, 'https://integrate.api.nvidia.com/v1');
});

test('Azure realtime transcription resolves its own deployment and reuses Azure credentials', () => {
  const settings = getDefaultSettings();
  settings.transcription.realtimeProvider = 'azure';
  settings.transcription.azureRealtimeDeployment = 'volyx-lens-whisper';
  const sharedCredential = ['azure', 'credential'].join('-');
  settings.apiKeys.azure = sharedCredential;
  settings.endpoints.azure = 'https://demo.services.ai.azure.com/api/projects/volyx-lens/openai/v1';

  assert.deepEqual(resolveRealtimeTranscription(settings), {
    provider: 'azure',
    label: 'Azure Foundry',
    apiKey: sharedCredential,
    endpoint: 'https://demo.services.ai.azure.com/api/projects/volyx-lens/openai/v1',
    model: 'volyx-lens-whisper',
    region: null,
    phrases: [],
    ready: true,
    configurationError: null,
  });
});

test('Azure realtime can use a separate resource key and endpoint', () => {
  const settings = getDefaultSettings();
  settings.transcription.realtimeProvider = 'azure';
  settings.transcription.azureRealtimeDeployment = 'dedicated-whisper';
  settings.apiKeys.azure = 'shared-key';
  settings.endpoints.azure = 'https://shared.openai.azure.com/openai/v1';
  settings.apiKeys.azureRealtime = 'realtime-key';
  settings.endpoints.azureRealtime = 'https://realtime.openai.azure.com/openai/v1';

  const resolved = resolveRealtimeTranscription(settings);
  assert.equal(resolved.apiKey, 'realtime-key');
  assert.equal(resolved.endpoint, 'https://realtime.openai.azure.com/openai/v1');
  assert.equal(resolved.model, 'dedicated-whisper');
  assert.equal(resolved.region, null);
  assert.deepEqual(resolved.phrases, []);
});

test('Azure AI Speech resolves its own key and region with a normalized phrase list', () => {
  const settings = getDefaultSettings();
  settings.transcription.realtimeProvider = 'azureSpeech';
  settings.transcription.azureSpeechRegion = 'EastUS';
  settings.transcription.azureSpeechPhrases = 'Volyx Lens, contact-tracing';
  settings.apiKeys.azureSpeech = 'speech-secret';

  assert.deepEqual(resolveRealtimeTranscription(settings), {
    provider: 'azureSpeech',
    label: 'Azure AI Speech',
    apiKey: 'speech-secret',
    endpoint: null,
    region: 'eastus',
    phrases: ['Volyx Lens', 'contact-tracing'],
    model: '',
    ready: true,
    configurationError: null,
  });
});

test('Azure AI Speech requires its own key and a region before it is ready', () => {
  const settings = getDefaultSettings();
  settings.transcription.realtimeProvider = 'azureSpeech';
  settings.apiKeys.azureSpeech = 'speech-secret';

  let resolved = resolveRealtimeTranscription(settings);
  assert.equal(resolved.ready, false);
  assert.match(resolved.configurationError, /region is required/);

  settings.transcription.azureSpeechRegion = 'eastus';
  settings.apiKeys.azureSpeech = '';
  resolved = resolveRealtimeTranscription(settings);
  assert.equal(resolved.ready, false);
  assert.match(resolved.configurationError, /Azure AI Speech API key is required/);
});

test('Azure AI Speech region must be a bare region name, never a URL', () => {
  const settings = getDefaultSettings();
  settings.transcription.realtimeProvider = 'azureSpeech';
  settings.transcription.azureSpeechRegion = 'https://eastus.api.cognitive.microsoft.com';
  settings.apiKeys.azureSpeech = 'speech-secret';

  const resolved = resolveRealtimeTranscription(settings);
  assert.equal(resolved.ready, false);
  assert.match(resolved.configurationError, /region/);
});

test('retired model ids migrate at read time instead of 404ing forever', () => {
  const { migrateModelId } = require('../src/provider-config');
  const settings = getDefaultSettings();
  settings.provider = 'anthropic';
  settings.apiKeys.anthropic = 'test-key';
  settings.models.anthropic.fast = 'claude-3-5-haiku-latest';
  settings.smart = false;

  assert.equal(migrateModelId('anthropic', 'claude-3-5-haiku-latest', 'fast'), 'claude-haiku-4-5');
  assert.equal(migrateModelId('deepseek', 'deepseek-chat', 'fast'), 'deepseek-flash');
  assert.equal(migrateModelId('deepseek', 'deepseek-reasoner', 'smart'), 'deepseek-v4-pro');
  assert.equal(migrateModelId('gemini', 'gemini-1.5-pro', 'smart'), 'gemini-3.5-flash');

  const resolved = resolveProvider(settings);
  assert.equal(resolved.model, 'claude-haiku-4-5', 'resolveProvider applies the migration');
});

test('live and custom model ids are never rewritten', () => {
  const { migrateModelId } = require('../src/provider-config');
  for (const [provider, model] of [
    ['gemini', 'gemini-2.5-pro'],
    ['gemini', 'gemini-3.5-flash'],
    ['anthropic', 'claude-sonnet-5'],
    ['openai', 'gpt-4o'],
    ['azure', 'my-deployment'],
    ['openrouter', 'anthropic/claude-sonnet-4.5'],
    ['ollama', 'llama3.2:3b'],
  ]) {
    assert.equal(migrateModelId(provider, model, 'fast'), model, `${provider} ${model} should be left alone`);
  }
});

test('a custom endpoint keeps its own model names', () => {
  const settings = getDefaultSettings();
  settings.provider = 'deepseek';
  settings.apiKeys.deepseek = 'test-key';
  settings.models.deepseek.fast = 'deepseek-chat';
  settings.smart = false;
  settings.endpointByTier.deepseek = { fast: 'https://gateway.internal/v1' };

  const resolved = resolveProvider(settings);
  assert.equal(resolved.model, 'deepseek-chat', 'custom endpoints are not rewritten');
});
