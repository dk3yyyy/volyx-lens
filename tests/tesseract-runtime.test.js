'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');

const {
  prepareTesseractRuntime,
  findExecutable,
  parsePackageOwners,
  resolveSourcePackages,
  SKIP_ENV,
} = require('../scripts/prepare-tesseract-runtime');
const {
  verifyTesseractPackage,
  bundledPaths,
  parseArgs,
} = require('../scripts/verify-tesseract-package');
const { validateBundleFiles } = require('../scripts/tesseract-runtime');

const root = path.resolve(__dirname, '..');
const systemTesseract = process.platform === 'linux' ? findExecutable('tesseract') : null;
const systemDpkg = process.platform === 'linux' ? findExecutable('dpkg-query') : null;

function temporaryDir(prefix = 'volyx-tesseract-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function elfBuffer(machine = 62) {
  const buffer = Buffer.alloc(64);
  buffer.set([0x7f, 0x45, 0x4c, 0x46], 0);
  buffer[4] = 2;
  buffer[5] = 1;
  buffer[6] = 1;
  buffer.writeUInt16LE(3, 16);
  buffer.writeUInt16LE(machine, 18);
  buffer.writeUInt32LE(1, 20);
  buffer.writeUInt16LE(64, 52);
  return buffer;
}

function fakeSystem({ machine = 62, missingLicense = null, emptyLicense = null, missingCommonLicense = null, symlinkSources = false, leptonicaSoname = 'liblept.so.5' } = {}) {
  const dir = temporaryDir('volyx-tesseract-fake-');
  const sources = path.join(dir, 'sources');
  const lib = path.join(sources, 'lib');
  const tessdata = path.join(sources, 'tessdata');
  const docs = path.join(dir, 'docs');
  const commonLicenses = path.join(dir, 'common-licenses');
  fs.mkdirSync(lib, { recursive: true });
  fs.mkdirSync(tessdata, { recursive: true });
  const binaryReal = path.join(sources, 'tesseract.real');
  const binary = path.join(dir, 'tesseract');
  fs.writeFileSync(binaryReal, elfBuffer(machine), { mode: 0o755 });
  if (symlinkSources) fs.symlinkSync(binaryReal, binary);
  else fs.copyFileSync(binaryReal, binary);
  fs.writeFileSync(path.join(tessdata, 'eng.traineddata'), 'fake English data');

  const leptonicaPackage = leptonicaSoname === 'libleptonica.so.6' ? 'libleptonica6' : 'liblept5';
  const sonames = ['libtesseract.so.5', leptonicaSoname, 'libstdc++.so.6', 'libgcc_s.so.1', 'libpng16.so.16', 'libwebp.so.7', 'libz.so.1'];
  const libraryPaths = new Map();
  for (const soname of sonames) {
    const link = path.join(lib, soname);
    const real = path.join(lib, `${soname}.real`);
    fs.writeFileSync(real, elfBuffer(machine), { mode: 0o644 });
    if (symlinkSources) fs.symlinkSync(real, link);
    else fs.copyFileSync(real, link);
    libraryPaths.set(soname, link);
  }
  const notices = [
    ['tesseract-ocr', 'Tesseract Apache-2.0 notice\n'],
    [leptonicaPackage, 'Leptonica BSD notice\n'],
    ['libtesseract5', 'Tesseract library notice\n'],
    ['libstdc++6', 'GCC runtime notice\nSee /usr/share/common-licenses/GPL-3.\n'],
    ['libgcc-s1', 'GCC exception notice\n'],
    ['libpng16-16', 'PNG codec notice\n'],
    ['libwebp7', 'WebP codec notice\n'],
    ['zlib1g', 'zlib notice\n'],
  ];
  for (const [packageName, contents] of notices) {
    if (packageName === missingLicense) continue;
    const packageDir = path.join(docs, packageName);
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'copyright'), packageName === emptyLicense ? '' : contents);
  }
  for (const [name, contents] of [['Apache-2.0', 'Apache License 2.0\n'], ['GPL-3', 'GNU GPL version 3\nSee /usr/share/common-licenses/Apache-2.0.\n']]) {
    if (name === missingCommonLicense) continue;
    fs.mkdirSync(commonLicenses, { recursive: true });
    fs.writeFileSync(path.join(commonLicenses, name), contents);
  }

  const owners = new Map([
    [binary, 'tesseract-ocr:amd64'],
    [binaryReal, 'tesseract-ocr:amd64'],
    [path.join(tessdata, 'eng.traineddata'), 'tesseract-ocr:amd64'],
    [libraryPaths.get('libtesseract.so.5'), 'libtesseract5:amd64'],
    [libraryPaths.get(leptonicaSoname), `${leptonicaPackage}:amd64`],
    [libraryPaths.get('libstdc++.so.6'), 'libstdc++6:amd64'],
    [libraryPaths.get('libgcc_s.so.1'), 'libgcc-s1:amd64'],
    [libraryPaths.get('libpng16.so.16'), 'libpng16-16:amd64'],
    [libraryPaths.get('libwebp.so.7'), 'libwebp7:amd64'],
    [libraryPaths.get('libz.so.1'), 'zlib1g:amd64'],
  ]);
  if (symlinkSources) {
    owners.set(fs.realpathSync(binary), 'tesseract-ocr:amd64');
    for (const soname of sonames) owners.set(fs.realpathSync(libraryPaths.get(soname)), owners.get(libraryPaths.get(soname)));
  }

  const outputs = new Map();
  const line = (soname, index) => `${soname} => ${libraryPaths.get(soname)} (0x${index.toString(16)})`;
  outputs.set(binary, [
    'linux-vdso.so.1 (0x1)',
    line('libtesseract.so.5', 2),
    line(leptonicaSoname, 3),
    line('libstdc++.so.6', 4),
    line('libgcc_s.so.1', 5),
    line('libwebp.so.7', 6),
    'libc.so.6 => /lib/libc.so.6 (0x6)',
    '/lib64/ld-linux-x86-64.so.2 (0x7)',
  ].join('\n'));
  outputs.set(libraryPaths.get('libtesseract.so.5'), [line(leptonicaSoname, 3), line('libpng16.so.16', 8), line('libstdc++.so.6', 4)].join('\n'));
  outputs.set(libraryPaths.get(leptonicaSoname), [line('libpng16.so.16', 8), line('libwebp.so.7', 6), line('libz.so.1', 9)].join('\n'));
  outputs.set(libraryPaths.get('libstdc++.so.6'), [line('libgcc_s.so.1', 5), 'libm.so.6 => /lib/libm.so.6 (0xa)'].join('\n'));
  outputs.set(libraryPaths.get('libgcc_s.so.1'), 'libc.so.6 => /lib/libc.so.6 (0x6)');
  outputs.set(libraryPaths.get('libpng16.so.16'), line('libz.so.1', 9));
  outputs.set(libraryPaths.get('libwebp.so.7'), line('libz.so.1', 9));
  outputs.set(libraryPaths.get('libz.so.1'), 'libc.so.6 => /lib/libc.so.6 (0x6)');

  const calls = [];
  const runCommand = (command, args) => {
    calls.push({ command, args });
    if (command === 'dpkg-query' || command.endsWith('/dpkg-query')) {
      assert.equal(args[0], '-S');
      const owner = owners.get(args[1]);
      return owner
        ? { status: 0, stdout: `${owner}: /mock/owned-file\n`, stderr: '' }
        : { status: 1, stdout: '', stderr: 'dpkg-query: no path found matching pattern' };
    }
    if (command === 'ldd' || command.endsWith('/ldd')) {
      assert.ok(outputs.has(args[0]), `unexpected ldd target ${args[0]}`);
      return { status: 0, stdout: outputs.get(args[0]), stderr: '' };
    }
    if (args.includes('--list-langs')) return { status: 0, stdout: '', stderr: `List of available languages in "${tessdata}"\n` };
    if (args[0] === '--version') return { status: 0, stdout: 'tesseract 5.5.0\n', stderr: '' };
    throw new Error(`unexpected command ${command} ${args.join(' ')}`);
  };
  const verified = [];
  const verifyImpl = ({ bundleDir, arch }) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'MANIFEST.json'), 'utf8'));
    validateBundleFiles(bundleDir, manifest, { arch, enforcePosixModes: false });
    verified.push(bundleDir);
  };
  return { dir, binary, docs, runCommand, calls, verified, verifyImpl, libraryPaths, tessdata };
}

