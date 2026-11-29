'use strict';

// Verifies the bundled Tesseract package inside a packaged Linux app. The
// manifest and on-disk file set must match exactly, every ELF file must match
// the requested architecture, and ldd plus a real OCR fixture must resolve and
// run with only the bundle's libraries/tessdata (no system Tesseract on PATH).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  normalizeArch,
  validateBundleFiles,
  verifyLddResolution,
} = require('./tesseract-runtime');

const MAX_COMMAND_OUTPUT = 64 * 1024;
const COMMAND_TIMEOUT_MS = 15000;
const OCR_EXPECTED_TEXT = 'HELLO';
// Deterministic 8-bit grayscale PNG containing "HELLO 12", rendered with a
// fixed 5x7 bitmap font. Keeping the fixture embedded avoids new npm/runtime
// imaging dependencies and avoids recognizing arbitrary screenshots in CI.
const OCR_FIXTURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAZgAAABYCAAAAADtz76JAAAA/ElEQVR42u3ZMQ6AIAxAUe5/aV2cTAgtlmDI+6tCKm8ytEu/rDkCMAIDRmDACIzAgBEYMAIjMGAE5liY9tRd8HregkX3z84zWtebo+wAg/tm5wEDBgwYMGDAgAEDBsx6mFUHXf1+FVD4gCefgwEDBgwYMGDAgAEDBkw1TNV+YMCAAQMGDBgwYMCAqYPJXnxFL4LABOcEAwYMGDBgwIABAwZMGsYP5t7vAQMGDBgwYMCAAQMGDJjdMOnvAAMGDBgwYMCAAQMGzHKYqou1r++P1lWDzM4xXAcGDBgwYMCAAQMGDJgwjP4RGDACA0ZgwAiMwIARGDACIzBgBOaYbhRckr4QVhbuAAAAAElFTkSuQmCC',
  'base64',
);

function bundledPaths({ projectDir = path.resolve(__dirname, '..'), platform = 'linux', arch = process.arch, packageDir } = {}) {
  const normalizedArch = normalizeArch(arch);
  const directory = platform === 'linux' && normalizedArch === 'x64'
    ? 'linux-unpacked'
    : `${platform}-${normalizedArch}-unpacked`;
  const root = packageDir || path.join(projectDir, 'dist', directory);
  const bundle = path.join(root, 'resources', 'native', 'tesseract');
  return { bundle, binary: path.join(bundle, 'tesseract'), lib: path.join(bundle, 'lib'), tessdata: path.join(bundle, 'tessdata') };
}

function commandText(value) {
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value || '');
}

function requireSuccess(result, label) {
  if (!result || result.status !== 0 || result.error) throw new Error(`Bundled Tesseract ${label} failed.`);
  if (Buffer.byteLength(commandText(result.stdout), 'utf8') > MAX_COMMAND_OUTPUT || Buffer.byteLength(commandText(result.stderr), 'utf8') > MAX_COMMAND_OUTPUT) {
    throw new Error(`Bundled Tesseract ${label} exceeded the output limit.`);
  }
}

function lddCommand() {
  return ['/usr/bin/ldd', '/bin/ldd'].find((candidate) => fs.existsSync(candidate)) || 'ldd';
}

