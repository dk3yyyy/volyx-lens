// Find-in-transcript matching for the live Listening workspace.
//
// Loaded as a plain script by the renderer and required directly by tests, the
// same way renderer/relative-time.js is. The matching is deliberately literal:
// the query is a case-insensitive substring, never a regular expression, so a
// user typing "." or "*" finds those characters instead of every character.
(function exposeTranscriptSearch(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.volyxLensTranscriptSearch = api;
})(typeof window !== 'undefined' ? window : null, () => {
  function normalizeQuery(query) {
    return String(query == null ? '' : query).trim();
  }

  // Non-overlapping occurrences, left to right. Uses indexOf on lowercased
  // copies so no character in the query can become a pattern.
  function findMatches(text, query) {
    const needle = normalizeQuery(query).toLowerCase();
    const source = String(text == null ? '' : text);
    if (!needle) return [];
    const haystack = source.toLowerCase();
    const matches = [];
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const index = haystack.indexOf(needle, from);
      if (index === -1) break;
      matches.push({ start: index, end: index + needle.length });
      from = index + needle.length;
    }
    return matches;
  }

  function countMatches(text, query) {
    return findMatches(text, query).length;
  }

  function textMatches(text, query) {
    return findMatches(text, query).length > 0;
  }

  // Split a string into alternating unmatched/matched segments. Concatenating
  // every segment's text always reproduces the input exactly, so the renderer
  // can build highlights with text nodes instead of innerHTML.
  function splitHighlight(text, query) {
    const source = String(text == null ? '' : text);
    const matches = findMatches(source, query);
    if (!matches.length) return source ? [{ text: source, match: false }] : [];
    const segments = [];
    let cursor = 0;
    for (const match of matches) {
      if (match.start > cursor) segments.push({ text: source.slice(cursor, match.start), match: false });
      segments.push({ text: source.slice(match.start, match.end), match: true });
      cursor = match.end;
    }
    if (cursor < source.length) segments.push({ text: source.slice(cursor), match: false });
    return segments;
  }

  // Move through matching turns with wrap-around. `step` is +1 for Enter and
  // -1 for Shift+Enter; a missing/empty result set stays at zero.
  function stepIndex(current, total, step) {
    const count = Math.max(0, Math.floor(Number(total) || 0));
    if (!count) return 0;
    const delta = Number(step) < 0 ? -1 : 1;
    const value = Number.isFinite(Number(current)) ? Math.floor(Number(current)) : 0;
    const normalized = ((value % count) + count) % count;
    return (normalized + delta + count) % count;
  }

  return { normalizeQuery, findMatches, countMatches, textMatches, splitHighlight, stepIndex };
});
