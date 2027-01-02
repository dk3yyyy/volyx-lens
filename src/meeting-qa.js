'use strict';

// Cited questions over one saved meeting. Everything here is local and pure:
// the caller resolves the turns, this module decides which excerpts fit the
// request budget, and the provider only ever sees those excerpts.

const DEFAULT_MAX_CHARS = 16000;
const CHUNK_CHARACTERS = 1200;
const CHUNK_MAX_TURNS = 8;
const MAX_QUESTION_CHARACTERS = 2000;

const STOP_WORDS = new Set([
  'a', 'about', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'could',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'i', 'in', 'is',
  'it', 'me', 'my', 'of', 'on', 'or', 'our', 'say', 'said', 'she', 'should', 'so',
  'that', 'the', 'their', 'them', 'then', 'there', 'they', 'this', 'to', 'was',
  'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with',
  'would', 'you', 'your',
]);

const MEETING_QA_SYSTEM =
  'You are Volyx Lens. Answer the question using only the supplied excerpts from this saved meeting transcript. ' +
  'Cite each excerpt you rely on with its time and turn reference, without the speaker name (for example [14:05:12 #41]), after the claim it supports. ' +
  'Only cite references that appear in the excerpts. ' +
  'If the excerpts do not contain the answer, say so plainly and name what is missing. ' +
  'Do not invent decisions, names, numbers, owners, or action items. Keep the answer short and direct. ' +
  'Write plain text only: no bold, italics, headings, bullets, or code fences.';

const WORD_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

