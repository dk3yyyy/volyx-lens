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
  assert.equal(result.reason, null);
  assert.deepEqual(
    Object.fromEntries(result.skipped.map((entry) => [entry.file, entry.reason])),
    { 'volyx-lens-data.json': 'source_symlink', 'personal-context.json': 'source_too_large' },
  );
  assert.equal(fs.existsSync(path.join(currentUserData, 'volyx-lens-data.json')), false);
  assert.equal(fs.existsSync(path.join(currentUserData, 'personal-context.json')), false);
});

test('legacy migration follows symlinked userData directories without following files', () => {
  const root = temporaryRoot();
  const realLegacy = path.join(root, 'real-volyx-lens');
  const linkedLegacy = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(realLegacy, { recursive: true });
  fs.writeFileSync(path.join(realLegacy, 'volyx-lens-data.json'), '{"provider":"azure"}');
  fs.symlinkSync(realLegacy, linkedLegacy, 'dir');
  const throughLegacyLink = migrateLegacyUserData({ legacyUserData: linkedLegacy, currentUserData });
  assert.deepEqual(throughLegacyLink.migrated, ['volyx-lens-data.json']);
  assert.equal(throughLegacyLink.reason, null);
  assert.equal(fs.readFileSync(path.join(currentUserData, 'volyx-lens-data.json'), 'utf8'), '{"provider":"azure"}');

  const ordinaryLegacy = path.join(root, 'ordinary-volyx-lens');
  const redirectedDestination = path.join(root, 'redirected-destination');
  const linkedDestination = path.join(root, 'linked-volyx-lens');
  fs.mkdirSync(ordinaryLegacy, { recursive: true });
  fs.mkdirSync(redirectedDestination, { recursive: true });
  fs.writeFileSync(path.join(ordinaryLegacy, 'volyx-lens-data.json'), '{"provider":"azure"}');
  fs.symlinkSync(redirectedDestination, linkedDestination, 'dir');
  const throughDestinationLink = migrateLegacyUserData({ legacyUserData: ordinaryLegacy, currentUserData: linkedDestination });
  assert.deepEqual(throughDestinationLink.migrated, ['volyx-lens-data.json']);
  assert.equal(throughDestinationLink.reason, null);
  assert.equal(fs.readFileSync(path.join(redirectedDestination, 'volyx-lens-data.json'), 'utf8'), '{"provider":"azure"}');
});

test('a symlinked legacy file is still skipped inside a symlinked legacy directory', () => {
  const root = temporaryRoot();
  const realLegacy = path.join(root, 'real-volyx-lens');
  const linkedLegacy = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(realLegacy, { recursive: true });
  const target = path.join(root, 'target.json');
  fs.writeFileSync(target, '{"provider":"openai"}');
  fs.symlinkSync(target, path.join(realLegacy, 'volyx-lens-data.json'));
  fs.writeFileSync(path.join(realLegacy, 'personal-context.json'), '{"mode":"safeStorage"}');
  fs.symlinkSync(realLegacy, linkedLegacy, 'dir');

  const result = migrateLegacyUserData({ legacyUserData: linkedLegacy, currentUserData });
  assert.deepEqual(result.migrated, ['personal-context.json']);
  assert.equal(result.skipped.find((entry) => entry.file === 'volyx-lens-data.json').reason, 'source_symlink');
  assert.equal(fs.existsSync(path.join(currentUserData, 'volyx-lens-data.json')), false);
  assert.equal(fs.readFileSync(path.join(currentUserData, 'personal-context.json'), 'utf8'), '{"mode":"safeStorage"}');
});

test('legacy migration never overwrites an existing destination link', () => {
  const root = temporaryRoot();
  const legacyUserData = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(legacyUserData, { recursive: true });
  fs.mkdirSync(currentUserData, { recursive: true });
  fs.writeFileSync(path.join(legacyUserData, 'volyx-lens-data.json'), '{"provider":"azure"}');
  const outside = path.join(root, 'outside.json');
  fs.writeFileSync(outside, '{"provider":"keep"}');
  fs.symlinkSync(outside, path.join(currentUserData, 'volyx-lens-data.json'));

  const result = migrateLegacyUserData({ legacyUserData, currentUserData });
  assert.deepEqual(result.migrated, []);
  assert.equal(result.skipped.find((entry) => entry.file === 'volyx-lens-data.json').reason, 'destination_exists');
  assert.equal(fs.readFileSync(outside, 'utf8'), '{"provider":"keep"}');
});

test('legacy migration canonicalizes path spelling and reports same-directory skips', () => {
  const root = temporaryRoot();
  const legacyUserData = path.join(root, 'volyx-lens');
  const currentUserData = path.join(root, 'Volyx Lens');
  fs.mkdirSync(legacyUserData, { recursive: true });
  fs.writeFileSync(path.join(legacyUserData, 'volyx-lens-data.json'), '{"provider":"azure"}');
  const nonCanonical = `${legacyUserData}${path.sep}..${path.sep}volyx-lens`;

  const first = migrateLegacyUserData({ legacyUserData: nonCanonical, currentUserData });
  assert.deepEqual(first.migrated, ['volyx-lens-data.json']);
  assert.equal(first.reason, null);

  const same = migrateLegacyUserData({ legacyUserData: nonCanonical, currentUserData: legacyUserData });
  assert.deepEqual(same.migrated, []);
  assert.equal(same.reason, 'same_directory');
});

test('legacy migration reports why it cannot run', () => {
  const root = temporaryRoot();
  const currentUserData = path.join(root, 'Volyx Lens');
  const missing = migrateLegacyUserData({ legacyUserData: path.join(root, 'missing-legacy'), currentUserData });
  assert.deepEqual(missing.migrated, []);
  assert.equal(missing.reason, 'legacy_missing');

  const legacyUserData = path.join(root, 'volyx-lens');
  fs.mkdirSync(legacyUserData, { recursive: true });
  fs.writeFileSync(path.join(root, 'not-a-dir'), 'x');
  const notDirectory = migrateLegacyUserData({ legacyUserData, currentUserData: path.join(root, 'not-a-dir', 'child') });
  assert.deepEqual(notDirectory.migrated, []);
  assert.equal(notDirectory.reason, 'current_not_directory');
  assert.equal(migrateLegacyUserData({ legacyUserData: '', currentUserData }).reason, 'missing_path');
});

test('main process logs which legacy file was skipped and why', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.ok(
    main.includes('skippedMigrationFiles.map((entry) => `${entry.file}: ${entry.reason}`)'),
    'the skip log names the skipped file beside its reason',
  );
});
