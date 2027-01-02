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

// The userData directory itself may legitimately be reached through a symlink
// (a symlinked $HOME, /var -> /private/var on macOS, Windows path casing). The
// roots are therefore resolved once to their canonical paths before any
// comparison or copy. Only the individual files must not be links: the copy
// below still opens them with O_NOFOLLOW/O_EXCL and re-checks the roots.
//
// The current profile directory may not exist yet, so a missing tail is
// appended to the canonical path of its nearest existing ancestor.
function canonicalDirectory(target, { mustExist = false } = {}) {
  const resolved = path.resolve(String(target));
  const missing = [];
  let candidate = resolved;
  for (;;) {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isDirectory()) return { path: null, reason: 'not_directory' };
      const canonical = fs.realpathSync.native(candidate);
      if (!isCanonicalDirectory(canonical)) return { path: null, reason: 'unreadable' };
      if (missing.length) {
        if (mustExist) return { path: null, reason: 'missing' };
        return { path: path.join(canonical, ...missing), reason: null };
      }
      return { path: canonical, reason: null };
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) return { path: null, reason: 'unreadable' };
      const parent = path.dirname(candidate);
      if (parent === candidate) return { path: null, reason: 'missing' };
      missing.unshift(path.basename(candidate));
      candidate = parent;
    }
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

function migrateLegacyUserData({ legacyUserData, currentUserData, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (!legacyUserData || !currentUserData) return { migrated: [], skipped: [], reason: 'missing_path' };
  const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;

  const legacy = canonicalDirectory(legacyUserData, { mustExist: true });
  if (!legacy.path) return { migrated: [], skipped: [], reason: `legacy_${legacy.reason}` };
  const current = canonicalDirectory(currentUserData);
  if (!current.path) return { migrated: [], skipped: [], reason: `current_${current.reason}` };
  if (legacy.path === current.path) return { migrated: [], skipped: [], reason: 'same_directory' };

  const migrated = [];
  const skipped = [];
  let currentReady = false;
  const rootsUnchanged = () => isCanonicalDirectory(legacy.path) && isCanonicalDirectory(current.path);

  for (const entry of FILES) {
    const source = path.join(legacy.path, entry.source);
    const destination = path.join(current.path, entry.destination);

    // An existing destination (including a link) is never overwritten.
    let destinationExists = false;
    try {
      fs.lstatSync(destination);
      destinationExists = true;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        skipped.push({ file: entry.destination, reason: 'destination_unreadable' });
        continue;
      }
    }
    if (destinationExists) {
      skipped.push({ file: entry.destination, reason: 'destination_exists' });
      continue;
    }

    // Validate the individual file without following a link. The actual copy
    // repeats the check with O_NOFOLLOW to close the replacement race.
    let sourceStat;
    try {
      sourceStat = fs.lstatSync(source);
    } catch (error) {
      skipped.push({ file: entry.source, reason: error && error.code === 'ENOENT' ? 'source_missing' : 'source_unreadable' });
      continue;
    }
    if (sourceStat.isSymbolicLink()) {
      skipped.push({ file: entry.source, reason: 'source_symlink' });
      continue;
    }
    if (!sourceStat.isFile()) {
      skipped.push({ file: entry.source, reason: 'source_not_file' });
      continue;
    }
    if (sourceStat.size > limit) {
      skipped.push({ file: entry.source, reason: 'source_too_large' });
      continue;
    }

    if (!currentReady) {
      try {
        fs.mkdirSync(current.path, { recursive: true, mode: 0o700 });
        currentReady = true;
      } catch {
        skipped.push({ file: entry.destination, reason: 'current_unwritable' });
        continue;
      }
    }
    if (!rootsUnchanged()) {
      skipped.push({ file: entry.destination, reason: 'root_changed' });
      continue;
    }
    if (!copyRegularFileNoFollow(source, destination, limit)) {
      skipped.push({ file: entry.source, reason: 'copy_failed' });
      continue;
    }
    if (!rootsUnchanged()) {
      try { fs.unlinkSync(destination); } catch {}
      skipped.push({ file: entry.destination, reason: 'root_changed' });
      continue;
    }
    migrated.push(entry.destination);
  }
  return { migrated, skipped, reason: null };
}

module.exports = { migrateLegacyUserData, DEFAULT_MAX_BYTES, hasSymlinkComponent };
