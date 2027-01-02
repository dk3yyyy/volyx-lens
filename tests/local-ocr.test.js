const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  MAX_STDOUT_BYTES,
  OCR_REASON_LABELS,
  OCR_REASON_FALLBACK,
  ocrReasonLabel,
  decodeImageDataUrl,
  resolveTesseractHelper,
  validateVisionHelper,
  validateTesseractHelper,
  validateBundledTesseractHelper,
  runVisionHelper,
  runTesseractHelper,
  createLocalOcr,
} = require('../src/local-ocr');


// The host's own node binary is not a usable fixture: a setup-node install can
// put a symlink in the helper's path, which the darwin validation rejects on
// purpose. A real file is what this contract is about.
function helperFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-ocr-helper-'));
  const helper = path.join(dir, 'volyx-lens-vision-ocr');
  fs.writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return helper;
}

function tesseractFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-ocr-tesseract-'));
  const helper = path.join(dir, 'tesseract');
  fs.writeFileSync(helper, '#!/bin/sh\ncat >/dev/null; printf "hello linux\\n"\n', { mode: 0o755 });
  return helper;
}

function bundledTesseractFixture({ text = 'hello bundled', fail = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-ocr-bundle-'));
  const helper = path.join(dir, 'tesseract');
  const script = fail
    ? '#!/bin/sh\necho "bundled failure" >&2; exit 1\n'
    : `#!/bin/sh\ncat >/dev/null; printf "${text}\\n"\n`;
  fs.writeFileSync(helper, script, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tessdata'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tessdata', 'eng.traineddata'), 'fake-traineddata');
  return dir;
}

function bundleDescriptor(dir) {
  return {
    bundle: dir,
    helper: path.join(dir, 'tesseract'),
    lib: path.join(dir, 'lib'),
    tessdata: path.join(dir, 'tessdata'),
  };
}

function image(value = 'screen') {
  return `data:image/png;base64,${Buffer.from(value).toString('base64')}`;
}

function fakeChild(onInput = null) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = (input) => { if (onInput) onInput(child, input); };
  child.killSignals = [];
  child.kill = (signal) => {
    child.killSignals.push(signal);
    setImmediate(() => child.emit('close', null));
    return true;
  };
  return child;
}

test('local OCR validates image data and platform-specific helper permissions', () => {
  assert.deepEqual(decodeImageDataUrl(image('abc')), Buffer.from('abc'));
  assert.throws(() => decodeImageDataUrl('https://example.test/screen.png'), /invalid_image/);
  assert.equal(validateVisionHelper(helperFixture(), 'linux').ready, false);
  assert.equal(validateVisionHelper(helperFixture(), 'darwin').ready, true);
});

test('Vision helper receives image bytes over stdin with no shell and returns bounded clean text', async () => {
  let options;
  const spawnImpl = (_helper, args, value) => {
    options = { args, value };
    return fakeChild((child, input) => {
      assert.deepEqual(input, Buffer.from('screen'));
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ ok: true, text: ' line one\r\nline\u0000 two ' })));
        child.emit('close', 0);
      });
    });
  };
  const result = await runVisionHelper({ helper: '/private/helper', image: Buffer.from('screen'), spawnImpl });
  assert.deepEqual(result, { status: 'ready', text: 'line one\nline two', truncated: false });
  assert.deepEqual(options.args, []);
  assert.equal(options.value.shell, false);
  assert.deepEqual(options.value.stdio, ['pipe', 'pipe', 'pipe']);
  assert.deepEqual(Object.keys(options.value.env).sort(), ['HOME', 'LANG', 'PATH']);
});

test('Vision helper output is bounded and raw stderr is never returned', async () => {
  const spawnImpl = () => fakeChild((child) => {
    setImmediate(() => {
      child.stderr.emit('data', Buffer.from('sensitive native details'));
      child.stdout.emit('data', Buffer.alloc(MAX_STDOUT_BYTES + 1, 65));
    });
  });
  const result = await runVisionHelper({ helper: '/private/helper', image: Buffer.from('screen'), spawnImpl });
  assert.deepEqual(result, { status: 'failed', reason: 'output_oversized' });
  assert.doesNotMatch(JSON.stringify(result), /sensitive native details/);
});

