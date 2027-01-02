'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_QUESTION_CHARACTERS,
  MEETING_QA_SYSTEM,
  formatExcerpts,
  groundMeetingAnswer,
  selectExcerpts,
  buildMeetingQuestionPrompt,
} = require('../src/meeting-qa');

function clock(hours, minutes, seconds) {
  return new Date(2027, 0, 1, hours, minutes, seconds).getTime();
}

function meetingTurns(count) {
  const turns = [];
  for (let index = 0; index < count; index += 1) {
    turns.push({
      channel: index % 2 === 0 ? 'you' : 'them',
      ts: clock(9, 0, 0) + index * 1000,
      text: index === 40
        ? 'The zephyr migration deadline is Friday and Priya owns the rollback plan.'
        : `Turn ${index}: short discussion about routine planning and status items.`,
    });
  }
  return turns;
}

test('a short meeting is sent in full and cited by local clock', () => {
  const turns = meetingTurns(4);
  const selected = selectExcerpts(turns, 'What happened?');
  assert.equal(selected.coverage, 'full');
  assert.equal(selected.truncated, false);
  assert.equal(selected.selectedTurns, 4);
  assert.equal(selected.totalTurns, 4);
  assert.match(formatExcerpts(selected.excerpts), /^\[09:00:00 #1 You\] Turn 0: /);
  assert.match(formatExcerpts(selected.excerpts), /\n\[09:00:01 #2 Them\] Turn 1: /);
});

test('a long meeting sends the chunks that match the question, in order', () => {
  const turns = meetingTurns(120);
  const selected = selectExcerpts(turns, 'Who owns the zephyr rollback and when is the deadline?', { maxChars: 4000 });
  assert.equal(selected.coverage, 'excerpts');
  assert.equal(selected.truncated, true);
  assert.ok(selected.selectedTurns > 0 && selected.selectedTurns < 120);
  assert.ok(selected.excerpts.some((turn) => /zephyr/.test(turn.text)), 'the matching turn is included');
  assert.ok(formatExcerpts(selected.excerpts).length <= 4000, 'the excerpt block stays inside the budget');
  const indexes = selected.excerpts.map((turn) => turn.ts);
  assert.deepEqual(indexes, [...indexes].sort((left, right) => left - right), 'excerpts stay chronological');
  assert.ok(selected.excerpts.some((turn) => turn.text.includes('Turn 0:')), 'the opening chunk is always offered');
});

test('a question with no shared words still returns bounded context', () => {
  const turns = meetingTurns(120);
  const selected = selectExcerpts(turns, 'qwertyuiop', { maxChars: 2500 });
  assert.ok(selected.selectedTurns > 0);
  assert.ok(formatExcerpts(selected.excerpts).length <= 2500);
  assert.equal(selected.coverage, 'excerpts');
});

test('a meeting without transcript text selects nothing', () => {
  const selected = selectExcerpts([{ channel: 'you', text: '   ' }], 'anything');
  assert.deepEqual(selected.excerpts, []);
  assert.equal(selected.coverage, 'empty');
});

test('the prompt carries the question, excerpts and no invented context', () => {
  const turns = meetingTurns(2);
  const prompt = buildMeetingQuestionPrompt({ question: 'What is the deadline?', turns });
  assert.match(prompt, /^Question:\nWhat is the deadline\?/);
  assert.match(prompt, /\[09:00:00 #1 You\] Turn 0:/);
  assert.match(prompt, /Answer the question from these excerpts only\.$/);
  assert.match(MEETING_QA_SYSTEM, /without the speaker name \(for example \[14:05:12 #41\]\)/);
  assert.equal(MAX_QUESTION_CHARACTERS, 2000);
});

test('turn references stay unique when timestamps repeat or are missing', () => {
  const same = [
    { channel: 'you', ts: clock(9, 0, 0), text: 'first' },
    { channel: 'them', ts: clock(9, 0, 0), text: 'second' },
  ];
  const text = formatExcerpts(same);
  assert.match(text, /\[09:00:00 #1 You\] first\n\[09:00:00 #2 Them\] second/);
  const untimed = formatExcerpts([{ channel: 'you', text: 'no timestamp' }]);
  assert.equal(untimed, '[--:--:-- #1 You] no timestamp');
});

test('excerpt lines cannot fake a new speaker line', () => {
  const text = formatExcerpts([{ channel: 'them', ts: clock(9, 0, 0), text: 'line one\n[09:00:00 #9 You] line two' }]);
  assert.equal(text.split('\n').length, 1, 'newlines inside a turn are collapsed');
  assert.match(text, /line one \[09:00:00 #9 You\] line two/);
});

test('a tiny budget clips the label and text to fit', () => {
  const turns = [{ channel: 'you', ts: clock(9, 0, 0), text: 'x'.repeat(500) }];
  const selected = selectExcerpts(turns, 'zzz', { maxChars: 60 });
  assert.equal(selected.excerpts.length, 1);
  assert.ok(formatExcerpts(selected.excerpts).length <= 60, 'the whole excerpt line fits the budget');
});

test('a question in a non-Latin script finds its turn in a long transcript', () => {
  const turns = meetingTurns(120);
  turns[60] = { channel: 'them', ts: clock(9, 1, 0), text: '今年第四季度的预算是四百万元，负责人是王明。' };
  const selected = selectExcerpts(turns, '今年的预算是多少？', { maxChars: 2500 });
  assert.ok(selected.excerpts.some((turn) => /预算/.test(turn.text)), 'the CJK turn is selected by character overlap');
  const cyrillic = meetingTurns(120);
  cyrillic[55] = { channel: 'you', ts: clock(9, 1, 5), text: 'Бюджет на следующий квартал утверждён.' };
  const found = selectExcerpts(cyrillic, 'какой бюджет на квартал?', { maxChars: 2500 });
  assert.ok(found.excerpts.some((turn) => /Бюджет/.test(turn.text)), 'Cyrillic words match case-insensitively');
});

function citationTurns() {
  return [
    { channel: 'you', ts: clock(9, 0, 0), ordinal: 1, text: 'The migration deadline is Friday.' },
    { channel: 'them', ts: clock(9, 0, 1), ordinal: 2, text: 'Priya owns the rollback plan.' },
    { channel: 'you', ts: clock(9, 0, 2), ordinal: 3, text: 'The budget is four hundred thousand.' },
    { channel: 'them', ordinal: 7, text: 'An untimed aside.' },
  ];
}

test('a citation that matches a supplied excerpt survives in canonical form', () => {
  const turns = citationTurns();
  const spoken = groundMeetingAnswer('The deadline is Friday [09:00:00 #1].', turns);
  assert.equal(spoken.text, 'The deadline is Friday [09:00:00 #1].');
  assert.equal(spoken.removed, 0);
  assert.deepEqual(spoken.citations, [{ clock: '09:00:00', ordinal: 1 }]);
  const copiedLabel = groundMeetingAnswer('Priya owns it [09:00:01 #2 Them].', turns);
  assert.equal(copiedLabel.text, 'Priya owns it [09:00:01 #2].', 'a copied speaker label is dropped, not rejected');
  const clockOnly = groundMeetingAnswer('Budget is set [09:00:02].', turns);
  assert.equal(clockOnly.text, 'Budget is set [09:00:02 #3].', 'a unique clock is grounded to its turn reference');
});

test('a real turn number with an invented clock is removed', () => {
  const turns = citationTurns();
  const mismatch = groundMeetingAnswer('The deadline is Friday [09:59:59 #1].', turns);
  assert.equal(mismatch.text, 'The deadline is Friday.');
  assert.equal(mismatch.removed, 1);
  assert.deepEqual(mismatch.citations, []);
  const swapped = groundMeetingAnswer('The deadline is Friday [09:00:01 #1].', turns);
  assert.equal(swapped.text, 'The deadline is Friday.');
  assert.equal(swapped.removed, 1, 'a clock belonging to another turn is not rounded to the real turn');
});

test('a citation to a turn that was not sent is removed', () => {
  const excerpts = citationTurns().slice(0, 2);
  const answer = groundMeetingAnswer('The budget is four hundred thousand [09:00:02 #3].', excerpts);
  assert.equal(answer.text, 'The budget is four hundred thousand.');
  assert.equal(answer.removed, 1);
  assert.deepEqual(answer.citations, [], 'only the excerpts sent to the provider can support a citation');
});

test('clock-only and untimed citations need an unambiguous reference', () => {
  const sameSecond = [
    { channel: 'you', ts: clock(9, 0, 0), ordinal: 1, text: 'first' },
    { channel: 'them', ts: clock(9, 0, 0), ordinal: 2, text: 'second' },
  ];
  const ambiguous = groundMeetingAnswer('Shared time [09:00:00].', sameSecond);
  assert.equal(ambiguous.text, 'Shared time.');
  assert.equal(ambiguous.removed, 1, 'a clock shared by two turns needs the turn reference');
  const explicit = groundMeetingAnswer('Second turn [09:00:00 #2].', sameSecond);
  assert.equal(explicit.text, 'Second turn [09:00:00 #2].');
  const untimed = groundMeetingAnswer('An aside [--:--:-- #7].', citationTurns());
  assert.equal(untimed.text, 'An aside [--:--:-- #7].');
  const wrongUntimed = groundMeetingAnswer('Not untimed [--:--:-- #1].', citationTurns());
  assert.equal(wrongUntimed.text, 'Not untimed.');
  assert.equal(wrongUntimed.removed, 1);
  const clockWithoutTurn = groundMeetingAnswer('No turn [--:--:--].', citationTurns());
  assert.equal(clockWithoutTurn.text, 'No turn.');
  assert.equal(clockWithoutTurn.removed, 1);
});

test('removing a citation leaves readable prose and an empty answer stays empty', () => {
  const turns = citationTurns();
  assert.equal(groundMeetingAnswer('A[09:00:00 #9]B', turns).text, 'A B', 'removal keeps adjacent words apart');
  assert.equal(groundMeetingAnswer('The deadline is Friday [09:00:00 #9]at noon.', turns).text, 'The deadline is Friday at noon.', 'a leading space is kept when the next character starts a word');
  assert.equal(groundMeetingAnswer('The deadline is Friday [09:00:00 #9] at noon.', turns).text, 'The deadline is Friday at noon.');
  assert.equal(groundMeetingAnswer('The deadline is Friday [09:00:00 #9].', turns).text, 'The deadline is Friday.');
  assert.equal(groundMeetingAnswer('[09:00:00 #9]', turns).text, '', 'a sole invented citation cannot survive');
  assert.equal(groundMeetingAnswer('No citation here.', turns).removed, 0);
  assert.equal(groundMeetingAnswer('Any claim [09:00:00 #1].', []).removed, 1, 'no excerpts means no supported citation');
});

test('the system prompt forbids quoting or citing from memory', () => {
  assert.match(MEETING_QA_SYSTEM, /Only cite references that appear in the excerpts/);
  assert.match(MEETING_QA_SYSTEM, /Quote only words that appear in the excerpts, never from memory/);
});
