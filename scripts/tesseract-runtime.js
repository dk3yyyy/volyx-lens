'use strict';

// Shared, host-independent checks for the Linux Tesseract bundle. Keeping ELF
// and ldd parsing here lets provisioning and package verification enforce the
// same architecture and dependency policy without executing target binaries in
// deterministic tests.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ELF_HEADER_BYTES = 64;
const ELF_MACHINES = Object.freeze({ 62: 'x64', 183: 'arm64' });
// Ubuntu 22.04 (still used by the signed Linux release runners) ships Tesseract
// 4 with libtesseract.so.4; newer releases ship Tesseract 5 (libtesseract.so.5).
const TESSERACT_SONAMES = Object.freeze(['libtesseract.so.5', 'libtesseract.so.4']);
// Older Ubuntu releases use Leptonica 5; Ubuntu 26.04 uses Leptonica 6.
const LEPTONICA_SONAMES = Object.freeze(['liblept.so.5', 'libleptonica.so.6']);
const BASE_LIBRARIES = new Set([
  'libc.so.6',
  'libm.so.6',
  'libdl.so.2',
  'librt.so.1',
  'libpthread.so.0',
  'libresolv.so.2',
]);

function normalizeArch(value) {
  const arch = String(value || '').toLowerCase();
  if (['1', 'x64', 'x86_64', 'amd64'].includes(arch)) return 'x64';
  if (['3', 'arm64', 'aarch64'].includes(arch)) return 'arm64';
  return arch;
}

function inspectElfBuffer(buffer, label = 'ELF file') {
  if (!Buffer.isBuffer(buffer) || buffer.length < ELF_HEADER_BYTES) {
    throw new Error(`${label} has a truncated ELF header.`);
  }
  if (buffer[0] !== 0x7f || buffer[1] !== 0x45 || buffer[2] !== 0x4c || buffer[3] !== 0x46) {
    throw new Error(`${label} is not an ELF file.`);
  }
  if (buffer[4] !== 2) throw new Error(`${label} is not ELF64.`);
  if (buffer[5] !== 1) throw new Error(`${label} is not little-endian.`);
  if (buffer[6] !== 1) throw new Error(`${label} has an unsupported ELF identification version.`);
  const type = buffer.readUInt16LE(16);
  if (type !== 2 && type !== 3) throw new Error(`${label} has an unsupported ELF type: ${type}.`);
  const machine = buffer.readUInt16LE(18);
  const arch = ELF_MACHINES[machine];
  if (!arch) throw new Error(`${label} has unsupported ELF machine type ${machine}; expected x86_64 or arm64.`);
  if (buffer.readUInt32LE(20) !== 1 || buffer.readUInt16LE(52) !== ELF_HEADER_BYTES) {
    throw new Error(`${label} has a malformed ELF64 header.`);
  }
  return arch;
}

function inspectElfArchitecture(filePath) {
  const buffer = Buffer.alloc(ELF_HEADER_BYTES);
  const descriptor = fs.openSync(filePath, 'r');
  try {
    const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    return inspectElfBuffer(buffer.subarray(0, bytes), filePath);
  } finally {
    fs.closeSync(descriptor);
  }
}

function isBaseLibrary(soname) {
  if (soname === 'linux-vdso.so.1') return true;
  if (/^ld-linux(?:-[\w-]+)?\.so\.\d+$/.test(soname)) return true;
  if (BASE_LIBRARIES.has(soname)) return true;
  return /^libnss_[a-z0-9_+-]+\.so\.2$/.test(soname);
}

