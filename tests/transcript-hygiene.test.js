'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { buildSttVocab, buildSttTermList, looksLikeHallucination, filterTranscript, extractDomainTerms, BASE_STT_VOCAB } = require('../src/transcript-hygiene');
const { createSTT } = require('../src/stt');
const { runWhisperCli } = require('../src/offline-stt');

test('looksLikeHallucination drops whisper silence artifacts', () => {
  for (const s of ['', '   ', '👍👍', 'thanks for watching', 'Thank you for watching!', 'thank you for listening', 'please like and subscribe', 'subscribe to my channel', 'like and subscribe']) {
    assert.equal(looksLikeHallucination(s), true, JSON.stringify(s));
  }
});

test('looksLikeHallucination keeps real speech, including short meeting turns', () => {
  for (const s of ['Tell me about your experience with Kubernetes.', 'The budget is forty two thousand three hundred and ten dollars.', 'Okay, I think we should move forward.', 'hello', 'Thanks for the update.', 'You', 'Thank you.', 'Thank you very much.', 'Bye-bye.', 'bye bye', 'See you next time.', 'Please subscribe to the roadmap doc.']) {
    assert.equal(looksLikeHallucination(s), false, JSON.stringify(s));
  }
});

test('extractDomainTerms keeps names, acronyms, and model ids, in order, deduped', () => {
  const terms = extractDomainTerms('Optum EKS Terraform AWS SRE nova-3 nova-3 gpt-4o-mini-transcribe');
  assert.deepEqual(terms, ['Optum', 'EKS', 'Terraform', 'AWS', 'SRE', 'nova-3', 'gpt-4o-mini-transcribe']);
  // All-lowercase words without digits (e.g. a lowercase "deepgram") are
  // deliberately not extracted — they are indistinguishable from common words.
  assert.deepEqual(extractDomainTerms('deepgram whisper'), []);
});

test('extractDomainTerms excludes stop words and number words', () => {
  const terms = extractDomainTerms('The budget is forty two thousand three hundred and ten dollars for the new FY26 plan.');
  for (const t of terms) {
    assert.notEqual(t.toLowerCase(), 'the');
    assert.notEqual(t.toLowerCase(), 'forty');
    assert.notEqual(t.toLowerCase(), 'dollars');
  }
  assert.ok(terms.includes('FY26'), 'acronym with a digit is kept');
});

test('buildSttVocab prioritizes personal terms over the generic base and caps the total length', () => {
  const vocab = buildSttVocab({ personalContext: 'Optum EKS Terraform AWS SRE nova-3 gpt-4o-mini-transcribe'.repeat(20) });
  assert.ok(vocab.startsWith('Optum'));
  assert.ok(vocab.includes('nova-3'));
  assert.ok(vocab.length <= 900);
  assert.ok(!/, $/.test(vocab), 'no dangling comma');
});

test('personal-context vocabulary builders distinguish realtime and batch limits', () => {
  const personalContext = Array.from({ length: 80 }, (_, index) => `Term${String(index + 1).padStart(2, '0')}`).join(' ');
  const realtimeTerms = buildSttTermList({ personalContext, base: '' });
  assert.equal(realtimeTerms.length, 40, 'realtime accepts only 40 document-derived terms');
  assert.equal(realtimeTerms.at(-1), 'Term40');

  const batchTerms = buildSttVocab({ personalContext, base: '' }).split(', ');
  assert.equal(batchTerms.length, 60, 'batch keeps up to 60 document-derived terms before the character cap');
  assert.equal(batchTerms.at(-1), 'Term60');

  const longContext = Array.from({ length: 80 }, (_, index) => `DocumentTerm${String(index + 1).padStart(2, '0')}${'x'.repeat(24)}`).join(' ');
  const cappedBatchTerms = buildSttVocab({ personalContext: longContext, base: '' });
  assert.ok(cappedBatchTerms.length > 0 && cappedBatchTerms.length <= 900, 'batch vocabulary stays within 900 characters');
});

test('buildSttVocab with empty context returns the base vocabulary', () => {
  assert.equal(buildSttVocab({}), BASE_STT_VOCAB);
  assert.equal(buildSttVocab({ personalContext: '' }), BASE_STT_VOCAB);
});

