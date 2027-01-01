const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildSttTermList, buildSttVocab } = require('../src/transcript-hygiene');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const prompts = fs.readFileSync(path.join(root, 'src', 'prompts.js'), 'utf8');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');

test('Settings exposes local resume and job-description import, preview, enable, and removal controls', () => {
  for (const id of ['context-resume-enabled', 'context-jobDescription-enabled', 'context-resume-preview', 'context-jobDescription-preview', 'context-storage-status']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /PDF, DOCX, TXT, or Markdown/);
  assert.match(html, /5 MB maximum/);
  assert.match(renderer, /volyxLens\.personalContextImport\(kind\)/);
  assert.match(renderer, /volyxLens\.personalContextSetEnabled\(kind, event\.target\.checked\)/);
  assert.match(renderer, /window\.confirm/);
  assert.match(renderer, /preview\.textContent = documentState\.preview/);
});

test('personal-context controls disclose automatic answer excerpt egress', () => {
  const disclosure = 'Relevant excerpts are sent when an answer is generated, including Auto-assist if enabled.';
  for (const source of [html, renderer, readme]) {
    assert.ok(source.includes(disclosure), `Personal Context copy must say: ${disclosure}`);
    assert.doesNotMatch(source, /Relevant excerpts are sent only when you request an answer\.|only when you run an answer action/, 'Personal Context copy must not limit excerpt egress to explicit answer requests');
  }
  assert.ok(renderer.includes('Your response provider receives selected context when an answer is generated, including Auto-assist if enabled.'), 'onboarding must disclose automatic answer generation');
  assert.match(main, /runFeature\('auto-assist', question\)/, 'detected questions must be able to invoke Auto-assist automatically');
  assert.match(prompts, /['"]auto-assist['"]:\s*\{[\s\S]*?usesPersonalContext:\s*true/, 'Auto-assist must use personal context');
});

test('personal-context storage status preserves secure, locked, and plaintext states', () => {
  assert.match(html, /Extracted text is stored locally and protected by safeStorage\/Keychain where available\./);
  assert.match(renderer, /Extracted text is encrypted with safeStorage \/ macOS Keychain\./);
  assert.match(renderer, /extracted text uses a local 0600 plaintext fallback/);
});

test('personal-context controls disclose route-specific vocabulary limits and local fallback', () => {
  const disclosure = [
    'Realtime transcription can seed providers and models that support recognition hints with up to 40 document-derived names and product terms when the session starts.',
    'Batch transcription can attach up to 60 document-derived names and product terms, subject to a 900-character cap, to later audio requests.',
    'Local speech keeps those terms on this device unless cloud fallback is enabled.',
  ];
  for (const source of [html, renderer, readme]) {
    for (const sentence of disclosure) assert.ok(source.includes(sentence), `Personal Context copy must say: ${sentence}`);
    for (const stale of [
      'up to 40 names and product terms from them also seed transcription vocabulary',
      'may be sent to your configured transcription provider when Listening starts',
      'Realtime transcription seeds the configured provider with up to 40',
      'Local speech keeps those terms on this device.',
    ]) assert.equal(source.includes(stale), false, `Personal Context copy must not say: ${stale}`);
  }
});

test('personal-context IPC is narrow and file paths remain in the main process', () => {
  assert.match(preload, /personalContextImport: \(kind\) => ipcRenderer\.invoke\('personal-context:import', kind\)/);
  assert.doesNotMatch(preload, /personalContextImport: \([^)]*path/i);
  assert.match(main, /dialog\.showOpenDialog\(win/);
  assert.match(main, /parseContextDocument\(\{ filePath, buffer: await fs\.promises\.readFile\(filePath\) \}\)/);
  assert.match(main, /handleTrusted\('personal-context:remove'/);
});

test('Settings refreshes to the locked state after a rejected personal-context change', () => {
  const helperStart = renderer.indexOf('async function refreshPersonalContextSummary()');
  assert.ok(helperStart > 0, 'the summary refresh helper exists');
  const helper = renderer.slice(helperStart, helperStart + 300);
  assert.match(helper, /personalContext = await volyxLens\.personalContextGet\(\);/);
  assert.match(helper, /renderPersonalContext\(\);/);
  for (const message of [
    'The document could not be imported.',
    'The document could not be removed.',
    'Personal context could not be updated.',
  ]) {
    const at = renderer.indexOf(message);
    assert.ok(at > 0, message);
    assert.match(renderer.slice(at, at + 320), /await refreshPersonalContextSummary\(\);/,
      'the summary is refreshed after this rejected change');
  }
});

test('answer generation discloses and safely injects only selected personal context', () => {
  assert.match(main, /buildPersonalContext\(personalContextStore\.getEnabledDocuments\(\)/);
  assert.match(main, /contextSources: personalContext\.sources/);
  assert.match(main, /const baseSystem = \[def\.system, rulesBlock, personalContext\.systemRules\]/);
  assert.match(main, /const system = `\$\{baseSystem\}\\n\\n\$\{SOURCE_UNCERTAINTY_RULE\}\\n\\n\$\{UNTRUSTED_INPUT_RULE\}\\n\\n\$\{PLAIN_TEXT_OUTPUT_RULE\}`/);
  assert.match(renderer, /Personal context selected:/);
  assert.match(renderer, /Response provider:/);
  assert.match(renderer, /Fallback provider/);
});
