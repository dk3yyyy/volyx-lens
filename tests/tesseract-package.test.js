'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  inspectElfArchitecture,
  inspectElfBuffer,
  isBaseLibrary,
  parseLddOutput,
  resolveLibraryClosure,
  validateManifest,
  validateBundleFiles,
  verifyLddResolution,
  sha256File,
} = require('../scripts/tesseract-runtime');
const { verifyTesseractBundle } = require('../scripts/verify-tesseract-package');

function elfBuffer(machine = 62, { elfClass = 2, data = 1, type = 3 } = {}) {
  const buffer = Buffer.alloc(64);
  buffer.set([0x7f, 0x45, 0x4c, 0x46], 0);
  buffer[4] = elfClass;
  buffer[5] = data;
  buffer[6] = 1;
  buffer.writeUInt16LE(type, 16);
  buffer.writeUInt16LE(machine, 18);
  buffer.writeUInt32LE(1, 20);
  buffer.writeUInt16LE(64, 52);
  return buffer;
}

function temporaryDir(prefix = 'volyx-tesseract-unit-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('ELF inspection accepts only ELF64 little-endian x64 and arm64 files', (t) => {
  const dir = temporaryDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const x64 = path.join(dir, 'x64');
  const arm64 = path.join(dir, 'arm64');
  fs.writeFileSync(x64, elfBuffer(62));
  fs.writeFileSync(arm64, elfBuffer(183));
  assert.equal(inspectElfBuffer(elfBuffer(62)), 'x64');
  assert.equal(inspectElfBuffer(elfBuffer(183)), 'arm64');
  assert.equal(inspectElfArchitecture(x64), 'x64');
  assert.equal(inspectElfArchitecture(arm64), 'arm64');
  assert.throws(() => inspectElfBuffer(elfBuffer(40)), /ARM|machine|architecture/i);
  assert.throws(() => inspectElfBuffer(elfBuffer(62, { elfClass: 1 })), /ELF64/);
  assert.throws(() => inspectElfBuffer(elfBuffer(62, { data: 2 })), /little-endian/);
  assert.throws(() => inspectElfBuffer(elfBuffer(62, { type: 1 })), /ELF type/);
  assert.throws(() => inspectElfBuffer(elfBuffer(62).subarray(0, 32)), /truncated|header/i);
  assert.throws(() => inspectElfBuffer(Buffer.from('not an elf')), /ELF/);
});

test('the base-library policy keeps only glibc, NSS, virtual and loader libraries out of the bundle', () => {
  for (const soname of [
    'linux-vdso.so.1',
    'ld-linux-x86-64.so.2',
    'ld-linux-aarch64.so.1',
    'libc.so.6',
    'libm.so.6',
    'libdl.so.2',
    'librt.so.1',
    'libpthread.so.0',
    'libresolv.so.2',
    'libnss_files.so.2',
    'libnss_compat.so.2',
  ]) assert.equal(isBaseLibrary(soname), true, soname);
  for (const soname of [
    'libstdc++.so.6',
    'libgcc_s.so.1',
    'libtesseract.so.5',
    'liblept.so.5',
    'libpng16.so.16',
    'libz.so.1',
  ]) assert.equal(isBaseLibrary(soname), false, soname);
});

test('ldd parsing handles resolved, virtual, loader and unresolved entries', () => {
  const parsed = parseLddOutput([
    'linux-vdso.so.1 (0x00007fff)',
    'libtesseract.so.5 => /usr/lib/libtesseract.so.5 (0x00007f01)',
    '/lib64/ld-linux-x86-64.so.2 (0x00007f02)',
  ].join('\n'));
  assert.deepEqual(parsed, [
    { soname: 'linux-vdso.so.1', path: null },
    { soname: 'libtesseract.so.5', path: '/usr/lib/libtesseract.so.5' },
    { soname: 'ld-linux-x86-64.so.2', path: '/lib64/ld-linux-x86-64.so.2' },
  ]);
  assert.throws(() => parseLddOutput('libpng.so.1 => not found'), /not found|unresolved/i);
  assert.throws(() => parseLddOutput('not a dynamic executable'), /dynamic executable|ldd/i);
  // A library with no dynamic dependencies reports "statically linked"
  // (libicudata.so.74 does this); that is an empty closure, not an error.
  assert.deepEqual(parseLddOutput('statically linked'), []);
  assert.deepEqual(parseLddOutput('\tstatically linked\n'), []);
});

