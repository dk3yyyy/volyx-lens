'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

test('a rejected startup IPC shows an error and still signals renderer ready', () => {
  const start = renderer.indexOf('(async function boot()');
  assert.ok(start > 0, 'the boot function is present');
  const boot = renderer.slice(start, start + 6000);
  assert.match(boot, /^\(async function boot\(\) \{\n\s*try \{/);
  assert.match(boot, /catch \(error\) \{\n\s*showStatus\(error && error\.message/);
  assert.match(boot, /finally \{\n\s*(?:\/\/[^\n]*\n\s*)*volyxLens\.rendererReady\(\);/);
  assert.equal((boot.match(/volyxLens\.rendererReady\(\)/g) || []).length, 1, 'rendererReady is called once from the finally path');
});