function parseLddOutput(output) {
  const text = String(output || '').trim();
  if (!text) throw new Error('ldd returned no dependency information.');
  if (/not a dynamic executable/i.test(text)) {
    throw new Error('ldd did not report a dynamically linked ELF executable.');
  }
  // ldd reports a library with no dynamic dependencies as "statically
  // linked" (for example libicudata.so.74). That is a valid empty closure,
  // not an error: the library simply needs nothing else bundled. A
  // statically linked main binary still fails the required-library check in
  // resolveLibraryClosure, so this cannot silently ship an empty bundle.
  if (/statically linked/i.test(text)) return [];
  const dependencies = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/=>\s+not found(?:\s|$)/.test(line)) throw new Error(`ldd reported an unresolved library: ${line}.`);
    const resolved = /^(\S+)\s+=>\s+(\S+)(?:\s+\(0x[0-9a-fA-F]+\))?$/.exec(line);
    if (resolved) {
      dependencies.push({ soname: resolved[1], path: resolved[2] });
      continue;
    }
    const direct = /^(\S+)\s+\(0x[0-9a-fA-F]+\)$/.exec(line);
    if (direct) {
      const absolute = direct[1].startsWith('/');
      dependencies.push({ soname: absolute ? path.basename(direct[1]) : direct[1], path: absolute ? direct[1] : null });
      continue;
    }
    throw new Error(`Could not parse ldd output: ${line}.`);
  }
  return dependencies;
}

function resolveLibraryClosure(binaryPath, { lddRunner, requiredLibraries = null } = {}) {
  if (typeof lddRunner !== 'function') throw new Error('An ldd runner is required to resolve the Tesseract dependency closure.');
  const libraries = new Map();
  const visited = new Set();
  const queue = [binaryPath];
  while (queue.length) {
    const filePath = queue.shift();
    if (visited.has(filePath)) continue;
    visited.add(filePath);
    const result = lddRunner(filePath);
    if (!result || result.status !== 0) throw new Error(`Could not list libraries for ${filePath}.`);
    for (const dependency of parseLddOutput(result.stdout)) {
      if (isBaseLibrary(dependency.soname)) continue;
      if (!dependency.path || !path.isAbsolute(dependency.path)) {
        throw new Error(`ldd reported no absolute path for ${dependency.soname}.`);
      }
      const previous = libraries.get(dependency.soname);
      if (previous && previous.path !== dependency.path) {
        throw new Error(`ldd resolved ${dependency.soname} to conflicting paths: ${previous.path} and ${dependency.path}.`);
      }
      if (!previous) {
        libraries.set(dependency.soname, dependency);
        queue.push(dependency.path);
      }
    }
  }
  if (requiredLibraries) {
    for (const required of requiredLibraries) {
      if (!libraries.has(required)) throw new Error(`ldd did not report required library ${required} for ${binaryPath}.`);
    }
  } else if (!TESSERACT_SONAMES.some((soname) => libraries.has(soname))) {
    throw new Error(`ldd did not report required Tesseract library (${TESSERACT_SONAMES.join(' or ')}) for ${binaryPath}.`);
  }
  if (!LEPTONICA_SONAMES.some((soname) => libraries.has(soname))) {
    throw new Error(`ldd did not report required Leptonica library (${LEPTONICA_SONAMES.join(' or ')}) for ${binaryPath}.`);
  }
  return [...libraries.values()].sort((left, right) => left.soname < right.soname ? -1 : left.soname > right.soname ? 1 : 0);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value, expected) {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function isSafeRelativePath(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && /^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/.test(value)
    && value.split('/').every((part) => part && part !== '.' && part !== '..');
}

function isSafeSoname(value) {
  return typeof value === 'string' && /^lib[A-Za-z0-9_+.-]+\.so(?:\.[0-9]+)*$/.test(value);
}

function isSafePackageName(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9+.-]+$/.test(value) && value.length <= 128;
}

function isSafeCommonLicenseName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9+.-]*$/.test(value) && value.length <= 128;
}

function validateSortedNames(value, label, isValidName) {
  if (!Array.isArray(value) || value.length > 128 || !value.every(isValidName)) {
    throw new Error(`Bundled Tesseract ${label} must contain only safe names.`);
  }
  const sorted = [...value].sort();
  if (value.some((name, index) => index > 0 && value[index - 1] === name)) {
    throw new Error(`Bundled Tesseract ${label} contains a duplicate name.`);
  }
  if (value.some((name, index) => name !== sorted[index])) {
    throw new Error(`Bundled Tesseract ${label} must be sorted.`);
  }
  return value;
}