test('dependency closure recursively bundles non-base SONAMEs and never the loader or C++ runtimes as base', () => {
  const outputs = new Map([
    ['/bin/tesseract', [
      'linux-vdso.so.1 (0x1)',
      'libtesseract.so.5 => /lib/libtesseract.so.5 (0x2)',
      'libstdc++.so.6 => /lib/libstdc++.so.6 (0x3)',
      'libc.so.6 => /lib/libc.so.6 (0x4)',
      '/lib64/ld-linux-x86-64.so.2 (0x5)',
    ].join('\n')],
    ['/lib/libtesseract.so.5', [
      'liblept.so.5 => /lib/liblept.so.5 (0x6)',
      'libgcc_s.so.1 => /lib/libgcc_s.so.1 (0x7)',
      'libstdc++.so.6 => /lib/libstdc++.so.6 (0x3)',
    ].join('\n')],
    ['/lib/liblept.so.5', 'libpng16.so.16 => /lib/libpng16.so.16 (0x8)'],
    ['/lib/libstdc++.so.6', 'libm.so.6 => /lib/libm.so.6 (0x9)'],
    ['/lib/libgcc_s.so.1', 'libc.so.6 => /lib/libc.so.6 (0x4)'],
    ['/lib/libpng16.so.16', 'libz.so.1 => /lib/libz.so.1 (0xa)'],
    ['/lib/libz.so.1', 'libc.so.6 => /lib/libc.so.6 (0x4)'],
  ]);
  const visited = [];
  const closure = resolveLibraryClosure('/bin/tesseract', {
    lddRunner: (file) => {
      visited.push(file);
      assert.ok(outputs.has(file), `unexpected ldd target ${file}`);
      return { status: 0, stdout: outputs.get(file), stderr: '' };
    },
  });
  assert.deepEqual(closure, [
    { soname: 'libgcc_s.so.1', path: '/lib/libgcc_s.so.1' },
    { soname: 'liblept.so.5', path: '/lib/liblept.so.5' },
    { soname: 'libpng16.so.16', path: '/lib/libpng16.so.16' },
    { soname: 'libstdc++.so.6', path: '/lib/libstdc++.so.6' },
    { soname: 'libtesseract.so.5', path: '/lib/libtesseract.so.5' },
    { soname: 'libz.so.1', path: '/lib/libz.so.1' },
  ]);
  assert.ok(!visited.includes('/lib/libc.so.6'));
  assert.ok(!visited.includes('/lib64/ld-linux-x86-64.so.2'));
});

test('dependency closure accepts Ubuntu 26.04 Leptonica 6 and rejects a missing Leptonica library', () => {
  const outputs = new Map([
    ['/bin/tesseract', [
      'libtesseract.so.5 => /lib/libtesseract.so.5 (0x2)',
      'libleptonica.so.6 => /lib/libleptonica.so.6 (0x3)',
    ].join('\n')],
    ['/lib/libtesseract.so.5', 'libleptonica.so.6 => /lib/libleptonica.so.6 (0x3)'],
    ['/lib/libleptonica.so.6', 'libpng16.so.16 => /lib/libpng16.so.16 (0x4)'],
    ['/lib/libpng16.so.16', 'libc.so.6 => /lib/libc.so.6 (0x5)'],
  ]);
  const closure = resolveLibraryClosure('/bin/tesseract', {
    lddRunner: (file) => ({ status: 0, stdout: outputs.get(file), stderr: '' }),
  });
  assert.deepEqual(closure, [
    { soname: 'libleptonica.so.6', path: '/lib/libleptonica.so.6' },
    { soname: 'libpng16.so.16', path: '/lib/libpng16.so.16' },
    { soname: 'libtesseract.so.5', path: '/lib/libtesseract.so.5' },
  ]);

  const missingBoth = new Map(outputs);
  missingBoth.set('/bin/tesseract', 'libtesseract.so.5 => /lib/libtesseract.so.5 (0x2)');
  missingBoth.set('/lib/libtesseract.so.5', 'libc.so.6 => /lib/libc.so.6 (0x5)');
  assert.throws(() => resolveLibraryClosure('/bin/tesseract', {
    lddRunner: (file) => ({ status: 0, stdout: missingBoth.get(file), stderr: '' }),
  }), /Leptonica.*liblept\.so\.5.*libleptonica\.so\.6/);
});

