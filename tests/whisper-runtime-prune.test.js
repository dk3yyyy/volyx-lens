'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  prepareWhisperRuntime,
  removeStaleRuntimeFiles,
  runtimeFileNames,
} = require('../scripts/prepare-whisper-runtime');
const pkg = require('../package.json');

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function temporaryDir(prefix = 'volyx-whisper-prune-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeTarGz({ binaryPath, contents, libraries = [] }) {
  const stage = temporaryDir('volyx-whisper-prune-archive-');
  const fixture = path.join(stage, 'fixture');
  const binary = path.join(fixture, binaryPath);
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, contents, { mode: 0o755 });
  for (const library of libraries) {
    const target = path.join(fixture, library.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, library.contents, { mode: 0o755 });
  }
  const archive = path.join(stage, 'fixture.tar.gz');
  const result = spawnSync('tar', ['-czf', archive, '-C', stage, 'fixture'], { encoding: 'utf8' });
  assert.equal(result.status, 0, `fixture archive was created (tar said: ${String(result.stderr || '').trim()})`);
  return { bytes: fs.readFileSync(archive) };
}

function stubFetch(bytes) {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: () => String(bytes.length) },
    arrayBuffer: async () => bytes,
  });
}

function runtimeFixture({ platform, arch, binaryName, libraries = [] }) {
  const binaryContents = Buffer.from(`fixture ${binaryName} bytes`);
  const libraryFiles = libraries.map((name) => ({
    path: `fixture/${name}`,
    name,
    contents: Buffer.from(`fixture ${name} bytes`),
  }));
  const { bytes } = makeTarGz({
    binaryPath: binaryName,
    contents: binaryContents,
    libraries: libraryFiles.map((library) => ({ path: library.name, contents: library.contents })),
  });
  const runtime = {
    platform,
    arch,
    release: 'v0.0.0-test',
    tag: 'btest',
    asset: 'fixture.tar.gz',
    assetUrl: 'https://example.invalid/fixture.tar.gz',
    sha256: sha256(bytes),
    archive: 'tar.gz',
    binary: `fixture/${binaryName}`,
    binaryName,
    binarySha256: sha256(binaryContents),
    libraries: libraryFiles.map((library) => ({
      path: library.path,
      name: library.name,
      sha256: sha256(library.contents),
    })),
  };
  return { runtime, bytes, binaryContents, libraryContents: new Map(libraryFiles.map((library) => [library.name, library.contents])) };
}

function stageFile(directory, name, contents) {
  const file = path.join(directory, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode: 0o755 });
}

test('removeStaleRuntimeFiles keeps only the target runtime and drops every other manifest file', () => {
  const directory = temporaryDir();
  stageFile(directory, 'whisper-server', 'linux binary');
  stageFile(directory, 'libwhisper.so.1', 'linux library');
  stageFile(directory, 'whisper-server.exe', 'windows binary');
  stageFile(directory, 'whisper.dll', 'windows library');
  stageFile(directory, 'volyx-lens-system-audio', 'native helper');

  const target = { binaryName: 'whisper-server', libraries: [{ name: 'libwhisper.so.1' }] };
  const removed = removeStaleRuntimeFiles(directory, runtimeFileNames(target));
  assert.deepEqual(removed.sort(), ['whisper-server.exe', 'whisper.dll']);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['libwhisper.so.1', 'volyx-lens-system-audio', 'whisper-server']);

  // An unsupported target (macOS) passes no keep set and removes them all.
  const rest = removeStaleRuntimeFiles(directory);
  assert.deepEqual(rest.sort(), ['libwhisper.so.1', 'whisper-server']);
  assert.deepEqual(fs.readdirSync(directory), ['volyx-lens-system-audio']);
});

test('a Windows pack removes Linux runtime files left by an earlier Linux pack', async () => {
  const projectDir = temporaryDir();
  const nativeBin = path.join(projectDir, 'native-bin');
  stageFile(nativeBin, 'whisper-server', 'stale linux binary');
  stageFile(nativeBin, 'libwhisper.so.1', 'stale linux library');
  stageFile(nativeBin, 'libggml.so.0', 'stale linux library');
  stageFile(nativeBin, 'libggml-cpu-x64.so', 'stale linux backend');
  stageFile(nativeBin, 'libggml-cpu-legacy.so', 'stale linux backend from an older release');
  stageFile(nativeBin, 'volyx-lens-system-audio', 'sorted native helper');
  stageFile(nativeBin, 'tesseract/tessdata/eng.traineddata', 'tesseract data');

  const { runtime, bytes, binaryContents, libraryContents } = runtimeFixture({
    platform: 'win32',
    arch: 'x64',
    binaryName: 'whisper-server.exe',
    libraries: ['whisper.dll', 'ggml.dll', 'ggml-cpu-x64.dll'],
  });
  const logs = [];
  const result = await prepareWhisperRuntime({
    projectDir,
    cacheDir: path.join(projectDir, 'cache'),
    fetchImpl: stubFetch(bytes),
    runtime,
    log: (line) => logs.push(line),
  });

  assert.equal(result.status, 'installed');
  assert.deepEqual(result.removed.sort(), ['libggml-cpu-legacy.so', 'libggml-cpu-x64.so', 'libggml.so.0', 'libwhisper.so.1', 'whisper-server']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Removed 5 whisper runtime file\(s\) staged by another target/);
  assert.equal(fs.readFileSync(path.join(nativeBin, 'whisper-server.exe'), 'utf8'), binaryContents.toString());
  for (const [name, contents] of libraryContents) {
    assert.equal(fs.readFileSync(path.join(nativeBin, name), 'utf8'), contents.toString());
  }
  // Only the Windows runtime plus the unrelated native helpers remain.
  assert.deepEqual(
    fs.readdirSync(nativeBin).filter((name) => name !== 'cache').sort(),
    ['ggml-cpu-x64.dll', 'ggml.dll', 'tesseract', 'volyx-lens-system-audio', 'whisper-server.exe', 'whisper.dll'],
  );
});

