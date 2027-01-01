'use strict';

const {
  normalizeAnswerText,
  normalizeInlineParagraph,
  normalizeProseLine,
  parseFenceOpen,
  isFenceClose,
  findUnclosedInlineOpener,
  TABLE_ROW,
  INDENTED_CODE,
} = require('./answer-normalize');

// Normalising only at the end meant the answer visibly rewrote itself: raw tokens
// painted, then the finished text replaced them. Doing it as the stream arrives
// removes the substitution, but it has to follow the same rules as the
// whole-answer normaliser: fences (backtick and tilde), indented code, wrapped
// continuations, table rows, and inline code spans that open on one line and
// close on another. A chunk boundary can fall anywhere, so nothing is decided
// until its line has arrived; a line with an unresolved inline opener holds the
// paragraph until it ends, and the whole paragraph is then normalised together
// so every wrapped span (and any later candidate) is paired correctly.

function createStreamingNormalizer({ normalize = normalizeAnswerText } = {}) {
  let buffer = '';
  let emitted = '';
  let fence = null;
  let inIndentedCode = false;
  let previousLineBlank = true;
  let pending = null; // { lines: string[], indentedStart: boolean }: a paragraph with an unresolved inline span

  function flushPending(trailingNewline) {
    if (!pending) return '';
    const paragraph = pending.lines.join('\n');
    // normalizeAnswerText applied to an indented continuation line alone would
    // classify it as an indented code block. This pending block is known to be a
    // prose paragraph continuation, so run the inline paragraph normaliser.
    const normalized = pending.indentedStart
      ? normalizeInlineParagraph(pending.lines).join('\n')
      : normalize(paragraph);
    pending = null;
    return normalized + (trailingNewline ? '\n' : '');
  }

  function consumeLineNormal(line) {
    const blank = !line.trim();
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      previousLineBlank = blank;
      return line;
    }
    const open = parseFenceOpen(line);
    if (open) {
      fence = open;
      inIndentedCode = false;
      previousLineBlank = false;
      return line;
    }
    if (blank) {
      previousLineBlank = true;
      return line;
    }
    if (INDENTED_CODE.test(line) && (inIndentedCode || previousLineBlank)) {
      inIndentedCode = true;
      previousLineBlank = false;
      return line;
    }
    inIndentedCode = false;
    previousLineBlank = false;
    if (TABLE_ROW.test(line)) return line;
    // A line with an unresolved inline opener may close on a later line. Hold
    // its paragraph until a boundary so the whole-answer scanner pairs every
    // span, including later candidates after a stray backtick, a backtick in a
    // URL, or code on an indented paragraph continuation.
    if (findUnclosedInlineOpener(line)) {
      pending = { lines: [line], indentedStart: INDENTED_CODE.test(line) };
      return null;
    }
    return INDENTED_CODE.test(line) ? normalizeProseLine(line) : normalize(line);
  }

  function consumeLine(line) {
    if (!pending) return consumeLineNormal(line);
    // A fence, table row or blank line ends the paragraph: flush the held lines
    // before processing this line, even when it contains matching backticks.
    if (!line.trim() || parseFenceOpen(line) || TABLE_ROW.test(line)) {
      return `${flushPending(true)}${consumeLineNormal(line)}`;
    }
    pending.lines.push(line);
    previousLineBlank = false;
    return null;
  }

  function transformComplete(text) {
    // `text` ends with a newline, so the final split element is empty and the
    // loop restores every separator exactly. A buffered line returns null and
    // contributes no newline until its paragraph is flushed.
    const parts = text.split('\n');
    const last = parts.length - 1;
    let out = '';
    for (let index = 0; index < last; index += 1) {
      const transformed = consumeLine(parts[index]);
      if (transformed === null) continue;
      out += `${transformed}\n`;
    }
    return out;
  }

  return {
    // Feed a token; returns the normalised text that is now safe to paint, or ''
    // while the current line (or a held paragraph) is still incomplete.
    push(chunk) {
      const text = String(chunk == null ? '' : chunk);
      if (!text) return '';
      buffer += text;
      const cut = buffer.lastIndexOf('\n');
      if (cut === -1) return '';
      const complete = buffer.slice(0, cut + 1);
      buffer = buffer.slice(cut + 1);
      const out = transformComplete(complete);
      emitted += out;
      return out;
    },
    // Flush the trailing partial line (end of answer, error, or cancellation).
    finish() {
      let out = '';
      if (buffer) {
        const transformed = consumeLine(buffer);
        buffer = '';
        out += transformed === null ? flushPending(false) : transformed;
      } else if (pending) {
        // Every held line was complete, so restore the final line separator.
        out += flushPending(true);
      }
      emitted += out;
      return out;
    },
    // Everything painted so far, including the flushed tail.
    text() { return emitted; },
  };
}

module.exports = { createStreamingNormalizer };
