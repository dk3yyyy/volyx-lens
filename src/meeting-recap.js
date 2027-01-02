const RECAP_SINGLE_REQUEST_CHARACTERS = 48000;
const RECAP_CHUNK_CHARACTERS = 12000;
const MAX_RECAP_CHUNKS = 12;
// Safety bounds for the exported helpers. A transcript is already bounded by
// MAX_RECORD_TURNS at capture time, but direct callers can ask for tiny chunks
// or a single sampled part. These keep the work finite and predictable.
const MAX_RECAP_SPLIT_CHUNKS = 4096;
const MIN_RECAP_CHUNK_CHARACTERS = 1;
// Natural-boundary cuts are accepted from this fraction of the budget upward.
// The chunk-count cap below has to account for the shorter cuts, or a
// newline-heavy transcript can still produce more chunks than the cap.
const RECAP_NATURAL_BOUNDARY_RATIO = 0.6;

function positiveInteger(value, fallback) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number > 0 ? Math.max(MIN_RECAP_CHUNK_CHARACTERS, number) : fallback;
}

function transcriptText(turns) {
  return (Array.isArray(turns) ? turns : [])
    .map((turn) => {
      const text = String((turn && turn.text) || '').trim();
      if (!text) return '';
      return `${turn.channel === 'you' ? 'You' : 'Them'}: ${text}`;
    })
    .filter(Boolean)
    .join('\n');
}

function splitBounded(text, maxCharacters) {
  const source = String(text || '').trim();
  if (!source) return [];
  // Non-positive/NaN budgets used to make the loop push empty chunks until the
  // array threw a RangeError. Fall back to the normal chunk size instead.
  const requested = positiveInteger(maxCharacters, RECAP_CHUNK_CHARACTERS);
  // Raise the effective budget when the transcript would otherwise need more
  // than MAX_RECAP_SPLIT_CHUNKS chunks, so a tiny budget cannot materialize
  // millions of strings only for evenlySample() to discard almost all of them.
  // Each cut consumes at least RECAP_NATURAL_BOUNDARY_RATIO of the budget, so
  // sizing the budget for that worst case keeps the chunk count within the cap.
  const budget = Math.max(requested, Math.ceil(source.length / (MAX_RECAP_SPLIT_CHUNKS * RECAP_NATURAL_BOUNDARY_RATIO)));
  const chunks = [];
  let remaining = source;
  while (remaining.length > budget) {
    let cut = remaining.lastIndexOf('\n', budget);
    if (cut < budget * RECAP_NATURAL_BOUNDARY_RATIO) cut = remaining.lastIndexOf(' ', budget);
    if (cut < budget * RECAP_NATURAL_BOUNDARY_RATIO) cut = budget;
    // Always advance at least one character, even for pathological input.
    if (!(cut > 0)) cut = 1;
    const chunk = remaining.slice(0, cut).trim();
    if (chunk) chunks.push(chunk);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function evenlySample(chunks, maximum) {
  const source = Array.isArray(chunks) ? chunks : [];
  const limit = positiveInteger(maximum, 0);
  if (!limit || source.length <= limit) return source.slice(0, limit);
  // With one sampled part there is no interval to spread across; keep the
  // first chunk rather than dividing by (maximum - 1) and picking undefined.
  if (limit === 1) return [source[0]];
  const selected = [];
  for (let index = 0; index < limit; index += 1) {
    const sourceIndex = Math.round(index * (source.length - 1) / (limit - 1));
    selected.push(source[sourceIndex]);
  }
  return selected;
}

function planMeetingRecap(turns, {
  singleRequestCharacters = RECAP_SINGLE_REQUEST_CHARACTERS,
  chunkCharacters = RECAP_CHUNK_CHARACTERS,
  maxChunks = MAX_RECAP_CHUNKS,
} = {}) {
  const text = transcriptText(turns);
  const singleLimit = positiveInteger(singleRequestCharacters, RECAP_SINGLE_REQUEST_CHARACTERS);
  if (text.length <= singleLimit) {
    return { requiresChunking: false, sourceCharacters: text.length, chunks: text ? [text] : [], sampled: false, requestCount: text ? 1 : 0 };
  }
  const allChunks = splitBounded(text, chunkCharacters);
  const chunks = evenlySample(allChunks, positiveInteger(maxChunks, MAX_RECAP_CHUNKS));
  return {
    requiresChunking: true,
    sourceCharacters: text.length,
    chunks,
    sampled: chunks.length < allChunks.length,
    requestCount: chunks.length + 1,
  };
}

module.exports = {
  RECAP_SINGLE_REQUEST_CHARACTERS,
  RECAP_CHUNK_CHARACTERS,
  MAX_RECAP_CHUNKS,
  MAX_RECAP_SPLIT_CHUNKS,
  transcriptText,
  splitBounded,
  evenlySample,
  planMeetingRecap,
};