test('local OCR serializes work and individual cancellation releases queued captures', async () => {
  const children = [];
  const runner = createLocalOcr({
    platform: 'darwin',
    helperPath: helperFixture(),
    spawnImpl: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });
  const first = runner.recognize(image('first'), { jobId: 'tc-1' });
  const second = runner.recognize(image('second'), { jobId: 'tc-2' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 1);
  assert.equal(runner.cancel('tc-2'), true);
  assert.deepEqual(await second, { status: 'cancelled' });
  children[0].stdout.emit('data', Buffer.from(JSON.stringify({ ok: true, text: 'first result' })));
  children[0].emit('close', 0);
  assert.deepEqual(await first, { status: 'ready', text: 'first result', truncated: false });

  const third = runner.recognize(image('third'), { jobId: 'tc-3' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.cancel('tc-3'), true);
  assert.deepEqual(await third, { status: 'cancelled' });
  assert.deepEqual(children[1].killSignals, ['SIGTERM']);
});

test('local OCR can cancel queued work without interrupting the active job', async () => {
  const children = [];
  const runner = createLocalOcr({
    platform: 'darwin',
    helperPath: helperFixture(),
    spawnImpl: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });
  const active = runner.recognize(image('active'), { jobId: 'active' });
  const queued = runner.recognize(image('old-slide'), { jobId: 'old-slide' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(runner.cancelQueued('old-slide'), true);
  assert.deepEqual(await queued, { status: 'cancelled' });
  assert.deepEqual(children[0].killSignals, []);
  children[0].stdout.emit('data', Buffer.from(JSON.stringify({ ok: true, text: 'active result' })));
  children[0].emit('close', 0);
  assert.deepEqual(await active, { status: 'ready', text: 'active result', truncated: false });
  assert.equal(children.length, 1);
});

test('cancelAll resolves queued OCR immediately and prevents it from spawning', async () => {
  const children = [];
  const runner = createLocalOcr({
    platform: 'darwin',
    helperPath: helperFixture(),
    spawnImpl: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });
  const active = runner.recognize(image('active'), { jobId: 'tc-1' });
  const queued = runner.recognize(image('queued'), { jobId: 'tc-2' });
  await new Promise((resolve) => setImmediate(resolve));
  runner.cancelAll();
  assert.deepEqual(await queued, { status: 'cancelled' });
  assert.deepEqual(await active, { status: 'cancelled' });
  assert.equal(children.length, 1);
});

test('Tesseract helper receives image bytes over stdin with no shell and returns bounded clean text', async () => {
  let options;
  const spawnImpl = (_helper, args, value) => {
    options = { args, value };
    return fakeChild((child, input) => {
      assert.deepEqual(input, Buffer.from('screen'));
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(' line one\r\nline\u0000 two '));
        child.emit('close', 0);
      });
    });
  };
  const result = await runTesseractHelper({ helper: '/usr/bin/tesseract', image: Buffer.from('screen'), spawnImpl });
  assert.deepEqual(result, { status: 'ready', text: 'line one\nline two', truncated: false });
  assert.deepEqual(options.args, ['stdin', 'stdout', '--psm', '6']);
  assert.equal(options.value.shell, false);
  assert.deepEqual(options.value.stdio, ['pipe', 'pipe', 'pipe']);
});

test('Tesseract helper reports a non-zero exit without leaking stderr', async () => {
  const spawnImpl = () => fakeChild((child) => {
    setImmediate(() => {
      child.stderr.emit('data', Buffer.from('sensitive tesseract details'));
      child.emit('close', 1);
    });
  });
  const result = await runTesseractHelper({ helper: '/usr/bin/tesseract', image: Buffer.from('screen'), spawnImpl });
  assert.deepEqual(result, { status: 'failed', reason: 'helper_reported_error' });
  assert.doesNotMatch(JSON.stringify(result), /sensitive tesseract details/);
});

test('Linux OCR resolves a system Tesseract and validates it, or reports it missing', () => {
  assert.equal(validateTesseractHelper(null, 'linux').ready, false);
  assert.equal(validateTesseractHelper(null, 'linux').reason, 'tesseract_missing');
  assert.equal(validateTesseractHelper('/usr/bin/tesseract', 'darwin').ready, false);
  assert.equal(validateTesseractHelper('/usr/bin/tesseract', 'darwin').reason, 'unsupported_platform');
  const fixture = tesseractFixture();
  const config = validateTesseractHelper(fixture, 'linux');
  assert.equal(config.ready, true);
  assert.equal(config.engine, 'tesseract');
  assert.equal(resolveTesseractHelper({ tesseractPath: fixture, env: {} }), fixture);
  assert.equal(resolveTesseractHelper({ env: { PATH: '', VOLYX_LENS_TESSERACT_BIN: fixture } }), fixture);
  assert.equal(resolveTesseractHelper({ env: { PATH: '' }, candidatePaths: [] }), null);
});

test('Vision helper rejects group- or world-writable files and parent directories', { skip: process.platform === 'win32' }, (t) => {
  const writableHelper = helperFixture();
  const writableHelperDir = path.dirname(writableHelper);
  t.after(() => fs.rmSync(writableHelperDir, { recursive: true, force: true }));
  fs.chmodSync(writableHelper, 0o775);
  assert.equal(validateVisionHelper(writableHelper, 'darwin').ready, false);
  assert.equal(validateVisionHelper(writableHelper, 'darwin').reason, 'unsafe_helper');

  const writableParent = helperFixture();
  const writableParentDir = path.dirname(writableParent);
  t.after(() => fs.rmSync(writableParentDir, { recursive: true, force: true }));
  fs.chmodSync(writableParentDir, 0o775);
  assert.equal(validateVisionHelper(writableParent, 'darwin').ready, false);
  assert.equal(validateVisionHelper(writableParent, 'darwin').reason, 'unsafe_helper');

  const worldWritable = helperFixture();
  const worldWritableDir = path.dirname(worldWritable);
  t.after(() => fs.rmSync(worldWritableDir, { recursive: true, force: true }));
  fs.chmodSync(worldWritable, 0o757);
  assert.equal(validateVisionHelper(worldWritable, 'darwin').ready, false);
});

test('Linux Tesseract rejects group-writable binaries, parent directories and symlinks', { skip: process.platform === 'win32' }, (t) => {
  const writableHelper = tesseractFixture();
  const writableHelperDir = path.dirname(writableHelper);
  t.after(() => fs.rmSync(writableHelperDir, { recursive: true, force: true }));
  fs.chmodSync(writableHelper, 0o775);
  assert.equal(validateTesseractHelper(writableHelper, 'linux').ready, false);
  assert.equal(validateTesseractHelper(writableHelper, 'linux').reason, 'unsafe_helper');

  const writableParent = tesseractFixture();
  const writableParentDir = path.dirname(writableParent);
  t.after(() => fs.rmSync(writableParentDir, { recursive: true, force: true }));
  fs.chmodSync(writableParentDir, 0o775);
  assert.equal(validateTesseractHelper(writableParent, 'linux').ready, false);
  assert.equal(validateTesseractHelper(writableParent, 'linux').reason, 'unsafe_helper');

  const linkedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-ocr-link-'));
  t.after(() => fs.rmSync(linkedDir, { recursive: true, force: true }));
  const target = path.join(linkedDir, 'tesseract');
  fs.writeFileSync(target, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const linkedHelper = path.join(linkedDir, 'tesseract-link');
  fs.symlinkSync(target, linkedHelper);
  assert.equal(validateTesseractHelper(linkedHelper, 'linux').ready, false);
  assert.equal(validateTesseractHelper(linkedHelper, 'linux').reason, 'unsafe_helper');

  const linkedParent = path.join(linkedDir, 'bin-link');
  fs.symlinkSync(linkedDir, linkedParent);
  assert.equal(validateTesseractHelper(path.join(linkedParent, 'tesseract'), 'linux').ready, false);
  assert.equal(validateTesseractHelper(path.join(linkedParent, 'tesseract'), 'linux').reason, 'unsafe_helper');
});

test('bundled Tesseract rejects group-writable helper, library/tessdata directories and symlinks', { skip: process.platform === 'win32' }, (t) => {
  const check = (dir) => validateBundledTesseractHelper(bundleDescriptor(dir), 'linux');

  const healthy = bundledTesseractFixture();
  t.after(() => fs.rmSync(healthy, { recursive: true, force: true }));
  assert.equal(check(healthy).ready, true);

  const writableHelper = bundledTesseractFixture();
  t.after(() => fs.rmSync(writableHelper, { recursive: true, force: true }));
  fs.chmodSync(path.join(writableHelper, 'tesseract'), 0o775);
  assert.equal(check(writableHelper).ready, false);
  assert.equal(check(writableHelper).reason, 'unsafe_helper');

  const writableLib = bundledTesseractFixture();
  t.after(() => fs.rmSync(writableLib, { recursive: true, force: true }));
  fs.chmodSync(path.join(writableLib, 'lib'), 0o775);
  assert.equal(check(writableLib).ready, false);
  assert.equal(check(writableLib).reason, 'unsafe_helper');

  const writableTessdata = bundledTesseractFixture();
  t.after(() => fs.rmSync(writableTessdata, { recursive: true, force: true }));
  fs.chmodSync(path.join(writableTessdata, 'tessdata'), 0o775);
  assert.equal(check(writableTessdata).ready, false);
  assert.equal(check(writableTessdata).reason, 'unsafe_helper');

  const writableTraineddata = bundledTesseractFixture();
  t.after(() => fs.rmSync(writableTraineddata, { recursive: true, force: true }));
  fs.chmodSync(path.join(writableTraineddata, 'tessdata', 'eng.traineddata'), 0o664);
  assert.equal(check(writableTraineddata).ready, false);
  assert.equal(check(writableTraineddata).reason, 'unsafe_helper');

  const linked = bundledTesseractFixture();
  t.after(() => fs.rmSync(linked, { recursive: true, force: true }));
  fs.renameSync(path.join(linked, 'lib'), path.join(linked, 'real-lib'));
  fs.symlinkSync(path.join(linked, 'real-lib'), path.join(linked, 'lib'));
  assert.equal(check(linked).ready, false);
  assert.equal(check(linked).reason, 'unsafe_helper');
});

test('bundled Tesseract rejects group-writable or symlinked library files and unsafe extra tessdata', { skip: process.platform === 'win32' }, (t) => {
  const check = (dir) => validateBundledTesseractHelper(bundleDescriptor(dir), 'linux');

  const healthy = bundledTesseractFixture();
  t.after(() => fs.rmSync(healthy, { recursive: true, force: true }));
  const safeLibrary = path.join(healthy, 'lib', 'libtesseract.so.5');
  fs.writeFileSync(safeLibrary, 'fake-library', { mode: 0o644 });
  fs.chmodSync(safeLibrary, 0o644);
  const safeTraineddata = path.join(healthy, 'tessdata', 'osd.traineddata');
  fs.writeFileSync(safeTraineddata, 'fake-osd', { mode: 0o644 });
  fs.chmodSync(safeTraineddata, 0o644);
  assert.equal(check(healthy).ready, true, 'safe regular library and tessdata files are accepted');

  const writableLibrary = bundledTesseractFixture();
  t.after(() => fs.rmSync(writableLibrary, { recursive: true, force: true }));
  const writableLibraryFile = path.join(writableLibrary, 'lib', 'libtesseract.so.5');
  fs.writeFileSync(writableLibraryFile, 'fake-library', { mode: 0o644 });
  fs.chmodSync(writableLibraryFile, 0o775);
  assert.equal(check(writableLibrary).ready, false);
  assert.equal(check(writableLibrary).reason, 'unsafe_helper');

  const linkedLibrary = bundledTesseractFixture();
  t.after(() => fs.rmSync(linkedLibrary, { recursive: true, force: true }));
  const realLibrary = path.join(linkedLibrary, 'real-library.so');
  fs.writeFileSync(realLibrary, 'fake-library', { mode: 0o644 });
  fs.symlinkSync(realLibrary, path.join(linkedLibrary, 'lib', 'libtesseract.so.5'));
  assert.equal(check(linkedLibrary).ready, false);
  assert.equal(check(linkedLibrary).reason, 'unsafe_helper');

  const writableExtraTessdata = bundledTesseractFixture();
  t.after(() => fs.rmSync(writableExtraTessdata, { recursive: true, force: true }));
  const osd = path.join(writableExtraTessdata, 'tessdata', 'osd.traineddata');
  fs.writeFileSync(osd, 'fake-osd', { mode: 0o644 });
  fs.chmodSync(osd, 0o664);
  assert.equal(check(writableExtraTessdata).ready, false);
  assert.equal(check(writableExtraTessdata).reason, 'unsafe_helper');
});

test('Linux OCR skips an unsafe PATH candidate when a safe system Tesseract follows', { skip: process.platform === 'win32' }, (t) => {
  const unsafeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-ocr-unsafe-'));
  const safeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-ocr-safe-'));
  t.after(() => fs.rmSync(unsafeDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(safeDir, { recursive: true, force: true }));
  const unsafe = path.join(unsafeDir, 'tesseract');
  const safe = path.join(safeDir, 'tesseract');
  fs.writeFileSync(unsafe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(unsafe, 0o775);
  fs.writeFileSync(safe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  assert.equal(resolveTesseractHelper({ env: { PATH: `${unsafeDir}:${safeDir}` }, candidatePaths: [] }), safe);
  // With only an unsafe candidate left, resolution still reports it so validation can explain the failure.
  assert.equal(resolveTesseractHelper({ env: { PATH: unsafeDir }, candidatePaths: [] }), unsafe);
  assert.equal(validateTesseractHelper(unsafe, 'linux').reason, 'unsafe_helper');
});

test('local OCR reports an unsafe Tesseract instead of spawning it', { skip: process.platform === 'win32' }, async (t) => {
  const helper = tesseractFixture();
  t.after(() => fs.rmSync(path.dirname(helper), { recursive: true, force: true }));
  fs.chmodSync(helper, 0o775);
  let spawned = false;
  const runner = createLocalOcr({
    platform: 'linux',
    tesseractPath: helper,
    bundledTesseract: null,
    env: { PATH: '' },
    spawnImpl: () => { spawned = true; return fakeChild(); },
  });
  assert.deepEqual(runner.availability(), { available: false, engine: null, reason: 'unsafe_helper' });
  assert.deepEqual(await runner.recognize(image()), { status: 'unavailable', reason: 'unsafe_helper' });
  assert.equal(spawned, false);
});

test('local OCR reports an unsafe system Tesseract when the bundle is absent', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-ocr-system-unsafe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const helper = path.join(dir, 'tesseract');
  fs.writeFileSync(helper, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(helper, 0o775);
  let spawned = false;
  const runner = createLocalOcr({
    platform: 'linux',
    bundledTesseract: path.join(dir, 'absent-bundle'),
    candidatePaths: [],
    env: { PATH: dir },
    spawnImpl: () => { spawned = true; return fakeChild(); },
  });
  assert.deepEqual(runner.availability(), { available: false, engine: null, reason: 'unsafe_helper' });
  assert.deepEqual(await runner.recognize(image()), { status: 'unavailable', reason: 'unsafe_helper' });
  assert.equal(spawned, false);
});

test('Linux OCR via system Tesseract recognizes a screen when installed', async () => {
  const fixture = tesseractFixture();
  const runner = createLocalOcr({
    platform: 'linux',
    tesseractPath: fixture,
    spawnImpl: () => fakeChild((child) => setImmediate(() => {
      child.stdout.emit('data', Buffer.from('hello linux\n'));
      child.emit('close', 0);
    })),
  });
  assert.deepEqual(runner.availability(), { available: true, engine: 'tesseract', reason: null });
  assert.deepEqual(await runner.recognize(image('screen')), { status: 'ready', text: 'hello linux', truncated: false });
});

test('Linux OCR prefers the bundled Tesseract and passes it its own libraries and tessdata', async () => {
  const bundle = bundledTesseractFixture();
  let seenEnv;
  const runner = createLocalOcr({
    platform: 'linux',
    bundledTesseract: bundle,
    env: { PATH: '' },
    spawnImpl: (helper, args, value) => {
      seenEnv = value.env;
      return fakeChild((child, input) => {
        assert.deepEqual(input, Buffer.from('screen'));
        setImmediate(() => {
          child.stdout.emit('data', Buffer.from('bundled text'));
          child.emit('close', 0);
        });
      });
    },
  });
  assert.deepEqual(runner.availability(), { available: true, engine: 'tesseract', reason: null });
  assert.deepEqual(await runner.recognize(image('screen')), { status: 'ready', text: 'bundled text', truncated: false });
  assert.equal(seenEnv.TESSDATA_PREFIX, path.join(bundle, 'tessdata'));
  assert.ok(String(seenEnv.LD_LIBRARY_PATH).startsWith(path.join(bundle, 'lib')));
});

test('an explicit path to the bundled Tesseract retains its environment without a duplicate spawn', async () => {
  const bundle = bundledTesseractFixture();
  const helper = path.join(bundle, 'tesseract');
  const spawned = [];
  const runner = createLocalOcr({
    platform: 'linux',
    bundledTesseract: bundle,
    tesseractPath: helper,
    env: { PATH: '' },
    spawnImpl: (spawnedHelper, args, options) => {
      spawned.push({ helper: spawnedHelper, env: options.env });
      return fakeChild((child) => setImmediate(() => {
        child.stdout.emit('data', Buffer.from('bundled text'));
        child.emit('close', 0);
      }));
    },
  });
  assert.deepEqual(runner.availability(), { available: true, engine: 'tesseract', reason: null });
  assert.deepEqual(await runner.recognize(image('screen')), { status: 'ready', text: 'bundled text', truncated: false });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].helper, fs.realpathSync(helper));
  assert.equal(spawned[0].env.TESSDATA_PREFIX, path.join(bundle, 'tessdata'));
  assert.ok(String(spawned[0].env.LD_LIBRARY_PATH).startsWith(path.join(bundle, 'lib')));
});

test('Linux OCR falls through to system Tesseract when the bundled binary fails', async (t) => {
  const bundle = bundledTesseractFixture({ fail: true });
  const systemRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-ocr-system-'));
  const previousCwd = process.cwd();
  t.after(() => {
    process.chdir(previousCwd);
    fs.rmSync(systemRoot, { recursive: true, force: true });
  });
  process.chdir(systemRoot);
  fs.mkdirSync('system');
  const systemHelper = path.join('system', 'tesseract');
  fs.writeFileSync(systemHelper, '#!/bin/sh\ncat >/dev/null; printf "hello linux\\n"\n', { mode: 0o755 });
  const bundledHelper = fs.realpathSync(path.join(bundle, 'tesseract'));
  const spawned = [];
  const runner = createLocalOcr({
    platform: 'linux',
    bundledTesseract: bundle,
    env: { PATH: 'system' },
    spawnImpl: (helper) => {
      spawned.push(helper);
      return fakeChild((child) => setImmediate(() => {
        if (helper === bundledHelper) return child.emit('close', 1);
        child.stdout.emit('data', Buffer.from('hello linux\n'));
        child.emit('close', 0);
      }));
    },
  });
  assert.deepEqual(await runner.recognize(image('screen')), { status: 'ready', text: 'hello linux', truncated: false });
  assert.deepEqual(spawned, [bundledHelper, fs.realpathSync(systemHelper)]);
});

test('Linux OCR does not try the same explicit system Tesseract twice', async () => {
  const bundle = bundledTesseractFixture({ fail: true });
  const systemHelper = tesseractFixture();
  fs.writeFileSync(systemHelper, '#!/bin/sh\necho "system failure" >&2; exit 1\n', { mode: 0o755 });
  const spawned = [];
  const runner = createLocalOcr({
    platform: 'linux',
    bundledTesseract: bundle,
    tesseractPath: systemHelper,
    env: { PATH: '' },
    spawnImpl: (helper) => {
      spawned.push(helper);
      return fakeChild((child) => setImmediate(() => child.emit('close', 1)));
    },
  });
  assert.deepEqual(await runner.recognize(image('screen')), { status: 'failed', reason: 'helper_exit' });
  assert.deepEqual(spawned, [fs.realpathSync(systemHelper), fs.realpathSync(path.join(bundle, 'tesseract'))]);
});

test('Linux OCR without Tesseract reports it missing without decoding or spawning', async () => {
  let spawned = false;
  const runner = createLocalOcr({ platform: 'linux', tesseractPath: '/missing/tesseract', bundledTesseract: null, env: { PATH: '' }, spawnImpl: () => { spawned = true; } });
  assert.deepEqual(runner.availability(), { available: false, engine: null, reason: 'tesseract_missing' });
  assert.deepEqual(await runner.recognize(image()), { status: 'unavailable', reason: 'tesseract_missing' });
  assert.equal(spawned, false);
});

test('non-macOS OCR reports unavailable without decoding or spawning', async () => {
  let spawned = false;
  const runner = createLocalOcr({ platform: 'win32', helperPath: '/missing', spawnImpl: () => { spawned = true; } });
  assert.deepEqual(runner.availability(), { available: false, engine: null, reason: 'unsupported_platform' });
  assert.deepEqual(await runner.recognize(image()), { status: 'unavailable', reason: 'unsupported_platform' });
  assert.equal(spawned, false);
});

test('every OCR reason maps to stable user-facing wording with no filesystem paths', () => {
  // Wording is part of the contract: when it changes, this test changes with it
  // rather than the pane drifting to a different sentence per release.
  assert.deepEqual({ ...OCR_REASON_LABELS }, {
    unsupported_platform: 'not available on this platform',
    helper_missing: 'helper not installed in this build',
    tesseract_missing: 'Tesseract is not installed',
    unsafe_helper: 'helper failed its safety check',
    spawn_failed: 'helper could not start',
    timeout: 'helper timed out',
    output_oversized: 'helper returned too much data',
    helper_reported_error: 'helper reported an error',
    helper_exit: 'helper stopped unexpectedly',
    invalid_output: 'helper returned unreadable output',
    invalid_image: 'screen image could not be read',
    internal_error: 'recognition failed unexpectedly',
  });
  for (const [code, label] of Object.entries(OCR_REASON_LABELS)) {
    assert.equal(ocrReasonLabel(code), label, code);
    assert.ok(label.length > 0 && label.length <= 80, `${code} stays short`);
    assert.doesNotMatch(label, /[\\/]/, `${code} has no separator`);
    assert.doesNotMatch(label, /volyx-lens-vision-ocr|native-bin|Users|private\/var/, `${code} names no helper or path`);
  }
  // Unknown and prototype-shaped input gets the neutral fallback instead of
  // leaking whatever was passed in.
  assert.equal(ocrReasonLabel('__proto__'), OCR_REASON_FALLBACK);
  assert.equal(ocrReasonLabel('/Users/someone/helper'), OCR_REASON_FALLBACK);
  assert.equal(ocrReasonLabel(undefined), OCR_REASON_FALLBACK);
  assert.equal(ocrReasonLabel({ reason: 'helper_missing' }), OCR_REASON_FALLBACK);

  // The availability path that main actually reads feeds the same mapping.
  const runner = createLocalOcr({ platform: 'linux', tesseractPath: '/missing/tesseract', bundledTesseract: null, env: { PATH: '' } });
  const availability = runner.availability();
  assert.equal(availability.available, false);
  assert.equal(ocrReasonLabel(availability.reason), 'Tesseract is not installed');
});
