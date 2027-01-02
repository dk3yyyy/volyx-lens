'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function mainFunction(startMarker, endMarker) {
  const start = main.indexOf(startMarker);
  const end = main.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `could not extract ${startMarker}`);
  return main.slice(start, end);
}

function realtimeCallbacks() {
  const managerStart = main.indexOf('new RealtimeTranscriptionManager(');
  assert.ok(managerStart >= 0, 'main.js builds the realtime manager');
  const finalStart = main.indexOf('      onFinal: (event) => {', managerStart);
  const finalEnd = main.indexOf('      onLateFinal:', finalStart);
  const lateStart = finalEnd;
  const lateEnd = main.indexOf('      onState: (event) => {', lateStart);
  assert.ok(finalStart >= 0 && finalEnd > finalStart, 'main.js has a realtime onFinal callback');
  assert.ok(lateStart >= 0 && lateEnd > lateStart, 'main.js has a realtime onLateFinal callback');
  const finalArrow = main.slice(finalStart, finalEnd).trim().replace(/^onFinal:\s*/, '').replace(/,$/, '');
  const lateArrow = main.slice(lateStart, lateEnd).trim().replace(/^onLateFinal:\s*/, '').replace(/,$/, '');
  return { finalArrow, lateArrow };
}

function createTailHarness() {
  const { finalArrow, lateArrow } = realtimeCallbacks();
  const recorded = [];
  const events = [];
  const context = {
    console: { log() {}, warn() {} },
    sessionGeneration: 7,
    transcriptEpoch: 11,
    // The callbacks are created inside startTranscriptionPipeline in main.js;
    // these globals stand in for its closure variables.
    generation: 7,
    epoch: 11,
    processingOptions: { enabled: true },
    realtimeManager: null,
    manager: null,
    drainingRealtimeManagers: new Set(),
    retiredRealtimeManagers: new WeakSet(),
    transcriptionMode: 'realtime',
    localSpeechStreamManager: null,
    buffers: { you: [], them: [] },
    retryQueues: { you: [], them: [] },
    flushPromises: { you: null, them: null },
    state: { transcribing: { you: false, them: false } },
    micEchoCoordinator: { clear() {} },
    resetEchoState() {},
    defaultSpeechWorker: { stop: async () => {} },
    stopFlushLoop() {},
    cancelOfflineTranscriptions() {},
    stopLocalSpeechLeaseRefresh() {},
    updateTranscriptionDiagnostics() {},
    send(channel, payload) { events.push({ channel, payload }); },
    recordTranscript(event, generation, epoch) {
      // Mirrors the real epoch fence in recordTranscript.
      if (generation !== context.sessionGeneration || epoch !== context.transcriptEpoch) return;
      recorded.push({ event, generation, epoch });
    },
  };
  const sandbox = vm.createContext(context);
  const onFinal = vm.runInContext(`(${finalArrow})`, sandbox);
  const onLateFinal = vm.runInContext(`(${lateArrow})`, sandbox);
  vm.runInContext(
    `${mainFunction('async function stopTranscriptionPipeline(', 'function routePcm(')}\n`
    + 'globalThis.stopTranscriptionPipeline = stopTranscriptionPipeline;',
    sandbox,
  );
  return { context, recorded, events, onFinal, onLateFinal };
}

function gapEvents(events) {
  return events.filter((event) => event.channel === 'transcript:gap').map((event) => event.payload);
}

test('a retry drains the previous realtime tail before raising the epoch fence', async () => {
  const harness = createTailHarness();
  const manager = { stopped: 0 };
  harness.context.manager = manager;
  harness.context.realtimeManager = manager;
  const tail = { channel: 'you', itemId: 'item-1', text: 'trailing words', ts: 123 };
  manager.stop = async () => {
    manager.stopped += 1;
    // The channel flushes this final while the old manager is draining.
    if (manager.stopped === 1) harness.onFinal(tail);
  };

  const result = await harness.context.stopTranscriptionPipeline({ immediate: true, preserveRealtimeTail: true });

  assert.equal(result.applied, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(harness.recorded)),
    [{ event: tail, generation: 7, epoch: 11 }],
    'the tail is recorded while the old epoch is still current',
  );
  assert.equal(harness.context.transcriptEpoch, 12, 'the epoch fence is raised after the drain');
  assert.equal(harness.context.drainingRealtimeManagers.size, 0, 'the drained manager leaves the drain set');
  assert.equal(harness.context.retiredRealtimeManagers.has(manager), true, 'the manager is retired for late-final marking');
});

test('a retired manager still emits one gap for a final that misses the drain window', async () => {
  const harness = createTailHarness();
  const manager = { stopped: 0 };
  harness.context.manager = manager;
  harness.context.realtimeManager = manager;
  manager.stop = async () => { manager.stopped += 1; };
  await harness.context.stopTranscriptionPipeline({ immediate: true, preserveRealtimeTail: true });

  // The replacement connection is already active when the old manager delivers
  // its final after the drain deadline.
  harness.context.realtimeManager = { replacement: true };
  harness.onLateFinal({ channel: 'them', itemId: 'item-2', text: 'too late', ts: 456 });

  const gaps = gapEvents(harness.events);
  assert.equal(gaps.length, 1, 'one gap marker per late final');
  const gap = JSON.parse(JSON.stringify(gaps[0]));
  assert.equal(gap.reason, 'realtime-drain-timeout');
  assert.deepEqual(gap.channels, ['them']);
  assert.ok(Number.isInteger(gap.ts) && gap.ts > 0);
  assert.equal(harness.recorded.length, 0, 'a late final is never recorded after the epoch fence');
});

