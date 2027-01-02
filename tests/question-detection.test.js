const test = require('node:test');
const assert = require('node:assert/strict');
const { detectQuestion, estimateQuestionConfidence, MAX_QUESTION_CHARS } = require('../src/question-detection');

test('detects direct and interview-style questions locally', () => {
  assert.equal(detectQuestion('What was the hardest reliability issue you solved?'), 'What was the hardest reliability issue you solved?');
  assert.equal(detectQuestion('Could you walk me through your experience with AI agents'), 'Could you walk me through your experience with AI agents');
  assert.equal(detectQuestion('I would like to know how you handle production incidents.'), 'I would like to know how you handle production incidents.');
});

test('returns the latest question from a growing grouped speaker turn', () => {
  assert.equal(
    detectQuestion('We covered the role. The team is distributed. How do you work across time zones?'),
    'How do you work across time zones?',
  );
});

test('ignores statements and short ambiguous fragments', () => {
  assert.equal(detectQuestion('The meeting begins at nine.'), null);
  assert.equal(detectQuestion('How are'), null);
  assert.equal(detectQuestion('Okay?'), null);
});

test('confidence is high for explicit spoken questions and low for statements', () => {
  assert.equal(estimateQuestionConfidence('What is the plan?'), 1);
  assert.ok(estimateQuestionConfidence('Can you share the document?') >= 0.6);
  assert.ok(estimateQuestionConfidence('Tell me more about the timeline') >= 0.5);
  assert.ok(estimateQuestionConfidence('How does the billing work') >= 0.5);
  assert.ok(estimateQuestionConfidence('The meeting is at three') < 0.5);
  assert.equal(estimateQuestionConfidence(''), 0);
});

test('long questions keep their stem and confidence instead of being truncated first', () => {
  // Full confidence is 0.85. Truncating to the last 500 chars first dropped the
  // leading "What", returning a mid-word bubble that re-scored at 0.45 and
  // silently suppressed auto-answer at the default 0.5 threshold.
  const question = `What ${'word '.repeat(120)}?`;
  assert.ok(question.length > 500);
  assert.ok(estimateQuestionConfidence(question) >= 0.85);

  const detected = detectQuestion(question);
  assert.ok(detected.length <= MAX_QUESTION_CHARS);
  assert.ok(detected.startsWith('What '), 'bubble text keeps the question stem');
  assert.ok(detected.endsWith('?'), 'bubble text keeps the closing question mark');
  assert.ok(estimateQuestionConfidence(detected) >= 0.85, 'auto-answer confidence survives display truncation');
});

test('confidence is computed on the full candidate before display truncation', () => {
  // Longer than the old 1000-character cleanQuestion window. Only the full text
  // begins with "What", so truncating before scoring dropped confidence to 0.45.
  const question = `What ${'detail '.repeat(180)}matters?`;
  assert.ok(question.length > 1000);
  assert.ok(estimateQuestionConfidence(question) >= 0.85);

  const detected = detectQuestion(question);
  assert.ok(detected.startsWith('What '));
  assert.ok(detected.endsWith('?'));
  assert.ok(estimateQuestionConfidence(detected) >= 0.85);
});
