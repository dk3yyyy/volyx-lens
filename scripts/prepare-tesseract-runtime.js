'use strict';

// Bundles the system Tesseract OCR engine into native-bin/tesseract/ so the
// Linux AppImage carries its own OCR instead of asking the user to install
// one. The bundle is deliberately small and explicit:
//
//   tesseract/            the system binary, copied verbatim
//   tesseract/lib/        libtesseract + liblept, the two libraries that are
//                         not part of a normal desktop install; every other
//                         dependency (libc, libstdc++, libpng, ...) is a base
//                         system library that Electron already needs
//   tesseract/tessdata/   eng.traineddata only — English is what Task Context
//                         ranking needs, and the orientation data (osd, 11 MB)
//                         is not used with --psm 6
//   tesseract/MANIFEST.json  version + SHA-256 of every bundled file
//
// The files are provisioned at packaging time from the build machine's system
// packages, the same way the pinned whisper.cpp server is provisioned. The
// build machine must have tesseract-ocr installed; CI installs it before
// pack. Set VOLYX_LENS_SKIP_TESSERACT_RUNTIME=1 to ship without a bundle, in
// which case the app falls back to a system Tesseract if one is present.
// On non-Linux platforms the bundle is removed, so a worktree that built
// Linux and then macOS cannot ship a Linux binary inside a DMG.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SKIP_ENV = 'VOLYX_LENS_SKIP_TESSERACT_RUNTIME';
const BUNDLE_DIR = 'tesseract';
const TESSDATA_FILE = 'eng.traineddata';

const TESSDATA_CANDIDATES = Object.freeze([
  '/usr/share/tesseract-ocr/5/tessdata',
  '/usr/share/tesseract-ocr/4.00/tessdata',
  '/usr/share/tesseract-ocr/4.0/tessdata',
  '/usr/share/tessdata',
]);

function normalizeArch(value) {
  // electron-builder reports the Arch enum (1 = x64, 3 = arm64); Node reports
  // process.arch spellings. Normalise both so the manifest says x64/arm64.
  const arch = String(value || '').toLowerCase();
  if (['1', 'x64', 'x86_64', 'amd64'].includes(arch)) return 'x64';
  if (['3', 'arm64', 'aarch64'].includes(arch)) return 'arm64';
  return arch;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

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

// ldd lists every library a binary needs, resolved to its real path. The two
// libraries Tesseract itself ships are the only ones bundled; the rest are
// base system libraries.
function linkedLibraries(binaryPath) {
  const result = spawnSync('ldd', [binaryPath], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Could not list libraries for ${binaryPath}.`);
  const libraries = new Map();
  for (const line of String(result.stdout || '').split('\n')) {
    const match = /^\s*(\S+)\s+=>\s+(\S+)\s+\(0x[0-9a-f]+\)\s*$/.exec(line);
    if (match) libraries.set(match[1], match[2]);
  }
  return libraries;
}

function findTessdataDir(binaryPath) {
  // tesseract --list-langs prints the tessdata directory it is using.
  const result = spawnSync(binaryPath, ['--list-langs'], { encoding: 'utf8' });
  const text = String((result.stderr || '') + (result.stdout || ''));
  const match = /List of available languages in "([^"]+)"/.exec(text);
  if (match && fs.existsSync(path.join(match[1], TESSDATA_FILE))) return match[1];
  const prefix = process.env.TESSDATA_PREFIX;
  if (prefix && fs.existsSync(path.join(prefix, TESSDATA_FILE))) return prefix;
  for (const dir of TESSDATA_CANDIDATES) {
    if (fs.existsSync(path.join(dir, TESSDATA_FILE))) return dir;
  }
  return null;
}

function tesseractVersion(binaryPath) {
  const result = spawnSync(binaryPath, ['--version'], { encoding: 'utf8' });
  const firstLine = String(result.stdout || '').split('\n')[0].trim();
  return firstLine || 'unknown';
}

function removeStaleBundle(directory) {
  const bundle = path.join(directory, BUNDLE_DIR);
  if (fs.existsSync(bundle)) {
    fs.rmSync(bundle, { recursive: true, force: true });
    return true;
  }
  return false;
}

function copyFile(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, 0o755);
}

async function prepareTesseractRuntime({
  platform = process.platform,
  arch = process.arch,
  projectDir = path.resolve(__dirname, '..'),
  log = (message) => console.log(message),
} = {}) {
  if (String(process.env[SKIP_ENV] || '').trim() === '1') {
    log(`tesseract: skipped because ${SKIP_ENV}=1.`);
    return { status: 'skipped', reason: `${SKIP_ENV}=1`, bundle: null };
  }
  const bundleDir = path.join(projectDir, 'native-bin', BUNDLE_DIR);
  if (platform !== 'linux') {
    const removed = removeStaleBundle(path.join(projectDir, 'native-bin'));
    log(`tesseract: no bundled Tesseract for ${platform}; OCR uses the platform helper.${removed ? ' Removed a stale Linux bundle.' : ''}`);
    return { status: 'unsupported', target: `${platform}-${arch}`, bundle: null, removed };
  }

  const binaryPath = findExecutable('tesseract');
  if (!binaryPath) {
    throw new Error(
      'Could not bundle Tesseract: no tesseract binary was found on this machine. '
      + 'Install it (for example, sudo apt install tesseract-ocr) or set '
      + `${SKIP_ENV}=1 to ship without a bundled OCR engine.`,
    );
  }
  const libraries = linkedLibraries(binaryPath);
  const libtesseract = libraries.get('libtesseract.so.5');
  const liblept = libraries.get('liblept.so.5');
  if (!libtesseract || !liblept) {
    throw new Error(`Could not bundle Tesseract: ldd did not report libtesseract.so.5 and liblept.so.5 for ${binaryPath}.`);
  }
  const tessdataDir = findTessdataDir(binaryPath);
  if (!tessdataDir) {
    throw new Error(`Could not bundle Tesseract: ${TESSDATA_FILE} was not found for ${binaryPath}.`);
  }

  const version = tesseractVersion(binaryPath);
  const files = [
    { source: binaryPath, relative: 'tesseract' },
    { source: libtesseract, relative: path.join('lib', 'libtesseract.so.5') },
    { source: liblept, relative: path.join('lib', 'liblept.so.5') },
    { source: path.join(tessdataDir, TESSDATA_FILE), relative: path.join('tessdata', TESSDATA_FILE) },
  ];
  const manifestFiles = [];
  for (const file of files) {
    const destination = path.join(bundleDir, file.relative);
    copyFile(file.source, destination);
    manifestFiles.push({ path: file.relative, sha256: sha256File(destination), source: file.source });
  }
  const manifest = {
    engine: 'tesseract',
    version,
    platform: 'linux',
    arch: normalizeArch(arch),
    sourceBinary: binaryPath,
    files: manifestFiles,
  };
  fs.writeFileSync(path.join(bundleDir, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  log(`tesseract: bundled ${version} for linux-${normalizeArch(arch)} at native-bin/tesseract/ (${manifestFiles.length} files, English only).`);
  return { status: 'installed', bundle: bundleDir, version, files: manifestFiles };
}

module.exports = {
  SKIP_ENV,
  BUNDLE_DIR,
  TESSDATA_FILE,
  normalizeArch,
  findExecutable,
  linkedLibraries,
  findTessdataDir,
  tesseractVersion,
  prepareTesseractRuntime,
};
