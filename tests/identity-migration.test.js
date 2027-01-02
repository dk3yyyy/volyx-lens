const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { migrateLegacyUserData } = require('../src/identity-migration');

function temporaryRoot() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-lens-migration-')));
}

test('Volyx Lens identity is complete across package and release metadata', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'release-macos.yml'), 'utf8');
  const testBuildWorkflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'build-macos-test.yml'), 'utf8');
  assert.equal(pkg.name, 'volyx-lens');
  assert.equal(pkg.author, 'VolyxAI');
  assert.equal(pkg.build.productName, 'Volyx Lens');
  assert.equal(pkg.build.appId, 'ai.volyx.lens');
  assert.equal(pkg.build.artifactName, 'volyx-lens-${version}-${os}-${arch}.${ext}');
  assert.deepEqual(pkg.build.extraResources, [{ from: 'native-bin', to: 'native', filter: ['volyx-lens-vision-ocr', 'volyx-lens-system-audio', 'volyx-speech-worker', 'volyx-speech-worker.exe', 'whisper-server', 'whisper-server.exe', 'whisper.dll', 'ggml*.dll', 'libwhisper.so*', 'libggml*.so*', 'tesseract/**/*'] }]);
  assert.ok(pkg.build.mac.binaries.includes('Contents/Resources/native/volyx-lens-vision-ocr'));
  assert.ok(pkg.build.mac.binaries.includes('Contents/Resources/native/volyx-lens-system-audio'));
  assert.ok(pkg.build.mac.binaries.includes('Contents/Resources/native/volyx-speech-worker'));
  assert.equal(pkg.build.mac.icon, 'build/icon.icns');
  assert.equal(fs.readFileSync(path.join(root, 'build', 'icon.icns')).subarray(0, 4).toString('ascii'), 'icns');
  assert.match(workflow, /Volyx Lens\.app/);
  assert.match(workflow, /ai\.volyx\.lens/);
  assert.match(workflow, /volyx-lens-macos-\$\{\{ matrix\.arch \}\}/);
  assert.match(workflow, /macos-15-intel[\s\S]*arch: x64/);
  assert.match(workflow, /actions\/attest@v4/);
  assert.match(workflow, /Attest build provenance[\s\S]*subject-path:[^\n]+[\s\S]*Attest signed archive SBOM/);
  assert.match(workflow, /\(cd dist && shasum -a 256 "\$ZIP_NAME"/);
  assert.match(workflow, /VOLYX_LENS_RENDERER_READY/);
  assert.match(workflow, /gh release create/);
  assert.match(testBuildWorkflow, /--mac dir/);
  assert.match(testBuildWorkflow, /--config\.mac\.identity=null/);
  assert.match(testBuildWorkflow, /codesign --force --deep --sign - --timestamp=none/);
  assert.match(testBuildWorkflow, /codesign --verify --deep --strict/);
  assert.match(testBuildWorkflow, /Signature=adhoc/);
  assert.match(testBuildWorkflow, /CFBundleIconFile/);
  assert.match(testBuildWorkflow, /volyx-lens-vision-ocr/);
  assert.match(testBuildWorkflow, /shasum -a 256/);
  assert.match(testBuildWorkflow, /hdiutil create[\s\S]*-format UDZO/);
  assert.match(testBuildWorkflow, /hdiutil verify "\$DMG_OUTPUT"/);
  assert.match(testBuildWorkflow, /dist\/Volyx-Lens-\*-adhoc\.dmg/);
  assert.match(testBuildWorkflow, /dist\/Volyx-Lens-\*-adhoc\.dmg\.sha256/);
  assert.doesNotMatch(testBuildWorkflow, /CSC_LINK|APPLE_ID|APPLE_TEAM_ID/);
});

test('legacy Volyx Lens data is copied once without overwriting current Volyx Lens data', () => {
  const root = temporaryRoot();
  const legacyUserData = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(legacyUserData, { recursive: true });
  fs.writeFileSync(path.join(legacyUserData, 'volyx-lens-data.json'), '{"provider":"azure"}', { mode: 0o600 });
  fs.writeFileSync(path.join(legacyUserData, 'personal-context.json'), '{"mode":"safeStorage"}', { mode: 0o600 });

  const first = migrateLegacyUserData({ legacyUserData, currentUserData });
  assert.deepEqual(first.migrated.sort(), ['personal-context.json', 'volyx-lens-data.json']);
  assert.equal(fs.readFileSync(path.join(currentUserData, 'volyx-lens-data.json'), 'utf8'), '{"provider":"azure"}');
  const migratedMode = fs.statSync(path.join(currentUserData, 'volyx-lens-data.json')).mode & 0o777;
  // Windows has no POSIX mode bits; chmod 0600 only clears the read-only flag.
  if (process.platform === 'win32') assert.equal(migratedMode & 0o200, 0o200);
  else assert.equal(migratedMode, 0o600);

  fs.writeFileSync(path.join(currentUserData, 'volyx-lens-data.json'), '{"provider":"openai"}', { mode: 0o600 });
  const second = migrateLegacyUserData({ legacyUserData, currentUserData });
  assert.deepEqual(second.migrated, []);
  assert.equal(fs.readFileSync(path.join(currentUserData, 'volyx-lens-data.json'), 'utf8'), '{"provider":"openai"}');
});

