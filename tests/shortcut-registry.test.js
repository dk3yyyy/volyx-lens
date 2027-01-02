const test = require('node:test');
const assert = require('node:assert/strict');
const { createShortcutRegistry } = require('../src/shortcut-registry');
const { sanitizeShortcutsPatch } = require('../src/shortcut-validator');
const { DEFAULT_SHORTCUT_DEFS } = require('../src/shortcut-defaults');

function definitions() {
  return [
    { id: 'assist', accelerator: 'CommandOrControl+Return', mac: '⌘↵', other: 'Ctrl+Enter', feature: 'Assist', fallback: 'Use Assist button', handler() {} },
    { id: 'solve', accelerator: 'CommandOrControl+H', mac: '⌘H', other: 'Ctrl+H', feature: 'Solve screen', fallback: 'Use Solve button', handler() {} },
    { id: 'capture', accelerator: 'CommandOrControl+Shift+C', mac: '⌘⇧C', other: 'Ctrl+Shift+C', feature: 'Add screen', fallback: 'Use Add screen button', handler() {} },
  ];
}

test('shortcut registry reports successful and unavailable registrations without guessing conflict ownership', () => {
  const registered = new Set();
  const adapter = {
    register(accelerator) {
      if (accelerator.endsWith('+H')) return false;
      if (accelerator.endsWith('+Shift+C')) throw new Error('raw operating-system detail');
      registered.add(accelerator);
      return true;
    },
    isRegistered(accelerator) { return registered.has(accelerator); },
  };
  const registry = createShortcutRegistry({ globalShortcut: adapter, platform: 'darwin', definitions: definitions() });
  const result = registry.register();

  assert.deepEqual(result.map((entry) => [entry.id, entry.registered, entry.displayAccelerator]), [
    ['assist', true, '⌘↵'],
    ['solve', false, '⌘H'],
    ['capture', false, '⌘⇧C'],
  ]);
  assert.match(result[1].message, /the operating system or another application may own/);
  assert.doesNotMatch(JSON.stringify(result), /raw operating-system detail/);
  assert.equal(result[1].fallback, 'Use Solve button');
});

test('retry leaves healthy shortcuts registered and retries only unavailable or lost entries', () => {
  const registered = new Set();
  const calls = new Map();
  let solveAvailable = false;
  const adapter = {
    register(accelerator) {
      calls.set(accelerator, (calls.get(accelerator) || 0) + 1);
      if (accelerator.endsWith('+H') && !solveAvailable) return false;
      registered.add(accelerator);
      return true;
    },
    isRegistered(accelerator) { return registered.has(accelerator); },
  };
  const defs = definitions().slice(0, 2);
  const registry = createShortcutRegistry({ globalShortcut: adapter, platform: 'linux', definitions: defs });

  assert.deepEqual(registry.register().map((entry) => entry.registered), [true, false]);
  solveAvailable = true;
  assert.deepEqual(registry.register().map((entry) => entry.registered), [true, true]);
  assert.equal(calls.get('CommandOrControl+Return'), 1);
  assert.equal(calls.get('CommandOrControl+H'), 2);

  registered.delete('CommandOrControl+Return');
  const lost = registry.status();
  assert.equal(lost[0].registered, false);
  assert.equal(lost[0].displayAccelerator, 'Ctrl+Enter');
  registry.register();
  assert.equal(calls.get('CommandOrControl+Return'), 2);
});

test('shortcut registry validates its global shortcut adapter', () => {
  assert.throws(() => createShortcutRegistry({ globalShortcut: {}, platform: 'darwin', definitions: [] }), /globalShortcut adapter/);
});

function trackingAdapter() {
  const registered = new Map();
  return {
    registered,
    register(accelerator, handler) {
      if (registered.has(accelerator)) return false;
      registered.set(accelerator, handler);
      return true;
    },
    unregister(accelerator) { registered.delete(accelerator); },
    isRegistered(accelerator) { return registered.has(accelerator); },
  };
}

test('a custom shortcut is displayed with its own accelerator and restore-default releases the old one', () => {
  const adapter = trackingAdapter();
  const registry = createShortcutRegistry({ globalShortcut: adapter, platform: 'darwin', definitions: definitions() });
  registry.register();
  const remapped = registry.remap('assist', 'Meta+Shift+A');
  assert.equal(remapped.ok, true);
  assert.equal(remapped.registered, true);
  const custom = registry.status().find((entry) => entry.id === 'assist');
  assert.equal(custom.accelerator, 'Meta+Shift+A');
  assert.equal(custom.displayAccelerator, '⌘⇧A', 'the UI must show the binding that is actually active');
  assert.equal(custom.isCustom, true);
  assert.equal(adapter.registered.has('CommandOrControl+Return'), false);
  assert.equal(adapter.registered.has('Meta+Shift+A'), true);

  const restored = registry.remap('assist', null);
  assert.equal(restored.ok, true);
  assert.equal(restored.registered, true);
  assert.equal(adapter.registered.has('Meta+Shift+A'), false, 'the custom global hotkey must be unregistered');
  assert.equal(adapter.registered.has('CommandOrControl+Return'), true);
  const reset = registry.status().find((entry) => entry.id === 'assist');
  assert.equal(reset.displayAccelerator, '⌘↵');
  assert.equal(reset.isCustom, false);
});

