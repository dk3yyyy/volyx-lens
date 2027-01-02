'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const sourceScript = path.join(__dirname, '..', 'scripts', 'sync-version.js');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-sync-version-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'website'));
  fs.copyFileSync(sourceScript, path.join(root, 'scripts', 'sync-version.js'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  fs.writeFileSync(path.join(root, 'website', 'index.html'), [
    '<script type="application/ld+json">{"softwareVersion": "0.9.0", "downloadUrl": "https://github.com/dk3yyyy/volyx-lens/releases/tag/v0.9.0"}</script>',
    '<a href="https://github.com/dk3yyyy/volyx-lens/releases/download/v0.9.0/volyx-lens-0.9.0-win-x64.exe">Download</a>',
    '<span>v0.9.0</span>',
    '<p>Uses library 4.3.6.</p>',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'website', 'script.js'), [
    "const href = 'https://github.com/dk3yyyy/volyx-lens/releases/download/v0.9.0/volyx-lens-0.9.0-linux-arm64.AppImage';",
    "note.textContent = 'Detected asset · v0.9.0';",
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'README.md'), [
    '### Current release: v0.9.0',
    '`volyx-lens-0.9.0-win-x64.exe`',
    'Dependency version 4.3.6 stays as is.',
  ].join('\n'));
  return root;
}

test('version sync works after 0.x and leaves unrelated versions alone', () => {
  const root = fixture();
  const script = path.join(root, 'scripts', 'sync-version.js');
  try {
    const check = spawnSync(process.execPath, [script, '--check'], { cwd: root, encoding: 'utf8' });
    assert.equal(check.status, 1, check.stderr);
    assert.match(check.stderr, /version does not match package\.json \(1\.0\.0\)/);

    const sync = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
    assert.equal(sync.status, 0, sync.stderr);
    for (const relative of ['website/index.html', 'website/script.js', 'README.md']) {
      const text = fs.readFileSync(path.join(root, relative), 'utf8');
      assert.doesNotMatch(text, /0\.9\.0/, relative);
      assert.match(text, /1\.0\.0/, relative);
    }
    assert.match(fs.readFileSync(path.join(root, 'website/index.html'), 'utf8'), /4\.3\.6/, 'unrelated dependency versions are untouched');
    assert.match(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), /4\.3\.6/, 'unrelated dependency versions are untouched');
    assert.match(fs.readFileSync(path.join(root, 'website/index.html'), 'utf8'), /volyx-lens-1\.0\.0-win-x64\.exe/);
    assert.match(fs.readFileSync(path.join(root, 'website/index.html'), 'utf8'), /"softwareVersion": "1\.0\.0"/);
    assert.match(fs.readFileSync(path.join(root, 'website/script.js'), 'utf8'), /releases\/download\/v1\.0\.0\/volyx-lens-1\.0\.0-linux-arm64\.AppImage/);

    const recheck = spawnSync(process.execPath, [script, '--check'], { cwd: root, encoding: 'utf8' });
    assert.equal(recheck.status, 0, recheck.stderr);
    assert.match(recheck.stdout, /version references match 1\.0\.0/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
