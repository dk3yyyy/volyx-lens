'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

test('suppressed markers without a duplicateOf link are never attached to id-less rows', () => {
  const start = renderer.indexOf('for (const entry of suppressedTranscript) {');
  assert.ok(start > 0, 'the suppressed-marker attach loop is present');
  const loop = renderer.slice(start, start + 600);
  assert.match(loop, /if \(entry\.duplicateOf === null \|\| entry\.duplicateOf === undefined \|\| entry\.duplicateOf !== turn\.id\) continue;/);
});

test('a corrected suppressed-transcript event updates the existing entry by id', () => {
  const start = renderer.indexOf('function clearSuppressedPartial(event)');
  assert.ok(start > 0);
  const body = renderer.slice(start, start + 1500);
  assert.match(body, /const duplicateIndex = suppressedTranscript\.findIndex\(/);
  assert.match(body, /if \(duplicateIndex === -1\) suppressedTranscript\.push\(suppressed\);/);
  assert.match(body, /else \{[\s\S]*?suppressedTranscript\[duplicateIndex\] = \{[\s\S]*?duplicateOf: suppressed\.duplicateOf == null \? previous\.duplicateOf : suppressed\.duplicateOf/);
});
