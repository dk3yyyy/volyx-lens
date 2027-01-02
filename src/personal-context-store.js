const fs = require('fs');
const path = require('path');
const { createCredentialVault } = require('./credential-vault');

const KINDS = Object.freeze(['resume', 'jobDescription']);
const MAX_TEXT_CHARS = 50000;
const READ_BLOCK_MESSAGE = 'Personal context could not be read from disk. Repair or remove the saved file, then restart Volyx Lens before changing documents.';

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
  let plaintextUpgradeFailed = false;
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
      catch {
        // A damaged stored document must block any rewrite: save() omits it,
        // so silently normalising now would erase the only copy on disk.
        documents[kind] = null;
        const error = new Error('A saved personal context document could not be read.');
        error.code = 'personal_context_document_unreadable';
        loadError = loadError || error;
      }
    }
    // Older builds could leave a plaintext-fallback record on disk. Read it into
    // memory, then immediately rewrite it through save(): sealed when secure
    // storage works, memory-only when it does not, never plaintext again.
    if (persistedRecord.mode === 'plaintext-fallback' && !loadError) {
      try {
        save();
      } catch {
        // Keep the usable documents in memory, but do not claim the plaintext
        // record was replaced. A later successful save clears the warning.
        plaintextUpgradeFailed = true;
      }
    }
    return documents;
  }

  function save() {
    load();
    if (loadError) throw new Error(READ_BLOCK_MESSAGE);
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
    plaintextUpgradeFailed = false;
  }

  // Callers check this before mutating `documents`; the same guard in save()
  // stays as the last line of defence for any future write path. Checking
  // first keeps summary() and getEnabledDocuments() from reporting a change
  // that save() then refuses because the keyring vanished mid-session.
  function ensureWritable() {
    load();
    if (loadError) throw new Error(READ_BLOCK_MESSAGE);
    if (locked) throw new Error('Personal context is locked by the operating system.');
    if (persistedRecord && persistedRecord.mode === 'safeStorage' && !vault.isSecure()) {
      locked = true;
      throw new Error('Personal context is locked by the operating system. Unlock secure storage and restart Volyx Lens before changing documents.');
    }
  }

  function summary() {
    load();
    const securityStatus = vault.getSecurityStatus();
    // Even when safeStorage works now, the saved file can still be the legacy
    // plaintext record: either its upgrade failed or a damaged document blocked
    // the rewrite. Never describe that file as encrypted.
    const plaintextRemains = !!(persistedRecord && persistedRecord.mode === 'plaintext-fallback');
    const persistedValues = persistedRecord && persistedRecord.values && typeof persistedRecord.values === 'object' ? persistedRecord.values : {};
    const warning = loadError
      ? (loadError.code === 'personal_context_document_unreadable'
        ? 'A saved personal context document could not be read, so the file will not be overwritten. Repair or remove it, then restart Volyx Lens.'
        : 'The saved personal context could not be read, so it will not be overwritten. Repair or remove the file, then restart Volyx Lens.')
      : plaintextUpgradeFailed
        ? 'The saved personal context is still in plaintext because the secure rewrite failed. Restart Volyx Lens or save a change to retry.'
        : securityStatus.warning;
    const plaintextWarning = plaintextRemains && !/plaintext/i.test(warning || '')
      ? `${warning ? `${warning} ` : ''}The saved file still contains plaintext data.`
      : warning;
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
      secure: vault.isSecure() && !locked && !plaintextRemains && !plaintextUpgradeFailed,
      backend: locked ? 'locked-safeStorage' : ((plaintextRemains || plaintextUpgradeFailed) ? 'plaintext-fallback' : vault.backend()),
      warning: plaintextWarning,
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
