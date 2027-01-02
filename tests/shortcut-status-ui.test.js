const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

test('Settings reports all fixed global shortcuts with explicit in-app fallbacks', () => {
  for (const id of ['assist', 'solve', 'task-context', 'quit']) {
    assert.match(html, new RegExp(`data-shortcut="${id}"`));
    assert.match(html, new RegExp(`data-shortcut-fallback="${id}"`));
  }
  assert.match(html, /id="shortcuts-retry"[^>]*>Retry unavailable<\/button>/);
  assert.match(html, /Global registration is checked at launch/);
  assert.match(html, /Unavailable features remain accessible through these buttons/);
});

test('shortcut status and retry use narrow IPC and sanitized structured metadata', () => {
  assert.match(preload, /shortcutsGet: \(\) => ipcRenderer\.invoke\('shortcuts:get'\)/);
  assert.match(preload, /shortcutsRetry: \(\) => ipcRenderer\.invoke\('shortcuts:retry'\)/);
  assert.match(main, /handleTrusted\('shortcuts:get', \(\) => getShortcutStatus\(\)\)/);
  assert.match(main, /handleTrusted\('shortcuts:retry', \(\) => registerShortcuts\(\)\)/);
  assert.match(main, /shortcuts: getShortcutStatus\(\)/);
  assert.match(renderer, /row\.querySelector\('span'\)\.textContent/);
  assert.doesNotMatch(renderer, /shortcut-status-row[\s\S]{0,500}innerHTML/);
});

test('shortcut fallbacks preserve Assist, Solve, Add screen, and emergency quit actions', () => {
  assert.match(renderer, /if \(action === 'assist'\) runMode\('assist', ''\)/);
  assert.match(renderer, /else if \(action === 'solve'\) runMode\('leetcode', ''\)/);
  assert.match(renderer, /else if \(action === 'task-context'\) await captureTaskContext\(\)/);
  assert.match(renderer, /if \(action === 'quit'\) \{ volyxLens\.quit\(\); return; \}/);
  assert.match(main, /const \{ DEFAULT_SHORTCUT_DEFS \} = require\('\.\/src\/shortcut-defaults'\)/);
  const { DEFAULT_SHORTCUT_DEFS } = require('../src/shortcut-defaults');
  const byId = Object.fromEntries(DEFAULT_SHORTCUT_DEFS.map((def) => [def.id, def.accelerator]));
  assert.deepEqual(byId, {
    assist: 'CommandOrControl+Return',
    solve: 'CommandOrControl+Shift+H',
    'task-context': 'CommandOrControl+Shift+C',
    quit: 'CommandOrControl+Shift+X',
  });
});

test('closing Settings cancels an armed rebind, including one waiting on validation', () => {
  const close = renderer.indexOf('function hideSettingsAndRestoreFocus()');
  assert.ok(close > 0, 'the close helper is present');
  assert.match(renderer.slice(close, close + 400), /cancelRebind\(\);/);
  const handler = renderer.slice(renderer.indexOf('async function handleRebindKeydown'));
  assert.match(handler, /const id = rebindingId;/, 'the handler pins the shortcut it is rebinding');
  assert.match(handler, /const generation = rebindGeneration;/, 'and the rebind generation');
  assert.equal((handler.match(/if \(stale\(\)\) return;/g) || []).length, 2, 'a stale validation or failed save is discarded');
  assert.match(handler, /renderShortcutStatus\(setResult\.status\);\s*if \(!stale\(\)\) cancelRebind\(\);/, 'a completed save refreshes the status even if the row was dismissed');
  assert.ok(handler.indexOf('renderShortcutStatus(setResult.status)') < handler.lastIndexOf('if (stale()) return;'), 'the status refresh runs before the stale guard');
  assert.match(handler, /shortcutsValidate\(id, raw\)/);
  assert.match(handler, /shortcutsSet\(id, raw\)/);
});

test('saved shortcut overrides are loaded without rollback and validated against current bindings', () => {
  assert.match(main, /shortcutRegistry\.loadOverrides\(valid\.valid, \{ suppressedDefaults: valid\.suppressedDefaults \}\)/);
  assert.match(main, /preferOverrides: true/);
  assert.match(main, /definitions: shortcutRegistry\.currentDefinitions\(\)/);
});

test('a refused shortcut remap reports the error and refreshes its status', () => {
  const start = renderer.indexOf('async function handleRebindKeydown');
  const setStart = renderer.indexOf('volyxLens.shortcutsSet(id, raw)', start);
  const block = renderer.slice(setStart, renderer.indexOf('async function refreshShortcutStatus', setStart));
  assert.ok(setStart > start && block.length > 0, 'the set-result branch is present');
  assert.match(block, /setResult\.status\) renderShortcutStatus\(setResult\.status\)/);
  assert.match(block, /showStatus\(setResult\.error\)/);
  assert.match(block, /errorEl\.textContent = setResult\.error/);
});