test('packaged Tesseract paths and CLI arguments select the Linux architecture', () => {
  const projectDir = path.join('/project', 'volyx-lens');
  assert.equal(bundledPaths({ projectDir, platform: 'linux', arch: 'x64' }).bundle, path.join(projectDir, 'dist', 'linux-unpacked', 'resources', 'native', 'tesseract'));
  assert.equal(bundledPaths({ projectDir, platform: 'linux', arch: 'arm64' }).bundle, path.join(projectDir, 'dist', 'linux-arm64-unpacked', 'resources', 'native', 'tesseract'));
  assert.deepEqual(parseArgs(['--arch=arm64', '--platform=linux', '--dir=out']), { arch: 'arm64', platform: 'linux', dir: 'out' });
  assert.throws(() => parseArgs(['--unknown=x64']), /Unknown argument/);
});

test('Debian ownership parsing strips architecture qualifiers and keeps every distinct owner', (t) => {
  assert.deepEqual(parsePackageOwners([
    'libexample:amd64, libexample-extra:arm64: /usr/lib/libexample.so.1',
    'tesseract-ocr: /usr/bin/tesseract',
    '',
  ].join('\n')), ['libexample', 'libexample-extra', 'tesseract-ocr']);
  assert.deepEqual(parsePackageOwners('libexample:amd64: /usr/lib/libexample.so.1\nlibexample:amd64: /usr/lib/libexample.so.1\n'), ['libexample']);
  assert.throws(() => parsePackageOwners('not a dpkg owner line'), /dpkg|owner|package/i);
  assert.throws(() => parsePackageOwners('../unsafe: /tmp/file'), /package|owner/i);
  assert.throws(() => parsePackageOwners('libexample:amd64: C:\\mock\\owned-file\n'), /dpkg|owner|package/i);

  const system = fakeSystem();
  t.after(() => fs.rmSync(system.dir, { recursive: true, force: true }));
  assert.deepEqual(resolveSourcePackages(system.binary, { dpkgQuery: system.runCommand }), ['tesseract-ocr']);
  assert.ok(system.calls.some((call) => call.command === 'dpkg-query' && call.args[0] === '-S' && call.args[1] === system.binary));
});

