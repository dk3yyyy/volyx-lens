'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  loadStartupData,
  runBoot,
  revealStartupError,
} = require('../renderer/boot-guard');

const root = path.join(__dirname, '..');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');

function fakeClassList(initial = []) {
  const names = new Set(initial);
  return {
    add: (...values) => values.forEach((value) => names.add(value)),
    remove: (...values) => values.forEach((value) => names.delete(value)),
    contains: (value) => names.has(value),
  };
}

function fakeElement(tag, classes = []) {
  const listeners = new Map();
  return {
    tagName: tag.toUpperCase(),
    className: '',
    classList: fakeClassList(classes),
    style: {},
    attrs: {},
    children: [],
    textContent: '',
    setAttribute(name, value) { this.attrs[name] = String(value); },
    addEventListener(type, handler) { listeners.set(type, handler); },
    click() { const handler = listeners.get('click'); if (handler) handler(); },
    replaceChildren(...nodes) { this.children = nodes; },
    append(...nodes) { this.children.push(...nodes); },
  };
}

test('rejected startup requests show the error and signal renderer ready exactly once', async () => {
  const calls = [];
  let shown = null;
  let readyCalls = 0;
  const services = {
    settingsGet: async () => { calls.push('settingsGet'); return { provider: 'openai' }; },
    personalContextGet: async () => { calls.push('personalContextGet'); throw new Error('settings unavailable'); },
    transcriptGet: async () => { calls.push('transcriptGet'); return []; },
    taskContextGet: async () => { calls.push('taskContextGet'); return { count: 0 }; },
    recoverySummary: async () => { calls.push('recoverySummary'); return null; },
    transcriptSuppressedList: async () => { calls.push('transcriptSuppressedList'); return []; },
  };
  await runBoot({
    start: () => loadStartupData(services),
    presentError: (message) => { shown = message; },
    ready: () => { readyCalls += 1; },
  });
  assert.equal(shown, 'Volyx Lens could not finish starting: settings unavailable');
  assert.equal(readyCalls, 1, 'rendererReady is called once despite the rejected startup');
  assert.ok(calls.includes('settingsGet') && calls.includes('personalContextGet'), 'the startup requests were actually issued');
});

test('a successful startup signals ready once and shows no error', async () => {
  let shown = null;
  let readyCalls = 0;
  await runBoot({
    start: () => loadStartupData({
      settingsGet: async () => ({ provider: 'openai' }),
      personalContextGet: async () => ({ documents: {} }),
      transcriptGet: async () => [],
      taskContextGet: async () => ({ count: 0 }),
      recoverySummary: async () => null,
      transcriptSuppressedList: async () => [],
    }),
    presentError: (message) => { shown = message; },
    ready: () => { readyCalls += 1; },
  });
  assert.equal(shown, null);
  assert.equal(readyCalls, 1);
});

test('renderer ready is still signalled when presenting the startup error throws', async () => {
  let readyCalls = 0;
  await runBoot({
    start: async () => { throw new Error('startup failed'); },
    presentError: () => { throw new Error('status element missing'); },
    ready: () => { readyCalls += 1; },
  });
  assert.equal(readyCalls, 1, 'the main process is never left waiting for a renderer that failed to boot');
});

test('a startup error expands a collapsed panel and stays visible until dismissed', () => {
  const elements = new Map([
    ['panel', fakeElement('div', ['collapsed'])],
    ['hide-btn', fakeElement('button', ['collapsed'])],
    ['live-dot', fakeElement('span')],
    ['volyx-lens-status', fakeElement('div')],
  ]);
  const doc = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => fakeElement(tag),
  };
  const collapsedCalls = [];
  const bridge = { setWindowCollapsed: (value) => collapsedCalls.push(value) };
  let dismissed = 0;
  revealStartupError({
    doc,
    bridge,
    message: 'Volyx Lens could not finish starting: settings offline',
    onDismiss: () => { dismissed += 1; },
  });

  assert.equal(elements.get('panel').classList.contains('collapsed'), false, 'the panel is expanded so the error is visible');
  assert.equal(elements.get('hide-btn').classList.contains('collapsed'), false);
  assert.equal(elements.get('hide-btn').attrs['aria-expanded'], 'true');
  assert.equal(elements.get('live-dot').style.display, '');
  assert.deepEqual(collapsedCalls, [false], 'main is asked to expand the window too');

  const status = elements.get('volyx-lens-status');
  assert.equal(status.classList.contains('show'), true);
  assert.equal(status.classList.contains('startup-error'), true);
  assert.equal(status.children.length, 2);
  assert.equal(status.children[0].textContent, 'Volyx Lens could not finish starting: settings offline');
  const dismiss = status.children[1];
  assert.equal(dismiss.textContent, 'Dismiss');
  assert.equal(dismiss.className, 'status-dismiss');
  assert.equal(dismissed, 0);

  dismiss.click();
  assert.equal(status.classList.contains('show'), false);
  assert.equal(status.classList.contains('startup-error'), false);
  assert.equal(status.children.length, 0);
  assert.equal(dismissed, 1, 'the error is cleared only by the Dismiss action');
});

test('an already expanded panel is not re-expanded for a startup error', () => {
  const elements = new Map([
    ['panel', fakeElement('div')],
    ['hide-btn', fakeElement('button')],
    ['live-dot', fakeElement('span')],
    ['volyx-lens-status', fakeElement('div')],
  ]);
  const bridge = { setWindowCollapsed: () => { throw new Error('must not collapse/expand'); } };
  revealStartupError({
    doc: { getElementById: (id) => elements.get(id) || null, createElement: (tag) => fakeElement(tag) },
    bridge,
    message: 'Volyx Lens could not finish starting.',
  });
  assert.equal(elements.get('volyx-lens-status').classList.contains('show'), true);
});

test('the renderer boots through the guard and loads it before renderer.js', () => {
  assert.ok(html.indexOf('src="boot-guard.js"') > 0 && html.indexOf('src="boot-guard.js"') < html.indexOf('src="renderer.js"'), 'boot-guard.js loads before renderer.js');
  assert.match(renderer, /await bootGuard\.runBoot\(\{/);
  assert.match(renderer, /bootGuard\.loadStartupData\(\{/);
  assert.match(renderer, /bootGuard\.revealStartupError\(\{/);
  assert.match(renderer, /ready: \(\) => volyxLens\.rendererReady\(\),/);
  assert.match(renderer, /if \(startupErrorVisible\) return;/);
  assert.equal((renderer.match(/volyxLens\.rendererReady\(\)/g) || []).length, 1, 'rendererReady has a single call site');
  const settingsBranch = renderer.indexOf("const settingsScrim = document.getElementById('settings-scrim');", renderer.indexOf('function showStatus(message)'));
  const pinnedGuard = renderer.indexOf('if (startupErrorVisible) return;', settingsBranch);
  assert.ok(settingsBranch > 0 && pinnedGuard > settingsBranch, 'Settings keeps receiving its own status messages while a startup error is pinned');
});
