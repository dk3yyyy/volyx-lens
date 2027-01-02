const test = require('node:test');
const assert = require('node:assert/strict');
const {
  planMeetingRecap,
  splitBounded,
  evenlySample,
  MAX_RECAP_SPLIT_CHUNKS,
} = require('../src/meeting-recap');

function turnsWithCharacters(characters) {
  return [{ channel: 'them', text: 'x'.repeat(characters) }];
}

test('normal meeting recap remains a single model request', () => {
  const plan = planMeetingRecap([{ channel: 'them', text: 'Short meeting.' }]);
  assert.equal(plan.requiresChunking, false);
  assert.equal(plan.requestCount, 1);
});

test('long meeting recap is split into bounded sequential parts plus one final request', () => {
  const plan = planMeetingRecap(turnsWithCharacters(70000));
  assert.equal(plan.requiresChunking, true);
  assert.ok(plan.chunks.length > 1);
  assert.equal(plan.requestCount, plan.chunks.length + 1);
  assert.ok(plan.chunks.every((chunk) => chunk.length <= 12000));
  assert.equal(plan.sampled, false);
});

test('extreme meetings cap paid part requests and sample across the full session', () => {
  const plan = planMeetingRecap(turnsWithCharacters(300000));
  assert.equal(plan.chunks.length, 12);
  assert.equal(plan.requestCount, 13);
  assert.equal(plan.sampled, true);
});

test('bounded splitter prefers natural boundaries', () => {
  const chunks = splitBounded('Them: first section\nYou: second section\nThem: third section', 30);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((chunk) => chunk.length <= 30));
});

test('bounded splitter survives non-positive and non-numeric character budgets', () => {
  const text = 'Them: one line\nYou: another line\nThem: final line';
  for (const budget of [0, -1, -100, NaN, undefined, null, Infinity, 'not-a-number']) {
    const chunks = splitBounded(text, budget);
    assert.ok(chunks.length >= 1, `budget ${String(budget)} should still split`);
    assert.ok(chunks.every((chunk) => chunk.length > 0 && chunk.length <= text.length));
    assert.equal(chunks.join('\n').replace(/\s+/g, ' ').trim(), text.replace(/\s+/g, ' ').trim());
  }
});

test('bounded splitter caps chunks before materializing when the budget is tiny', () => {
  const text = 'x'.repeat(200000);
  const chunks = splitBounded(text, 1);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.length <= MAX_RECAP_SPLIT_CHUNKS);
  assert.ok(chunks.every((chunk) => chunk.length > 0));
  assert.equal(chunks.join(''), text);
});

test('bounded splitter caps chunks even when natural boundaries cut early', () => {
  for (const separator of ['\n', ' ']) {
    const text = ('x'.repeat(30) + separator).repeat(6500);
    const chunks = splitBounded(text, 1);
    assert.ok(chunks.length > 1);
    assert.ok(chunks.length <= MAX_RECAP_SPLIT_CHUNKS, `${JSON.stringify(separator)} split produced ${chunks.length} chunks`);
    assert.ok(chunks.every((chunk) => chunk.length > 0));
    assert.equal(chunks.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));
  }
});

test('evenlySample handles a single sampled part and non-positive maximums', () => {
  const chunks = ['first', 'second', 'third'];
  assert.deepEqual(evenlySample(chunks, 1), ['first']);
  assert.deepEqual(evenlySample(chunks, 0), []);
  assert.deepEqual(evenlySample(chunks, -2), []);
  assert.deepEqual(evenlySample(chunks, NaN), []);
  assert.deepEqual(evenlySample(chunks, 2), ['first', 'third']);
  assert.deepEqual(evenlySample(chunks, 10), chunks);
});

test('recap planning stays bounded with a chunk budget of zero or one sampled part', () => {
  const turns = turnsWithCharacters(300000);
  const zeroBudget = planMeetingRecap(turns, { chunkCharacters: 0 });
  assert.equal(zeroBudget.requiresChunking, true);
  assert.equal(zeroBudget.chunks.length, 12);
  assert.ok(zeroBudget.chunks.every((chunk) => chunk.length <= 12000));

  const onePart = planMeetingRecap(turns, { maxChunks: 1 });
  assert.equal(onePart.requiresChunking, true);
  assert.equal(onePart.chunks.length, 1);
  assert.equal(onePart.requestCount, 2);
  assert.equal(onePart.sampled, true);
  assert.ok(onePart.chunks[0].length > 0);

  const tiny = planMeetingRecap(turns, { chunkCharacters: 1, maxChunks: 12 });
  assert.equal(tiny.chunks.length, 12);
  assert.equal(tiny.requestCount, 13);
  assert.ok(tiny.chunks.every((chunk) => chunk.length > 0 && chunk.length < 300000));
});
