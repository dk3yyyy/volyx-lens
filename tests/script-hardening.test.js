'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { checkMacRelease, entitlementErrors, credentialErrors } = require('../scripts/check-macos-release');
const { scanFiles, isCandidateFile, MAX_SCAN_BYTES } = require('../scripts/check-secrets');
const { settingsPath } = require('../scripts/azure-realtime-probe');
const { checkEchoReport, DEFAULT_MODE_NAME } = require('../scripts/eval-echo');

const root = path.join(__dirname, '..');

function temporaryDirectory(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFixture(base, file, contents) {
  const target = path.join(base, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}

test('macOS release check requires allow-jit to be true, not merely present', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const plist = fs.readFileSync(path.join(root, 'build', 'entitlements.mac.plist'), 'utf8');
  assert.deepEqual(entitlementErrors(plist), []);
  assert.deepEqual(checkMacRelease({ pkg, entitlements: plist, entitlementsPathExists: true }), []);

  const disabled = plist.replace(
    /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\s*\/>/,
    '<key>com.apple.security.cs.allow-jit</key>\n  <false/>',
  );
  assert.notEqual(disabled, plist, 'the fixture replaced the enabled JIT entitlement');
  assert.match(entitlementErrors(disabled).join('\n'), /Entitlement must be set to true: com\.apple\.security\.cs\.allow-jit/);
  assert.match(
    checkMacRelease({ pkg, entitlements: disabled, entitlementsPathExists: true }).join('\n'),
    /Entitlement must be set to true: com\.apple\.security\.cs\.allow-jit/,
  );
});

test('macOS release check still rejects forbidden entitlements and missing configuration', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const plist = fs.readFileSync(path.join(root, 'build', 'entitlements.mac.plist'), 'utf8');

  const forbidden = plist.replace(
    '</dict>',
    '<key>com.apple.security.cs.allow-unsigned-executable-memory</key>\n  <true/>\n</dict>',
  );
  assert.match(entitlementErrors(forbidden).join('\n'), /Entitlement must not be present: com\.apple\.security\.cs\.allow-unsigned-executable-memory/);
  assert.match(entitlementErrors('<dict/>').join('\n'), /Missing entitlement: com\.apple\.security\.cs\.allow-jit/);

  const broken = { ...pkg, build: { ...pkg.build, mac: { ...pkg.build.mac, hardenedRuntime: false } } };
  assert.match(checkMacRelease({ pkg: broken, entitlements: plist, entitlementsPathExists: true }).join('\n'), /hardenedRuntime must be true/);
  assert.match(checkMacRelease({ pkg, entitlements: plist, entitlementsPathExists: false }).join('\n'), /entitlements must reference an existing file/);

  assert.match(credentialErrors({}).join('\n'), /CSC_LINK is required/);
  assert.deepEqual(credentialErrors({
    CSC_LINK: 'certificate', APPLE_API_KEY: 'key', APPLE_API_KEY_ID: 'id', APPLE_API_ISSUER: 'issuer',
  }), []);
});

test('macOS release check ignores XML comments when reading entitlement values', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const plist = fs.readFileSync(path.join(root, 'build', 'entitlements.mac.plist'), 'utf8');

  const commentedTrueBeforeFalse = plist.replace(
    /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\s*\/>/,
    '<!-- <key>com.apple.security.cs.allow-jit</key>\n  <true/> -->\n  <key>com.apple.security.cs.allow-jit</key>\n  <false/>',
  );
  assert.notEqual(commentedTrueBeforeFalse, plist);
  assert.match(
    checkMacRelease({ pkg, entitlements: commentedTrueBeforeFalse, entitlementsPathExists: true }).join('\n'),
    /Entitlement must be set to true: com\.apple\.security\.cs\.allow-jit/,
    'a commented-out true value must not hide the real false value',
  );

  const commentedBetweenKeyAndValue = plist.replace(
    /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\s*\/>/,
    '<key>com.apple.security.cs.allow-jit</key>\n  <!-- Electron requires JIT -->\n  <true/>',
  );
  assert.deepEqual(
    entitlementErrors(commentedBetweenKeyAndValue),
    [],
    'a comment between the key and its true value must not cause a rejection',
  );

  const commentedForbidden = plist.replace(
    '</dict>',
    '<!-- <key>com.apple.security.cs.disable-library-validation</key><true/> -->\n</dict>',
  );
  assert.deepEqual(entitlementErrors(commentedForbidden), [], 'a commented-out forbidden key is not present');
});