test('dependency closure accepts drive-qualified paths and rejects relative paths on Windows', { skip: process.platform !== 'win32' }, () => {
  const binary = String.raw`C:\mock\tesseract`;
  const tesseract = String.raw`C:\mock\lib\libtesseract.so.5`;
  const lept = String.raw`D:\deps\liblept.so.5`;
  const outputs = new Map([
    [binary, [
      `libtesseract.so.5 => ${tesseract} (0x2)`,
      `liblept.so.5 => ${lept} (0x3)`,
    ].join('\n')],
    [tesseract, 'linux-vdso.so.1 (0x1)'],
    [lept, 'linux-vdso.so.1 (0x1)'],
  ]);
  const visited = [];
  const closure = resolveLibraryClosure(binary, {
    lddRunner: (file) => {
      visited.push(file);
      assert.ok(outputs.has(file), `unexpected ldd target ${file}`);
      return { status: 0, stdout: outputs.get(file), stderr: '' };
    },
  });
  assert.deepEqual(closure, [
    { soname: 'liblept.so.5', path: lept },
    { soname: 'libtesseract.so.5', path: tesseract },
  ]);
  assert.deepEqual(visited, [binary, tesseract, lept]);

  const relative = String.raw`lib\libtesseract.so.5`;
  assert.throws(() => resolveLibraryClosure(binary, {
    lddRunner: () => ({
      status: 0,
      stdout: [
        `libtesseract.so.5 => ${relative} (0x2)`,
        `liblept.so.5 => ${lept} (0x3)`,
      ].join('\n'),
      stderr: '',
    }),
  }), /no absolute path for libtesseract\.so\.5/);
});

test('dependency closure fails clearly on unresolved or failed ldd output', () => {
  assert.throws(() => resolveLibraryClosure('/bin/tesseract', {
    lddRunner: () => ({ status: 0, stdout: 'libpng.so.1 => not found', stderr: '' }),
  }), /not found|unresolved/i);
  assert.throws(() => resolveLibraryClosure('/bin/tesseract', {
    lddRunner: () => ({ status: 1, stdout: '', stderr: 'private loader details' }),
  }), /Could not list libraries/);
});

function validManifest({ leptonicaSoname = 'liblept.so.5', tesseractSoname = 'libtesseract.so.5' } = {}) {
  const file = (relative, role, extra = {}) => ({ path: relative, sha256: 'a'.repeat(64), role, ...extra });
  const packageLicense = (packageName, commonLicenses = []) => file(`licenses/${packageName}.txt`, 'license', { packages: [packageName], commonLicenses });
  const leptonicaPackage = leptonicaSoname === 'libleptonica.so.6' ? 'libleptonica6' : 'liblept5';
  const tesseractPackage = tesseractSoname === 'libtesseract.so.4' ? 'libtesseract4' : 'libtesseract5';
  return {
    schemaVersion: 1,
    engine: 'tesseract',
    version: 'tesseract 5.5.0',
    platform: 'linux',
    arch: 'x64',
    files: [
      file('tesseract', 'binary', { packages: ['tesseract-ocr'] }),
      file(`lib/${tesseractSoname}`, 'library', { soname: tesseractSoname, packages: [tesseractPackage] }),
      file(`lib/${leptonicaSoname}`, 'library', { soname: leptonicaSoname, packages: [leptonicaPackage] }),
      file('lib/libstdc++.so.6', 'library', { soname: 'libstdc++.so.6', packages: ['libstdc++6'] }),
      file('tessdata/eng.traineddata', 'tessdata', { packages: ['tesseract-ocr'] }),
      packageLicense('tesseract-ocr', ['Apache-2.0']),
      packageLicense(leptonicaPackage),
      packageLicense(tesseractPackage),
      packageLicense('libstdc++6'),
      file('licenses/common-licenses/Apache-2.0.txt', 'license', { commonLicense: 'Apache-2.0', commonLicenses: [] }),
    ],
  };
}