function validateManifest(manifest, { arch } = {}) {
  const target = normalizeArch(arch);
  if (target !== 'x64' && target !== 'arm64') throw new Error(`Unsupported Tesseract target architecture: ${arch}.`);
  if (!isPlainObject(manifest)) throw new Error('Bundled Tesseract manifest must be a JSON object.');
  const topLevelKeys = ['schemaVersion', 'engine', 'version', 'platform', 'arch', 'files'];
  if (!hasExactKeys(manifest, topLevelKeys)) {
    throw new Error('Bundled Tesseract manifest has an invalid shape (source paths and unknown fields are not allowed).');
  }
  if (manifest.schemaVersion !== 1) throw new Error('Bundled Tesseract manifest has an unsupported schemaVersion.');
  if (manifest.engine !== 'tesseract') throw new Error('Bundled Tesseract manifest has the wrong engine.');
  if (manifest.platform !== 'linux') throw new Error('Bundled Tesseract manifest has the wrong platform.');
  if (manifest.arch !== target) throw new Error(`Bundled Tesseract manifest arch mismatch: expected ${target}, got ${manifest.arch}.`);
  if (typeof manifest.version !== 'string' || !/^tesseract \S+(?: .*)?$/.test(manifest.version) || /[\\/]/.test(manifest.version) || manifest.version.length > 256) {
    throw new Error('Bundled Tesseract manifest has an invalid version.');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0 || manifest.files.length > 512) {
    throw new Error('Bundled Tesseract manifest files must include the complete required bundle.');
  }

  const paths = new Set();
  const roles = new Map();
  const packageNotices = new Map();
  const commonLicenseNotices = new Map();
  const referencedPackages = new Set();
  const referencedCommonLicenses = new Set();
  const sourceRoles = new Set(['binary', 'library', 'tessdata']);
  for (const file of manifest.files) {
    if (!isPlainObject(file)) throw new Error('Bundled Tesseract manifest contains an invalid file entry.');
    if (!['binary', 'library', 'tessdata', 'license'].includes(file.role)) {
      throw new Error(`Bundled Tesseract manifest has an invalid role for ${String(file.path)}.`);
    }
    let expectedKeys;
    if (sourceRoles.has(file.role)) {
      expectedKeys = file.role === 'library'
        ? ['path', 'sha256', 'role', 'soname', 'packages']
        : ['path', 'sha256', 'role', 'packages'];
    } else if (Object.prototype.hasOwnProperty.call(file, 'packages')) {
      expectedKeys = ['path', 'sha256', 'role', 'packages', 'commonLicenses'];
    } else {
      expectedKeys = ['path', 'sha256', 'role', 'commonLicense', 'commonLicenses'];
    }
    if (!hasExactKeys(file, expectedKeys)) {
      throw new Error(`Bundled Tesseract manifest file ${String(file.path)} has an invalid shape (library SONAME, package ownership and license metadata are required).`);
    }
    if (!isSafeRelativePath(file.path)) throw new Error(`Bundled Tesseract manifest path must be a safe relative path: ${String(file.path)}.`);
    if (paths.has(file.path)) throw new Error(`Bundled Tesseract manifest contains a duplicate path: ${file.path}.`);
    paths.add(file.path);
    if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error(`Bundled Tesseract manifest file ${file.path} has an invalid SHA-256.`);
    }
    if (sourceRoles.has(file.role)) {
      const packages = validateSortedNames(file.packages, `package ownership for ${file.path}`, isSafePackageName);
      if (packages.length === 0) throw new Error(`Bundled Tesseract file ${file.path} must record at least one owning package.`);
      for (const packageName of packages) referencedPackages.add(packageName);
    }
    if (file.role === 'binary') {
      if (file.path !== 'tesseract') throw new Error('Bundled Tesseract binary must have path tesseract and role binary.');
    } else if (file.role === 'library') {
      if (isBaseLibrary(file.soname)) throw new Error(`Bundled Tesseract must not include base library or loader ${file.soname}.`);
      if (!file.path.startsWith('lib/') || file.path.slice(4).includes('/') || !isSafeSoname(file.soname) || file.path !== `lib/${file.soname}`) {
        throw new Error(`Bundled Tesseract library ${file.path} must use its SONAME as the filename.`);
      }
    } else if (file.role === 'tessdata') {
      if (file.path !== 'tessdata/eng.traineddata') throw new Error('Bundled Tesseract tessdata must be tessdata/eng.traineddata.');
    } else {
      const commonLicenses = validateSortedNames(file.commonLicenses, `common-license references for ${file.path}`, isSafeCommonLicenseName);
      for (const licenseName of commonLicenses) referencedCommonLicenses.add(licenseName);
      if (Object.prototype.hasOwnProperty.call(file, 'packages')) {
        const packages = validateSortedNames(file.packages, `package license notice for ${file.path}`, isSafePackageName);
        if (packages.length !== 1 || file.path !== `licenses/${packages[0]}.txt`) {
          throw new Error(`Bundled Tesseract package license notice ${file.path} must match exactly one package name.`);
        }
        if (packageNotices.has(packages[0])) throw new Error(`Bundled Tesseract contains a duplicate package license notice for ${packages[0]}.`);
        packageNotices.set(packages[0], file.path);
        referencedPackages.add(packages[0]);
      } else {
        if (!isSafeCommonLicenseName(file.commonLicense) || file.path !== `licenses/common-licenses/${file.commonLicense}.txt`) {
          throw new Error(`Bundled Tesseract common license ${file.path} must use its safe license name.`);
        }
        if (commonLicenseNotices.has(file.commonLicense)) throw new Error(`Bundled Tesseract contains a duplicate common license notice for ${file.commonLicense}.`);
        commonLicenseNotices.set(file.commonLicense, file.path);
      }
    }
    roles.set(file.role, (roles.get(file.role) || 0) + 1);
  }
  for (const required of ['tesseract', 'tessdata/eng.traineddata']) {
    if (!paths.has(required)) throw new Error(`Bundled Tesseract manifest is missing required file ${required}.`);
  }
  if (!TESSERACT_SONAMES.some((soname) => paths.has(`lib/${soname}`))) {
    throw new Error(`Bundled Tesseract manifest is missing required library (${TESSERACT_SONAMES.join(' or ')}).`);
  }
  if (!LEPTONICA_SONAMES.some((soname) => paths.has(`lib/${soname}`))) {
    throw new Error(`Bundled Tesseract manifest is missing required Leptonica library (${LEPTONICA_SONAMES.join(' or ')}).`);
  }
  if (roles.get('binary') !== 1) throw new Error('Bundled Tesseract manifest must contain exactly one binary.');
  for (const packageName of [...referencedPackages].sort()) {
    if (!packageNotices.has(packageName)) throw new Error(`Bundled Tesseract is missing package license notice for ${packageName}.`);
  }
  for (const licenseName of [...referencedCommonLicenses].sort()) {
    if (!commonLicenseNotices.has(licenseName)) throw new Error(`Bundled Tesseract is missing referenced common license ${licenseName}.`);
  }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function validateBundleFiles(bundle, manifest, { arch, enforcePosixModes = process.platform === 'linux' } = {}) {
  validateManifest(manifest, { arch });
  const target = normalizeArch(arch);
  const rootStat = fs.lstatSync(bundle);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Bundled Tesseract root must be a regular directory, not a symlink.');
  if (enforcePosixModes && (rootStat.mode & 0o7777) !== 0o755) throw new Error('Bundled Tesseract root has unsafe permissions.');

  const expectedFiles = new Set([...manifest.files.map((file) => file.path), 'MANIFEST.json']);
  const expectedDirectories = new Set(['lib', 'tessdata', 'licenses']);
  for (const file of manifest.files) {
    const parts = file.path.split('/');
    for (let index = 1; index < parts.length; index += 1) expectedDirectories.add(parts.slice(0, index).join('/'));
  }
  const actualFiles = new Set();
  const actualDirectories = new Set();
  const walk = (directory, relative = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
      const stat = fs.lstatSync(entryPath);
      if (stat.isSymbolicLink()) throw new Error(`Bundled Tesseract contains a symlink: ${relativePath}.`);
      if (stat.isDirectory()) {
        actualDirectories.add(relativePath);
        if (!expectedDirectories.has(relativePath)) throw new Error(`Bundled Tesseract contains an unexpected directory: ${relativePath}.`);
        if (enforcePosixModes && (stat.mode & 0o7777) !== 0o755) throw new Error(`Bundled Tesseract directory ${relativePath} has unsafe permissions.`);
        walk(entryPath, relativePath);
      } else if (stat.isFile()) {
        actualFiles.add(relativePath);
      } else {
        throw new Error(`Bundled Tesseract contains a non-regular file: ${relativePath}.`);
      }
    }
  };
  walk(bundle);
  for (const directory of expectedDirectories) {
    if (!actualDirectories.has(directory)) throw new Error(`Bundled Tesseract is missing directory ${directory}.`);
  }
  for (const extra of actualFiles) {
    if (!expectedFiles.has(extra)) throw new Error(`Bundled Tesseract contains an unexpected file: ${extra}.`);
  }
  for (const missing of expectedFiles) {
    if (!actualFiles.has(missing)) throw new Error(`Bundled Tesseract is missing file: ${missing}.`);
  }

  const manifestPath = path.join(bundle, 'MANIFEST.json');
  const manifestStat = fs.lstatSync(manifestPath);
  if (enforcePosixModes && (manifestStat.mode & 0o7777) !== 0o644) throw new Error('Bundled Tesseract MANIFEST.json must have mode 0644.');
  for (const file of manifest.files) {
    const filePath = path.join(bundle, file.path);
    const stat = fs.lstatSync(filePath);
    const expectedMode = file.role === 'binary' ? 0o755 : 0o644;
    if (enforcePosixModes && (stat.mode & 0o7777) !== expectedMode) {
      throw new Error(`Bundled Tesseract file ${file.path} must have mode ${expectedMode.toString(8).padStart(3, '0')}.`);
    }
    if (file.role === 'license' && stat.size === 0) throw new Error(`Bundled Tesseract license notice is empty: ${file.path}.`);
    const actualHash = sha256File(filePath);
    if (actualHash !== file.sha256) {
      throw new Error(`Bundled Tesseract file ${file.path} failed SHA-256 verification: expected ${file.sha256}, got ${actualHash}.`);
    }
    if (file.role === 'binary' || file.role === 'library') {
      const actualArch = inspectElfArchitecture(filePath);
      if (actualArch !== target) throw new Error(`Bundled Tesseract ${file.path} architecture mismatch: expected ${target}, got ${actualArch}.`);
    }
  }
}