test('Debian ownership resolution includes both symlink and real paths', { skip: process.platform === 'win32' }, (t) => {
  const linkDir = temporaryDir('volyx-tesseract-owners-');
  t.after(() => fs.rmSync(linkDir, { recursive: true, force: true }));
  const real = path.join(linkDir, 'real');
  const link = path.join(linkDir, 'link');
  fs.writeFileSync(real, 'fixture');
  fs.symlinkSync(real, link);
  const queried = [];
  assert.deepEqual(resolveSourcePackages(link, {
    dpkgQuery: (_command, args) => {
      queried.push(args[1]);
      return { status: 0, stdout: `${args[1] === link ? 'link-package:amd64' : 'real-package:arm64'}: ${args[1]}\n` };
    },
  }), ['link-package', 'real-package']);
  assert.deepEqual(queried, [link, fs.realpathSync(real)]);
});

test('provisioning bundles the full non-base closure, notices and regular files', async (t) => {
  const system = fakeSystem();
  t.after(() => fs.rmSync(system.dir, { recursive: true, force: true }));
  const projectDir = path.join(system.dir, 'project');
  const bundle = path.join(projectDir, 'native-bin', 'tesseract');
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(bundle, 'stale'), 'stale');
  const options = {
    platform: 'linux', arch: 1, projectDir, env: {}, log: () => {},
    binaryPath: system.binary, docRoot: system.docs, runCommand: system.runCommand, dpkgQuery: system.runCommand, verifyImpl: system.verifyImpl,
  };
  const result = await prepareTesseractRuntime(options);
  assert.equal(result.status, 'installed');
  assert.equal(result.bundle, bundle);
  assert.equal(system.verified.length, 1);
  assert.notEqual(system.verified[0], bundle, 'verification must run in the sibling temp directory');
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'MANIFEST.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.engine, 'tesseract');
  assert.equal(manifest.platform, 'linux');
  assert.equal(manifest.arch, 'x64');
  assert.equal(manifest.version, 'tesseract 5.5.0');
  assert.equal('sourceBinary' in manifest, false);
  assert.doesNotMatch(JSON.stringify(manifest), /(?:private|sources)[\\/]|tesseract\.real/);
  assert.deepEqual(manifest.files.map((file) => file.path), [
    'lib/libgcc_s.so.1',
    'lib/liblept.so.5',
    'lib/libpng16.so.16',
    'lib/libstdc++.so.6',
    'lib/libtesseract.so.5',
    'lib/libwebp.so.7',
    'lib/libz.so.1',
    'licenses/common-licenses/Apache-2.0.txt',
    'licenses/common-licenses/GPL-3.txt',
    'licenses/libgcc-s1.txt',
    'licenses/liblept5.txt',
    'licenses/libpng16-16.txt',
    'licenses/libstdc++6.txt',
    'licenses/libtesseract5.txt',
    'licenses/libwebp7.txt',
    'licenses/tesseract-ocr.txt',
    'licenses/zlib1g.txt',
    'tessdata/eng.traineddata',
    'tesseract',
  ]);
  const entry = (relative) => manifest.files.find((file) => file.path === relative);
  assert.deepEqual(entry('tesseract').packages, ['tesseract-ocr']);
  assert.deepEqual(entry('tessdata/eng.traineddata').packages, ['tesseract-ocr']);
  assert.deepEqual(entry('lib/libtesseract.so.5').packages, ['libtesseract5']);
  assert.deepEqual(entry('lib/libstdc++.so.6').packages, ['libstdc++6']);
  assert.deepEqual(entry('lib/libgcc_s.so.1').packages, ['libgcc-s1']);
  assert.deepEqual(entry('lib/libwebp.so.7').packages, ['libwebp7']);
  assert.deepEqual(entry('licenses/tesseract-ocr.txt').commonLicenses, []);
  assert.deepEqual(entry('licenses/libstdc++6.txt').commonLicenses, ['GPL-3']);
  assert.ok(manifest.files.filter((file) => file.role === 'license' && file.packages).every((file) => !file.commonLicenses.includes('Apache-2.0')), 'Apache-2.0 must be referenced only recursively');
  assert.equal(entry('licenses/common-licenses/Apache-2.0.txt').commonLicense, 'Apache-2.0');
  assert.deepEqual(entry('licenses/common-licenses/GPL-3.txt').commonLicenses, ['Apache-2.0']);
  assert.doesNotMatch(JSON.stringify(manifest), /(?:private|sources)[\\/]|tesseract\.real|:amd64/);
  assert.equal(fs.existsSync(path.join(bundle, 'stale')), false);
  for (const file of manifest.files) {
    const stat = fs.lstatSync(path.join(bundle, file.path));
    assert.equal(stat.isSymbolicLink(), false, file.path);
    assert.equal(stat.isFile(), true, file.path);
    if (process.platform !== 'win32') {
      assert.equal(stat.mode & 0o777, file.path === 'tesseract' ? 0o755 : 0o644, file.path);
    }
  }
  if (process.platform !== 'win32') {
    assert.equal(fs.lstatSync(path.join(bundle, 'MANIFEST.json')).mode & 0o777, 0o644);
  }

  fs.writeFileSync(path.join(bundle, 'stale-again'), 'stale');
  await prepareTesseractRuntime(options);
  assert.equal(fs.existsSync(path.join(bundle, 'stale-again')), false, 'a second run must replace, not merge, the bundle');
  assert.equal(fs.readdirSync(path.join(projectDir, 'native-bin')).some((name) => name.startsWith('.tesseract-')), false);
});

