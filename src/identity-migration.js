const fs = require('node:fs');
const path = require('node:path');

const FILES = Object.freeze([
  { source: 'volyx-lens-data.json', destination: 'volyx-lens-data.json' },
  { source: 'personal-context.json', destination: 'personal-context.json' },
]);
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const NO_FOLLOW = fs.constants.O_NOFOLLOW || 0;

function hasSymlinkComponent(target) {
  const resolved = path.resolve(target);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const component of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      return true;
    }
  }
  return false;
}

function isCanonicalDirectory(directory) {
  try {
    if (hasSymlinkComponent(directory)) return false;
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return fs.realpathSync.native(directory) === path.resolve(directory);
  } catch {
    return false;
  }
}

function copyRegularFileNoFollow(source, destination, maxBytes) {
  let sourceFd = null;
  let destinationFd = null;
  let destinationCreated = false;
  let complete = false;
  try {
    sourceFd = fs.openSync(source, fs.constants.O_RDONLY | NO_FOLLOW);
    const sourceStat = fs.fstatSync(sourceFd);
    if (!sourceStat.isFile() || sourceStat.size > maxBytes) return false;

    destinationFd = fs.openSync(
      destination,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW,
      0o600,
    );
    destinationCreated = true;
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, sourceStat.size)));
    let position = 0;
    while (position < sourceStat.size) {
      const bytesRead = fs.readSync(sourceFd, buffer, 0, Math.min(buffer.length, sourceStat.size - position), position);
      if (!bytesRead) throw new Error('Legacy data ended before its validated size.');
      let written = 0;
      while (written < bytesRead) written += fs.writeSync(destinationFd, buffer, written, bytesRead - written);
      position += bytesRead;
    }
    fs.fchmodSync(destinationFd, 0o600);
    fs.fsyncSync(destinationFd);
    complete = true;
    return true;
  } catch {
    return false;
  } finally {
    if (sourceFd !== null) try { fs.closeSync(sourceFd); } catch {}
    if (destinationFd !== null) try { fs.closeSync(destinationFd); } catch {}
    if (destinationCreated && !complete && !hasSymlinkComponent(path.dirname(destination))) {
      try { fs.unlinkSync(destination); } catch {}
    }
  }
}

// Bounded read of a regular, non-symlink JSON object. Used both to validate an
// existing destination before touching the legacy copy and to read the legacy
// file without loading arbitrarily large data into memory.
function readJsonObjectNoFollow(filePath, maxBytes) {
  let fd = null;
  try {
    if (hasSymlinkComponent(filePath)) return null;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NO_FOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buffer = Buffer.allocUnsafe(stat.size);
    let position = 0;
    while (position < stat.size) {
      const bytesRead = fs.readSync(fd, buffer, position, stat.size - position, position);
      if (!bytesRead) return null;
      position += bytesRead;
    }
    const record = JSON.parse(buffer.toString('utf8'));
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    return record;
  } catch {
    return null;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
  }
}

function pathEntryExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    return !(error && error.code === 'ENOENT');
  }
}

function writeFileAtomicNoFollow(filePath, contents) {
  const temporary = `${filePath}.scrub-${process.pid}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(
      temporary,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | NO_FOLLOW,
      0o600,
    );
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, filePath);
    return true;
  } catch {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(temporary); } catch {}
    return false;
  }
}

// The destination now holds the authoritative copy (copied now or earlier), so
// remove credential material from the legacy profile. Leaving a plaintext key
// in the old directory defeats the store's own plaintext scrub.
function scrubLegacySecrets(source, fileName, maxBytes) {
  try {
    if (hasSymlinkComponent(source)) return false;
    const stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.size > maxBytes) return false;
    const record = readJsonObjectNoFollow(source, maxBytes);
    if (!record) return false;
    let changed = false;
    if (fileName === 'volyx-lens-data.json') {
      if (Object.prototype.hasOwnProperty.call(record, 'apiKeys')) {
        delete record.apiKeys;
        changed = true;
      }
      const credentials = record.credentials;
      if (credentials && typeof credentials === 'object' && (
        credentials.mode === 'plaintext-fallback'
        || (credentials.values && typeof credentials.values === 'object' && Object.keys(credentials.values).length > 0)
      )) {
        record.credentials = { version: 1, mode: 'memory-only', values: {} };
        changed = true;
      }
    } else if (fileName === 'personal-context.json') {
      const values = record.values && typeof record.values === 'object' ? record.values : null;
      if (record.mode === 'plaintext-fallback' || (values && Object.keys(values).length > 0)) {
        record.version = Number.isFinite(record.version) ? record.version : 1;
        record.mode = 'memory-only';
        record.values = {};
        changed = true;
      }
    }
    if (!changed) return false;
    return writeFileAtomicNoFollow(source, `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    return false;
  }
}

function migrateLegacyUserData({ legacyUserData, currentUserData, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (!legacyUserData || !currentUserData) return { migrated: [], scrubbed: [] };
  const legacy = path.resolve(String(legacyUserData));
  const current = path.resolve(String(currentUserData));
  const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;
  if (legacy === current || !isCanonicalDirectory(legacy) || hasSymlinkComponent(current)) return { migrated: [], scrubbed: [] };

  const migrated = [];
  const scrubbed = [];
  for (const entry of FILES) {
    const source = path.join(legacy, entry.source);
    if (hasSymlinkComponent(source)) continue;
    const destination = path.join(current, entry.destination);
    if (!pathEntryExists(destination)) {
      try { fs.mkdirSync(current, { recursive: true, mode: 0o700 }); }
      catch { continue; }
      if (!isCanonicalDirectory(legacy) || !isCanonicalDirectory(current)) continue;
      if (!copyRegularFileNoFollow(source, destination, limit)) continue;
      if (!isCanonicalDirectory(legacy) || !isCanonicalDirectory(current)) {
        try { fs.unlinkSync(destination); } catch {}
        continue;
      }
      migrated.push(entry.destination);
    }
    // Never scrub the legacy secret material unless the destination is a real,
    // parseable record. A directory, symlink, or damaged file there means the
    // store cannot read the authoritative copy, so erasing the legacy copy
    // would lose the data.
    if (!readJsonObjectNoFollow(destination, limit)) continue;
    if (isCanonicalDirectory(legacy) && isCanonicalDirectory(current) && scrubLegacySecrets(source, entry.source, limit)) {
      scrubbed.push(entry.source);
    }
  }
  return { migrated, scrubbed };
}

module.exports = { migrateLegacyUserData, DEFAULT_MAX_BYTES, hasSymlinkComponent };
