'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  normalizeQuery,
  findMatches,
  countMatches,
  textMatches,
  splitHighlight,
  stepIndex,
} = require('../renderer/transcript-search');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');

function reconstruct(segments) {
  return segments.map((segment) => segment.text).join('');
}

test('empty and whitespace-only queries are not active', () => {
  for (const query of ['', '   ', '\t\n', null, undefined]) {
    assert.equal(normalizeQuery(query), '');
    assert.equal(textMatches('anything at all', query), false);
    assert.equal(countMatches('anything at all', query), 0);
    assert.deepEqual(findMatches('anything at all', query), []);
  }
  assert.deepEqual(splitHighlight('plain text', ''), [{ text: 'plain text', match: false }]);
  assert.deepEqual(splitHighlight('', ''), []);
});

test('matching is case-insensitive and keeps the original casing in segments', () => {
  assert.equal(textMatches('Hello World', 'WORLD'), true);
  assert.equal(textMatches('hello world', 'Hello'), true);
  const segments = splitHighlight('Mix Case CASE case', 'case');
  assert.deepEqual(segments, [
    { text: 'Mix ', match: false },
    { text: 'Case', match: true },
    { text: ' ', match: false },
    { text: 'CASE', match: true },
    { text: ' ', match: false },
    { text: 'case', match: true },
  ]);
  assert.equal(reconstruct(segments), 'Mix Case CASE case');
});

test('every occurrence in one string gets its own matched segment', () => {
  const source = 'The cat and Cat and CAT followed the caterpillar.';
  const segments = splitHighlight(source, 'cat');
  const matches = segments.filter((segment) => segment.match).map((segment) => segment.text);
  assert.deepEqual(matches, ['cat', 'Cat', 'CAT', 'cat']);
  assert.equal(countMatches(source, 'cat'), 4);
  assert.equal(reconstruct(segments), source);
});

test('regex metacharacters are matched literally', () => {
  const source = 'Use a.b*c(d)[e]+?^{}|.*\\\\$ to test.';
  for (const query of ['.', '.*', '(', '[e]', '+?', '^{}', '|', '\\\\']) {
    assert.equal(textMatches(source, query), true, `query ${query} should match literally`);
    const segments = splitHighlight(source, query);
    assert.ok(segments.some((segment) => segment.match && segment.text === query), `query ${query} keeps its literal text`);
    assert.equal(reconstruct(segments), source);
  }
  // "." must not behave like a regex wildcard.
  assert.equal(textMatches('abc', '.'), false);
  assert.equal(textMatches('abc', '*'), false);
  assert.equal(textMatches('abc', 'a.*c'), false);
  assert.equal(findMatches('a.b', '.').length, 1);
});

test('a non-matching query leaves the string as one unmatched segment', () => {
  assert.equal(textMatches('The quick brown fox', 'lazy'), false);
  assert.equal(countMatches('The quick brown fox', 'lazy'), 0);
  assert.deepEqual(splitHighlight('The quick brown fox', 'lazy'), [{ text: 'The quick brown fox', match: false }]);
  assert.deepEqual(splitHighlight('', 'lazy'), []);
});

test('expanding case-folds keep match offsets and highlights on the original text', () => {
  // `İ` lowercases to `i` + combining dot, so every offset after it used to
  // drift by one and slice the wrong characters.
  const source = 'İstanbul target and istanbul';
  assert.deepEqual(findMatches(source, 'target'), [{ start: 9, end: 15 }], 'offsets after İ point at the original word');
  assert.deepEqual(findMatches(source, 'istanbul'), [{ start: 20, end: 28 }]);
  assert.deepEqual(findMatches(source, 'İstanbul'), [{ start: 0, end: 8 }], 'the expanding folded form still matches');
  const segments = splitHighlight(source, 'İstanbul');
  assert.equal(reconstruct(segments), source);
  assert.deepEqual(segments.filter((segment) => segment.match).map((segment) => segment.text), ['İstanbul']);

  const targetSegments = splitHighlight(source, 'target');
  assert.equal(reconstruct(targetSegments), source);
  assert.ok(targetSegments.some((segment) => segment.match && segment.text === 'target'));
});

