'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { classifyRealtimeError } = require('../src/realtime-errors');

const classifyForDeepgram = (message) =>
  classifyRealtimeError({ message }, 'mic', {
    providerLabel: 'Deepgram transcription',
    includeRateLimit: true,
  });

test('rate limits win over the generic token match', () => {
  // Deepgram 429 payloads name the throttled credential, so "token" alone must
  // not reclassify them as authentication failures.
  assert.equal(classifyForDeepgram('Rate limit exceeded for token abc').code, 'realtime_rate_limited');
  assert.equal(classifyForDeepgram('Too Many Requests').code, 'realtime_rate_limited');
  assert.equal(classifyForDeepgram('429').code, 'realtime_rate_limited');
});

test('genuine credential failures stay authentication failures', () => {
  assert.equal(classifyForDeepgram('401 invalid token').code, 'realtime_authentication_failed');
  assert.equal(classifyForDeepgram('invalid api key').code, 'realtime_authentication_failed');
});

test('transport and audio failures keep their own categories', () => {
  assert.equal(classifyForDeepgram('socket closed').code, 'realtime_transport_failed');
  assert.equal(classifyForDeepgram('audio decode failed').code, 'realtime_audio_failed');
});

test('OpenAI-style TPM rate limits are not reported as authentication failures', () => {
  const error = {
    code: 'rate_limit_exceeded',
    type: 'rate_limit_exceeded',
    message: 'Rate limit reached for gpt-4o-transcribe in organization org-abc on tokens per min (TPM): Limit 10000, Used 5000, Requested 100.',
  };
  const classified = classifyRealtimeError(error, 'you');
  assert.equal(classified.code, 'realtime_rate_limited');
  assert.equal(classifyRealtimeError({ code: 'invalid_api_key', message: 'Incorrect API key provided' }, 'you').code,
    'realtime_authentication_failed');
});