test('provisioning supports Ubuntu 26.04 Leptonica 6 ownership and license notices', async (t) => {
  const system = fakeSystem({ leptonicaSoname: 'libleptonica.so.6' });
  t.after(() => fs.rmSync(system.dir, { recursive: true, force: true }));
  const projectDir = path.join(system.dir, 'project');
  const result = await prepareTesseractRuntime({
    platform: 'linux', arch: 'x64', projectDir, env: {}, log: () => {},
    binaryPath: system.binary, docRoot: system.docs, runCommand: system.runCommand,
    dpkgQuery: system.runCommand, verifyImpl: system.verifyImpl,
  });
  assert.equal(result.status, 'installed');
  const manifest = JSON.parse(fs.readFileSync(path.join(result.bundle, 'MANIFEST.json'), 'utf8'));
  const leptonica = manifest.files.find((file) => file.soname === 'libleptonica.so.6');
  assert.deepEqual(leptonica.packages, ['libleptonica6']);
  assert.ok(manifest.files.some((file) => file.path === 'licenses/libleptonica6.txt' && file.packages.includes('libleptonica6')));
  assert.ok(!manifest.files.some((file) => file.path === 'lib/liblept.so.5' || file.path === 'licenses/liblept5.txt'));
});

test('provisioning dereferences POSIX source symlinks into regular bundle files', { skip: process.platform === 'win32' }, async (t) => {
  const system = fakeSystem({ symlinkSources: true });
  t.after(() => fs.rmSync(system.dir, { recursive: true, force: true }));
  const projectDir = path.join(system.dir, 'project');
  const result = await prepareTesseractRuntime({
    platform: 'linux', arch: 'x64', projectDir, env: {}, log: () => {},
    binaryPath: system.binary, docRoot: system.docs, runCommand: system.runCommand,
    dpkgQuery: system.runCommand, verifyImpl: system.verifyImpl,
  });
  assert.equal(result.status, 'installed');
  for (const file of result.files) {
    const stat = fs.lstatSync(path.join(result.bundle, file.path));
    assert.equal(stat.isSymbolicLink(), false, file.path);
    assert.equal(stat.isFile(), true, file.path);
  }
});