test('overlapping folded matches never produce overlapping original highlights', () => {
  const segments = splitHighlight('İİ', 'i');
  assert.equal(reconstruct(segments), 'İİ');
  assert.deepEqual(segments.filter((segment) => segment.match).map((segment) => segment.text), ['İ', 'İ']);
  assert.deepEqual(findMatches('AİB', 'i'), [{ start: 1, end: 2 }]);

  // A match that starts inside one character's expansion and ends inside the
  // next must not emit two overlapping original spans.
  assert.deepEqual(findMatches('İİİ', '\u0307i'), [{ start: 0, end: 2 }]);
  const overlapping = splitHighlight('İİÜ', '\u0307i');
  assert.equal(reconstruct(overlapping), 'İİÜ');
  assert.deepEqual(overlapping.filter((segment) => segment.match).map((segment) => segment.text), ['İİ']);
});

test('whole-string lowercasing preserves the Greek final sigma', () => {
  assert.deepEqual(findMatches('ΟΣ', 'ΟΣ'), [{ start: 0, end: 2 }]);
  assert.deepEqual(findMatches('ΤΕΛΟΣ', 'τελος'), [{ start: 0, end: 5 }]);
  const segments = splitHighlight('ΟΣ', 'ΟΣ');
  assert.equal(reconstruct(segments), 'ΟΣ');
  assert.deepEqual(segments.filter((segment) => segment.match).map((segment) => segment.text), ['ΟΣ']);
});

test('highlight segments always reconstruct the original text exactly', () => {
  const cases = [
    ['alpha beta alpha gamma ALPHA', 'alpha'],
    ['aaa', 'aa'],
    ['prefix middle suffix', 'middle'],
    ['no match here', 'zzz'],
    [' leading and trailing ', ' '],
    ['emoji 🙂 and text 🙂', '🙂'],
    ['', 'anything'],
  ];
  for (const [source, query] of cases) {
    const segments = splitHighlight(source, query);
    assert.equal(reconstruct(segments), source, `${JSON.stringify(source)} with ${JSON.stringify(query)}`);
  }
});

test('next and previous move through matching turns with wrap-around', () => {
  assert.equal(stepIndex(0, 3, 1), 1);
  assert.equal(stepIndex(1, 3, 1), 2);
  assert.equal(stepIndex(2, 3, 1), 0);
  assert.equal(stepIndex(0, 3, -1), 2);
  assert.equal(stepIndex(2, 3, -1), 1);
  assert.equal(stepIndex(0, 1, 1), 0);
  assert.equal(stepIndex(0, 1, -1), 0);
  assert.equal(stepIndex(0, 0, 1), 0);
  assert.equal(stepIndex(7, 3, 1), 2);
});

test('index.html and renderer.js wire the search field, count, and key handling', () => {
  assert.match(html, /<input id="transcript-search" type="search" placeholder="Find transcript…" aria-label="Find in transcript" autocomplete="off" spellcheck="false" \/>/);
  assert.match(html, /<span id="transcript-search-count"[^>]*aria-live="polite"[^>]*><\/span>/);
  const actionsStart = html.indexOf('<div class="transcript-actions">');
  const searchIndex = html.indexOf('id="transcript-search"');
  const firstButton = html.indexOf('id="slide-tracking-toggle"');
  assert.ok(actionsStart >= 0 && searchIndex > actionsStart && searchIndex < firstButton, 'search field sits before the existing buttons');
  assert.ok(html.indexOf('src="transcript-search.js"') < html.indexOf('src="renderer.js"'), 'helper loads before renderer.js');

  assert.match(renderer, /\$\('#transcript-search'\)/);
  assert.match(renderer, /transcriptSearchInput\.addEventListener\('input'/);
  assert.match(renderer, /transcriptSearchInput\.addEventListener\('keydown'/);
  assert.match(renderer, /event\.key === 'Escape'/);
  assert.match(renderer, /event\.key !== 'Enter'/);
  assert.match(renderer, /event\.shiftKey \? -1 : 1/);
  assert.match(renderer, /transcriptSearch\.splitHighlight/);
  assert.match(renderer, /mark\.className = 'transcript-match'/);
  assert.match(renderer, /classList\.add\('current'\)/);
  assert.match(renderer, /'No matches'/);
});