function verifyTesseractBundle({ bundleDir, platform = 'linux', arch = process.arch, runCommand = spawnSync } = {}) {
  if (platform !== 'linux') throw new Error(`Bundled Tesseract is only supported on Linux, not ${platform}.`);
  const target = normalizeArch(arch);
  if (target !== 'x64' && target !== 'arm64') throw new Error(`Unsupported Tesseract target architecture: ${arch}.`);
  if (!bundleDir) throw new Error('A bundled Tesseract directory is required.');
  const manifestPath = path.join(bundleDir, 'MANIFEST.json');
  const manifestStat = fs.lstatSync(manifestPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) throw new Error('Bundled Tesseract MANIFEST.json must be a regular non-symlink file.');
  if (manifestStat.size === 0 || manifestStat.size > 1024 * 1024) throw new Error('Bundled Tesseract MANIFEST.json has an invalid size.');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error('Bundled Tesseract MANIFEST.json is not valid JSON.');
  }
  validateBundleFiles(bundleDir, manifest, { arch: target });

  const binary = path.join(bundleDir, 'tesseract');
  const lib = path.join(bundleDir, 'lib');
  const tessdata = path.join(bundleDir, 'tessdata');
  const env = {
    HOME: '',
    LANG: 'C.UTF-8',
    LD_LIBRARY_PATH: lib,
    TESSDATA_PREFIX: tessdata,
    PATH: '',
    OMP_THREAD_LIMIT: '1',
  };
  const options = { env, encoding: 'utf8', maxBuffer: MAX_COMMAND_OUTPUT, timeout: COMMAND_TIMEOUT_MS };

  const dependencies = runCommand(lddCommand(), [binary], options);
  requireSuccess(dependencies, 'ldd dependency check');
  verifyLddResolution(commandText(dependencies.stdout), manifest, bundleDir);

  const version = runCommand(binary, ['--version'], options);
  requireSuccess(version, '--version');
  const reported = commandText(version.stdout).split(/\r?\n/, 1)[0].trim();
  if (reported !== manifest.version) {
    throw new Error(`Bundled Tesseract version mismatch: manifest says ${manifest.version}, binary reported a different version.`);
  }

  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-tesseract-verify-'));
  const fixturePath = path.join(fixtureDir, 'fixture.png');
  try {
    fs.chmodSync(fixtureDir, 0o700);
    fs.writeFileSync(fixturePath, OCR_FIXTURE_PNG, { mode: 0o600 });
    fs.chmodSync(fixturePath, 0o600);
    const recognition = runCommand(binary, [fixturePath, 'stdout', '--psm', '7', '-l', 'eng'], options);
    requireSuccess(recognition, 'OCR fixture');
    const recognized = commandText(recognition.stdout).replace(/\s+/g, ' ').trim().toUpperCase();
    if (!recognized) throw new Error('Bundled Tesseract OCR fixture returned empty output.');
    if (!recognized.includes(OCR_EXPECTED_TEXT)) {
      throw new Error(`Bundled Tesseract OCR fixture did not recognize ${OCR_EXPECTED_TEXT}; got ${JSON.stringify(recognized.slice(0, 80))}.`);
    }
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
  return { status: 'verified', version: reported, bundle: bundleDir, files: manifest.files.length };
}

function verifyTesseractPackage({ projectDir, packageDir, platform = 'linux', arch = process.arch, runCommand } = {}) {
  const paths = bundledPaths({ projectDir, packageDir, platform, arch });
  return verifyTesseractBundle({ bundleDir: paths.bundle, platform, arch, runCommand });
}

function parseArgs(argv = []) {
  const options = {};
  for (const argument of argv) {
    const match = /^--(platform|arch|dir)=(.+)$/.exec(argument);
    if (!match) throw new Error(`Unknown argument: ${argument}. Use --platform=<name>, --arch=<name> or --dir=<dir>.`);
    options[match[1]] = match[2];
  }
  return options;
}

function main(argv = process.argv.slice(2)) {
  try {
    const options = parseArgs(argv);
    const projectDir = path.resolve(__dirname, '..');
    const packageDir = options.dir ? path.resolve(options.dir) : undefined;
    const result = verifyTesseractPackage({ projectDir, packageDir, platform: options.platform, arch: options.arch });
    console.log(`Bundled Tesseract verified: ${result.bundle} (${result.version}, ${result.files} files).`);
  } catch (error) {
    console.error(String(error && error.message ? error.message : error));
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { verifyTesseractPackage, verifyTesseractBundle, bundledPaths, parseArgs, main };
