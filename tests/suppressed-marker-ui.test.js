'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const {
  MAX_ENTRIES,
  normalizeEntries,
  upsert,
  markersForTurn,
  standaloneEntries,
} = require('../renderer/suppressed-transcript');

test('a null duplicateOf marker renders once as a standalone row beside an id-less partial', () => {
  const partial = { id: null, channel: 'them', text: 'Still talking…', ts: 1000, partial: true };
  const savedTurn = { id: 71, channel: 'them', text: 'Visible question.', ts: 1100, partial: false };
  const entries = normalizeEntries([{ id: 'hidden-1', channel: 'you', duplicateOf: null, reason: 'cross_talk', text: 'Hidden answer.', ts: 1050 }]);
  assert.deepEqual(markersForTurn(entries, partial), [], 'an id-less partial never gets an attached marker');
  assert.deepEqual(markersForTurn(entries, savedTurn), []);
  assert.equal(standaloneEntries(entries, [partial, savedTurn]).length, 1, 'the marker is rendered exactly once as a standalone row');
  assert.equal(standaloneEntries(entries, [partial, savedTurn])[0].id, 'hidden-1');

  const linked = upsert(entries, { id: 'hidden-1', channel: 'you', duplicateOf: 71, reason: 'cross_talk', text: 'Hidden answer.', ts: 1050 });
  assert.deepEqual(markersForTurn(linked, partial), [], 'the partial still receives nothing after the correction');
  assert.deepEqual(markersForTurn(linked, savedTurn).map((entry) => entry.id), ['hidden-1']);
  assert.deepEqual(standaloneEntries(linked, [partial, savedTurn]), [], 'the linked marker is no longer standalone');
});

test('repeated suppressed events keep one entry and a null -> number link survives a later null', () => {
  let entries = upsert([], { id: 'hidden-2', channel: 'you', duplicateOf: null, reason: 'cross_talk', text: 'Hidden answer.', ts: 2000 });
  entries = upsert(entries, { id: 'hidden-2', channel: 'you', duplicateOf: 72, reason: 'cross_talk_late', text: 'Hidden answer.', ts: 2000 });
  assert.equal(entries.length, 1, 'the repeated id replaces rather than appends');
  assert.equal(entries[0].duplicateOf, 72);
  assert.equal(entries[0].reason, 'cross_talk_late');

  entries = upsert(entries, { id: 'hidden-2', channel: 'you', duplicateOf: null, reason: 'cross_talk_late', text: 'Hidden answer.', ts: 2000 });
  assert.equal(entries.length, 1, 'a later null event is still the same entry');
  assert.equal(entries[0].duplicateOf, 72, 'a later null event does not erase the corrected link');
  const savedTurn = { id: 72, channel: 'them', text: 'Question.', ts: 2001 };
  assert.equal(standaloneEntries(entries, [savedTurn]).length, 0);
  assert.deepEqual(markersForTurn(entries, savedTurn).map((entry) => entry.id), ['hidden-2']);
});

test('suppressed marker state is bounded to the newest entries', () => {
  let entries = [];
  for (let index = 0; index < MAX_ENTRIES + 5; index += 1) {
    entries = upsert(entries, { id: `hidden-${index}`, duplicateOf: null, text: `line ${index}`, ts: index });
  }
  assert.equal(entries.length, MAX_ENTRIES);
  assert.equal(entries[0].id, 'hidden-5');
  assert.equal(entries.at(-1).id, `hidden-${MAX_ENTRIES + 4}`);
});

test('the renderer loads the helper and uses its attachment and merge rules', () => {
  assert.ok(html.indexOf('src="suppressed-transcript.js"') > 0 && html.indexOf('src="suppressed-transcript.js"') < html.indexOf('src="renderer.js"'), 'the helper loads before renderer.js');
  assert.match(renderer, /const suppressedTranscriptState = window\.volyxLensSuppressedTranscript;/);
  assert.match(renderer, /for \(const entry of suppressedTranscriptState\.markersForTurn\(suppressedTranscript, turn\)\)/);
  assert.match(renderer, /suppressedTranscript = suppressedTranscriptState\.upsert\(suppressedTranscript, event\);/);
  assert.match(renderer, /suppressedTranscriptState\.standaloneEntries\(suppressedTranscript, transcriptTurns\)/);
  assert.match(renderer, /suppressedTranscript = suppressedTranscriptState\.normalizeEntries\(existingSuppressed\);/);
});