test('an intentional clear that drops a late final does not mark the transcript', async () => {
  const harness = createTailHarness();
  const manager = { stopped: 0 };
  harness.context.manager = manager;
  harness.context.realtimeManager = manager;
  manager.stop = async () => { manager.stopped += 1; };
  await harness.context.stopTranscriptionPipeline({ immediate: true });

  assert.equal(harness.context.retiredRealtimeManagers.has(manager), false);
  harness.context.transcriptEpoch += 1;
  harness.context.retiredRealtimeManagers = new WeakSet();
  harness.onLateFinal({ channel: 'you', text: 'cleared tail', ts: 789 });

  assert.equal(gapEvents(harness.events).length, 0, 'New Session/Clear intentionally discard the old tail');
});

test('a retired tail cannot mark a transcript cleared after the retry', async () => {
  const harness = createTailHarness();
  const manager = { stopped: 0 };
  harness.context.manager = manager;
  harness.context.realtimeManager = manager;
  manager.stop = async () => { manager.stopped += 1; };
  await harness.context.stopTranscriptionPipeline({ immediate: true, preserveRealtimeTail: true });

  // Clear Transcript raises the epoch and resets transcript data, which clears
  // the set of retired managers by replacing it (asserted against main.js below).
  harness.context.transcriptEpoch += 1;
  harness.context.retiredRealtimeManagers = new WeakSet();
  harness.onLateFinal({ channel: 'you', text: 'from before clear', ts: 999 });

  assert.equal(gapEvents(harness.events).length, 0, 'a later clear drops the old tail without a gap row');
});

test('a second retry does not hide an earlier retired manager late final', async () => {
  const harness = createTailHarness();
  const first = { stopped: 0 };
  harness.context.manager = first;
  harness.context.realtimeManager = first;
  first.stop = async () => { first.stopped += 1; };
  await harness.context.stopTranscriptionPipeline({ immediate: true, preserveRealtimeTail: true });
  assert.equal(harness.context.transcriptEpoch, 12);

  // A second retry keeps the same transcript and raises the epoch again.
  const second = { stopped: 0 };
  second.stop = async () => { second.stopped += 1; };
  harness.context.realtimeManager = second;
  harness.context.manager = second;
  await harness.context.stopTranscriptionPipeline({ immediate: true, preserveRealtimeTail: true });
  assert.equal(harness.context.transcriptEpoch, 13);

  // The first retired connection delivers its final after both retries.
  harness.context.manager = first;
  harness.context.realtimeManager = { replacement: true };
  harness.onLateFinal({ channel: 'you', text: 'from the first connection', ts: 111 });

  const gaps = gapEvents(harness.events);
  assert.equal(gaps.length, 1, 'the first retired tail still marks a gap after a second retry');
  assert.equal(JSON.parse(JSON.stringify(gaps[0])).reason, 'realtime-drain-timeout');
});

test('a new session rejects a retired manager late final even when the epoch matches', async () => {
  const harness = createTailHarness();
  const manager = { stopped: 0 };
  harness.context.manager = manager;
  harness.context.realtimeManager = manager;
  manager.stop = async () => { manager.stopped += 1; };
  await harness.context.stopTranscriptionPipeline({ immediate: true, preserveRealtimeTail: true });

  // A normal Stop leaves transcriptEpoch unchanged; New Session while stopped
  // advances sessionGeneration without another pipeline teardown. Keep the
  // retired entry to prove the generation guard rejects it first.
  harness.context.sessionGeneration += 1;
  harness.onLateFinal({ channel: 'you', text: 'old session tail', ts: 222 });

  assert.equal(gapEvents(harness.events).length, 0, 'an old session tail cannot mark the fresh session');
});

test('retired realtime managers are held weakly and replaced on transcript reset', () => {
  assert.match(
    main,
    /let retiredRealtimeManagers = new WeakSet\(\);/,
    'retired managers must not be strongly retained until transcript reset',
  );
  assert.doesNotMatch(main, /retiredRealtimeManagers\.clear\(\)/, 'WeakSet membership is replaced, not cleared');
  const reset = mainFunction('function resetTranscriptData()', 'function recordTranscript(');
  assert.match(reset, /retiredRealtimeManagers = new WeakSet\(\);/, 'transcript reset drops all old memberships');
});

test('retry opts into tail preservation and pipeline replacement drains the previous manager', () => {
  const retry = mainFunction('function retryTranscription()', 'function transcriptionSettingsChanged(');
  assert.match(retry, /stopTranscriptionPipeline\(\{ immediate: true, preserveRealtimeTail: true \}\)/);

  const start = mainFunction('async function startTranscriptionPipeline()', 'async function stopTranscriptionPipeline(');
  assert.match(start, /drainingRealtimeManagers\.add\(previous\);/);
  assert.match(start, /await previous\.stop\(\);/);
});