test('failed verification cleans the sibling temp and preserves the last complete bundle', async (t) => {
  const system = fakeSystem();
  t.after(() => fs.rmSync(system.dir, { recursive: true, force: true }));
  const projectDir = path.join(system.dir, 'project');
  const bundle = path.join(projectDir, 'native-bin', 'tesseract');
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(bundle, 'previous'), 'last complete bundle');
  await assert.rejects(prepareTesseractRuntime({
    platform: 'linux', arch: 'x64', projectDir, env: {}, log: () => {},
    binaryPath: system.binary, docRoot: system.docs, runCommand: system.runCommand,
    verifyImpl: () => { throw new Error('injected verification failure'); },
  }), /injected verification failure/);
  assert.equal(fs.readFileSync(path.join(bundle, 'previous'), 'utf8'), 'last complete bundle');
  assert.deepEqual(fs.readdirSync(path.join(projectDir, 'native-bin')), ['tesseract']);
});

test('skip and unsupported targets remove stale bundles without running ldd', async (t) => {
  const projectDir = temporaryDir();
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const bundle = path.join(projectDir, 'native-bin', 'tesseract');
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(bundle, 'stale'), 'stale');
  let calls = 0;
  const runCommand = () => { calls += 1; throw new Error('must not run'); };
  const skipped = await prepareTesseractRuntime({ platform: 'linux', arch: 'x64', projectDir, env: { [SKIP_ENV]: '1' }, runCommand, log: () => {} });
  assert.equal(skipped.status, 'skipped');
  assert.equal(fs.existsSync(bundle), false);
  fs.mkdirSync(bundle, { recursive: true });
  const unsupported = await prepareTesseractRuntime({ platform: 'darwin', arch: 'arm64', projectDir, env: {}, runCommand, log: () => {} });
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(fs.existsSync(bundle), false);
  assert.equal(calls, 0);
});

