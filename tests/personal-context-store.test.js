const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPersonalContextStore } = require('../src/personal-context-store');

function temporaryDirectory() { return fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-lens-personal-context-')); }
function secureStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value) => Buffer.from(`sealed:${value}`, 'utf8'),
    decryptString: (buffer) => String(buffer).replace(/^sealed:/, ''),
  };
}

test('personal context is encrypted locally and public summaries expose no full document or path', () => {
  const directory = temporaryDirectory();
  const store = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() });
  const secretText = 'Joshua built reliable AI agents and automation systems.';
  const summary = store.importDocument('resume', { name: '/private/source/Joshua Resume.pdf', text: secretText });
  assert.equal(summary.documents.resume.name, 'Joshua Resume.pdf');
  assert.equal(summary.documents.resume.preview, secretText);
  assert.equal(summary.documents.resume.enabled, true);
  const persisted = fs.readFileSync(path.join(directory, 'personal-context.json'), 'utf8');
  assert.equal(persisted.includes(secretText), false);
  assert.equal(persisted.includes('/private/source'), false);
  assert.equal(store.getEnabledDocuments()[0].text, secretText);

  const disabled = store.setEnabled('resume', false);
  assert.equal(disabled.documents.resume.enabled, false);
  assert.equal(store.getEnabledDocuments().length, 0);
  assert.equal(store.removeDocument('resume').documents.resume.present, false);
});

test('locked encrypted personal context cannot be read, replaced, or erased', () => {
  const directory = temporaryDirectory();
  createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() })
    .importDocument('resume', { name: 'resume.txt', text: 'Private employment history' });
  const locked = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage(false) });
  const summary = locked.getSummary();
  assert.equal(summary.locked, true);
  assert.equal(summary.documents.resume.present, true);
  assert.equal(summary.documents.resume.preview, undefined);
  assert.deepEqual(locked.getEnabledDocuments(), []);
  assert.throws(() => locked.removeDocument('resume'), /locked/i);
  assert.throws(() => locked.importDocument('resume', { name: 'new.txt', text: 'replacement' }), /locked/i);
});

test('personal context copied from an incompatible app identity fails closed', () => {
  const directory = temporaryDirectory();
  createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() })
    .importDocument('resume', { name: 'resume.txt', text: 'Private employment history' });
  const incompatibleStorage = secureStorage();
  incompatibleStorage.decryptString = () => { throw new Error('wrong application identity'); };
  const locked = createPersonalContextStore({ userDataPath: directory, safeStorage: incompatibleStorage });
  const summary = locked.getSummary();
  assert.equal(summary.locked, true);
  assert.equal(summary.documents.resume.present, true);
  assert.deepEqual(locked.getEnabledDocuments(), []);
  assert.throws(() => locked.removeDocument('resume'), /locked/i);
});

test('an encrypted personal context survives the keyring disappearing mid-session', () => {
  const directory = temporaryDirectory();
  let available = true;
  const safeStorage = {
    isEncryptionAvailable: () => available,
    encryptString: (value) => Buffer.from(`sealed:${value}`, 'utf8'),
    decryptString: (buffer) => String(buffer).replace(/^sealed:/, ''),
  };
  const store = createPersonalContextStore({ userDataPath: directory, safeStorage });
  store.importDocument('resume', { name: 'resume.txt', text: 'Private employment history' });
  const file = path.join(directory, 'personal-context.json');
  const before = fs.readFileSync(file, 'utf8');
  const beforeRecord = JSON.parse(before);
  assert.equal(beforeRecord.mode, 'safeStorage');

  available = false;
  assert.throws(() => store.setEnabled('resume', false), /locked/i);
  assert.throws(() => store.removeDocument('resume'), /locked/i);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the sealed record must not be overwritten');

  const reopened = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() });
  assert.equal(reopened.getSummary().documents.resume.present, true);
  assert.equal(reopened.getSummary().locked, false);
  assert.equal(reopened.getEnabledDocuments()[0].text, 'Private employment history');
});

test('a keyring drop mid-session refuses the change without mutating the visible summary', () => {
  const directory = temporaryDirectory();
  const storage = secureStorage();
  const store = createPersonalContextStore({ userDataPath: directory, safeStorage: storage });
  store.importDocument('resume', { name: 'resume.txt', text: 'Private employment history' });
  storage.isEncryptionAvailable = () => false;

  assert.throws(() => store.importDocument('jobDescription', { name: 'jd.txt', text: 'New role text' }), /locked/i);
  assert.throws(() => store.setEnabled('resume', false), /locked/i);
  const summary = store.getSummary();
  assert.equal(summary.locked, true);
  assert.equal(summary.documents.resume.present, true);
  assert.equal(summary.documents.resume.enabled, true, 'the rejected enable change is not reported');
  assert.equal(summary.documents.jobDescription.present, false, 'the rejected document is not reported as present');
  assert.equal(summary.documents.resume.name, 'resume.txt', 'the earlier document is still what the summary shows');
});

