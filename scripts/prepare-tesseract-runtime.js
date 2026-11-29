'use strict';

// Bundles the system Tesseract OCR engine into native-bin/tesseract/ so the
// Linux AppImage carries its own OCR instead of asking the user to install
// one. The bundle contains the binary, English tessdata, every owning Debian
// package's copyright notice (plus referenced common licenses), and the complete
// non-base ldd dependency closure (including libstdc++ and libgcc_s).
// glibc/core loader libraries remain system-provided;
// see isBaseLibrary in tesseract-runtime.js for the exact allowlist.
//
// Provisioning happens in a sibling temporary directory. The complete bundle
// is verified there before replacing native-bin/tesseract, so a failed build
// cannot leave a partially copied or stale-merged bundle behind.
//
// The build machine must have tesseract-ocr and liblept5 installed; CI installs
// them before pack. Set VOLYX_LENS_SKIP_TESSERACT_RUNTIME=1 to ship without a
// bundle, in which case the app falls back to a system Tesseract if present.
// On non-Linux platforms the bundle is removed so a Linux binary cannot ship
// inside a DMG.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  normalizeArch,
  inspectElfArchitecture,
  isSafePackageName,
  isSafeCommonLicenseName,
  resolveLibraryClosure,
  sha256File,
} = require('./tesseract-runtime');

const SKIP_ENV = 'VOLYX_LENS_SKIP_TESSERACT_RUNTIME';
const BUNDLE_DIR = 'tesseract';
const TESSDATA_FILE = 'eng.traineddata';
const MAX_LDD_OUTPUT = 1024 * 1024;
const MAX_DPKG_QUERY_OUTPUT = 1024 * 1024;
const MAX_NOTICE_BYTES = 4 * 1024 * 1024;

const TESSDATA_CANDIDATES = Object.freeze([
  '/usr/share/tesseract-ocr/5/tessdata',
  '/usr/share/tesseract-ocr/4.00/tessdata',
  '/usr/share/tesseract-ocr/4.0/tessdata',
  '/usr/share/tessdata',
]);

function findExecutable(name, { env = process.env } = {}) {
  const pathEnv = env && typeof env.PATH === 'string' ? env.PATH : '';
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch { /* not here */ }
  }
  return null;
}

function lddRunner(runCommand) {
  return (filePath) => runCommand('ldd', [filePath], {
    encoding: 'utf8',
    maxBuffer: MAX_LDD_OUTPUT,
    timeout: 15000,
    env: { ...process.env, LC_ALL: 'C' },
  });
}

function linkedLibraries(binaryPath, { runCommand = spawnSync } = {}) {
  return new Map(resolveLibraryClosure(binaryPath, { lddRunner: lddRunner(runCommand) }).map((library) => [library.soname, library.path]));
}

function findTessdataDir(binaryPath, { runCommand = spawnSync, env = process.env } = {}) {
  const result = runCommand(binaryPath, ['--list-langs'], { encoding: 'utf8', maxBuffer: 64 * 1024, timeout: 15000 });
  const text = String((result && result.stderr) || '') + String((result && result.stdout) || '');
  const match = /List of available languages in "([^"]+)"/.exec(text);
  if (match && fs.existsSync(path.join(match[1], TESSDATA_FILE))) return match[1];
  const prefix = env && typeof env.TESSDATA_PREFIX === 'string' ? env.TESSDATA_PREFIX : '';
  if (prefix && fs.existsSync(path.join(prefix, TESSDATA_FILE))) return prefix;
  for (const dir of TESSDATA_CANDIDATES) {
    if (fs.existsSync(path.join(dir, TESSDATA_FILE))) return dir;
  }
  return null;
}