test('provisioning fails clearly for every missing or empty package and common-license notice', async (t) => {
  for (const packageName of ['liblept5', 'libstdc++6', 'libgcc-s1', 'libwebp7']) {
    const missing = fakeSystem({ missingLicense: packageName });
    t.after(() => fs.rmSync(missing.dir, { recursive: true, force: true }));
    const projectDir = path.join(missing.dir, 'project');
    await assert.rejects(prepareTesseractRuntime({
      platform: 'linux', arch: 'x64', projectDir, env: {}, log: () => {},
      binaryPath: missing.binary, docRoot: missing.docs, runCommand: missing.runCommand, dpkgQuery: missing.runCommand, verifyImpl: missing.verifyImpl,
    }), new RegExp(`${packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|copyright|license notice`, 'i'));
    assert.equal(fs.readdirSync(path.join(projectDir, 'native-bin')).some((name) => name.startsWith('.tesseract-')), false);
  }

  const empty = fakeSystem({ emptyLicense: 'libstdc++6' });
  t.after(() => fs.rmSync(empty.dir, { recursive: true, force: true }));
  await assert.rejects(prepareTesseractRuntime({
    platform: 'linux', arch: 'x64', projectDir: path.join(empty.dir, 'project'), env: {}, log: () => {},
    binaryPath: empty.binary, docRoot: empty.docs, runCommand: empty.runCommand, dpkgQuery: empty.runCommand, verifyImpl: empty.verifyImpl,
  }), /libstdc\+\+6|copyright|license notice/i);

  const missingCommon = fakeSystem({ missingCommonLicense: 'Apache-2.0' });
  t.after(() => fs.rmSync(missingCommon.dir, { recursive: true, force: true }));
  await assert.rejects(prepareTesseractRuntime({
    platform: 'linux', arch: 'x64', projectDir: path.join(missingCommon.dir, 'project'), env: {}, log: () => {},
    binaryPath: missingCommon.binary, docRoot: missingCommon.docs, runCommand: missingCommon.runCommand, dpkgQuery: missingCommon.runCommand, verifyImpl: missingCommon.verifyImpl,
  }), /Apache-2\.0|common-licenses/i);
});

test('provisioning rejects sources without Debian package ownership and wrong-architecture ELF before ldd', async (t) => {
  const unowned = fakeSystem();
  t.after(() => fs.rmSync(unowned.dir, { recursive: true, force: true }));
  await assert.rejects(prepareTesseractRuntime({
    platform: 'linux', arch: 'x64', projectDir: path.join(unowned.dir, 'project'), env: {}, log: () => {},
    binaryPath: unowned.binary, docRoot: unowned.docs, runCommand: unowned.runCommand,
    dpkgQuery: () => ({ status: 1, stdout: '', stderr: 'not owned' }), verifyImpl: unowned.verifyImpl,
  }), /package ownership|dpkg-query|owning package/i);

  const wrong = fakeSystem({ machine: 183 });
  t.after(() => fs.rmSync(wrong.dir, { recursive: true, force: true }));
  const wrongProject = path.join(wrong.dir, 'project');
  await assert.rejects(prepareTesseractRuntime({
    platform: 'linux', arch: 'x64', projectDir: wrongProject, env: {}, log: () => {},
    binaryPath: wrong.binary, docRoot: wrong.docs, runCommand: wrong.runCommand, verifyImpl: wrong.verifyImpl,
  }), /architecture|machine|arm64/i);
  assert.equal(wrong.calls.length, 0, 'architecture inspection must precede Linux ldd');
});

