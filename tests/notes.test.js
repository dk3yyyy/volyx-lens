'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { parseNotes } = require('../src/notes');

const transcript = [
  { channel: 'them', text: 'We need to launch by Friday.', ts: 1 },
  { channel: 'you', text: 'I can handle the API work.', ts: 2 },
  { channel: 'them', text: 'Send the release notes to eng.', ts: 3 }
];

test('parseNotes extracts all five sections', () => {
  const blob = [
    'Meeting Summary:',
    'Ship Friday.',
    '',
    'Key Points:',
    '- launch Friday',
    '- API by me',
    '',
    'Decisions:',
    '- no scope creep',
    '',
    'Action Items:',
    '- send release notes',
    '',
    'Follow-Up:',
    '- confirm with eng'
  ].join('\n');
  const n = parseNotes(blob);
  assert.strictEqual(n.summary, 'Ship Friday.');
  assert.deepStrictEqual(n.keyPoints, ['launch Friday', 'API by me']);
  assert.deepStrictEqual(n.decisions, ['no scope creep']);
  assert.deepStrictEqual(n.actionItems, ['send release notes']);
  assert.deepStrictEqual(n.followUp, ['confirm with eng']);
});

test('parseNotes strips bullets and numeric prefixes', () => {
  const n = parseNotes('Action Items:\n- [ ] email\n1. call\n');
  assert.deepStrictEqual(n.actionItems, ['email', 'call']);
});

test('parseNotes falls back to summary when the model ignores headings', () => {
  const n = parseNotes('Just a plain recap paragraph with no structure here.');
  assert.strictEqual(n.summary, 'Just a plain recap paragraph with no structure here.');
});

test('parseNotes returns empty on blank input', () => {
  assert.deepStrictEqual(parseNotes(''), { summary: '', keyPoints: [], decisions: [], actionItems: [], followUp: [] });
});

test('parseNotes keeps paragraphs and bullets that follow blank lines', () => {
  const blob = [
    'Meeting Summary:',
    '',
    'First paragraph.',
    '',
    'Second paragraph.',
    '',
    'Key Points:',
    '- Point one',
    '',
    '- Point two',
    '',
    'Action Items:',
    '- Alice follows up',
    '',
    '- Bob follows up',
  ].join('\n');
  const n = parseNotes(blob);
  assert.strictEqual(n.summary, 'First paragraph. Second paragraph.');
  assert.deepStrictEqual(n.keyPoints, ['Point one', 'Point two']);
  assert.deepStrictEqual(n.actionItems, ['Alice follows up', 'Bob follows up']);
});

test('parseNotes recognizes bold and heading-style section labels', () => {
  const n = parseNotes([
    '**Meeting Summary:**',
    'Ship Friday.',
    '**Key Points:**',
    '- launch Friday',
    '### Action Items',
    '- send release notes',
  ].join('\n'));
  assert.strictEqual(n.summary, 'Ship Friday.');
  assert.deepStrictEqual(n.keyPoints, ['launch Friday']);
  assert.deepStrictEqual(n.actionItems, ['send release notes']);
});

test('parseNotes handles a colon placed outside the closing emphasis', () => {
  const n = parseNotes([
    '**Meeting Summary**:',
    'Ship Friday.',
    '**Key Points**:',
    '- launch Friday',
    '**Action Items**:',
    '- send release notes',
  ].join('\n'));
  assert.strictEqual(n.summary, 'Ship Friday.');
  assert.deepStrictEqual(n.keyPoints, ['launch Friday']);
  assert.deepStrictEqual(n.actionItems, ['send release notes']);
});

test('a bare Summary heading keeps the summary lines', () => {
  const notes = parseNotes('**Summary**\nShip Friday.\n**Key Points**\n- launch Friday');
  assert.equal(notes.summary, 'Ship Friday.');
  assert.deepEqual(notes.keyPoints, ['launch Friday']);
  const heading = parseNotes('### Summary\nShip Monday.\n### Decisions\n- ship');
  assert.equal(heading.summary, 'Ship Monday.');
  assert.deepEqual(heading.decisions, ['ship']);
});