test('manifest validation accepts legacy Leptonica 5 or Ubuntu 26.04 Leptonica 6', () => {
  for (const [soname, packageName] of [['liblept.so.5', 'liblept5'], ['libleptonica.so.6', 'libleptonica6']]) {
    const manifest = validManifest({ leptonicaSoname: soname });
    assert.deepEqual(manifest.files.find((file) => file.path === `lib/${soname}`).packages, [packageName]);
    assert.ok(manifest.files.some((file) => file.path === `licenses/${packageName}.txt`));
    assert.equal(validateManifest(manifest, { arch: 'x64' }), undefined);
  }

  const missingBoth = validManifest();
  missingBoth.files = missingBoth.files.filter((file) => file.path !== 'lib/liblept.so.5' && file.path !== 'licenses/liblept5.txt');
  assert.throws(() => validateManifest(missingBoth, { arch: 'x64' }), /Leptonica.*liblept\.so\.5.*libleptonica\.so\.6/);
});

test('manifest validation accepts Tesseract 4 libraries for Ubuntu 22.04 release builds', () => {
  for (const [soname, packageName] of [['libtesseract.so.5', 'libtesseract5'], ['libtesseract.so.4', 'libtesseract4']]) {
    const manifest = validManifest({ tesseractSoname: soname });
    assert.deepEqual(manifest.files.find((file) => file.path === `lib/${soname}`).packages, [packageName]);
    assert.equal(validateManifest(manifest, { arch: 'x64' }), undefined);
  }
  const missingBoth = validManifest();
  missingBoth.files = missingBoth.files.filter((file) =>
    file.path !== 'lib/libtesseract.so.5' && file.path !== 'licenses/libtesseract5.txt');
  assert.throws(() => validateManifest(missingBoth, { arch: 'x64' }), /Tesseract.*libtesseract\.so\.5.*libtesseract\.so\.4/i);
});

test('dependency closure accepts the Tesseract 4 soname and requires one of the supported libraries', () => {
  const outputs = new Map([
    ['/usr/bin/tesseract', 'libtesseract.so.4 => /usr/lib/libtesseract.so.4 (0x1)\nliblept.so.5 => /usr/lib/liblept.so.5 (0x2)'],
    ['/usr/lib/libtesseract.so.4', 'liblept.so.5 => /usr/lib/liblept.so.5 (0x2)'],
    ['/usr/lib/liblept.so.5', 'libc.so.6 => /lib/libc.so.6 (0x3)'],
  ]);
  const closure = resolveLibraryClosure('/usr/bin/tesseract', {
    lddRunner: (file) => ({ status: 0, stdout: outputs.get(file) || '', stderr: '' }),
  });
  assert.ok(closure.some((library) => library.soname === 'libtesseract.so.4'));
  assert.ok(closure.some((library) => library.soname === 'liblept.so.5'));
  assert.throws(() => resolveLibraryClosure('/usr/bin/tesseract', {
    lddRunner: (file) => ({
      status: 0,
      stdout: file === '/usr/bin/tesseract'
        ? 'liblept.so.5 => /usr/lib/liblept.so.5 (0x2)'
        : 'libc.so.6 => /lib/libc.so.6 (0x3)',
      stderr: '',
    }),
  }), /Tesseract.*libtesseract\.so\.5.*libtesseract\.so\.4/i);
});

