'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStreamingNormalizer } = require('../src/streaming-normalizer');
const { normalizeAnswerText } = require('../src/answer-normalize');

function feed(chunks, options) {
  const stream = createStreamingNormalizer(options);
  let painted = '';
  for (const chunk of chunks) painted += stream.push(chunk);
  painted += stream.finish();
  return { painted, text: stream.text() };
}

test('a dash is normalised as its line completes, not at the end', () => {
  const { painted, text } = feed(['The plan —', ' as agreed — ships Friday.\n']);
  assert.equal(painted, 'The plan, as agreed, ships Friday.\n');
  assert.equal(text, painted, 'what was painted is what the caller stores');
});

test('a partial line is held until it completes', () => {
  const stream = createStreamingNormalizer();
  assert.equal(stream.push('half a sen'), '');
  assert.equal(stream.push('tence — ok\n'), 'half a sentence, ok\n');
});

test('a chunk boundary inside a fence does not normalise code', () => {
  // The failure this test exists for: the fence opened in an earlier chunk, so a
  // per-chunk normalize would rewrite the dash inside the command.
  const { painted } = feed(['```bash\n', 'rg --files —hidden\n', '```\n', 'Done — mostly.\n']);
  assert.match(painted, /rg --files —hidden/, 'code inside the fence is untouched');
  assert.match(painted, /Done, mostly\./);
});

test('an unclosed fence keeps everything after it verbatim', () => {
  const { painted } = feed(['intro — here\n', '```\n', 'x — y\n', 'still code — yes']);
  assert.match(painted, /intro, here/);
  assert.match(painted, /x — y/);
  assert.match(painted, /still code — yes/);
});

test('inline code and urls are protected by the line normaliser', () => {
  const { painted } = feed(['Run `echo — hi` from https://x.test/a—b — then stop.\n']);
  assert.match(painted, /`echo — hi`/);
  assert.match(painted, /https:\/\/x\.test\/a—b/);
  assert.match(painted, /then stop\./);
});

test('the streamed result matches normalising the whole answer at once', () => {
  const answer = 'Line one — with a dash.\n\n```js\nconst a = 1 — 2;\n```\nClosing — line.\n';
  const chunked = feed([...answer.match(/[\s\S]{1,7}/g)]);
  assert.equal(chunked.painted, normalizeAnswerText(answer));
});

test('an empty stream produces nothing', () => {
  const stream = createStreamingNormalizer();
  assert.equal(stream.push(''), '');
  assert.equal(stream.finish(), '');
  assert.equal(stream.text(), '');
});

test('streaming follows the whole-answer rules for fences, indented text, tables, and multi-line code', () => {
  const fixtures = [
    'Run — this.\n~~~sh\necho "hi — there" “x”\n~~~\nDone — that.\n',
    'The plan — as agreed\n    ships Friday — morning.\n',
    '| Owner | — |\n|-------|---|\nAfter — table.\n',
    '```npm test — --watch``` — now\nNext prose — line\n',
    'Use `git log —\n--oneline` then — stop.\n',
    '```js\nconst a = 1 — 2;\n```\nClosing — line.\n',
    'Start — here.\n\n    indented — code\n\nEnd — here.\n',
    'Use `one —\ntwo` and `three —\nfour` done — now.\n',
    'A ` stray and ``code —\nwrapped`` done — now.\n',
    'See https://x.test/`path\nprose — next ` end.\n',
    'Use ``` here\n```js\nconst a = 1 — 2;\n```\nDone — now.\n',
    'Use `git —\n--oneline\n',
    '`https://example.com`—done\n',
    'Intro\n    Use `git log —\n    --oneline` done.\n',
  ];
  for (const answer of fixtures) {
    const chunked = feed([...answer.match(/[\s\S]{1,4}/g)]);
    assert.equal(chunked.painted, normalizeAnswerText(answer), JSON.stringify(answer));
    assert.equal(chunked.text, chunked.painted);
  }
});

test('an inline code span split across chunks is held until its paragraph ends', () => {
  const stream = createStreamingNormalizer();
  assert.equal(stream.push('Use `git log —\n'), '', 'the open span holds the line');
  assert.equal(stream.push('--oneline` then — stop.\n'), '', 'the paragraph is still open');
  assert.equal(stream.push('\n'), 'Use `git log —\n--oneline` then, stop.\n\n');
  assert.equal(stream.finish(), '');
});

test('finish restores the final newline when a held paragraph ends at EOF', () => {
  const stream = createStreamingNormalizer();
  assert.equal(stream.push('Use `git —\n'), '');
  assert.equal(stream.push('--oneline\n'), '');
  assert.equal(stream.finish(), 'Use `git, \n--oneline\n');
});

test('a fence after an unmatched backtick run is processed as a fence, not as an inline closer', () => {
  const stream = createStreamingNormalizer();
  assert.equal(stream.push('Use ``` here\n'), '', 'the paragraph is held');
  assert.equal(stream.push('```js\n'), 'Use ``` here\n```js\n');
  assert.equal(stream.push('const a = 1 — 2;\n'), 'const a = 1 — 2;\n');
  assert.equal(stream.finish(), '');
});