test('macOS release check handles plist boolean variants and contradictory duplicate keys', () => {
  const plist = (value) => `<plist><dict><key>com.apple.security.cs.allow-jit</key>${value}</dict></plist>`;
  assert.deepEqual(entitlementErrors(plist('<true />')), []);
  assert.deepEqual(entitlementErrors(plist('<true></true>')), []);
  assert.match(entitlementErrors(plist('<false/>')).join('\n'), /must be set to true/);

  const contradictory = '<plist><dict>'
    + '<key>com.apple.security.cs.allow-jit</key><true/>'
    + '<key>com.apple.security.cs.allow-jit</key><false/>'
    + '</dict></plist>';
  assert.match(entitlementErrors(contradictory).join('\n'), /must be set to true/, 'a later true value cannot hide an earlier false value');

  const unclosedComment = '<plist><dict><!-- <key>com.apple.security.cs.allow-jit</key><true/></dict></plist>';
  assert.match(entitlementErrors(unclosedComment).join('\n'), /Missing entitlement/, 'an unterminated comment cannot enable JIT');
});

test('secret scanner covers source extensions, config formats, and extensionless files', () => {
  const directory = temporaryDirectory('volyx-secret-scan-');
  try {
    // Build the test token at runtime so this file itself never contains a
    // literal credential pattern.
    const token = 'ghp_' + 'A'.repeat(24);
    const textFiles = [
      'scripts/deploy.sh',
      'native/helper.swift',
      'native/worker/src/main.rs',
      'renderer/helper.ts',
      'scripts/tool.py',
      'config/settings.toml',
      'docs/notes.txt',
      '.env',
      'bin/hook',
      'Makefile',
      'config/unknown.cfg',
    ];
    for (const file of textFiles) writeFixture(directory, file, `${token}\n`);
    writeFixture(directory, 'dist/bundle.js', `${token}\n`);
    writeFixture(directory, 'package-lock.json', `${token}\n`);
    writeFixture(directory, 'assets/logo.png', `${token}\n`);
    writeFixture(directory, 'data/blob.bin', Buffer.concat([Buffer.from(token), Buffer.from([0])]));
    writeFixture(directory, 'docs/huge.txt', token + 'a'.repeat(MAX_SCAN_BYTES));

    const candidates = [...textFiles, 'dist/bundle.js', 'package-lock.json', 'assets/logo.png', 'data/blob.bin', 'docs/huge.txt'];
    assert.equal(isCandidateFile('dist/bundle.js'), false);
    assert.equal(isCandidateFile('package-lock.json'), false);
    assert.equal(isCandidateFile('assets/logo.png'), false);
    assert.equal(isCandidateFile('bin/hook'), true);

    const { scanned, findings } = scanFiles(candidates, { root: directory });
    assert.equal(scanned, textFiles.length, `expected ${textFiles.length} text files scanned, got ${scanned}`);
    assert.equal(findings.length, textFiles.length);
    for (const file of textFiles) {
      assert.ok(findings.some((finding) => finding.startsWith(`${file}:`)), `${file} must be scanned`);
    }
    for (const skipped of ['dist/bundle.js', 'package-lock.json', 'assets/logo.png', 'data/blob.bin', 'docs/huge.txt']) {
      assert.ok(!findings.some((finding) => finding.startsWith(`${skipped}:`)), `${skipped} must be skipped`);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('secret scanner finds no matches in clean text or empty input', () => {
  const directory = temporaryDirectory('volyx-secret-clean-');
  try {
    writeFixture(directory, 'scripts/install.sh', '#!/bin/sh\necho install\n');
    writeFixture(directory, 'bin/hook', '#!/bin/sh\nexit 0\n');
    const { scanned, findings } = scanFiles(['scripts/install.sh', 'bin/hook'], { root: directory });
    assert.equal(scanned, 2);
    assert.deepEqual(findings, []);
    assert.deepEqual(scanFiles([], { root: directory }), { scanned: 0, findings: [] });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Azure realtime probe reads Windows settings from APPDATA', () => {
  const appData = path.join('/tmp', 'volyx-win-appdata');
  const current = settingsPath({
    platform: 'win32',
    env: { APPDATA: appData },
    homedir: () => '/tmp/unused-home',
    existsSync: () => true,
  });
  assert.equal(current, path.join(appData, 'Volyx Lens', 'volyx-lens-data.json'));
  assert.doesNotMatch(current, /\.config/);

  const legacy = settingsPath({
    platform: 'win32',
    env: { APPDATA: appData },
    homedir: () => '/tmp/unused-home',
    existsSync: () => false,
  });
  assert.equal(legacy, path.join(appData, 'volyx-lens-legacy', 'volyx-lens-data.json'));

  const fallback = settingsPath({
    platform: 'win32',
    env: {},
    homedir: () => '/tmp/win-home',
    existsSync: () => false,
  });
  assert.equal(fallback, path.join('/tmp/win-home', 'AppData', 'Roaming', 'volyx-lens-legacy', 'volyx-lens-data.json'));
});

test('Azure realtime probe keeps macOS and Linux settings paths and explicit overrides', () => {
  const macCurrent = settingsPath({
    platform: 'darwin',
    env: {},
    homedir: () => '/tmp/mac-home',
    existsSync: () => true,
  });
  assert.equal(macCurrent, path.join('/tmp/mac-home', 'Library', 'Application Support', 'Volyx Lens', 'volyx-lens-data.json'));
  const macLegacy = settingsPath({
    platform: 'darwin',
    env: {},
    homedir: () => '/tmp/mac-home',
    existsSync: () => false,
  });
  assert.equal(macLegacy, path.join('/tmp/mac-home', 'Library', 'Application Support', 'volyx-lens-legacy', 'volyx-lens-data.json'));
  assert.equal(settingsPath({
    platform: 'linux',
    env: { XDG_CONFIG_HOME: '/tmp/xdg' },
    homedir: () => '/tmp/linux-home',
    existsSync: () => false,
  }), path.join('/tmp/xdg', 'volyx-lens-legacy', 'volyx-lens-data.json'));
  assert.equal(settingsPath({
    platform: 'win32',
    env: { APPDATA: '/tmp/win-appdata', VOLYX_LENS_SETTINGS_FILE: '/tmp/override.json' },
  }), path.resolve('/tmp/override.json'));
});

test('echo evaluation gates the default mode and refuses a custom-only mode list', () => {
  const report = [
    { mode: 'custom experiment', rooms: [{ room: 'dry', loudDropped: 0.5 }] },
    {
      mode: DEFAULT_MODE_NAME,
      rooms: [
        { room: 'dry', loudDropped: 0 },
        { room: 'small room', loudDropped: 0.1 },
      ],
    },
  ];
  const checked = checkEchoReport(report);
  assert.equal(checked.missingMode, null);
  assert.deepEqual(checked.failedRooms, ['small room'], 'the default mode is checked, not the first entry');

  const customOnly = checkEchoReport([report[0]]);
  assert.equal(customOnly.missingMode, DEFAULT_MODE_NAME);
  assert.deepEqual(customOnly.failedRooms, []);
});

test('eval-echo --check exits non-zero when EVAL_MODES omits the default gate', () => {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'eval-echo.js'), '--check'], {
    cwd: root,
    env: { ...process.env, EVAL_MODES: '[{"name":"custom experiment","options":{}}]' },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /--check requires the "waveform residual \(default\)" mode/);
});