test('legacy migration rejects symlinks and oversized files', () => {
  const root = temporaryRoot();
  const legacyUserData = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(legacyUserData, { recursive: true });
  const target = path.join(root, 'target.json');
  fs.writeFileSync(target, '{}');
  fs.symlinkSync(target, path.join(legacyUserData, 'volyx-lens-data.json'));
  fs.writeFileSync(path.join(legacyUserData, 'personal-context.json'), 'x'.repeat(1025));
  const result = migrateLegacyUserData({ legacyUserData, currentUserData, maxBytes: 1024 });
  assert.deepEqual(result.migrated, []);
  assert.equal(fs.existsSync(path.join(currentUserData, 'volyx-lens-data.json')), false);
  assert.equal(fs.existsSync(path.join(currentUserData, 'personal-context.json')), false);
});

test('legacy migration rejects symlinked source and destination directories', () => {
  const root = temporaryRoot();
  const realLegacy = path.join(root, 'real-volyx-lens');
  const linkedLegacy = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(realLegacy, { recursive: true });
  fs.writeFileSync(path.join(realLegacy, 'volyx-lens-data.json'), '{"provider":"azure"}');
  fs.symlinkSync(realLegacy, linkedLegacy, 'dir');
  assert.deepEqual(migrateLegacyUserData({ legacyUserData: linkedLegacy, currentUserData }).migrated, []);
  assert.equal(fs.existsSync(path.join(currentUserData, 'volyx-lens-data.json')), false);

  const ordinaryLegacy = path.join(root, 'ordinary-volyx-lens');
  const redirectedDestination = path.join(root, 'redirected-destination');
  const linkedDestination = path.join(root, 'linked-volyx-lens');
  fs.mkdirSync(ordinaryLegacy, { recursive: true });
  fs.mkdirSync(redirectedDestination, { recursive: true });
  fs.writeFileSync(path.join(ordinaryLegacy, 'volyx-lens-data.json'), '{"provider":"azure"}');
  fs.symlinkSync(redirectedDestination, linkedDestination, 'dir');
  assert.deepEqual(migrateLegacyUserData({ legacyUserData: ordinaryLegacy, currentUserData: linkedDestination }).migrated, []);
  assert.equal(fs.existsSync(path.join(redirectedDestination, 'volyx-lens-data.json')), false);
});