test('a failed save leaves personal-context documents unchanged in memory', () => {
  const directory = temporaryDirectory();
  const store = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() });
  store.importDocument('resume', { name: 'resume.txt', text: 'Private employment history' });
  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('simulated disk failure'); };
  try {
    assert.throws(() => store.setEnabled('resume', false), /simulated disk failure/);
    assert.equal(store.getSummary().documents.resume.enabled, true);
    assert.equal(store.getEnabledDocuments().length, 1);
    assert.throws(() => store.removeDocument('resume'), /simulated disk failure/);
    assert.equal(store.getSummary().documents.resume.present, true);
    assert.equal(store.getEnabledDocuments().length, 1);
    assert.throws(() => store.importDocument('jobDescription', { name: 'jd.txt', text: 'New role text' }), /simulated disk failure/);
    assert.equal(store.getSummary().documents.jobDescription.present, false);
  } finally {
    fs.renameSync = originalRename;
  }
  store.setEnabled('resume', false);
  assert.equal(store.getSummary().documents.resume.enabled, false);
});

test('an unreadable personal-context file is never overwritten', () => {
  const directory = temporaryDirectory();
  const file = path.join(directory, 'personal-context.json');
  const original = '{ not valid json';
  fs.writeFileSync(file, original, { mode: 0o600 });
  const store = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() });
  assert.equal(store.getSummary().documents.resume.present, false);
  assert.match(store.getSummary().warning, /could not be read/i);
  assert.throws(() => store.importDocument('resume', { name: 'resume.txt', text: 'Private history' }), /could not be read/i);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('a legacy plaintext personal-context record is rewritten safely on load', () => {
  const directory = temporaryDirectory();
  const file = path.join(directory, 'personal-context.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    mode: 'plaintext-fallback',
    values: { resume: JSON.stringify({ kind: 'resume', name: 'resume.txt', text: 'Private employment history', enabled: true }) },
  }), { mode: 0o600 });
  const store = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() });
  const summary = store.getSummary();
  assert.equal(summary.documents.resume.present, true);
  const persisted = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(persisted, /Private employment history|plaintext-fallback/);
  assert.equal(JSON.parse(persisted).mode, 'safeStorage');
  const reopened = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() });
  assert.equal(reopened.getEnabledDocuments()[0].text, 'Private employment history');
});

test('a legacy plaintext record is scrubbed even when secure storage is unavailable', () => {
  const directory = temporaryDirectory();
  const file = path.join(directory, 'personal-context.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    mode: 'plaintext-fallback',
    values: { resume: JSON.stringify({ kind: 'resume', name: 'resume.txt', text: 'Private employment history', enabled: true }) },
  }), { mode: 0o600 });
  const store = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage(false) });
  const summary = store.getSummary();
  assert.equal(summary.documents.resume.present, true, 'the document remains usable for this session');
  const persisted = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(persisted, /Private employment history|plaintext-fallback/);
  assert.equal(JSON.parse(persisted).mode, 'memory-only');
});

test('a damaged stored document blocks rewrites and keeps the original file intact', () => {
  const directory = temporaryDirectory();
  const file = path.join(directory, 'personal-context.json');
  const original = JSON.stringify({
    version: 1,
    mode: 'plaintext-fallback',
    values: {
      resume: JSON.stringify({ kind: 'resume', name: 'resume.txt', text: 'Private employment history', enabled: true }),
      jobDescription: '{ not valid document json',
    },
  });
  fs.writeFileSync(file, original, { mode: 0o600 });
  const store = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() });
  const summary = store.getSummary();
  assert.equal(summary.documents.resume.present, true, 'the intact document stays readable');
  assert.equal(summary.documents.jobDescription.present, false);
  assert.equal(summary.secure, false, 'the unrewritten plaintext record is not reported as encrypted');
  assert.equal(summary.backend, 'plaintext-fallback');
  assert.match(summary.warning, /could not be read/i);
  assert.match(summary.warning, /plaintext/i);
  assert.match(summary.warning, /restart Volyx Lens/i);
  assert.throws(() => store.importDocument('jobDescription', { name: 'jd.txt', text: 'Replacement role' }), /restart Volyx Lens/i);
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'the plaintext record is not rewritten and the damaged document is not erased');
});

test('a failed plaintext upgrade reports the remaining plaintext until a save succeeds', () => {
  const directory = temporaryDirectory();
  const file = path.join(directory, 'personal-context.json');
  const original = JSON.stringify({
    version: 1,
    mode: 'plaintext-fallback',
    values: { resume: JSON.stringify({ kind: 'resume', name: 'resume.txt', text: 'Private employment history', enabled: true }) },
  });
  fs.writeFileSync(file, original, { mode: 0o600 });
  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('simulated upgrade failure'); };
  let summary;
  try {
    const store = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() });
    summary = store.getSummary();
    assert.equal(summary.documents.resume.present, true, 'the document remains usable for this session');
    assert.equal(summary.secure, false, 'plaintext on disk is not reported as secure');
    assert.equal(summary.backend, 'plaintext-fallback');
    assert.match(summary.warning, /plaintext/i);
    assert.match(summary.warning, /restart Volyx Lens/i);
    assert.equal(fs.readFileSync(file, 'utf8'), original, 'the failed upgrade leaves the original record');
  } finally {
    fs.renameSync = originalRename;
  }

  // Once a later rewrite succeeds, the warning clears and the record is sealed.
  const reopened = createPersonalContextStore({ userDataPath: directory, safeStorage: secureStorage() });
  const after = reopened.setEnabled('resume', false);
  assert.equal(after.secure, true);
  assert.equal(after.backend, 'safeStorage');
  assert.doesNotMatch(after.warning || '', /plaintext/i);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).mode, 'safeStorage');
});
