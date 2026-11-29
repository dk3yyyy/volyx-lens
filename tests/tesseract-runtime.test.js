'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { prepareTesseractRuntime, SKIP_ENV } = require('../scripts/prepare-tesseract-runtime');
const { verifyTesseractPackage } = require('../scripts/verify-tesseract-package');

const root = path.resolve(__dirname, '..');
const systemTesseract = fs.existsSync('/usr/bin/tesseract') ? '/usr/bin/tesseract' : null;

test('the Tesseract provisioner bundles the system binary, its two libraries and English tessdata', async (t) => {
  if (systemTesseract === null) t.skip('system tesseract is not installed on this host');
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-tesseract-'));
  const result = await prepareTesseractRuntime({ platform: 'linux', arch: 'x64', projectDir, log: () => {} });
  assert.equal(result.status, 'installed');
  assert.match(result.version, /^tesseract /);
  const bundle = path.join(projectDir, 'native-bin', 'tesseract');
  assert.ok(fs.existsSync(path.join(bundle, 'tesseract')));
  assert.ok(fs.existsSync(path.join(bundle, 'lib', 'libtesseract.so.5')));
  assert.ok(fs.existsSync(path.join(bundle, 'lib', 'liblept.so.5')));
  assert.ok(fs.existsSync(path.join(bundle, 'tessdata', 'eng.traineddata')));
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'MANIFEST.json'), 'utf8'));
  assert.equal(manifest.engine, 'tesseract');
  assert.equal(manifest.arch, 'x64');
  assert.equal(manifest.files.length, 4);
  // Second run is idempotent: the same files, no error, no duplication.
  const again = await prepareTesseractRuntime({ platform: 'linux', arch: 'x64', projectDir, log: () => {} });
  assert.equal(again.status, 'installed');
});

test('the Tesseract provisioner is skipped on demand and removes a stale bundle off Linux', async () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-tesseract-'));
  const bundle = path.join(projectDir, 'native-bin', 'tesseract');
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(bundle, 'stale'), 'stale');
  const previous = process.env[SKIP_ENV];
  process.env[SKIP_ENV] = '1';
  try {
    const skipped = await prepareTesseractRuntime({ platform: 'linux', arch: 'x64', projectDir, log: () => {} });
    assert.equal(skipped.status, 'skipped');
  } finally {
    if (previous === undefined) delete process.env[SKIP_ENV];
    else process.env[SKIP_ENV] = previous;
  }
  const removed = await prepareTesseractRuntime({ platform: 'darwin', arch: 'arm64', projectDir, log: () => {} });
  assert.equal(removed.status, 'unsupported');
  assert.equal(fs.existsSync(bundle), false);
});

test('the Tesseract provisioner fails clearly when no system Tesseract exists', async () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-tesseract-'));
  const previousPath = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    await assert.rejects(
      prepareTesseractRuntime({ platform: 'linux', arch: 'x64', projectDir, log: () => {} }),
      /sudo apt install tesseract-ocr/,
    );
  } finally {
    process.env.PATH = previousPath;
  }
});

test('the bundled Tesseract verifies and runs with no system Tesseract on PATH', async (t) => {
  if (systemTesseract === null) t.skip('system tesseract is not installed on this host');
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-tesseract-'));
  await prepareTesseractRuntime({ platform: 'linux', arch: 'x64', projectDir, log: () => {} });
  // verifyTesseractPackage reads dist/linux-unpacked by default; point it at
  // a fake packaged tree holding the freshly prepared bundle.
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-tesseract-pkg-'));
  const target = path.join(packageDir, 'resources', 'native');
  fs.mkdirSync(target, { recursive: true });
  fs.cpSync(path.join(projectDir, 'native-bin', 'tesseract'), path.join(target, 'tesseract'), { recursive: true });
  const result = verifyTesseractPackage({ projectDir, packageDir });
  assert.equal(result.status, 'verified');
  assert.match(result.version, /^tesseract /);
  assert.equal(result.files, 4);
});

test('packaging ships the bundled Tesseract and verifies it', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const filter = packageJson.build.extraResources[0].filter;
  assert.ok(filter.includes('tesseract/**/*'), 'bundled Tesseract must be shippable via extraResources');
  assert.match(packageJson.scripts['verify:tesseract-package'], /verify-tesseract-package/);
  const beforePack = fs.readFileSync(path.join(root, 'scripts', 'before-pack.js'), 'utf8');
  assert.match(beforePack, /prepareTesseractRuntime/);
  const localOcr = fs.readFileSync(path.join(root, 'src', 'local-ocr.js'), 'utf8');
  assert.match(localOcr, /resolveBundledTesseractHelper/);
  assert.match(localOcr, /TESSDATA_PREFIX/);
  assert.match(localOcr, /LD_LIBRARY_PATH/);
});