test('legacy plaintext credentials are scrubbed after they have been migrated', () => {
  const root = temporaryRoot();
  const legacyUserData = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(legacyUserData, { recursive: true });
  fs.writeFileSync(path.join(legacyUserData, 'volyx-lens-data.json'), JSON.stringify({
    provider: 'openai',
    apiKeys: { openai: 'sk-PLAINTEXT-KEY' },
    credentials: { version: 1, mode: 'plaintext-fallback', values: { openai: 'sk-OLD-KEY' } },
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(legacyUserData, 'personal-context.json'), JSON.stringify({
    version: 1,
    mode: 'plaintext-fallback',
    values: { resume: '{"text":"private resume text"}' },
  }), { mode: 0o600 });

  const result = migrateLegacyUserData({ legacyUserData, currentUserData });
  assert.deepEqual(result.migrated.sort(), ['personal-context.json', 'volyx-lens-data.json']);
  assert.deepEqual(result.scrubbed.sort(), ['personal-context.json', 'volyx-lens-data.json']);

  const legacyData = JSON.parse(fs.readFileSync(path.join(legacyUserData, 'volyx-lens-data.json'), 'utf8'));
  assert.equal(legacyData.provider, 'openai', 'non-secret settings are preserved');
  assert.equal('apiKeys' in legacyData, false);
  assert.deepEqual(legacyData.credentials, { version: 1, mode: 'memory-only', values: {} });
  const legacyContext = JSON.parse(fs.readFileSync(path.join(legacyUserData, 'personal-context.json'), 'utf8'));
  assert.equal(legacyContext.mode, 'memory-only');
  assert.deepEqual(legacyContext.values, {});
  assert.equal(JSON.stringify(legacyContext).includes('private resume text'), false);
});

test('legacy plaintext credentials are scrubbed even when the current profile already exists', () => {
  const root = temporaryRoot();
  const legacyUserData = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(legacyUserData, { recursive: true });
  fs.mkdirSync(currentUserData, { recursive: true });
  fs.writeFileSync(path.join(legacyUserData, 'volyx-lens-data.json'), JSON.stringify({ apiKeys: { openai: 'sk-PLAINTEXT-KEY' } }), { mode: 0o600 });
  fs.writeFileSync(path.join(currentUserData, 'volyx-lens-data.json'), '{"provider":"openai"}', { mode: 0o600 });

  const result = migrateLegacyUserData({ legacyUserData, currentUserData });
  assert.deepEqual(result.migrated, []);
  assert.deepEqual(result.scrubbed, ['volyx-lens-data.json']);
  const legacyData = JSON.parse(fs.readFileSync(path.join(legacyUserData, 'volyx-lens-data.json'), 'utf8'));
  assert.equal('apiKeys' in legacyData, false);
  assert.equal(fs.readFileSync(path.join(currentUserData, 'volyx-lens-data.json'), 'utf8'), '{"provider":"openai"}');
});

test('a legacy secret is left alone when the destination copy is refused', () => {
  const root = temporaryRoot();
  const legacyUserData = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(legacyUserData, { recursive: true });
  const original = JSON.stringify({ apiKeys: { openai: 'sk-PLAINTEXT-KEY' } });
  fs.writeFileSync(path.join(legacyUserData, 'volyx-lens-data.json'), original, { mode: 0o600 });

  const result = migrateLegacyUserData({ legacyUserData, currentUserData, maxBytes: 4 });
  assert.deepEqual(result.migrated, []);
  assert.deepEqual(result.scrubbed, []);
  assert.equal(fs.existsSync(path.join(currentUserData, 'volyx-lens-data.json')), false);
  assert.equal(fs.readFileSync(path.join(legacyUserData, 'volyx-lens-data.json'), 'utf8'), original);
});

test('legacy secrets stay untouched when an existing destination is unusable', () => {
  const cases = [
    ['a directory', (destination) => fs.mkdirSync(destination)],
    ['a symlink', (destination, root) => {
      const target = path.join(root, 'elsewhere.json');
      fs.writeFileSync(target, '{"provider":"azure"}');
      fs.symlinkSync(target, destination);
    }],
    ['broken JSON', (destination) => fs.writeFileSync(destination, '{"provider":', { mode: 0o600 })],
  ];
  for (const [label, prepare] of cases) {
    const root = temporaryRoot();
    const legacyUserData = path.join(root, 'volyx-lens');
    const currentUserData = path.join(root, 'Volyx Lens');
    fs.mkdirSync(legacyUserData, { recursive: true });
    fs.mkdirSync(currentUserData, { recursive: true });
    const original = JSON.stringify({ provider: 'openai', apiKeys: { openai: 'sk-PLAINTEXT-KEY' } });
    const legacyFile = path.join(legacyUserData, 'volyx-lens-data.json');
    fs.writeFileSync(legacyFile, original, { mode: 0o600 });
    prepare(path.join(currentUserData, 'volyx-lens-data.json'), root);

    const result = migrateLegacyUserData({ legacyUserData, currentUserData });
    assert.deepEqual(result.migrated, [], label);
    assert.deepEqual(result.scrubbed, [], `${label}: legacy secrets are not erased`);
    assert.equal(fs.readFileSync(legacyFile, 'utf8'), original, `${label}: legacy file is untouched`);
  }
});

test('an oversized legacy file is not read or scrubbed when the destination already exists', () => {
  const root = temporaryRoot();
  const legacyUserData = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(legacyUserData, { recursive: true });
  fs.mkdirSync(currentUserData, { recursive: true });
  const legacyFile = path.join(legacyUserData, 'volyx-lens-data.json');
  const oversized = JSON.stringify({ apiKeys: { openai: 'sk-PLAINTEXT-KEY' }, padding: 'x'.repeat(2048) });
  fs.writeFileSync(legacyFile, oversized, { mode: 0o600 });
  fs.writeFileSync(path.join(currentUserData, 'volyx-lens-data.json'), '{"provider":"openai"}', { mode: 0o600 });

  const result = migrateLegacyUserData({ legacyUserData, currentUserData, maxBytes: 1024 });
  assert.deepEqual(result.migrated, []);
  assert.deepEqual(result.scrubbed, []);
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), oversized, 'the oversized file is left untouched');
});
