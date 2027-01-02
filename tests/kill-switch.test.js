const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

test('toolbar exposes an explicit stop-all-and-quit button', () => {
  assert.match(html, /id="kill-btn"/);
  assert.match(html, /Stop all capture and quit Volyx Lens/);
  assert.match(renderer, /#kill-btn/);
  assert.match(renderer, /volyxLens\.quit\(\)/);
});

test('preload exposes only a narrow quit IPC action', () => {
  assert.match(preload, /quit:\s*\(\)\s*=>\s*ipcRenderer\.send\('app:quit'\)/);
});

test('main process kill switch stops capture before quitting', () => {
  assert.match(main, /function stopAllAndQuit/);
  assert.match(main, /if \(shutdownSettled\) return; \/\/ cleanup already finished/);
  assert.match(main, /shutdownPromise\.finally\(\(\) => app\.quit\(\)\)/, 'an in-flight quit waits for the same teardown');
  assert.match(main, /app\.on\('before-quit', \(event\) => \{[\s\S]*?shutdownAll\(\)\.finally\(\s*\(\) => app\.quit\(\)\)/);
  assert.match(main, /onTrusted\('app:quit',[^)]*stopAllAndQuit/);
});

function quitHarness() {
  const declarationStart = main.indexOf('let shutdownPromise = null;');
  const declarationEnd = main.indexOf('\n\nasync function shutdownAll()', declarationStart);
  const shutdownStart = main.indexOf('async function shutdownAll()');
  const shutdownEnd = main.indexOf('\nfunction stopAllAndQuit()', shutdownStart);
  const beforeStart = main.indexOf("app.on('before-quit'");
  const beforeEnd = main.indexOf('\n});', beforeStart) + 4;
  assert.ok(declarationStart >= 0 && declarationEnd > declarationStart, 'quit state declarations are present');
  assert.ok(shutdownStart >= 0 && shutdownEnd > shutdownStart, 'shutdownAll is present');
  assert.ok(beforeStart >= 0 && beforeEnd > beforeStart, 'the before-quit handler is present');

  let release;
  const gate = new Promise((resolve, reject) => { release = { resolve, reject }; });
  const calls = { stop: 0, quits: 0, slides: 0 };
  const quitEvents = [];
  const app = {
    handlers: {},
    on(name, handler) { this.handlers[name] = handler; },
    quit() {
      calls.quits += 1;
      const event = { prevented: false, preventDefault() { this.prevented = true; } };
      this.handlers['before-quit'](event);
      quitEvents.push(event);
    },
  };
  const context = {
    console: { log() {}, warn() {}, error() {} },
    state: { busy: true, capturing: true },
    desiredCapturing: false,
    captureGeneration: 0,
    lastCaptureEndedAt: 0,
    captureStartedAt: 0,
    updateScheduler: { stop() {} },
    clearCaptureTimers() {},
    stopSlideTracking() { calls.slides += 1; },
    cancelLiveRealtimeDiagnostic() {},
    pendingDisplayCapture: false,
    systemAudioCapture: { stop() { calls.stop += 1; return gate; } },
    linuxMonitorCapture: { stop: async () => {} },
    stopTranscriptionPipeline: async () => {},
    abortActiveHistoryJob() {},
    finalizeMeeting() {},
    localOcr: { cancelAll() {} },
    clearTaskContext() {},
    resetTranscriptData() {},
    resetSidecar() {},
    diarizationAnalysisGeneration: 0,
    clearDiarizationRecorder() {},
    defaultSpeechWorker: { stop: async () => {} },
    workspaceIndex: null,
    globalShortcut: { unregisterAll() {} },
    send() {},
    cancelActiveFeature() {},
    app,
  };
  vm.createContext(context);
  vm.runInContext(
    `${main.slice(declarationStart, declarationEnd)}\n${main.slice(shutdownStart, shutdownEnd)}\n${main.slice(beforeStart, beforeEnd)}\n`,
    context,
    { filename: 'main.js:quit' },
  );
  return { handler: app.handlers['before-quit'], calls, quitEvents, release };
}

test('repeated quits wait for the in-flight cleanup and then pass through', async () => {
  const harness = quitHarness();
  const first = { prevented: false, preventDefault() { this.prevented = true; } };
  harness.handler(first);
  assert.equal(first.prevented, true, 'the first quit starts cleanup instead of exiting');
  assert.equal(harness.calls.stop, 1);
  assert.equal(harness.calls.slides, 1, 'slide sampling stops as part of startup/quit cleanup');

  const second = { prevented: false, preventDefault() { this.prevented = true; } };
  harness.handler(second);
  assert.equal(second.prevented, true, 'a second quit during cleanup is also deferred');
  assert.equal(harness.calls.stop, 1, 'cleanup is not started a second time');
  assert.equal(harness.calls.quits, 0, 'nothing quits before teardown settles');

  harness.release.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(harness.calls.quits >= 1, 'cleanup completion re-requests the quit');
  assert.equal(harness.quitEvents.at(-1).prevented, false, 'the post-cleanup quit passes through');
});

test('a rejected cleanup also releases the quit', async () => {
  const harness = quitHarness();
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  harness.handler(event);
  assert.equal(event.prevented, true);
  harness.release.reject(new Error('audio teardown failed'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(harness.calls.quits >= 1, 'a rejected cleanup still releases the quit');
  assert.equal(harness.quitEvents.at(-1).prevented, false);
});