function tesseractVersion(binaryPath, { runCommand = spawnSync } = {}) {
  const result = runCommand(binaryPath, ['--version'], { encoding: 'utf8', maxBuffer: 64 * 1024, timeout: 15000 });
  const firstLine = String((result && result.stdout) || '').split(/\r?\n/, 1)[0].trim();
  if (!result || result.status !== 0 || !/^tesseract \S+/.test(firstLine)) {
    throw new Error(`Could not read the Tesseract version from ${binaryPath}.`);
  }
  return firstLine;
}

function parsePackageOwners(output) {
  const owners = new Set();
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(.+?):\s+(\/.*)$/.exec(line);
    if (!match) throw new Error('Could not parse dpkg-query -S package ownership output.');
    for (const rawName of match[1].split(',')) {
      const packageName = rawName.trim().replace(/:[a-z0-9][a-z0-9-]*$/i, '');
      if (!isSafePackageName(packageName)) throw new Error(`dpkg-query -S returned an unsafe package name: ${packageName}.`);
      owners.add(packageName);
    }
  }
  return [...owners].sort();
}

function resolveSourcePackages(sourcePath, { dpkgQuery = spawnSync } = {}) {
  if (typeof dpkgQuery !== 'function') throw new Error('A dpkg-query runner is required to resolve Debian package ownership.');
  const source = path.resolve(sourcePath);
  let real = source;
  try {
    real = fs.realpathSync(source);
  } catch { /* the caller reports unreadable sources separately */ }
  const candidates = source === real ? [source] : [source, real];
  const owners = new Set();
  for (const candidate of candidates) {
    const result = dpkgQuery('dpkg-query', ['-S', candidate], {
      encoding: 'utf8',
      maxBuffer: MAX_DPKG_QUERY_OUTPUT,
      timeout: 15000,
      env: { ...process.env, LC_ALL: 'C' },
    });
    if (result && result.status === 0 && !result.error) {
      for (const owner of parsePackageOwners(result.stdout)) owners.add(owner);
    }
  }
  if (owners.size) return [...owners].sort();
  throw new Error(
    `Could not resolve Debian package ownership for ${sourcePath}. `
    + 'Every bundled binary, library and tessdata file must be owned by an installed Debian package with a copyright notice.',
  );
}

function commonLicenseReferences(contents) {
  const references = new Set();
  const pattern = /\/usr\/share\/common-licenses\/([A-Za-z0-9](?:[A-Za-z0-9+.-]*[A-Za-z0-9+])?)/g;
  for (const match of String(contents || '').matchAll(pattern)) {
    if (!isSafeCommonLicenseName(match[1])) throw new Error(`Unsafe common-license reference: ${match[1]}.`);
    references.add(match[1]);
  }
  return [...references].sort();
}

function readNotice(source, label) {
  try {
    const stat = fs.statSync(source);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_NOTICE_BYTES) throw new Error('invalid notice size or type');
    return fs.readFileSync(source, 'utf8');
  } catch {
    throw new Error(
      `Could not bundle Tesseract license notice for ${label}: ${source} is missing, empty, too large, or not a regular file. `
      + 'Install the owning Debian packages (including their copyright and common-license files) or set '
      + `${SKIP_ENV}=1 to ship without a bundled OCR engine.`,
    );
  }
}

function findLicenseNotices({
  packageNames,
  docRoot = '/usr/share/doc',
  commonLicenseRoot = path.resolve(docRoot, '..', 'common-licenses'),
} = {}) {
  if (!Array.isArray(packageNames) || packageNames.length === 0 || !packageNames.every(isSafePackageName)) {
    throw new Error('Tesseract license notices require at least one safe Debian package name.');
  }
  const packages = [...new Set(packageNames)].sort();
  const notices = [];
  const commonLicenses = new Map();
  const pending = [];
  for (const packageName of packages) {
    const source = path.join(docRoot, packageName, 'copyright');
    const references = commonLicenseReferences(readNotice(source, packageName));
    notices.push({
      source,
      relative: `licenses/${packageName}.txt`,
      role: 'license',
      packages: [packageName],
      commonLicenses: references,
      mode: 0o644,
    });
    pending.push(...references);
  }
  while (pending.length) {
    const licenseName = pending.shift();
    if (commonLicenses.has(licenseName)) continue;
    const source = path.join(commonLicenseRoot, licenseName);
    const references = commonLicenseReferences(readNotice(source, `/usr/share/common-licenses/${licenseName}`));
    const notice = {
      source,
      relative: `licenses/common-licenses/${licenseName}.txt`,
      role: 'license',
      commonLicense: licenseName,
      commonLicenses: references,
      mode: 0o644,
    };
    commonLicenses.set(licenseName, notice);
    notices.push(notice);
    pending.push(...references);
  }
  return notices;
}