test('the Tesseract provisioner fails clearly when no system Tesseract exists', async () => {
  const projectDir = temporaryDir();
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

test('real Linux provisioning and packaged OCR verification use actual Debian ownership', async (t) => {
  if (systemTesseract === null || systemDpkg === null) return t.skip('real Linux Tesseract/dpkg provisioning is unavailable on this host');
  const projectDir = temporaryDir();
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  const expectedBinaryPackages = resolveSourcePackages(systemTesseract, { dpkgQuery: spawnSync });
  const result = await prepareTesseractRuntime({ platform: 'linux', arch: process.arch, projectDir, log: () => {}, dpkgQuery: spawnSync });
  assert.equal(result.status, 'installed');
  assert.match(result.version, /^tesseract /);
  const bundle = path.join(projectDir, 'native-bin', 'tesseract');
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'MANIFEST.json'), 'utf8'));
  assert.equal(manifest.arch, process.arch === 'arm64' ? 'arm64' : 'x64');
  assert.ok(manifest.files.length > 6, 'real systems must contribute transitive libraries');
  assert.ok(manifest.files.some((file) => file.soname === 'libstdc++.so.6'));
  assert.ok(manifest.files.some((file) => file.soname === 'libgcc_s.so.1'));
  assert.ok(manifest.files.some((file) => file.path === 'licenses/tesseract-ocr.txt'));
  const leptonica = manifest.files.find((file) => file.role === 'library' && ['liblept.so.5', 'libleptonica.so.6'].includes(file.soname));
  assert.ok(leptonica, 'real systems must bundle a supported Leptonica SONAME');
  assert.ok(leptonica.packages.length > 0, 'Leptonica records its Debian owner');
  for (const packageName of leptonica.packages) {
    assert.ok(manifest.files.some((file) => file.role === 'license' && file.path === `licenses/${packageName}.txt` && file.packages.includes(packageName)), `Leptonica owner ${packageName} has its generated license notice`);
  }
  assert.ok(!manifest.files.some((file) => file.soname && file.soname.startsWith('ld-linux')));
  assert.deepEqual(manifest.files.find((file) => file.path === 'tesseract').packages, expectedBinaryPackages);
  for (const file of manifest.files.filter((entry) => ['binary', 'library', 'tessdata'].includes(entry.role))) {
    assert.ok(Array.isArray(file.packages) && file.packages.length > 0, `${file.path} records its Debian owner`);
    assert.ok(file.packages.every((packageName) => !packageName.includes(':')));
  }

  const packageDir = temporaryDir('volyx-tesseract-pkg-');
  t.after(() => fs.rmSync(packageDir, { recursive: true, force: true }));
  const target = path.join(packageDir, 'resources', 'native');
  fs.mkdirSync(target, { recursive: true });
  fs.cpSync(bundle, path.join(target, 'tesseract'), { recursive: true });
  const verified = verifyTesseractPackage({ projectDir, packageDir, platform: 'linux', arch: process.arch });
  assert.equal(verified.status, 'verified');
  assert.equal(verified.files, manifest.files.length);
});

test('Linux packaging installs Tesseract notices and verifies the architecture-specific package', () => {
  const ci = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8'));
  const verifySteps = ci.jobs.verify.steps;
  const packageIndex = verifySteps.findIndex((step) => step.name === 'Package the application');
  const installIndex = verifySteps.findIndex((step) => typeof step.run === 'string' && step.run.includes('apt-get install -y tesseract-ocr'));
  const verifyIndex = verifySteps.findIndex((step) => typeof step.run === 'string' && step.run.includes('npm run verify:tesseract-package'));
  assert.ok(packageIndex >= 0, 'CI must package the application');
  assert.ok(installIndex >= 0 && installIndex < packageIndex, 'CI must install Tesseract before beforePack runs');
  assert.equal(verifySteps[installIndex].if, 'matrix.node == 22');
  assert.ok(verifyIndex > packageIndex, 'CI must verify Tesseract after packaging');
  assert.equal(verifySteps[verifyIndex].if, 'matrix.node == 22');

  for (const workflow of ['.github/workflows/build-linux-unsigned.yml', '.github/workflows/release-linux.yml']) {
    const source = fs.readFileSync(path.join(root, workflow), 'utf8');
    assert.match(source, /apt-get install[^\n]*tesseract-ocr/);
    assert.match(source, /verify:tesseract-package[^\n]*--arch=\$\{\{ matrix\.arch \}\}/);
  }
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(packageJson.build.extraResources[0].filter.includes('tesseract/**/*'));
  assert.match(packageJson.scripts['verify:tesseract-package'], /verify-tesseract-package/);
  const beforePack = fs.readFileSync(path.join(root, 'scripts', 'before-pack.js'), 'utf8');
  assert.match(beforePack, /prepareTesseractRuntime/);
  const localOcr = fs.readFileSync(path.join(root, 'src', 'local-ocr.js'), 'utf8');
  assert.match(localOcr, /resolveBundledTesseractHelper/);
  assert.match(localOcr, /TESSDATA_PREFIX/);
  assert.match(localOcr, /LD_LIBRARY_PATH/);
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /tesseract-ocr[^\n]*package metadata/);
  assert.match(readme, /dpkg-query -S/);
  assert.match(readme, /common-licenses/);
  const architecture = fs.readFileSync(path.join(root, 'docs', 'architecture.md'), 'utf8');
  assert.match(architecture, /dpkg-query -S/);
  assert.match(architecture, /package copyright notice for every referenced owner/);
  assert.match(architecture, /libstdc\+\+[^\n]*libgcc_s/);
  assert.match(architecture, /ld-linux[^\n]*never bundled|never bundled[^\n]*ld-linux/);
});