test('manifest validation requires the exact schema, target, roles and safe file paths', () => {
  assert.equal(validateManifest(validManifest(), { arch: 'x64' }), undefined);
  for (const [key, value] of [['engine', 'other'], ['platform', 'darwin'], ['arch', 'arm64'], ['schemaVersion', 2]]) {
    const manifest = validManifest();
    manifest[key] = value;
    assert.throws(() => validateManifest(manifest, { arch: 'x64' }), new RegExp(key));
  }
  const partial = validManifest();
  partial.files = [];
  assert.throws(() => validateManifest(partial, { arch: 'x64' }), /files|required/i);
  const noLicense = validManifest();
  noLicense.files = noLicense.files.filter((entry) => entry.role !== 'license');
  assert.throws(() => validateManifest(noLicense, { arch: 'x64' }), /license/i);
  const missingPackageNotice = validManifest();
  missingPackageNotice.files = missingPackageNotice.files.filter((entry) => entry.path !== 'licenses/libstdc++6.txt');
  assert.throws(() => validateManifest(missingPackageNotice, { arch: 'x64' }), /libstdc\+\+6|package.*notice|license/i);
  const mismatchedPackageNotice = validManifest();
  mismatchedPackageNotice.files.find((entry) => entry.path === 'licenses/libstdc++6.txt').path = 'licenses/libstdc++-runtime.txt';
  assert.throws(() => validateManifest(mismatchedPackageNotice, { arch: 'x64' }), /libstdc\+\+6|package.*notice|license/i);
  const missingCommonLicense = validManifest();
  missingCommonLicense.files = missingCommonLicense.files.filter((entry) => entry.commonLicense !== 'Apache-2.0');
  assert.throws(() => validateManifest(missingCommonLicense, { arch: 'x64' }), /Apache-2\.0|common.*license/i);
  const qualifiedPackage = validManifest();
  qualifiedPackage.files[0].packages = ['tesseract-ocr:amd64'];
  assert.throws(() => validateManifest(qualifiedPackage, { arch: 'x64' }), /package/i);
  const noPackageOwnership = validManifest();
  delete noPackageOwnership.files[0].packages;
  assert.throws(() => validateManifest(noPackageOwnership, { arch: 'x64' }), /shape|package/i);
  const duplicatePackageOwner = validManifest();
  duplicatePackageOwner.files[0].packages = ['tesseract-ocr', 'tesseract-ocr'];
  assert.throws(() => validateManifest(duplicatePackageOwner, { arch: 'x64' }), /duplicate|package/i);
  const source = validManifest();
  source.sourceBinary = '/build/tesseract';
  assert.throws(() => validateManifest(source, { arch: 'x64' }), /shape|sourceBinary/i);
  for (const version of [
    'tesseract 5.5.0 /home/runner/build/tesseract',
    'tesseract 5.5.0 C:\\build\\tesseract',
    'tesseract 5.5.0 ../tesseract',
  ]) {
    const manifest = validManifest();
    manifest.version = version;
    assert.throws(() => validateManifest(manifest, { arch: 'x64' }), /version/i);
  }
  for (const unsafe of ['../escape', '/absolute', 'lib/../escape', 'lib\\escape.so']) {
    const manifest = validManifest();
    manifest.files[0].path = unsafe;
    assert.throws(() => validateManifest(manifest, { arch: 'x64' }), /path|relative|traversal/i);
  }
  const duplicate = validManifest();
  duplicate.files.push({ ...duplicate.files[0] });
  assert.throws(() => validateManifest(duplicate, { arch: 'x64' }), /duplicate/i);
  const badHash = validManifest();
  badHash.files[0].sha256 = 'ABC';
  assert.throws(() => validateManifest(badHash, { arch: 'x64' }), /SHA-256|sha256/i);
  const wrongRole = validManifest();
  wrongRole.files[0] = { ...wrongRole.files[0], role: 'library', soname: 'tesseract' };
  assert.throws(() => validateManifest(wrongRole, { arch: 'x64' }), /role|path|SONAME/i);
  const missingSoname = validManifest();
  delete missingSoname.files[1].soname;
  assert.throws(() => validateManifest(missingSoname, { arch: 'x64' }), /soname/i);
  const wrongSoname = validManifest();
  wrongSoname.files[1].soname = 'libother.so.5';
  assert.throws(() => validateManifest(wrongSoname, { arch: 'x64' }), /soname/i);
  const loader = validManifest();
  loader.files.push({ path: 'lib/ld-linux-x86-64.so.2', sha256: 'a'.repeat(64), role: 'library', soname: 'ld-linux-x86-64.so.2', packages: ['libc6'] });
  assert.throws(() => validateManifest(loader, { arch: 'x64' }), /base|loader/i);
});

