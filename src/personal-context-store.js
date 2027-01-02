const fs = require('fs');
const path = require('path');
const { createCredentialVault } = require('./credential-vault');

const KINDS = Object.freeze(['resume', 'jobDescription']);
const MAX_TEXT_CHARS = 50000;

function normalizeDocument(kind, document = {}) {
  if (!KINDS.includes(kind)) throw new Error('Unsupported personal-context document type.');
  const text = String(document.text || '').slice(0, MAX_TEXT_CHARS).trim();
  if (!text) throw new Error('The selected document did not contain readable text.');
  return {
    kind,
    name: path.basename(String(document.name || (kind === 'resume' ? 'Resume' : 'Job description'))).slice(0, 180),
    text,
    enabled: document.enabled !== false,
    importedAt: String(document.importedAt || new Date().toISOString()).slice(0, 40),
    truncated: !!document.truncated,
    characters: text.length,
  };
}

function createPersonalContextStore({ userDataPath, safeStorage }) {
  const file = path.join(userDataPath, 'personal-context.json');
  const vault = createCredentialVault(safeStorage);
  let loaded = false;
  let loadError = null;
  let documents = {};
  let persistedRecord = null;
  let locked = false;

  function load() {
    if (loaded) return documents;
    loaded = true;
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (!error || error.code !== 'ENOENT') loadError = error || new Error('Personal context could not be read.');
      return documents;
    }
    try {
      persistedRecord = JSON.parse(raw);
    } catch (error) {
      loadError = error || new Error('Personal context could not be read.');
      persistedRecord = null;
      return documents;
    }
    if (!persistedRecord || typeof persistedRecord !== 'object' || Array.isArray(persistedRecord)) {
      loadError = new Error('Personal context file is not a valid record.');
      persistedRecord = null;
      return documents;
    }
    const openedRecord = vault.openWithStatus(persistedRecord);
    locked = !!(persistedRecord && persistedRecord.mode === 'safeStorage'
      && (!vault.isSecure() || openedRecord.failedNames.length));
    const opened = openedRecord.values;
    for (const kind of KINDS) {
      if (!opened[kind]) continue;
      try { documents[kind] = normalizeDocument(kind, JSON.parse(opened[kind])); }
      catch { documents[kind] = null; }
    }
    // Older builds could leave a plaintext-fallback record on disk. Read it into
    // memory, then immediately rewrite it through save(): sealed when secure
    // storage works, memory-only when it does not, never plaintext again.
    if (persistedRecord.mode === 'plaintext-fallback') {
      try { save(); } catch { /* loaded documents remain usable for this session */ }
    }
    return documents;
  }

  function save() {
    load();
    if (loadError) throw new Error('Personal context could not be read from disk. Fix or remove the saved file before changing documents.');
    if (locked) throw new Error('Personal context is locked by the operating system. Unlock secure storage and restart Volyx Lens before changing documents.');
    if (persistedRecord && persistedRecord.mode === 'safeStorage' && !vault.isSecure()) {
      // Never replace a sealed record with an empty memory-only one: when the
      // keyring disappears mid-session the documents are still recoverable once
      // it returns, but overwriting now would destroy them permanently.
      locked = true;
      throw new Error('Personal context is locked by the operating system. Unlock secure storage and restart Volyx Lens before changing documents.');
    }
    const values = {};
    for (const kind of KINDS) {
      if (documents[kind]) values[kind] = JSON.stringify(documents[kind]);
    }
    const record = vault.seal(values);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, file);
    try { fs.chmodSync(file, 0o600); } catch {}
    persistedRecord = record;
    locked = record.mode === 'safeStorage' && !vault.isSecure();
  }

  // Callers check this before mutating `documents`; the same guard in save()
  // stays as the last line of defence for any future write path. Checking
  // first keeps summary() and getEnabledDocuments() from reporting a change
  // that save() then refuses because the keyring vanished mid-session.
  function ensureWritable() {
    load();
    if (loadError) throw new Error('Personal context could not be read from disk. Fix or remove the saved file before changing documents.');
    if (locked) throw new Error('Personal context is locked by the operating system.');
    if (persistedRecord && persistedRecord.mode === 'safeStorage' && !vault.isSecure()) {
      locked = true;
      throw new Error('Personal context is locked by the operating system. Unlock secure storage and restart Volyx Lens before changing documents.');
    }
  }

  function summary() {
    load();
    const securityStatus = vault.getSecurityStatus();
    const persistedValues = persistedRecord && persistedRecord.values && typeof persistedRecord.values === 'object' ? persistedRecord.values : {};
    const warning = loadError
      ? 'The saved personal context could not be read, so it will not be overwritten.'
      : securityStatus.warning;
    return {
      documents: Object.fromEntries(KINDS.map((kind) => {
        const document = documents[kind];
        const lockedPresent = locked && !!persistedValues[kind];
        return [kind, document ? {
          present: true,
          name: document.name,
          enabled: document.enabled,
          importedAt: document.importedAt,
          characters: document.characters,
          truncated: document.truncated,
          preview: document.text.slice(0, 500),
        } : { present: lockedPresent, enabled: false, name: lockedPresent ? 'Saved document' : '' }];
      })),
      secure: vault.isSecure() && !locked,
      backend: locked ? 'locked-safeStorage' : vault.backend(),
      warning,
      locked,
    };
  }

  // Persist first, then publish the changed documents to memory: a failed write
  // must not leave the session showing a change that never reached disk.
  function commit(nextDocuments) {
    const previous = documents;
    documents = nextDocuments;
    try {
      save();
    } catch (error) {
      documents = previous;
      throw error;
    }
  }

  return {
    importDocument(kind, document) {
      ensureWritable();
      commit({ ...documents, [kind]: normalizeDocument(kind, document) });
      return summary();
    },
    removeDocument(kind) {
      if (!KINDS.includes(kind)) throw new Error('Unsupported personal-context document type.');
      ensureWritable();
      const nextDocuments = { ...documents };
      delete nextDocuments[kind];
      commit(nextDocuments);
      return summary();
    },
    setEnabled(kind, enabled) {
      if (!KINDS.includes(kind)) throw new Error('Unsupported personal-context document type.');
      ensureWritable();
      if (!documents[kind]) throw new Error('Import the document before enabling it.');
      commit({ ...documents, [kind]: { ...documents[kind], enabled: !!enabled } });
      return summary();
    },
    getEnabledDocuments() {
      load();
      if (locked) return [];
      return KINDS.map((kind) => documents[kind]).filter((document) => document && document.enabled).map((document) => ({ ...document }));
    },
    getSummary: summary,
    file,
  };
}

module.exports = { createPersonalContextStore, normalizeDocument, KINDS, MAX_TEXT_CHARS };