test('a refused registration restores the previous binding instead of leaving the shortcut dead', () => {
  const adapter = trackingAdapter();
  const register = adapter.register.bind(adapter);
  adapter.register = (accelerator, handler) => (accelerator === 'Meta+Shift+A' ? false : register(accelerator, handler));
  const registry = createShortcutRegistry({ globalShortcut: adapter, platform: 'darwin', definitions: definitions() });
  registry.register();

  const result = registry.remap('assist', 'Meta+Shift+A');
  assert.equal(result.ok, false);
  assert.match(result.error, /unavailable/i);
  assert.equal(adapter.registered.has('CommandOrControl+Return'), true, 'the old accelerator is registered again');
  assert.equal(adapter.registered.has('Meta+Shift+A'), false);
  const status = registry.status().find((entry) => entry.id === 'assist');
  assert.equal(status.accelerator, 'CommandOrControl+Return');
  assert.equal(status.registered, true);
  assert.equal(status.isCustom, false);
});

test('a saved custom shortcut stays the binding while another app owns it and registers on retry', () => {
  const adapter = trackingAdapter();
  const register = adapter.register.bind(adapter);
  let busy = true;
  adapter.register = (accelerator, handler) => (busy && accelerator === 'Meta+Shift+A' ? false : register(accelerator, handler));
  const registry = createShortcutRegistry({ globalShortcut: adapter, platform: 'darwin', definitions: definitions() });

  registry.loadOverrides({ assist: 'Meta+Shift+A' });
  registry.register();
  let status = registry.status().find((entry) => entry.id === 'assist');
  assert.equal(status.accelerator, 'Meta+Shift+A', 'the saved custom binding is kept');
  assert.equal(status.isCustom, true);
  assert.equal(status.registered, false);
  assert.equal(adapter.registered.has('CommandOrControl+Return'), false, 'the default is not substituted');

  busy = false;
  registry.register();
  status = registry.status().find((entry) => entry.id === 'assist');
  assert.equal(status.registered, true, 'retry registers the saved custom binding once it is free');
  assert.equal(adapter.registered.has('Meta+Shift+A'), true);
});

test('currentDefinitions reports the active bindings for remap validation', () => {
  const adapter = trackingAdapter();
  const registry = createShortcutRegistry({ globalShortcut: adapter, platform: 'win32', definitions: definitions() });
  registry.register();
  registry.remap('capture', 'Control+Shift+Z');
  const current = registry.currentDefinitions();
  assert.equal(current.find((entry) => entry.id === 'capture').accelerator, 'Control+Shift+Z');
  assert.equal(current.find((entry) => entry.id === 'assist').accelerator, 'CommandOrControl+Return');
});

test('restoring a default is refused when another override now owns that key', () => {
  const registered = new Set();
  const adapter = {
    register(accelerator) { registered.add(accelerator); return true; },
    isRegistered(accelerator) { return registered.has(accelerator); },
  };
  const registry = createShortcutRegistry({ globalShortcut: adapter, platform: 'darwin', definitions: definitions() });
  registry.register();
  assert.equal(registry.remap('assist', 'CommandOrControl+K').ok, true);
  assert.equal(registry.remap('solve', 'CommandOrControl+Return').ok, true, 'the freed default can be reassigned');

  const restore = registry.remap('assist', null);
  assert.equal(restore.ok, false);
  assert.match(restore.error, /already in use by Solve screen/);
  assert.deepEqual(registry.getOverrides(), { assist: 'CommandOrControl+K', solve: 'CommandOrControl+Return' });
});

test('an upgrade preserves a saved binding that collides with the new Solve default', () => {
  const adapter = trackingAdapter();
  const loaded = sanitizeShortcutsPatch({
    patch: { quit: 'CommandOrControl+Shift+H' },
    defaultDefinitions: DEFAULT_SHORTCUT_DEFS,
    platform: 'win32',
    preferOverrides: true,
  });
  const registry = createShortcutRegistry({
    globalShortcut: adapter,
    platform: 'win32',
    definitions: DEFAULT_SHORTCUT_DEFS.map((def) => ({ ...def, handler() {} })),
  });
  registry.loadOverrides(loaded.valid, { suppressedDefaults: loaded.suppressedDefaults });
  const status = registry.register();
  const quit = status.find((entry) => entry.id === 'quit');
  const solve = status.find((entry) => entry.id === 'solve');
  assert.equal(quit.registered, true, 'the saved custom binding is registered');
  assert.equal(adapter.registered.has('CommandOrControl+Shift+H'), true);
  assert.equal(quit.isCustom, true);
  assert.equal(solve.registered, false, 'Solve does not take the saved key');
  assert.equal(solve.displayAccelerator, '—');
  assert.match(solve.message, /in use by Stop all and quit/);
});

test('rebinding away from a saved key brings the suppressed default back', () => {
  const adapter = trackingAdapter();
  const loaded = sanitizeShortcutsPatch({
    patch: { quit: 'CommandOrControl+Shift+H' },
    defaultDefinitions: DEFAULT_SHORTCUT_DEFS,
    platform: 'win32',
    preferOverrides: true,
  });
  const registry = createShortcutRegistry({
    globalShortcut: adapter,
    platform: 'win32',
    definitions: DEFAULT_SHORTCUT_DEFS.map((def) => ({ ...def, handler() {} })),
  });
  registry.loadOverrides(loaded.valid, { suppressedDefaults: loaded.suppressedDefaults });
  registry.register();
  const moved = registry.remap('quit', 'Control+Alt+Q');
  assert.equal(moved.ok, true);
  const solve = registry.status().find((entry) => entry.id === 'solve');
  assert.equal(solve.registered, true, 'the freed default is registered without a restart');
  assert.equal(adapter.registered.has('CommandOrControl+Shift+H'), true);
  assert.equal(adapter.registered.has(moved.accelerator), true);
});