function verifyLddResolution(output, manifest, bundle) {
  const expected = new Set(manifest.files.filter((file) => file.role === 'library').map((file) => file.soname));
  const actual = new Set();
  for (const dependency of parseLddOutput(output)) {
    if (isBaseLibrary(dependency.soname)) continue;
    actual.add(dependency.soname);
    if (!expected.has(dependency.soname)) throw new Error(`Bundled Tesseract has undeclared dependency ${dependency.soname}.`);
    if (!dependency.path) throw new Error(`Bundled Tesseract dependency ${dependency.soname} did not resolve.`);
    const bundledPath = path.join(bundle, 'lib', dependency.soname);
    let resolved;
    let bundled;
    try {
      resolved = fs.realpathSync(dependency.path);
      bundled = fs.realpathSync(bundledPath);
    } catch {
      throw new Error(`Bundled Tesseract dependency ${dependency.soname} is missing.`);
    }
    if (resolved !== bundled) throw new Error(`Bundled Tesseract dependency ${dependency.soname} resolved outside the bundle: ${dependency.path}.`);
  }
  for (const missing of expected) {
    if (!actual.has(missing)) throw new Error(`Bundled Tesseract is missing transitive dependency ${missing} from isolated ldd output.`);
  }
}

module.exports = {
  normalizeArch,
  inspectElfBuffer,
  inspectElfArchitecture,
  isBaseLibrary,
  isSafePackageName,
  isSafeCommonLicenseName,
  parseLddOutput,
  resolveLibraryClosure,
  validateManifest,
  validateBundleFiles,
  verifyLddResolution,
  sha256File,
  TESSERACT_SONAMES,
};