function removeStaleBundle(directory) {
  const bundle = path.join(directory, BUNDLE_DIR);
  let existed = false;
  try {
    fs.lstatSync(bundle);
    existed = true;
  } catch { /* absent */ }
  if (existed) fs.rmSync(bundle, { recursive: true, force: true });
  return existed;
}

function copyFile(source, destination, mode) {
  const stat = fs.statSync(source);
  if (!stat.isFile()) throw new Error(`Tesseract bundle source is not a regular file: ${source}.`);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, mode);
}

function assertElfTarget(filePath, target) {
  const actual = inspectElfArchitecture(filePath);
  if (actual !== target) throw new Error(`Tesseract bundle architecture mismatch for ${filePath}: expected ${target}, got ${actual}.`);
}

function assertSafeSoname(soname) {
  if (!/^lib[A-Za-z0-9_+.-]+\.so(?:\.[0-9]+)*$/.test(soname)) {
    throw new Error(`Tesseract dependency has an unsafe SONAME: ${soname}.`);
  }
}

function replaceBundle(tempDir, bundleDir) {
  let backup = null;
  try {
    fs.lstatSync(bundleDir);
    backup = `${bundleDir}.old-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    fs.renameSync(bundleDir, backup);
  } catch (error) {
    if (error && error.code === 'ENOENT') backup = null;
    else throw error;
  }
  try {
    fs.renameSync(tempDir, bundleDir);
  } catch (error) {
    if (backup) fs.renameSync(backup, bundleDir);
    throw error;
  }
  if (backup) fs.rmSync(backup, { recursive: true, force: true });
}

async function prepareTesseractRuntime({
  platform = process.platform,
  arch = process.arch,
  projectDir = path.resolve(__dirname, '..'),
  env = process.env,
  log = (message) => console.log(message),
  binaryPath = null,
  docRoot = '/usr/share/doc',
  commonLicenseRoot = path.resolve(docRoot, '..', 'common-licenses'),
  runCommand = spawnSync,
  dpkgQuery = runCommand,
  verifyImpl = null,
} = {}) {
  const nativeDir = path.join(projectDir, 'native-bin');
  const bundleDir = path.join(nativeDir, BUNDLE_DIR);
  if (String((env && env[SKIP_ENV]) || '').trim() === '1') {
    const removed = removeStaleBundle(nativeDir);
    log(`tesseract: skipped because ${SKIP_ENV}=1.${removed ? ' Removed a stale bundle.' : ''}`);
    return { status: 'skipped', reason: `${SKIP_ENV}=1`, bundle: null, removed };
  }
  if (platform !== 'linux') {
    const removed = removeStaleBundle(nativeDir);
    log(`tesseract: no bundled Tesseract for ${platform}; OCR uses the platform helper.${removed ? ' Removed a stale Linux bundle.' : ''}`);
    return { status: 'unsupported', target: `${platform}-${arch}`, bundle: null, removed };
  }
  const target = normalizeArch(arch);
  if (target !== 'x64' && target !== 'arm64') throw new Error(`Unsupported Tesseract target architecture: ${arch}.`);
  fs.mkdirSync(nativeDir, { recursive: true });

  const sourceBinary = binaryPath || findExecutable('tesseract', { env });
  if (!sourceBinary) {
    throw new Error(
      'Could not bundle Tesseract: no tesseract binary was found on this machine. '
      + 'Install it (for example, sudo apt install tesseract-ocr) or set '
      + `${SKIP_ENV}=1 to ship without a bundled OCR engine.`,
    );
  }
  // Reject Mach-O/foreign binaries before invoking Linux ldd. This also keeps
  // accidental Linux cross-provisioning on macOS from producing a bad bundle.
  assertElfTarget(sourceBinary, target);
  const libraries = resolveLibraryClosure(sourceBinary, { lddRunner: lddRunner(runCommand) });
  for (const library of libraries) {
    assertSafeSoname(library.soname);
    assertElfTarget(library.path, target);
  }
  const tessdataDir = findTessdataDir(sourceBinary, { runCommand, env });
  if (!tessdataDir) throw new Error(`Could not bundle Tesseract: ${TESSDATA_FILE} was not found for ${sourceBinary}.`);
  const payloads = [
    { source: sourceBinary, relative: 'tesseract', role: 'binary', mode: 0o755 },
    ...libraries.map((library) => ({ source: library.path, relative: `lib/${library.soname}`, role: 'library', soname: library.soname, mode: 0o644 })),
    { source: path.join(tessdataDir, TESSDATA_FILE), relative: `tessdata/${TESSDATA_FILE}`, role: 'tessdata', mode: 0o644 },
  ];
  for (const payload of payloads) payload.packages = resolveSourcePackages(payload.source, { dpkgQuery });
  const packageNames = [...new Set(payloads.flatMap((payload) => payload.packages))].sort();
  const notices = findLicenseNotices({ packageNames, docRoot, commonLicenseRoot });
  const version = tesseractVersion(sourceBinary, { runCommand });

  const tempDir = fs.mkdtempSync(path.join(nativeDir, '.tesseract-'));
  try {
    fs.chmodSync(tempDir, 0o755);
    const files = [...payloads, ...notices]
      .sort((left, right) => left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0);
    const manifestFiles = [];
    for (const file of files) {
      const destination = path.join(tempDir, file.relative);
      copyFile(file.source, destination, file.mode);
      const entry = { path: file.relative, sha256: sha256File(destination), role: file.role };
      if (file.soname) entry.soname = file.soname;
      if (file.packages) entry.packages = [...file.packages];
      if (file.commonLicense) entry.commonLicense = file.commonLicense;
      if (file.commonLicenses) entry.commonLicenses = [...file.commonLicenses];
      manifestFiles.push(entry);
    }
    const directories = new Set();
    for (const file of files) {
      const directory = path.posix.dirname(file.relative);
      if (directory !== '.') directories.add(directory);
    }
    for (const directory of directories) fs.chmodSync(path.join(tempDir, directory), 0o755);
    const manifest = {
      schemaVersion: 1,
      engine: 'tesseract',
      version,
      platform: 'linux',
      arch: target,
      files: manifestFiles,
    };
    const manifestPath = path.join(tempDir, 'MANIFEST.json');
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
    fs.chmodSync(manifestPath, 0o644);

    const verify = verifyImpl || ((options) => require('./verify-tesseract-package').verifyTesseractBundle(options));
    await verify({ bundleDir: tempDir, platform, arch: target, runCommand });
    replaceBundle(tempDir, bundleDir);
    log(`tesseract: bundled ${version} for linux-${target} at native-bin/tesseract/ (${manifestFiles.length} files, English only, package notices included).`);
    return { status: 'installed', bundle: bundleDir, version, files: manifestFiles };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

module.exports = {
  SKIP_ENV,
  BUNDLE_DIR,
  TESSDATA_FILE,
  normalizeArch,
  findExecutable,
  linkedLibraries,
  findTessdataDir,
  parsePackageOwners,
  resolveSourcePackages,
  findLicenseNotices,
  tesseractVersion,
  prepareTesseractRuntime,
};