test('buildSttVocab includes custom vocabulary and still caps the prompt', () => {
  const vocab = buildSttVocab({ customVocabulary: 'Volyx Lens, Parakeet', personalContext: 'Optum EKS' });
  assert.match(vocab, /Volyx Lens/);
  assert.match(vocab, /Parakeet/);
  assert.match(vocab, /Optum/);
  assert.ok(vocab.length <= 900);
});

test('buildSttVocab keeps long custom vocabularies ahead of generic seeds', () => {
  const custom = Array.from({ length: 80 }, (_, index) => `Custom${index}-${'x'.repeat(20)}`).join(', ');
  const vocab = buildSttVocab({ customVocabulary: custom, maxChars: 900 });
  assert.ok(vocab.startsWith('Custom0-'));
  assert.ok(!vocab.includes('Custom79-'));
  assert.ok(!vocab.includes('meeting, transcription'));
});

test('buildSttTermList prioritizes custom vocabulary over generic base terms', () => {
  const terms = buildSttTermList({ customVocabulary: 'Volyx Lens, Parakeet', personalContext: 'Optum EKS', limit: 2 });
  assert.deepEqual(terms, ['Volyx Lens', 'Parakeet']);
});

test('both STT seed paths keep meaningful two-character custom hints', () => {
  const terms = buildSttTermList({ customVocabulary: 'AI, Q3, X1', limit: 3 });
  assert.deepEqual(terms, ['AI', 'Q3', 'X1'], 'the realtime term list does not re-apply a three-character floor');
  const vocab = buildSttVocab({ customVocabulary: 'AI, Q3', personalContext: '' });
  assert.ok(vocab.startsWith('AI, Q3'), 'the batch prompt keeps the same terms');
});

test('filterTranscript returns empty for artifacts and trimmed text otherwise', () => {
  assert.equal(filterTranscript('  Thank you for watching. '), '');
  assert.equal(filterTranscript('  hello there  '), 'hello there');
});

async function whisperFixture() {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'volyx-lens-hygiene-test-'));
  const executable = path.join(dir, 'whisper-cli');
  const model = path.join(dir, 'model.bin');
  await fs.promises.writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await fs.promises.writeFile(model, 'model');
  return { dir, executable, model, env: { VOLYX_LENS_WHISPER_CLI: executable, VOLYX_LENS_WHISPER_MODEL: model } };
}

test('offline whisper adapter passes the domain-term seed as --prompt', async () => {
  const item = await whisperFixture();
  let sawPrompt = false;
  try {
    await runWhisperCli({
      executable: item.executable,
      model: item.model,
      wav: Buffer.from('RIFF-test'),
      prompt: 'gpt-realtime-whisper, nova-3',
      spawnImpl(executable, args) {
        const index = args.indexOf('--prompt');
        sawPrompt = index !== -1 && args[index + 1] === 'gpt-realtime-whisper, nova-3';
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => child.emit('close', null, 'SIGKILL');
        const outputPrefix = args[args.indexOf('--output-file') + 1];
        setImmediate(async () => {
          await fs.promises.writeFile(`${outputPrefix}.txt`, 'local transcript');
          child.emit('close', 0, null);
        });
        return child;
      },
    });
    assert.equal(sawPrompt, true);
  } finally { await fs.promises.rm(item.dir, { recursive: true, force: true }); }
});

test('createSTT forwards the vocab prompt to the OpenAI and offline adapters', async () => {
  const item = await whisperFixture();
  const seen = [];
  try {
    const openaiStt = createSTT({ apiKeys: { openai: 'k' } }, {
      env: {},
      vocab: 'nova-3, EKS',
      openAITranscribe: async (key, wav, model, prompt) => { seen.push(['openai', prompt]); return 'real text'; },
    });
    const offlineStt = createSTT({ transcription: { offlineEnabled: true }, apiKeys: {} }, {
      env: item.env,
      vocab: 'nova-3, EKS',
      offlineTranscribe: async (wav, options) => { seen.push(['offline', options.prompt]); return 'real text'; },
    });
    await openaiStt.transcribe(Buffer.alloc(4000, 1));
    await offlineStt.transcribe(Buffer.alloc(4000, 1));
    assert.deepEqual(seen, [['openai', 'nova-3, EKS'], ['offline', 'nova-3, EKS']]);
  } finally { await fs.promises.rm(item.dir, { recursive: true, force: true }); }
});

