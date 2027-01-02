'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const renderer = read('renderer/renderer.js');
const html = read('renderer/index.html');

function citationResolver() {
  const start = renderer.indexOf('function localCitationClock(');
  const end = renderer.indexOf('function resetMeetingQa(', start);
  assert.ok(start >= 0 && end > start, 'the citation helpers are present');
  const context = {};
  vm.runInNewContext(
    `${renderer.slice(start, end)}\nthis.resolveCitation = resolveMeetingCitation;`,
    context,
  );
  return context.resolveCitation;
}

function turn(ts, label) {
  return { channel: 'you', ts, text: label };
}

const base = new Date(2027, 0, 1, 9, 0, 0).getTime();
const turns = [
  turn(base, 'first'),
  turn(base + 1000, 'second'),
  turn(undefined, 'untimed'),
  turn(base, 'same second'),
];

test('renderer citations only resolve to an existing turn with the shown clock', () => {
  const resolve = citationResolver();
  assert.equal(resolve('09:00:01', 2, turns), 1, 'the matching turn and clock resolve');
  assert.equal(resolve('09:00:01', 9, turns), -1, 'an invented turn number does not resolve');
  assert.equal(resolve('09:59:59', 2, turns), -1, 'a real turn number with an invented clock does not resolve');
  assert.equal(resolve('09:00:00', 0, turns), -1, 'turn zero is invalid');
  assert.equal(resolve('09:00:01', null, turns), 1, 'a unique clock without a turn number resolves');
  assert.equal(resolve('09:00:00', null, turns), -1, 'a clock shared by two turns is ambiguous');
  assert.equal(resolve('--:--:--', 3, turns), 2, 'an untimed turn resolves only with its number');
  assert.equal(resolve('--:--:--', null, turns), -1, 'an untimed clock alone identifies nothing');
  assert.equal(resolve('09:00:00', 3, turns), -1, 'a timed turn cannot satisfy an untimed citation');
  assert.equal(resolve('09:00:01', 2, []), -1, 'no turns means no target');
});

test('the answer view makes buttons only for citations that resolve', () => {
  const start = renderer.indexOf('function renderMeetingAnswer(');
  const end = renderer.indexOf('async function openMeetingDetail(', start);
  assert.ok(start >= 0 && end > start, 'renderMeetingAnswer is present');
  const body = renderer.slice(start, end);
  assert.match(body, /const turns = readableMeetingTurns\(\);/);
  assert.match(body, /const index = resolveMeetingCitation\(clock, turnNumber, turns\);/);
  assert.match(body, /const target = resolveMeetingCitation\(clock, turnNumber, current\);/);
  assert.match(body, /out\.append\(document\.createTextNode\(match\[0\]\)\)/, 'an unsupported reference stays literal text');
  assert.match(body, /chip\.textContent = clock === '--:--:--' \? `turn \$\{turnNumber\}` : clock;/);
  assert.doesNotMatch(body, /innerHTML/, 'model output is never parsed as HTML');
});

test('the settled answer, not the streamed copy, owns the final text and citation notice', () => {
  const start = renderer.indexOf("$('#meeting-qa-form').addEventListener('submit'");
  const end = renderer.indexOf("$('#meeting-memory-save').addEventListener('click'", start);
  assert.ok(start >= 0 && end > start, 'the Q&A submit handler is present');
  const handler = renderer.slice(start, end);
  assert.match(handler, /if \(typeof result\.text === 'string'\) meetingQaText = result\.text;/);
  assert.match(handler, /const unsupported = renderMeetingAnswer\(meetingQaText\);/);
  assert.match(handler, /const dropped = Math\.max\(Number\(result\.droppedCitations\) \|\| 0, unsupported\);/);
  assert.match(handler, /Ignored \$\{dropped\} citation\$\{dropped === 1 \? '' : 's'\} that did not match this meeting's transcript\./);
  assert.match(handler, /if \(!meetingQaText\.trim\(\)\) showStatus\('The provider returned an empty answer\.'\);/);
});

test('streamed question answers stay text and the output is a live region', () => {
  const start = renderer.indexOf("volyxLens.on('history:ask-token'");
  const end = renderer.indexOf("volyxLens.on('transcript:partial'", start);
  assert.ok(start >= 0 && end > start, 'the ask token listener is present');
  const listener = renderer.slice(start, end);
  assert.match(listener, /meetingDetail\.id !== id \|\| !meetingQaBusy/);
  assert.match(listener, /out\.textContent = meetingQaText;/);
  assert.doesNotMatch(listener, /innerHTML/);
  assert.match(html, /id="meeting-qa-input"[^>]*maxlength="2000"[^>]*aria-label="Ask this meeting"/);
  assert.match(html, /id="meeting-qa-output"[^>]*aria-live="polite"/);
});
