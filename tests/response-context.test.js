const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldAttachScreen, screenRequirement, missingContextMessage } = require('../src/response-context');

test('typed chat does not attach a screen unless the user explicitly references it', () => {
  assert.equal(shouldAttachScreen({ mode: 'ask', userText: 'Rewrite this sentence' }), false);
  assert.equal(shouldAttachScreen({ mode: 'ask', userText: 'Explain image embeddings' }), false);
  assert.equal(shouldAttachScreen({ mode: 'ask', userText: 'How does virtual memory page replacement work?' }), false);
  assert.equal(shouldAttachScreen({ mode: 'ask', userText: 'Explain this code' }), false);
  assert.equal(shouldAttachScreen({ mode: 'ask', userText: 'Fix the current error' }), false);
  assert.equal(shouldAttachScreen({ mode: 'ask', userText: 'screen: explain this error' }), true);
  assert.equal(shouldAttachScreen({ mode: 'ask', userText: 'What is visible on this page?' }), true);
});

test('explicit screen questions phrased with see, review, show, summarize, describe or explain attach a screenshot', () => {
  for (const userText of [
    'Can you see my screen?',
    'What can you see on my screen?',
    'Review the screenshot',
    'Review my screenshot',
    'Review the attached screenshot',
    'Show me the screenshot',
    'Show the screen',
    'Can you show me my screen?',
    'Can you see my shared screen?',
    'Summarize this screen',
    'Summarize the page',
    'Describe the screen',
    'Describe the diagram',
    'Explain the screenshot',
    'Explain the image',
    'Explain the attached image',
    'Explain the screen',
    'Look at the attached diagram',
    'Can you explain the window to me?',
    'Tell me about the diagram',
    'Take a screenshot and check it',
  ]) {
    assert.equal(shouldAttachScreen({ mode: 'ask', userText }), true, userText);
  }
});

test('broadened screen verbs stay text-only for technical and non-screen requests', () => {
  for (const userText of [
    'Explain image embeddings',
    'Explain screen readers',
    'Explain the image embeddings',
    'Explain the image compression settings',
    'Explain the attached image embeddings',
    'Explain the screen reader support',
    'Explain the screen recording settings',
    'Explain the page replacement algorithm',
    'Summarize the page table',
    'Describe the window function',
    'How do I use the full window frame in SQL?',
    'Can you check the page table for me?',
    'Review the image quality settings',
    'Review the attached file',
    'Summarize the meeting notes',
    'Review my pull request',
    'Show me the code',
    'Describe how virtual memory works',
  ]) {
    assert.equal(shouldAttachScreen({ mode: 'ask', userText }), false, userText);
  }
});

test('explicit copilot modes retain their intended screen policies', () => {
  assert.equal(shouldAttachScreen({ mode: 'assist' }), true);
  assert.equal(shouldAttachScreen({ mode: 'assist-screen' }), true);
  assert.equal(shouldAttachScreen({ mode: 'leetcode' }), true);
  assert.equal(shouldAttachScreen({ mode: 'assist-conversation' }), false);
  assert.equal(shouldAttachScreen({ mode: 'say' }), false);
});

test('conversation-only actions fail locally when no transcript exists', () => {
  for (const mode of ['assist-conversation', 'say', 'followup', 'recap']) {
    assert.match(missingContextMessage({ mode, transcript: [] }), /start listening|conversation/i);
  }
  assert.equal(missingContextMessage({ mode: 'say', transcript: [{ channel: 'them', text: 'Hello' }] }), '');
  assert.equal(missingContextMessage({ mode: 'ask', transcript: [] }), '');
});

test('only combined Assist treats screen context as optional', () => {
  assert.equal(screenRequirement({ mode: 'assist', needsScreen: true }), 'optional');
  assert.equal(screenRequirement({ mode: 'assist-screen', needsScreen: true }), 'required');
  assert.equal(screenRequirement({ mode: 'leetcode', needsScreen: true }), 'required');
  assert.equal(screenRequirement({ mode: 'ask', needsScreen: true }), 'required');
  assert.equal(screenRequirement({ mode: 'assist', needsScreen: false }), 'none');
  assert.equal(screenRequirement({ mode: 'say', needsScreen: false }), 'none');
});
