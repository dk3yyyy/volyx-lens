'use strict';

// Answer text is model output, so it needs a guarantee, not a request. The
// prompt asks for no em dashes and straight quotes (see answer-style.js), but a
// model will still occasionally emit them, and an em dash is the most visible
// tell that a paragraph came out of a model.
//
// The hard constraint is every span that has to stay byte-exact. A fenced block
// can hold a real string, "--flag" is a CLI argument, and 1-2 may be a range the
// user is about to run. The same is true of an inline code span, an indented
// code block, and a URL: the renderer shows inline code as code and the Copy
// button hands the user the raw text, so a rewritten command is worse than a
// stray dash. Those spans are copied through untouched and only the prose
// between them is rewritten.

const EM_DASH = '\u2014';
const EN_DASH = '\u2013';

// A dash directly between two digits is a numeric range, and a comma there
// would read as "2019, 2020" (two items) instead of a span. Lookarounds make
// chains such as 2019–2020–2021 convert in one pass; a consuming pattern would
// skip the second dash because it shares a digit with the first match.
const DIGIT_RANGE_DASH = /(?<=\d)[\u2014\u2013](?=\d)/g;

const ANY_DASH = /[\u2014\u2013]/g;
const CURLY_DOUBLE_QUOTES = /[\u201C\u201D]/g;
const CURLY_SINGLE_QUOTES = /[\u2018\u2019]/g;

// A fence opens with three or more backticks or tildes at the start of a line,
// optionally indented (models indent fences inside list items), optionally
// followed by a language tag or other info string. A backtick fence's info
// string may not contain a backtick, which is how CommonMark tells a fence from
// a prose line that opens with an inline code span. Tilde fences allow backticks
// in their info string.
function parseFenceOpen(line) {
  const match = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(String(line).replace(/\r$/, ''));
  if (!match) return null;
  const marker = match[1];
  if (marker[0] === '`' && match[2].includes('`')) return null;
  return { char: marker[0], width: marker.length };
}

// A fence closes on a line that is nothing but the same fence character and
// whitespace. The closing run must be at least as long as the opening one, so a
// three-backtick line inside a four-backtick fence is content, not a delimiter.
function isFenceClose(line, fence) {
  if (!fence) return false;
  const trimmed = String(line).trim();
  if (trimmed.length < fence.width) return false;
  for (const character of trimmed) {
    if (character !== fence.char) return false;
  }
  return true;
}

// A markdown table row: pipes at both ends. Column padding is significant, and
// a lone dash cell is an empty placeholder rather than punctuation, so the
// whole row is copied through. Running the prose rules over it would turn
// "| Owner | — |" into "| Owner | , |" and collapsing doubled spaces would
// destroy the column alignment.
const TABLE_ROW = /^[ \t]*\|.*\|[ \t]*\r?$/;

// A URL runs from its scheme to the next whitespace. A dash inside a path or a
// query string is part of the address, so it is never prose punctuation.
const URL_TOKEN = /https?:\/\/\S*/gi;

// Indented code is four spaces or a tab. The pattern alone is not enough: a
// four-space line is also what a wrapped paragraph or a list continuation looks
// like, and Markdown itself will not start an indented code block in the middle
// of a paragraph. Line context decides; see normalizeAnswerText.
const INDENTED_CODE = /^(?: {4,}|\t)/;

// Replacing a dash with ", " can leave artifacts behind: " ,", ",,", "  ", and
// ", .". Each rule only shortens the string, so iterating to a fixed point
// always terminates and keeps the whole function idempotent.
const COLLAPSE_RULES = [
  [/[ \t]+,/g, ','], // "one , two" -> "one, two"
  [/,{2,}/g, ','], // "one,, two" -> "one, two"
  [/ {2,}/g, ' '], // "one,  two" -> "one, two"
  [/, \./g, '.'], // "one, ." -> "one."
];

function collapseArtifacts(text) {
  let out = text;
  for (;;) {
    const before = out;
    for (const [pattern, replacement] of COLLAPSE_RULES) {
      out = out.replace(pattern, replacement);
    }
    if (out === before) return out;
  }
}

// Only prose is rewritten. `text` here is one run of a line that contains no
// protected span, so the rules cannot reach into code or a URL.
function normalizeProse(text) {
  let out = text.replace(DIGIT_RANGE_DASH, '-');
  out = out.replace(ANY_DASH, ', ');
  out = out.replace(CURLY_DOUBLE_QUOTES, '"').replace(CURLY_SINGLE_QUOTES, "'");
  return collapseArtifacts(out);
}

