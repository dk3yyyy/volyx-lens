const test = require('node:test');
const assert = require('node:assert/strict');
const { detectQuestion, estimateQuestionConfidence } = require('../src/question-detection');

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

test('detects a question followed by thanks or another pleasantry', () => {
  assert.equal(detectQuestion('What is the deadline? Thanks.'), 'What is the deadline?');
  assert.equal(detectQuestion('Can you send the deck? I appreciate it.'), 'Can you send the deck?');
  assert.equal(
    detectQuestion('What is the deadline? Thanks. Let me know if you need anything else.'),
    'What is the deadline?',
  );
  assert.ok(estimateQuestionConfidence('What is the deadline? Thanks.') >= 0.85, 'trailing thanks do not lower confidence');
});

test('picks the most recent question-like sentence when later sentences are statements', () => {
  assert.equal(
    detectQuestion('What is the plan? We discussed it yesterday. How do you work across time zones? Thanks.'),
    'How do you work across time zones?',
  );
  assert.equal(detectQuestion('What is the plan? It is fine.'), 'What is the plan?');
  assert.equal(detectQuestion('What is the deadline? Okay?'), 'What is the deadline?');
  assert.equal(detectQuestion('The meeting begins at nine. Thanks.'), null);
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
