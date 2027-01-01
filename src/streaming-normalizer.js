'use strict';

const {
  normalizeAnswerText,
  normalizeProseLine,
  parseFenceOpen,
  isFenceClose,
  findUnclosedInlineOpener,
  findClosingRun,
  TABLE_ROW,
  INDENTED_CODE,
} = require('./answer-normalize');

// Normalising only at the end meant the answer visibly rewrote itself: raw tokens
// painted, then the finished text replaced them. Doing it as the stream arrives
// removes the substitution, but it has to follow the same line rules as the
// whole-answer normaliser: fences (backtick and tilde), indented code, wrapped
// continuations, table rows, and inline code spans that open on one line and
// close on another. A chunk boundary can fall anywhere, so nothing is decided
// until its line (and, for an open code span, its closing line) has arrived.

function createStreamingNormalizer({ normalize = normalizeAnswerText } = {}) {
  let buffer = '';
  let emitted = '';
  let fence = null;
  let inIndentedCode = false;
  let previousLineBlank = true;
  let pending = null; // { width, lines, firstOutput }: an inline code span open across lines

  function abortPending() {
    if (!pending) return '';
    const { lines } = pending;
    pending = null;
    return lines.map((line) => normalizeProseLine(line)).join('\n');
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

    const opener = findUnclosedInlineOpener(line);
    if (opener) {
      pending = {
        width: opener.width,
        lines: [line],
        firstOutput: normalizeProseLine(line.slice(0, opener.index)) + line.slice(opener.index),
      };
      return null;
    }
    if (INDENTED_CODE.test(line)) return normalizeProseLine(line);
    return normalize(line);
  }

  function consumeLine(line) {
    if (!pending) return consumeLineNormal(line);

    const close = findClosingRun(line, 0, pending.width);
    if (!line.trim() || parseFenceOpen(line) || TABLE_ROW.test(line)) {
      // The paragraph (or block) ended before the opener was matched, so the
      // backtick run was literal prose. Normalise the held lines the same way
      // the whole-answer normaliser does.
      if (close === -1) {
        const flushed = abortPending();
        return `${flushed}\n${consumeLineNormal(line)}`;
      }
    }
    if (close === -1) {
      pending.lines.push(line);
      previousLineBlank = false;
      return null;
    }
    const rawMiddle = pending.lines.slice(1);
    const output = pending.firstOutput
      + (rawMiddle.length ? `\n${rawMiddle.join('\n')}` : '')
      + `\n${line.slice(0, close + pending.width)}${normalizeProseLine(line.slice(close + pending.width))}`;
    pending = null;
    previousLineBlank = false;
    return output;
  }

  function transformComplete(text) {
    // `text` ends with a newline, so the final split element is empty and the
    // loop restores every separator exactly. A buffered line returns null and
    // contributes no newline until its block is emitted.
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
    // while the current line (or an open inline span) is still incomplete.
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
    // Flush the trailing partial line (end of answer, or cancellation).
    finish() {
      let out = '';
      if (buffer) {
        const transformed = consumeLine(buffer);
        buffer = '';
        out += transformed === null ? abortPending() : transformed;
      } else if (pending) {
        out += abortPending();
      }
      emitted += out;
      return out;
    },
    // Everything painted so far, including the flushed tail.
    text() { return emitted; },
  };
}

module.exports = { createStreamingNormalizer };