// An inline code span opens on a run of backticks and closes on a run of the
// same width, so a wider run (used when the code itself contains backticks) is
// inline code too, not a fence. Fences are matched line by line before a line is
// segmented, and their content is never segmented, so a run seen here is never a
// fence delimiter.
function nextBacktickRun(body, from) {
  const index = body.indexOf('`', from);
  if (index === -1) return null;
  let end = index + 1;
  while (body[end] === '`') end += 1;
  return { index, width: end - index };
}

// The closing delimiter has to be a run of exactly the same width as the
// opener, which is why "`a``b`" closes on the last backtick instead of the
// middle of the double run. An opener with no matching closer is a literal
// backtick, not code.
function findClosingRun(body, from, width) {
  let index = body.indexOf('`', from);
  while (index !== -1) {
    let end = index + 1;
    while (body[end] === '`') end += 1;
    if (end - index === width) return index;
    index = body.indexOf('`', end);
  }
  return -1;
}

function urlIntervals(text) {
  const intervals = [];
  URL_TOKEN.lastIndex = 0;
  let match;
  while ((match = URL_TOKEN.exec(text)) !== null) {
    intervals.push([match.index, match.index + match[0].length]);
  }
  return intervals;
}

// The first backtick run on this line that is outside a URL and has no same-line
// closer. It may still be closed by a later line; the paragraph scanner below
// pairs all spans once the paragraph is complete, so a later candidate with a
// closer is still found even when this first run was a literal backtick.
function findUnclosedInlineOpener(body) {
  const urls = urlIntervals(body);
  const inUrl = (position) => urls.some(([start, end]) => position >= start && position < end);
  let position = 0;
  while (position < body.length) {
    const tick = nextBacktickRun(body, position);
    if (!tick) return null;
    if (inUrl(tick.index)) {
      position = tick.index + tick.width;
      continue;
    }
    const close = findClosingRun(body, tick.index + tick.width, tick.width);
    if (close === -1) return { index: tick.index, width: tick.width };
    position = close + tick.width;
  }
  return null;
}

// Normalise prose across one paragraph (lines already known to be prose). Inline
// code spans may wrap across a line break, so backtick runs are paired over the
// whole paragraph: an opener with no matching run is a literal backtick and the
// scan moves on to later candidates, which keeps a stray backtick from hiding a
// valid wider span. URLs and leading indentation are copied through untouched;
// backticks inside a URL never open code.
function normalizeInlineParagraph(paragraphLines) {
  const text = paragraphLines.join('\n');
  if (text === '') return paragraphLines;
  const mark = (array, start, end) => {
    const from = Math.max(0, start);
    const to = Math.min(text.length, end);
    for (let index = from; index < to; index += 1) array[index] = 1;
  };

  const indentationIntervals = [];
  let lineStart = 0;
  for (const line of paragraphLines) {
    const indent = /^[ \t]*/.exec(line)[0].length;
    if (indent > 0) indentationIntervals.push([lineStart, lineStart + indent]);
    lineStart += line.length + 1;
  }
  const urls = urlIntervals(text);
  // Scan code spans with URLs provisionally protected: a URL token wins over
  // backticks inside it when the URL starts first. Once a code span is found,
  // any URL that started inside it is cut off at the span's closer; otherwise
  // its whitespace-delimited match would cover backticks of a later code span
  // on the same line ("`https://example.com`/`a—b`") and leave that span open
  // to prose rewriting.
  const clipUrlsToSpan = (spanStart, spanEnd) => {
    for (const span of urls) {
      if (span[0] > spanStart && span[0] < spanEnd) span[1] = Math.min(span[1], spanEnd);
    }
  };
  const isProvisional = (position) => {
    if (indentationIntervals.some(([start, end]) => position >= start && position < end)) return true;
    return urls.some(([start, end]) => position >= start && position < end);
  };

  const codeSpans = [];
  let position = 0;
  while (position < text.length) {
    const tick = text.indexOf('`', position);
    if (tick === -1) break;
    let runEnd = tick + 1;
    while (text[runEnd] === '`') runEnd += 1;
    const width = runEnd - tick;
    if (isProvisional(tick)) {
      position = runEnd;
      continue;
    }
    let search = runEnd;
    let close = -1;
    while (search < text.length) {
      const candidate = text.indexOf('`', search);
      if (candidate === -1) break;
      let candidateEnd = candidate + 1;
      while (text[candidateEnd] === '`') candidateEnd += 1;
      if (candidateEnd - candidate === width) {
        close = candidate;
        break;
      }
      search = candidateEnd;
    }
    if (close === -1) {
      position = runEnd;
      continue;
    }
    codeSpans.push([tick, close + width]);
    clipUrlsToSpan(tick, close + width);
    position = close + width;
  }

  // A URL that starts inside a code span is already protected by that span.
  // Its whitespace-delimited match must not reach past the closing backtick
  // into adjacent prose ("`https://example.com`—done").
  const protectedChars = new Uint8Array(text.length);
  for (const [start, end] of indentationIntervals) mark(protectedChars, start, end);
  for (const [start, end] of codeSpans) mark(protectedChars, start, end);
  for (const [start, end] of urls) {
    if (!codeSpans.some(([spanStart, spanEnd]) => start >= spanStart && start < spanEnd)) {
      mark(protectedChars, start, end);
    }
  }

  let out = '';
  let index = 0;
  while (index < text.length) {
    if (protectedChars[index] || text[index] === '\n') {
      out += text[index];
      index += 1;
      continue;
    }
    let end = index;
    while (end < text.length && text[end] !== '\n' && !protectedChars[end]) end += 1;
    out += normalizeProse(text.slice(index, end));
    index = end;
  }
  return out.split('\n');
}

