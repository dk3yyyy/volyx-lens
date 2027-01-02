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
  // copies so no character in the query can become a pattern, then maps the
  // folded offsets back to the original string: lowercasing `İ` expands to two
  // UTF-16 units, which used to shift every later highlight/count boundary.
  function findMatches(text, query) {
    const needle = normalizeQuery(query).toLowerCase();
    const source = String(text == null ? '' : text);
    if (!needle) return [];
    // Use whole-string lowercasing so context-sensitive rules (final sigma:
    // "ΟΣ" -> "ος", not "οσ") match exactly as before. The per-character walk
    // only builds the folded-offset -> original-offset map; when the lengths
    // agree the whole-string result is used directly.
    const whole = source.toLowerCase();
    const unitStart = [];
    const unitEnd = [];
    let originalIndex = 0;
    let foldedLength = 0;
    for (const character of source) {
      const folded = character.toLowerCase();
      for (let unit = 0; unit < folded.length; unit += 1) {
        unitStart.push(originalIndex);
        unitEnd.push(originalIndex + character.length);
      }
      originalIndex += character.length;
      foldedLength += folded.length;
    }
    let haystack = whole;
    if (foldedLength !== whole.length) {
      haystack = '';
      for (const character of source) haystack += character.toLowerCase();
    }
    const matches = [];
    let from = 0;
    let previousEnd = -1;
    while (from <= haystack.length - needle.length) {
      const index = haystack.indexOf(needle, from);
      if (index === -1) break;
      from = index + needle.length;
      const start = unitStart[index];
      const end = unitEnd[from - 1];
      // A single original character can fold into several units that contain
      // more than one match; keep only non-overlapping spans of the original.
      if (start === undefined || end === undefined || start < previousEnd) continue;
      matches.push({ start, end });
      previousEnd = end;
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
