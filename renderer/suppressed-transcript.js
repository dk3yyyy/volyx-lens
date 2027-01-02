// State and attachment rules for hidden You lines in the live transcript.
//
// Loaded as a plain script by the renderer and required directly by tests, the
// same way renderer/transcript-search.js is. Keeping these rules pure makes the
// null-link and repeated-event cases testable without a DOM.
(function exposeSuppressedTranscript(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.volyxLensSuppressedTranscript = api;
})(typeof window !== 'undefined' ? window : null, () => {
  const MAX_ENTRIES = 200;

  function normalize(event, index = 0) {
    const text = String((event && event.text) || '').trim();
    if (!text) return null;
    const id = typeof event.id === 'string' && event.id ? event.id : null;
    return {
      id,
      restoreIndex: id ? null : index,
      duplicateOf: Number.isFinite(event.duplicateOf) ? event.duplicateOf : null,
      reason: String((event && event.reason) || '').slice(0, 40),
      text,
      ts: Number.isFinite(event.ts) ? event.ts : Date.now(),
    };
  }

  function normalizeEntries(entries) {
    if (!Array.isArray(entries)) return [];
    return entries.map((entry, index) => normalize(entry, index)).filter(Boolean).slice(-MAX_ENTRIES);
  }

  // A repeated event for the same line updates the existing entry. A later
  // event without a link must not erase an earlier null -> number correction.
  function upsert(entries, event) {
    const list = Array.isArray(entries) ? entries.slice() : [];
    const suppressed = normalize(event, list.length);
    if (!suppressed) return list;
    const duplicateIndex = list.findIndex((entry) => (
      suppressed.id ? entry.id === suppressed.id : entry.restoreIndex === suppressed.restoreIndex
        && entry.ts === suppressed.ts && entry.text === suppressed.text
    ));
    if (duplicateIndex === -1) {
      list.push(suppressed);
    } else {
      const previous = list[duplicateIndex];
      list[duplicateIndex] = {
        ...previous,
        ...suppressed,
        duplicateOf: suppressed.duplicateOf == null ? previous.duplicateOf : suppressed.duplicateOf,
      };
    }
    return list.length > MAX_ENTRIES ? list.slice(-MAX_ENTRIES) : list;
  }

  // A hidden line attaches only to the saved turn it names. Id-less rows
  // (partials, gaps, standalone markers) must never match duplicateOf null.
  function markersForTurn(entries, turn) {
    if (!Array.isArray(entries) || !turn || turn.id === null || turn.id === undefined) return [];
    return entries.filter((entry) => entry.duplicateOf !== null
      && entry.duplicateOf !== undefined
      && entry.duplicateOf === turn.id);
  }

  // Entries whose linked turn is present attach to it; the rest are kept as
  // standalone markers in time order, exactly once.
  function standaloneEntries(entries, turns) {
    if (!Array.isArray(entries)) return [];
    const ids = new Set((Array.isArray(turns) ? turns : [])
      .map((turn) => turn && turn.id)
      .filter((id) => id !== null && id !== undefined));
    return entries.filter((entry) => entry.duplicateOf === null
      || entry.duplicateOf === undefined
      || !ids.has(entry.duplicateOf));
  }

  return { MAX_ENTRIES, normalize, normalizeEntries, upsert, markersForTurn, standaloneEntries };
});
