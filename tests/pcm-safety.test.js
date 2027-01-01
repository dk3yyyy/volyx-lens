'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { rms16 } = require('../src/wav');
const { VoiceActivityDetector } = require('../src/voice-activity');

test('odd-length PCM chunks are ignored safely by RMS and the voice-activity detector', () => {
  assert.equal(rms16(Buffer.alloc(0)), 0);
  assert.equal(rms16(Buffer.alloc(1)), 0);
  const truncated = Buffer.from([0x34, 0x12, 0x7f]);
  assert.equal(rms16(truncated), 0x1234, 'the trailing partial sample is not read');
  const vad = new VoiceActivityDetector();
  assert.doesNotThrow(() => vad.push(Buffer.alloc(3)));
  assert.doesNotThrow(() => vad.push(truncated));
});