test('an already-installed target keeps its runtime while foreign runtime files are pruned', async () => {
  const projectDir = temporaryDir();
  const nativeBin = path.join(projectDir, 'native-bin');
  const { runtime, bytes, binaryContents, libraryContents } = runtimeFixture({
    platform: 'linux',
    arch: 'x64',
    binaryName: 'whisper-server',
    libraries: ['libwhisper.so.1'],
  });
  await prepareWhisperRuntime({
    projectDir,
    cacheDir: path.join(projectDir, 'cache'),
    fetchImpl: stubFetch(bytes),
    runtime,
    log: () => {},
  });

  stageFile(nativeBin, 'whisper-server.exe', 'stale windows binary');
  stageFile(nativeBin, 'whisper.dll', 'stale windows library');
  stageFile(nativeBin, 'ggml-cpu-x64.dll', 'stale windows backend');

  const logs = [];
  const result = await prepareWhisperRuntime({
    projectDir,
    cacheDir: path.join(projectDir, 'cache'),
    fetchImpl: stubFetch(bytes),
    runtime,
    log: (line) => logs.push(line),
  });
  assert.equal(result.status, 'up-to-date');
  assert.deepEqual(result.removed.sort(), ['ggml-cpu-x64.dll', 'whisper-server.exe', 'whisper.dll']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /already installed/);
  assert.match(logs[0], /Removed 3 whisper runtime file\(s\) staged by another target/);
  assert.equal(fs.readFileSync(path.join(nativeBin, 'whisper-server'), 'utf8'), binaryContents.toString());
  for (const [name, contents] of libraryContents) {
    assert.equal(fs.readFileSync(path.join(nativeBin, name), 'utf8'), contents.toString());
  }
  for (const name of ['whisper-server.exe', 'whisper.dll', 'ggml-cpu-x64.dll']) {
    assert.equal(fs.existsSync(path.join(nativeBin, name)), false, `${name} must not survive`);
  }
});

test('a stale runtime sharing target file names is fully replaced before install', async () => {
  const projectDir = temporaryDir();
  const nativeBin = path.join(projectDir, 'native-bin');
  stageFile(nativeBin, 'whisper-server', 'stale server from another target');
  stageFile(nativeBin, 'libwhisper.so.1', 'stale library from another target');

  const { runtime, bytes, binaryContents, libraryContents } = runtimeFixture({
    platform: 'linux',
    arch: 'x64',
    binaryName: 'whisper-server',
    libraries: ['libwhisper.so.1'],
  });
  const result = await prepareWhisperRuntime({
    projectDir,
    cacheDir: path.join(projectDir, 'cache'),
    fetchImpl: stubFetch(bytes),
    runtime,
    log: () => {},
  });

  assert.equal(result.status, 'installed');
  assert.deepEqual(result.removed.sort(), ['libwhisper.so.1', 'whisper-server']);
  assert.equal(fs.readFileSync(path.join(nativeBin, 'whisper-server'), 'utf8'), binaryContents.toString());
  for (const [name, contents] of libraryContents) {
    assert.equal(fs.readFileSync(path.join(nativeBin, name), 'utf8'), contents.toString());
  }
});

test('extraResources ships whisper runtimes only for the matching platform', () => {
  assert.deepEqual(pkg.build.extraResources, [{
    from: 'native-bin',
    to: 'native',
    filter: [
      'volyx-lens-vision-ocr',
      'volyx-lens-system-audio',
      'volyx-speech-worker',
      'volyx-speech-worker.exe',
      'tesseract/**/*',
    ],
  }]);
  assert.deepEqual(pkg.build.win.extraResources, [{
    from: 'native-bin',
    to: 'native',
    filter: ['whisper-server.exe', 'whisper.dll', 'ggml*.dll'],
  }]);
  assert.deepEqual(pkg.build.linux.extraResources, [{
    from: 'native-bin',
    to: 'native',
    filter: ['whisper-server', 'libwhisper.so*', 'libggml*.so*'],
  }]);
  assert.equal(pkg.build.mac.extraResources, undefined, 'macOS has no whisper-server runtime');
});