// Normalise one prose line in isolation (its indentation is preserved).
function normalizeProseLine(line) {
  return normalizeInlineParagraph([line])[0];
}

/**
 * Rewrite model prose so it follows the answer style: no em/en dashes, straight
 * quotes only. Fenced code blocks (delimiters and language tag included),
 * inline code spans, indented code blocks, markdown table rows, and URLs are
 * guaranteed to survive byte for byte. Non-string input is returned as-is.
 *
 * @param {unknown} text
 * @returns {unknown} the normalised text, or the original value when not a string
 */
function normalizeAnswerText(text) {
  if (typeof text !== 'string') return text;
  if (text === '') return '';

  const lines = text.split('\n');
  // Classify every line as protected (fenced code, indented code, table row),
  // blank, or prose first. Prose lines of one paragraph are then normalised
  // together so inline code spans can cross a line break.
  const kinds = new Array(lines.length);
  let openFence = null;
  // An indented code block stays open across blank lines and ends at the next
  // line that is not indented, the way Markdown reads it.
  let inIndentedCode = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (openFence) {
      kinds[i] = 'protected';
      if (isFenceClose(line, openFence)) openFence = null;
      continue;
    }

    const open = parseFenceOpen(line);
    if (open) {
      openFence = open;
      inIndentedCode = false;
      kinds[i] = 'protected';
      continue;
    }

    if (line.trim() === '') {
      kinds[i] = 'blank';
      continue;
    }

    // Only a blank line (or the start of the text) can open an indented code
    // block: Markdown does not let one interrupt a paragraph, so a four-space
    // line right after prose is a wrapped continuation, and a list continuation
    // looks identical. Both are normalised as prose, which is also how the
    // renderer treats them.
    if (INDENTED_CODE.test(line) && (inIndentedCode || i === 0 || lines[i - 1].trim() === '')) {
      inIndentedCode = true;
      kinds[i] = 'protected';
      continue;
    }
    inIndentedCode = false;

    // Column padding and a lone dash cell are table structure, not prose.
    if (TABLE_ROW.test(line)) {
      kinds[i] = 'protected';
      continue;
    }
    kinds[i] = 'prose';
  }

  const output = [];
  for (let i = 0; i < lines.length;) {
    if (kinds[i] !== 'prose') {
      output.push(lines[i]);
      i += 1;
      continue;
    }
    let end = i;
    while (end < lines.length && kinds[end] === 'prose') end += 1;
    for (const line of normalizeInlineParagraph(lines.slice(i, end))) output.push(line);
    i = end;
  }

  // Joining the original line separators back means fences (and prose lines
  // already in the right shape) are byte-identical to the input, including CRLF
  // line endings and trailing whitespace.
  return output.join('\n');
}

module.exports = {
  normalizeAnswerText,
  normalizeProseLine,
  normalizeInlineParagraph,
  parseFenceOpen,
  isFenceClose,
  findUnclosedInlineOpener,
  findClosingRun,
  TABLE_ROW,
  INDENTED_CODE,
};