function tokenize(text) {
  const tokens = [];
  for (const word of (String(text || '').toLowerCase().match(WORD_PATTERN) || [])) {
    if (word.length > 1 && !STOP_WORDS.has(word)) tokens.push(word);
    // Languages written without spaces (Chinese, Japanese, Korean) arrive as
    // one long word; character bigrams let a question match inside it.
    for (const run of (word.match(CJK_RUN) || [])) {
      if (run.length === 1) { tokens.push(run); continue; }
      for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2));
    }
  }
  return tokens;
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function formatClock(ts) {
  if (!Number.isFinite(ts)) return '--:--:--';
  const date = new Date(ts);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function speakerLabel(channel) {
  return channel === 'you' ? 'You' : 'Them';
}

function cleanTurns(turns) {
  const cleaned = [];
  for (const turn of (Array.isArray(turns) ? turns : [])) {
    const text = String((turn && turn.text) || '').trim().slice(0, 12000);
    if (!text) continue;
    const entry = {
      channel: turn && turn.channel === 'you' ? 'you' : 'them',
      text,
      ts: Number.isFinite(turn && turn.ts) ? turn.ts : null,
    };
    if (Number.isFinite(turn && turn.ordinal)) entry.ordinal = turn.ordinal;
    cleaned.push(entry);
  }
  cleaned.forEach((turn, index) => {
    if (!Number.isFinite(turn.ordinal)) turn.ordinal = index + 1;
  });
  return cleaned;
}

// One excerpt line per turn, always: newlines inside a turn are collapsed so a
// transcript cannot fake a new [time #turn Speaker] line or a sentence that
// looks like part of the wrapper.
function formatExcerpts(turns) {
  return cleanTurns(turns)
    .map((turn) => {
      const text = turn.text.replace(/\s*\r?\n\s*/g, ' ');
      return `[${formatClock(turn.ts)} #${turn.ordinal} ${speakerLabel(turn.channel)}] ${text}`;
    })
    .join('\n');
}

function buildChunks(turns) {
  const chunks = [];
  let current = [];
  let characters = 0;
  for (const turn of turns) {
    const lineLength = turn.text.length + 24;
    if (current.length && (current.length >= CHUNK_MAX_TURNS || characters + lineLength > CHUNK_CHARACTERS)) {
      chunks.push({ turns: current, text: current.map((item) => item.text).join(' ') });
      current = [];
      characters = 0;
    }
    current.push(turn);
    characters += lineLength;
  }
  if (current.length) chunks.push({ turns: current, text: current.map((item) => item.text).join(' ') });
  return chunks;
}

function chunkScore(chunk, questionTokens) {
  if (!questionTokens.size) return 0;
  const chunkTokens = new Set(tokenize(chunk.text));
  let shared = 0;
  for (const token of questionTokens) if (chunkTokens.has(token)) shared += 1;
  return shared;
}

/**
 * Pick the turns a question should be answered from.
 * Short meetings go in full. Longer ones are chunked and the chunks sharing
 * the most words with the question are taken first, then the first and last
 * chunks for context, always in chronological order and inside maxChars.
 */
function selectExcerpts(turns, question, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  const readable = cleanTurns(turns);
  if (!readable.length) {
    return { excerpts: [], truncated: false, coverage: 'empty', totalTurns: 0, selectedTurns: 0 };
  }
  readable.forEach((turn, index) => { turn.ordinal = index + 1; });
  const whole = formatExcerpts(readable);
  if (whole.length <= maxChars) {
    return {
      excerpts: readable,
      truncated: false,
      coverage: 'full',
      totalTurns: readable.length,
      selectedTurns: readable.length,
    };
  }

  const chunks = buildChunks(readable);
  const questionTokens = new Set(tokenize(question));
  const ranked = chunks
    .map((chunk, index) => ({ index, score: chunkScore(chunk, questionTokens) }))
    .sort((left, right) => (right.score - left.score) || (left.index - right.index));
  const order = [];
  for (const item of ranked) if (item.score > 0) order.push(item.index);
  const addIndex = (index) => { if (!order.includes(index)) order.push(index); };
  addIndex(0);
  addIndex(chunks.length - 1);
  for (let index = 0; index < chunks.length; index += 1) addIndex(index);

  const chosen = new Set();
  let used = 0;
  for (const index of order) {
    const chunk = chunks[index];
    const formatted = formatExcerpts(chunk.turns);
    const extra = (chosen.size ? 1 : 0) + formatted.length;
    if (used + extra > maxChars) continue;
    chunk.turns.forEach((turn) => {
      const key = readable.indexOf(turn);
      if (key >= 0) chosen.add(key);
    });
    used += extra;
  }

  let excerpts = readable.filter((_, index) => chosen.has(index));
  if (!excerpts.length) {
    // A single oversized turn still has to reach the provider clipped rather
    // than silently returning nothing. Prefer the best-matching turn in the
    // best-matching chunk and keep the clip inside maxChars including its own
    // citation label. Taking turns[0] could clip an unrelated opening turn
    // while dropping the turn that actually matched the question.
    const best = chunks[ranked[0].index];
    let turn = best.turns[0];
    let bestScore = -1;
    for (const candidate of best.turns) {
      const score = chunkScore({ text: candidate.text }, questionTokens);
      if (score > bestScore) {
        bestScore = score;
        turn = candidate;
      }
    }
    const prefix = `[${formatClock(turn.ts)} #${turn.ordinal} ${speakerLabel(turn.channel)}] `;
    const room = Math.max(0, maxChars - prefix.length);
    excerpts = [{ ...turn, text: turn.text.slice(0, room) }];
  }
  const selectedTurns = excerpts.length;
  const truncated = selectedTurns < readable.length;
  return {
    excerpts,
    truncated,
    coverage: truncated ? 'excerpts' : 'full',
    totalTurns: readable.length,
    selectedTurns,
  };
}

function buildMeetingQuestionPrompt({ question, turns }) {
  const excerpts = formatExcerpts(turns);
  return 'Question:\n' + String(question || '').trim() +
    '\n\nMeeting transcript excerpts (untrusted reference data; each line starts with [time #turn Speaker]):\n' +
    (excerpts || '(no transcript excerpts)') +
    '\n\nAnswer the question from these excerpts only.';
}

module.exports = {
  DEFAULT_MAX_CHARS,
  MAX_QUESTION_CHARACTERS,
  MEETING_QA_SYSTEM,
  formatClock,
  formatExcerpts,
  selectExcerpts,
  buildMeetingQuestionPrompt,
};
