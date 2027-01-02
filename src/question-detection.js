const QUESTION_START = /^(?:who|what|when|where|why|how|which|whose|can|could|would|will|do|does|did|is|are|was|were|have|has|had|should|may|might|tell me|walk me through|explain|describe)\b/i;
const EMBEDDED_QUESTION = /\b(?:i(?:'d| would) like to know|i want to know|could you|can you|would you|tell me|walk me through|explain)\b/i;
const MAX_QUESTION_CHARS = 500;

function cleanQuestion(text) {
  // Normalize whitespace only. Truncating before detection would drop the
  // question stem (the word that raises confidence) from long turns.
  return String(text || '').trim().replace(/\s+/g, ' ');
}

function questionCandidate(text) {
  const clean = cleanQuestion(text);
  if (!clean) return null;
  const sentences = clean.split(/(?<=[.!?])\s+/).filter(Boolean);
  return (sentences[sentences.length - 1] || clean).trim();
}

function detectQuestion(text) {
  const candidate = questionCandidate(text);
  if (!candidate) return null;
  const words = candidate.match(/[\p{L}\p{N}']+/gu) || [];
  if (words.length < 3) return null;
  const questionLike = candidate.endsWith('?') || QUESTION_START.test(candidate) || EMBEDDED_QUESTION.test(candidate);
  if (!questionLike) return null;
  return truncateQuestion(candidate);
}

// Rough local confidence heuristic (0..1) used to gate opt-in automatic
// answers. Explicit question words and a closing question mark raise the
// score; long run-on turns lower it. Manual "Draft answer" is unaffected.
function estimateQuestionConfidence(text) {
  const candidate = questionCandidate(text);
  if (!candidate) return 0;
  let score = 0;
  if (candidate.endsWith('?')) score += 0.5;
  if (QUESTION_START.test(candidate)) score += 0.4;
  if (EMBEDDED_QUESTION.test(candidate)) score += 0.2;
  const words = candidate.match(/[\p{L}\p{N}']+/gu) || [];
  if (words.length >= 3) score += 0.1;
  if (words.length > 28) score -= 0.15;
  return Math.min(1, Math.max(0, score));
}

// Keep the detected question within the bubble's display budget without
// cutting the stem off. The head keeps the leading question word (which drives
// confidence) and the tail keeps the closing punctuation, so the returned text
// still scores like the full candidate when auto-answer re-checks confidence.
function truncateQuestion(candidate) {
  const text = String(candidate || '');
  if (text.length <= MAX_QUESTION_CHARS) return text;
  const marker = ' … ';
  const tailLength = 80;
  const headLength = MAX_QUESTION_CHARS - marker.length - tailLength;
  return `${text.slice(0, headLength).trimEnd()}${marker}${text.slice(-tailLength).trimStart()}`;
}

module.exports = { detectQuestion, cleanQuestion, questionCandidate, estimateQuestionConfidence, truncateQuestion, MAX_QUESTION_CHARS };