test('createSTT drops whisper silence artifacts instead of emitting phantom rows', async () => {
  const stt = createSTT({ apiKeys: { openai: 'k' } }, {
    env: {},
    openAITranscribe: async () => 'Thank you for watching.',
  });
  const result = await stt.transcribe(Buffer.alloc(4000, 1));
  assert.deepEqual(result, { text: '', provider: 'openai' });
});

test('real transcribeOpenAI uploads the audio file and forwards the vocab prompt', async () => {
  const originalLoad = Module._load;
  const createCalls = [];
  let uploaded;
  Module._load = function load(request, parent, isMain) {
    if (request === 'openai') {
      return class FakeOpenAI {
        static toFile = async (wav, filename, options) => { uploaded = { wav, filename, options }; return { kind: 'file' }; };
        constructor() {
          this.audio = { transcriptions: { create: async (body) => { createCalls.push(body); return { text: 'hello world' }; } } };
        }
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const stt = createSTT({ apiKeys: { openai: 'k' } }, { env: {}, vocab: 'nova-3, EKS' });
    const result = await stt.transcribe(Buffer.alloc(4000, 1));
    assert.deepEqual(result, { text: 'hello world', provider: 'openai' });
    assert.equal(uploaded.filename, 'audio.wav');
    assert.deepEqual(uploaded.options, { type: 'audio/wav' });
    assert.equal(createCalls.length, 1);
    assert.deepEqual(createCalls[0].file, { kind: 'file' });
    assert.equal(createCalls[0].model, 'gpt-4o-mini-transcribe');
    assert.equal(createCalls[0].prompt, 'nova-3, EKS');
  } finally {
    Module._load = originalLoad;
  }
});

test('real transcribeOpenAI omits the prompt when no vocab is configured', async () => {
  const originalLoad = Module._load;
  const createCalls = [];
  Module._load = function load(request, parent, isMain) {
    if (request === 'openai') {
      return class FakeOpenAI {
        static toFile = async () => ({ kind: 'file' });
        constructor() {
          this.audio = { transcriptions: { create: async (body) => { createCalls.push(body); return { text: 'hello world' }; } } };
        }
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const stt = createSTT({ apiKeys: { openai: 'k' } }, { env: {} });
    await stt.transcribe(Buffer.alloc(4000, 1));
    assert.equal('prompt' in createCalls[0], false);
  } finally {
    Module._load = originalLoad;
  }
});

test('buildSttTermList merges base and personal-context terms without duplicates', () => {
  const terms = buildSttTermList({
    personalContext: 'I work on Volyx Lens with DeepSeek and TypeScript at Acme. volyx again, deepseek once more.',
  });
  assert.ok(terms.length > 0);
  const lower = terms.map((term) => term.toLowerCase());
  assert.equal(new Set(lower).size, lower.length, 'no duplicate terms whatever the casing');
  assert.ok(lower.includes('volyx'), 'domain names from personal context are kept');
  assert.ok(lower.includes('deepseek'));
  assert.ok(terms.length <= 40, 'the list stays inside what providers accept');
  for (const term of terms) {
    assert.ok(term.length <= 40, 'a term is never a paragraph');
    assert.doesNotMatch(term, /[,\n]/, 'no separators leak into a single term');
  }
});

test('buildSttTermList honours a limit and drops tokens too short to help', () => {
  const terms = buildSttTermList({ personalContext: '', limit: 5 });
  assert.equal(terms.length, 5);
  assert.ok(terms.every((term) => term.length >= 3));
});

test('the realtime pipeline seeds the same vocabulary the batch path uses', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(main, /buildSttTermList/);
  assert.match(main, /vocab: buildSttTermList\(\{\s*personalContext:/);
  assert.match(main, /getEnabledDocuments\(\)/);
});

test('personal names win the cap before generic words do', () => {
  const personal = Array.from({ length: 45 }, (_, index) => `Project${String.fromCharCode(65 + index)}Alpha`).join(' ');
  const terms = buildSttTermList({ personalContext: personal, limit: 10 });
  assert.equal(terms.length, 10);
  assert.ok(
    terms.every((term) => /^Project[A-Z]Alpha$/.test(term)),
    'a recognizer miss on a name matters more than on a generic word',
  );
});