function writeBundle(manifest = validManifest()) {
  const bundle = temporaryDir('volyx-tesseract-bundle-');
  const directories = new Set(['lib', 'tessdata', 'licenses']);
  for (const file of manifest.files) {
    const parts = file.path.split('/');
    for (let index = 1; index < parts.length; index += 1) directories.add(parts.slice(0, index).join('/'));
  }
  for (const directory of directories) {
    fs.mkdirSync(path.join(bundle, directory), { recursive: true });
    fs.chmodSync(path.join(bundle, directory), 0o755);
  }
  for (const file of manifest.files) {
    const destination = path.join(bundle, file.path);
    const contents = file.role === 'binary' || file.role === 'library'
      ? elfBuffer()
      : Buffer.from(`${file.role}:${file.path}\n`);
    fs.writeFileSync(destination, contents, { mode: file.role === 'binary' ? 0o755 : 0o644 });
    fs.chmodSync(destination, file.role === 'binary' ? 0o755 : 0o644);
    file.sha256 = sha256File(destination);
  }
  fs.chmodSync(bundle, 0o755);
  const manifestPath = path.join(bundle, 'MANIFEST.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
  fs.chmodSync(manifestPath, 0o644);
  return { bundle, manifest, manifestPath };
}

function bundledLdd(bundle, manifest, overrides = {}) {
  return [
    'linux-vdso.so.1 (0x1)',
    ...manifest.files.filter((file) => file.role === 'library').map((file, index) => `${file.soname} => ${path.join(bundle, 'lib', file.soname)} (0x${(index + 2).toString(16)})`),
    'libc.so.6 => /lib/libc.so.6 (0x20)',
    '/lib64/ld-linux-x86-64.so.2 (0x21)',
  ].join('\n');
}

test('bundle validation enforces the exact file set, regular files, hashes and ELF target', (t) => {
  const fixture = writeBundle();
  t.after(() => fs.rmSync(fixture.bundle, { recursive: true, force: true }));
  assert.equal(validateBundleFiles(fixture.bundle, fixture.manifest, { arch: 'x64', enforcePosixModes: false }), undefined);

  const extra = writeBundle();
  t.after(() => fs.rmSync(extra.bundle, { recursive: true, force: true }));
  fs.writeFileSync(path.join(extra.bundle, 'stale.so'), 'stale');
  assert.throws(() => validateBundleFiles(extra.bundle, extra.manifest, { arch: 'x64', enforcePosixModes: false }), /unexpected|file set/i);

  const wrongArch = writeBundle();
  t.after(() => fs.rmSync(wrongArch.bundle, { recursive: true, force: true }));
  fs.writeFileSync(path.join(wrongArch.bundle, 'lib', 'liblept.so.5'), elfBuffer(183));
  wrongArch.manifest.files.find((file) => file.path === 'lib/liblept.so.5').sha256 = sha256File(path.join(wrongArch.bundle, 'lib', 'liblept.so.5'));
  fs.writeFileSync(wrongArch.manifestPath, JSON.stringify(wrongArch.manifest));
  assert.throws(() => validateBundleFiles(wrongArch.bundle, wrongArch.manifest, { arch: 'x64', enforcePosixModes: false }), /arch|machine/i);

  const nonElf = writeBundle();
  t.after(() => fs.rmSync(nonElf.bundle, { recursive: true, force: true }));
  fs.writeFileSync(path.join(nonElf.bundle, 'tesseract'), 'not elf');
  nonElf.manifest.files[0].sha256 = sha256File(path.join(nonElf.bundle, 'tesseract'));
  fs.writeFileSync(nonElf.manifestPath, JSON.stringify(nonElf.manifest));
  assert.throws(() => validateBundleFiles(nonElf.bundle, nonElf.manifest, { arch: 'x64', enforcePosixModes: false }), /ELF/);
});

test('bundle validation accepts host-specific modes when POSIX mode enforcement is disabled', (t) => {
  const fixture = writeBundle();
  t.after(() => fs.rmSync(fixture.bundle, { recursive: true, force: true }));
  if (process.platform !== 'win32') {
    fs.chmodSync(fixture.bundle, 0o700);
    fs.chmodSync(path.join(fixture.bundle, 'lib'), 0o700);
    fs.chmodSync(path.join(fixture.bundle, 'lib', 'liblept.so.5'), 0o600);
    fs.chmodSync(fixture.manifestPath, 0o600);
  }
  assert.equal(validateBundleFiles(fixture.bundle, fixture.manifest, { arch: 'x64', enforcePosixModes: false }), undefined);
});

test('bundle validation rejects symlinked bundle entries', { skip: process.platform === 'win32' }, (t) => {
  const fixture = writeBundle();
  t.after(() => fs.rmSync(fixture.bundle, { recursive: true, force: true }));
  const destination = path.join(fixture.bundle, 'lib', 'liblept.so.5');
  fs.unlinkSync(destination);
  fs.symlinkSync(path.join(fixture.bundle, 'lib', 'libtesseract.so.5'), destination);
  assert.throws(() => validateBundleFiles(fixture.bundle, fixture.manifest, { arch: 'x64', enforcePosixModes: false }), /symlink|regular/i);
});

test('bundle validation enforces exact root, directory, file and manifest modes when requested', { skip: process.platform === 'win32' }, (t) => {
  const cases = [
    ['root', (fixture) => fs.chmodSync(fixture.bundle, 0o700), /root.*permission/i],
    ['directory', (fixture) => fs.chmodSync(path.join(fixture.bundle, 'lib'), 0o700), /directory.*permission|mode/i],
    ['file', (fixture) => fs.chmodSync(path.join(fixture.bundle, 'lib', 'liblept.so.5'), 0o600), /mode|644/i],
    ['manifest', (fixture) => fs.chmodSync(fixture.manifestPath, 0o600), /MANIFEST|0644/i],
  ];
  for (const [label, mutate, expected] of cases) {
    const fixture = writeBundle();
    t.after(() => fs.rmSync(fixture.bundle, { recursive: true, force: true }));
    mutate(fixture);
    assert.throws(() => validateBundleFiles(fixture.bundle, fixture.manifest, { arch: 'x64', enforcePosixModes: true }), expected, label);
  }
});

test('Linux package verification retains default exact-mode enforcement', { skip: process.platform !== 'linux' }, (t) => {
  const fixture = writeBundle();
  t.after(() => fs.rmSync(fixture.bundle, { recursive: true, force: true }));
  fs.chmodSync(path.join(fixture.bundle, 'tesseract'), 0o644);
  let commandCalls = 0;
  assert.throws(() => verifyTesseractBundle({
    bundleDir: fixture.bundle, platform: 'linux', arch: 'x64',
    runCommand: () => { commandCalls += 1; throw new Error('must not execute'); },
  }), /tesseract.*mode 755/i);
  assert.equal(commandCalls, 0);
});

test('isolated ldd verification requires every transitive non-base library to resolve inside the bundle', () => {
  const { bundle, manifest } = writeBundle();
  try {
    assert.equal(verifyLddResolution(bundledLdd(bundle, manifest), manifest, bundle), undefined);
    assert.throws(() => verifyLddResolution(bundledLdd(bundle, manifest).replace(/libstdc\+\+\.so\.6[^\n]*\n/, ''), manifest, bundle), /missing|dependency|library/i);
    assert.throws(() => verifyLddResolution(bundledLdd(bundle, manifest).replace(path.join(bundle, 'lib', 'liblept.so.5'), '/usr/lib/liblept.so.5'), manifest, bundle), /outside|bundle|resolved/i);
  } finally {
    fs.rmSync(bundle, { recursive: true, force: true });
  }
});

test('package verification resolves dependencies and performs real OCR with an empty PATH and bundle-only library path', (t) => {
  const { bundle, manifest } = writeBundle();
  t.after(() => fs.rmSync(bundle, { recursive: true, force: true }));
  const calls = [];
  const runCommand = (command, args, options) => {
    calls.push({ command, args, options });
    assert.equal(options.env.PATH, '');
    assert.equal(options.env.LD_LIBRARY_PATH, path.join(bundle, 'lib'));
    assert.equal(options.env.TESSDATA_PREFIX, path.join(bundle, 'tessdata'));
    if (command === 'ldd' || command.endsWith('/ldd')) return { status: 0, stdout: bundledLdd(bundle, manifest), stderr: '' };
    if (args[0] === '--version') return { status: 0, stdout: `${manifest.version}\n`, stderr: '' };
    if (args.includes('--psm')) return { status: 0, stdout: 'HELLO 12\n', stderr: '' };
    throw new Error(`unexpected command ${command} ${args.join(' ')}`);
  };
  const result = verifyTesseractBundle({ bundleDir: bundle, platform: 'linux', arch: 'x64', runCommand });
  assert.equal(result.status, 'verified');
  assert.equal(result.version, manifest.version);
  assert.equal(result.files, manifest.files.length);
  assert.equal(calls.length, 3);
  assert.ok(calls.some((call) => call.args.includes('--psm')), 'verification must run an OCR recognition fixture');
});

test('package verification rejects empty, oversized or unrecognized OCR output without leaking it', (t) => {
  for (const output of ['', 'A'.repeat(64 * 1024 + 1), 'WRONG TEXT']) {
    const { bundle, manifest } = writeBundle();
    t.after(() => fs.rmSync(bundle, { recursive: true, force: true }));
    const runCommand = (command, args) => {
      if (command === 'ldd' || command.endsWith('/ldd')) return { status: 0, stdout: bundledLdd(bundle, manifest), stderr: '' };
      if (args[0] === '--version') return { status: 0, stdout: `${manifest.version}\n`, stderr: '' };
      return { status: 0, stdout: output, stderr: 'private helper details' };
    };
    assert.throws(() => verifyTesseractBundle({ bundleDir: bundle, platform: 'linux', arch: 'x64', runCommand }), (error) => {
      assert.match(error.message, /OCR|recognized|output/i);
      assert.doesNotMatch(error.message, /private helper details/);
      assert.ok(error.message.length < 256, 'diagnostics stay bounded');
      return true;
    });
  }
});

test('package verification rejects isolated dependency and version failures with bounded diagnostics', (t) => {
  const { bundle, manifest } = writeBundle();
  t.after(() => fs.rmSync(bundle, { recursive: true, force: true }));
  const runCommand = (command, args) => {
    if (command === 'ldd') return { status: 1, stdout: '', stderr: 'private loader details' };
    if (args[0] === '--version') return { status: 0, stdout: 'tesseract 0.0.0\n', stderr: '' };
    return { status: 0, stdout: 'HELLO 12\n', stderr: '' };
  };
  assert.throws(() => verifyTesseractBundle({ bundleDir: bundle, platform: 'linux', arch: 'x64', runCommand }), /ldd|libraries/i);
  const versionCommand = (command, args) => {
    if (command === 'ldd' || command.endsWith('/ldd')) return { status: 0, stdout: bundledLdd(bundle, manifest), stderr: '' };
    if (args[0] === '--version') return { status: 1, stdout: '', stderr: 'private version details' };
    return { status: 0, stdout: 'HELLO 12\n', stderr: '' };
  };
  assert.throws(() => verifyTesseractBundle({ bundleDir: bundle, platform: 'linux', arch: 'x64', runCommand: versionCommand }), /version failed/i);
});
