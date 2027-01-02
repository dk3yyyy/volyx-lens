// History pane behaviour harness.
//
// Drives the real renderer in a BrowserWindow with mocked IPC, and asserts the
// things the pane is supposed to do: search the wording it displays, move with
// the keyboard, switch between the raw copy, the cleaned copy and the changes,
// name the other speaker, discard a cleaned copy, and delete in bulk.
//
// Run with: npm run check:history-ui  (Electron; CI runs it under xvfb)

const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  installHarnessGuards,
  trackRendererConsole,
  waitFor,
  waitForHost,
  waitForRendererReady,
} = require('./ui-harness-helpers');

const root = path.join(__dirname, '..');
const { STT_MODELS } = require('../src/provider-config');

const settings = {
  provider: 'openai',
  fallbackProvider: '',
  smart: false,
  onboarded: true,
  questionDetection: true,
  assistContext: 'both',
  credentialStatus: { present: { openai: true }, secure: true, backend: 'safeStorage' },
  models: {
    openai: { fast: 'gpt-4o-mini', smart: 'gpt-4o' },
    anthropic: { fast: '', smart: '' },
    gemini: { fast: '', smart: '' },
    azure: { fast: '', smart: '' },
    deepseek: { fast: '', smart: '' },
    groq: { fast: '', smart: '' },
    openrouter: { fast: '', smart: '' },
    ollama: { fast: '', smart: '' },
  },
  endpoints: { azure: '', azureRealtime: '' },
  transcription: {
    mode: 'realtime',
    realtimeProvider: 'openai',
    realtimeModel: STT_MODELS.realtime,
    azureRealtimeDeployment: '',
    fallbackModel: STT_MODELS.openaiFallback,
    geminiFallbackModel: STT_MODELS.geminiFallback,
    offlineEnabled: false,
    offlineCloudFallback: false,
    language: '',
    delay: 'low',
    historyEnabled: true,
    historyRetentionDays: 0,
    meetingDetection: false,
    slideTracking: false,
  },
  audio: { inputDeviceId: '', micEnabled: true, systemEnabled: true, sensitivity: 'balanced', silenceMs: 700, costWarningMinutes: 30, maxSessionMinutes: 60 },
};

function recordA() {
  return {
    id: 'meeting-a',
    participant: null,
    reason: 'capture-stop',
    meeting: true,
    startedAt: 1700000000000,
    endedAt: 1700003600000,
    turnCount: 3,
    turns: [
      { id: 1, channel: 'them', text: 'so the pineapple roadmap is going ahead', rawText: 'so the pineapple road map is going ahead', ts: 1700000001000 },
      { id: 2, channel: 'you', text: 'right and we will not ship before the audit', ts: 1700000002000 },
      { id: 3, channel: 'them', text: 'agreed', ts: 1700000003000 },
    ],
    notes: { summary: 'Talked about mango plans', source: 'processed' },
    cleaned: {
      version: 1,
      at: 1700004000000,
      model: 'deepseek-flash',
      provider: 'DeepSeek',
      texts: [
        'So the pineapple roadmap is going ahead.',
        'Right, and we will not ship before the audit.',
        'Agreed.',
      ],
      stats: { cleanedTurns: 3, rawFallbacks: 0, failedBatches: 0, batches: 1 },
    },
  };
}

function recordB() {
  return {
    id: 'meeting-b',
    participant: 'Ada Lovelace',
    reason: 'new-session',
    meeting: false,
    startedAt: 1700005000000,
    endedAt: 1700005600000,
    turnCount: 1,
    turns: [{ id: 4, channel: 'them', text: 'standalone note about Volyx Lens', rawText: 'standalone note about volyx lens', ts: 1700005001000 }],
    notes: null,
    cleaned: null,
    diarizationRuns: [{
      version: 1,
      recordingId: 'diar-run-b',
      sourceChannel: 'them',
      status: 'ready',
      modelId: 'diar-sortformer-4spk',
      artifactSha256: 'a'.repeat(64),
      preset: 'very_high_latency',
      sampleRate: 16000,
      durationMs: 5000,
      // This recorder was re-armed a minute into the meeting, so its times must
      // start a minute after the meeting clock, not at the meeting start.
      audioStartOffsetMs: 60000,
      segments: [
        { speakerId: 2, t0Ms: 2500, t1Ms: 4000 },
        { speakerId: 1, t0Ms: 100, t1Ms: 2000 },
      ],
    }, {
      // A legacy sidecar has no offset and must still render from the meeting start.
      version: 1,
      recordingId: 'diar-run-b-legacy',
      sourceChannel: 'them',
      status: 'ready',
      modelId: 'diar-sortformer-4spk',
      artifactSha256: 'a'.repeat(64),
      preset: 'very_high_latency',
      sampleRate: 16000,
      durationMs: 0,
      segments: [],
    }],
  };
}

function memoryEntry(id, content, updatedAt) {
  return {
    id,
    endedAt: updatedAt - 1000,
    memory: {
      version: 1,
      content,
      enabled: true,
      source: {
        type: 'meeting-notes',
        meetingId: id,
        endedAt: updatedAt - 1000,
        transcriptSource: 'raw',
        transcriptHash: null,
      },
      createdAt: updatedAt - 2000,
      updatedAt,
    },
  };
}

let records = [recordA(), recordB()];
let memories = [
  memoryEntry('memory-a', 'Saved memory A.', 1_700_000_100_000),
  memoryEntry('memory-b', 'Saved memory B.', 1_700_000_090_000),
];
let nextMemoryFailure = '';
const calls = { participant: [], discard: [], deleteMany: [], deleteOne: [], backup: [], restore: [], undo: [], restoreTrash: 0, menu: [], clipboard: [], memoryList: 0, memoryEnable: [], memoryUpdate: [], memoryRemove: [], export: [], ask: [], abortAsk: 0, restoreSuppressed: [], slideSetEnabled: [] };

let deletedRecords = [];

// When set, history:recap answers only when the test resolves it, so the test
// can move the pane to another meeting while the request is still pending.
let deferredRecap = null;
// When set, history:ask stays pending so the test can leave the pane mid-request.
let deferredAsk = null;
// When set, the next history:ask returns this canned result (and token, if
// any) so the test can exercise answers the default stub never produces.
let nextAskScenario = null;

function localClock(ts) {
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function listedRecords() {
  return records.map((record) => ({
    id: record.id,
    participant: record.participant || null,
    reason: record.reason || null,
    meeting: record.meeting === true,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    turnCount: record.turns.length,
    preview: record.turns[0] ? record.turns[0].text.slice(0, 120) : '',
    hasNotes: !!(record.notes && record.notes.summary),
    hasCleaned: !!(record.cleaned && Array.isArray(record.cleaned.texts) && record.cleaned.texts.length === record.turns.length),
    previewCleaned: record.cleaned && record.cleaned.texts[0] ? record.cleaned.texts[0].slice(0, 120) : '',
    notesSummary: record.notes && record.notes.summary ? record.notes.summary.slice(0, 120) : '',
    notesSource: record.notes && record.notes.source ? record.notes.source : null,
  }));
}

ipcMain.handle('settings:get', () => settings);
ipcMain.handle('speech-diarizer:get', () => ({
  id: 'diar-sortformer-4spk',
  name: 'Sortformer 4-speaker diarizer',
  runtimeAvailable: true,
  installed: false,
  artifact: { bytes: 139310336 },
  license: { name: 'NVIDIA Open Model License' },
}));
ipcMain.handle('settings:set', (_event, patch) => Object.assign(settings, patch));
ipcMain.handle('personal-context:get', () => ({ documents: { resume: { present: false, enabled: false }, jobDescription: { present: false, enabled: false } }, secure: true, locked: false }));
ipcMain.handle('transcript:get', () => []);
    ipcMain.handle('transcript:suppressed-list', () => []);
ipcMain.handle('transcript:restore-suppressed', (_event, id) => {
  calls.restoreSuppressed.push(id);
  if (id !== 'suppressed-ui') return { restored: false, reason: 'not_found' };
  const turn = { id: 72, channel: 'you', text: 'This was my real answer.', ts: 1700000001500 };
  if (win && !win.isDestroyed()) win.webContents.send('transcript', turn);
  return { restored: true, turn };
});
ipcMain.handle('task-context:get', () => ({ count: 0, totalBytes: 0, pinnedCount: 0, revision: 0 }));
ipcMain.handle('recovery:get', () => null);
ipcMain.handle('capture:state', () => ({ active: false }));
ipcMain.handle('slide-tracking:set-enabled', (_event, enabled) => {
  const next = enabled === true;
  calls.slideSetEnabled.push(next);
  settings.transcription.slideTracking = next;
  const state = { enabled: next, active: next, slides: [], total: 0 };
  if (win && !win.isDestroyed()) win.webContents.send('slide-tracking:state', state);
  return state;
});
ipcMain.handle('update:get-state', () => ({ supported: false, currentVersion: '0.7.3', status: 'unsupported', message: '', availableVersion: null, progress: null }));
ipcMain.handle('shortcuts:get', () => []);
ipcMain.handle('history:list', () => listedRecords());
ipcMain.handle('history:limits', () => ({ maxRecords: 200, trashRetentionDays: 30, trashCount: deletedRecords.length }));
ipcMain.handle('workspace-index:get', () => []);
ipcMain.handle('history:memory-list', () => {
  calls.memoryList += 1;
  return JSON.parse(JSON.stringify(memories));
});
ipcMain.handle('history:memory-set-enabled', (_event, payload) => {
  const id = payload && payload.id;
  const enabled = payload && payload.enabled === true;
  calls.memoryEnable.push({ id, enabled });
  if (nextMemoryFailure === 'enable') {
    nextMemoryFailure = '';
    return { updated: false };
  }
  let memory = null;
  memories = memories.map((entry) => {
    if (entry.id !== id) return entry;
    memory = { ...entry.memory, enabled };
    return { ...entry, memory };
  });
  return memory ? { updated: true, memory } : { updated: false };
});
ipcMain.handle('history:memory-update', (_event, payload) => {
  const id = payload && payload.id;
  const content = String(payload && payload.content || '').trim();
  calls.memoryUpdate.push({ id, content });
  if (nextMemoryFailure === 'update') {
    nextMemoryFailure = '';
    return { updated: false };
  }
  let memory = null;
  memories = memories.map((entry) => {
    if (entry.id !== id) return entry;
    memory = { ...entry.memory, content, updatedAt: Date.now() };
    return { ...entry, memory };
  });
  return memory ? { updated: true, memory } : { updated: false };
});
ipcMain.handle('history:memory-remove', (_event, id) => {
  calls.memoryRemove.push(id);
  if (nextMemoryFailure === 'remove') {
    nextMemoryFailure = '';
    return { removed: false };
  }
  const before = memories.length;
  memories = memories.filter((entry) => entry.id !== id);
  return { removed: memories.length < before };
});
let nextMenuAction = null;
ipcMain.handle('text:copy', (_event, text) => {
  calls.clipboard.push(text);
  return { copied: true, characters: String(text || '').length };
});
ipcMain.handle('context-menu:show', (_event, payload) => {
  calls.menu.push(payload && payload.kind);
  return { action: nextMenuAction };
});
ipcMain.handle('history:get', (_event, id) => {
  const found = records.find((record) => record.id === id);
  return found ? JSON.parse(JSON.stringify(found)) : null;
});
ipcMain.handle('history:participant', (_event, payload) => {
  calls.participant.push({ id: payload && payload.id, participant: payload && payload.participant });
  const found = records.find((record) => record.id === (payload && payload.id));
  if (!found) return { updated: false };
  const value = String(payload.participant || '').trim();
  found.participant = value || null;
  return { updated: true, participant: found.participant };
});
ipcMain.handle('history:discard-cleaned', (_event, id) => {
  calls.discard.push(id);
  const found = records.find((record) => record.id === id);
  if (!found) return { updated: false };
  found.cleaned = null;
  return { updated: true };
});
ipcMain.handle('history:delete-many', (_event, ids) => {
  calls.deleteMany.push(ids);
  const remove = new Set(ids);
  deletedRecords = deletedRecords.concat(records.filter((record) => remove.has(record.id)));
  records = records.filter((record) => !remove.has(record.id));
  return { removed: ids.length, ids };
});
ipcMain.handle('history:delete', (_event, id) => {
  calls.deleteOne.push(id);
  const found = records.find((record) => record.id === id);
  if (found) deletedRecords.push(found);
  records = records.filter((record) => record.id !== id);
  return { removed: Boolean(found), trashed: Boolean(found) };
});
ipcMain.handle('history:restore-trash', () => {
  calls.restoreTrash += 1;
  const back = deletedRecords;
  deletedRecords = [];
  records = records.concat(back);
  return { restored: back.length, missing: [], blocked: 0 };
});
ipcMain.handle('history:undo-delete', (_event, ids) => {
  calls.undo.push(ids);
  const wanted = new Set(Array.isArray(ids) ? ids : []);
  const back = deletedRecords.filter((record) => wanted.has(record.id));
  deletedRecords = deletedRecords.filter((record) => !wanted.has(record.id));
  records = records.concat(back);
  return { restored: back.length, missing: [], blocked: 0 };
});
ipcMain.handle('history:clean', () => ({ ok: false, code: 'no_change', message: 'not used in this harness' }));
ipcMain.handle('history:recap', (_event, payload) => {
  if (deferredRecap && payload && payload.id === deferredRecap.id) {
    return new Promise((resolve) => { deferredRecap.resolve = resolve; });
  }
  return { ok: false, code: 'error', message: 'not used in this harness' };
});
ipcMain.handle('history:abort-ask', () => {
  calls.abortAsk += 1;
  if (deferredAsk && deferredAsk.resolve) {
    deferredAsk.resolve({ ok: false, code: 'canceled' });
    deferredAsk = null;
  }
  return { aborted: true };
});
ipcMain.handle('history:ask', (_event, payload) => {
  calls.ask.push(payload);
  if (deferredAsk && deferredAsk.id === payload.id) {
    return new Promise((resolve) => { deferredAsk.resolve = resolve; });
  }
  if (nextAskScenario) {
    const scenario = nextAskScenario;
    nextAskScenario = null;
    if (scenario.token && win) win.webContents.send('history:ask-token', { id: payload.id, text: scenario.token });
    return scenario.result;
  }
  const record = records.find((entry) => entry.id === payload.id);
  const cited = record && record.turns[1] ? record.turns[1] : null;
  const clock = localClock(cited ? cited.ts : null) || '00:00:00';
  if (win) win.webContents.send('history:ask-token', { id: payload.id, text: 'The plan is on track <img src=x onerror=alert(1)> ' });
  return { ok: true, id: payload.id, text: `The plan is on track <img src=x onerror=alert(1)> [${clock} #2 Them].`, coverage: 'excerpts', truncated: true, sourceCount: 1, totalTurns: 3 };
});
ipcMain.handle('history:export', (_event, payload) => {
  calls.export.push(payload);
  return { canceled: true };
});
ipcMain.handle('history:backup-all', () => {
  calls.backup.push(true);
  return { canceled: false, directory: '/tmp/vlx-backup', records: 2, unreadable: 0 };
});
let nextRestoreResult = { canceled: false, imported: 1, skipped: 0, pruned: 0 };
ipcMain.handle('history:restore-all', () => {
  calls.restore.push(true);
  return nextRestoreResult;
});

const run = (win, expression) => win.webContents.executeJavaScript(expression);

let win = null;
const consoleLines = [];
const guards = installHarnessGuards({
  app,
  getWindow: () => win,
  label: 'History UI check',
  consoleLines,
  getExtraLines: () => [
    `calls.menu=${JSON.stringify(calls.menu)}`,
    `calls.clipboard=${JSON.stringify(calls.clipboard)}`,
    `calls.participant=${JSON.stringify(calls.participant)}`,
    `calls.discard=${JSON.stringify(calls.discard)}`,
    `calls.deleteMany=${JSON.stringify(calls.deleteMany)}`,
    `calls.memoryEnable=${JSON.stringify(calls.memoryEnable)}`,
    `calls.memoryUpdate=${JSON.stringify(calls.memoryUpdate)}`,
    `calls.memoryRemove=${JSON.stringify(calls.memoryRemove)}`,
    `calls.undo=${JSON.stringify(calls.undo)}`,
  ],
});

app.whenReady().then(async () => {
  win = new BrowserWindow({
    width: 700, height: 620, minWidth: 500, minHeight: 480, show: false,
    backgroundColor: '#151827',
    webPreferences: { preload: path.join(root, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  trackRendererConsole(win, { lines: consoleLines });

  // Open the pane only after boot: before it finishes, the panel's first render
  // races the settings/limits/history IPC loads, and a fixed 450ms sleep turns a
  // slow cold start into a failure the assertions cannot recover from.
  const booted = waitForRendererReady(ipcMain);
  await win.loadFile(path.join(root, 'renderer', 'index.html'));
  await booted;
  win.show();
  // Confirmations are part of the flow under test; accept them.
  await run(win, 'void (window.confirm = () => true);');

  // The baseline must be the focused look. The renderer sets window-inactive at
  // load while the window is still hidden, and a runner without a window manager
  // can deliver the real focus event late; drive the same state machine
  // explicitly instead of sampling whatever the OS did first.
  await run(win, "window.dispatchEvent(new Event('focus'))");
  await waitFor(win, "!document.body.classList.contains('window-inactive')", 'the active window state before measuring');

  // An unfocused window dims its accent without moving anything. The geometry
  // check is the guard against a restyle that quietly resizes the pill.
  const focusedLook = await run(win, `(() => {
    const toolbar = document.querySelector('#toolbar').getBoundingClientRect();
    return {
      inactive: document.body.classList.contains('window-inactive'),
      accent: getComputedStyle(document.body).getPropertyValue('--accent').trim(),
      width: toolbar.width,
      height: toolbar.height,
    };
  })()`);
  await run(win, "window.dispatchEvent(new Event('blur'))");
  await waitFor(win, "document.body.classList.contains('window-inactive')", 'the inactive window state');
  const blurredLook = await run(win, `(() => {
    const toolbar = document.querySelector('#toolbar').getBoundingClientRect();
    return {
      accent: getComputedStyle(document.body).getPropertyValue('--accent').trim(),
      width: toolbar.width,
      height: toolbar.height,
    };
  })()`);
  assert.notEqual(blurredLook.accent, focusedLook.accent, 'an inactive window uses a subdued accent');
  assert.equal(Math.round(blurredLook.width), Math.round(focusedLook.width), 'the inactive state does not resize the toolbar');
  assert.equal(Math.round(blurredLook.height), Math.round(focusedLook.height), 'the inactive state does not resize the toolbar');
  await run(win, "window.dispatchEvent(new Event('focus'))");
  await waitFor(win, "!document.body.classList.contains('window-inactive')", 'the focused window state');
  assert.equal(await run(win, "getComputedStyle(document.body).getPropertyValue('--accent').trim()"), focusedLook.accent, 'focus restores the live accent');

  // Slides are an explicit control and do not follow the microphone capture
  // button. The real switch, IPC bridge and Settings mirror are exercised here.
  assert.equal(await run(win, "document.querySelector('#slide-tracking-toggle').getAttribute('aria-checked')"), 'false');
  await run(win, "document.querySelector('#slide-tracking-toggle').click()");
  await waitForHost(() => calls.slideSetEnabled.length === 1, 'slides enabled without Listening');
  assert.equal(calls.slideSetEnabled[0], true);
  assert.equal(await run(win, "document.querySelector('#slide-tracking-toggle').getAttribute('aria-checked')"), 'true');

  await run(win, "document.querySelector('#more-btn').click()");
  await waitFor(win, "!document.querySelector('#settings-scrim').classList.contains('hidden')", 'settings open for slide mirror');
  assert.equal(await run(win, "document.querySelector('#stt-slide-tracking').checked"), true, 'Settings mirrors the live slide switch');
  await run(win, "document.querySelector('#s-close').click()");
  await waitFor(win, "document.querySelector('#settings-scrim').classList.contains('hidden')", 'settings closed');

  win.webContents.send('capture:state', { active: true });
  await waitFor(win, "document.querySelector('#slide-tracking-toggle').getAttribute('aria-checked') === 'true'", 'microphone start leaves slides on');
  win.webContents.send('capture:state', { active: false });
  await waitFor(win, "document.querySelector('#slide-tracking-toggle').getAttribute('aria-checked') === 'true'", 'microphone stop leaves slides on');
  await run(win, "document.querySelector('#slide-tracking-toggle').click()");
  await waitForHost(() => calls.slideSetEnabled.length === 2, 'slides disabled explicitly');
  assert.deepEqual(calls.slideSetEnabled, [true, false]);
  assert.equal(await run(win, "document.querySelector('#slide-tracking-toggle').getAttribute('aria-checked')"), 'false');

  // A suppressed echo is disclosed beside its matching Them turn, starts
  // collapsed, and can be restored through the narrow IPC bridge.
  win.webContents.send('transcript', { id: 71, channel: 'them', text: 'Visible question from the other speaker.', ts: 1700000001000 });
  win.webContents.send('transcript:suppressed', {
    id: 'suppressed-ui', channel: 'you', duplicateOf: 71, reason: 'cross_talk',
    text: 'This was my real answer.', ts: 1700000001500,
  });
  await waitFor(win, "document.querySelector('#transcript-list .transcript-suppressed') !== null", 'the hidden echo marker');
  const collapsedMarker = await run(win, `(() => {
    const marker = document.querySelector('#transcript-list .transcript-suppressed');
    const summary = marker.querySelector('summary');
    return {
      open: marker.open,
      summary: summary.textContent,
      summaryTag: summary.tagName,
      previousTurn: marker.previousElementSibling?.dataset.turnId,
      previousChannel: marker.previousElementSibling?.classList.contains('them'),
      text: marker.querySelector('.transcript-suppressed-text').textContent,
    };
  })()`);
  assert.equal(collapsedMarker.open, false, 'the marker does not auto-open');
  assert.equal(collapsedMarker.summary, '1 line hidden as echo · Show');
  assert.equal(collapsedMarker.summaryTag, 'SUMMARY', 'Show is a native keyboard-accessible disclosure');
  assert.equal(collapsedMarker.previousTurn, '71');
  assert.equal(collapsedMarker.previousChannel, true, 'the marker is attached to the matching Them turn');
  assert.equal(collapsedMarker.text, 'This was my real answer.');
  await run(win, "document.querySelector('#transcript-list .transcript-suppressed summary').click()");
  assert.equal(await run(win, "document.querySelector('#transcript-list .transcript-suppressed').open"), true, 'Show reveals the retained text');
  await run(win, "document.querySelector('#transcript-list .transcript-suppressed-restore').click()");
  await waitForHost(() => calls.restoreSuppressed.includes('suppressed-ui'), 'Restore reaches the main process');
  await waitFor(win, "document.querySelector('#transcript-list .transcript-suppressed') === null && [...document.querySelectorAll('#transcript-list .transcript-turn.you .transcript-text')].some((node) => node.textContent.includes('This was my real answer.'))", 'the marker is removed and the restored You turn is visible');
  assert.deepEqual(calls.restoreSuppressed, ['suppressed-ui']);
  const unknownRestore = await run(win, "volyxLens.transcriptRestoreSuppressed('missing-suppressed-line')");
  assert.deepEqual(unknownRestore, { restored: false, reason: 'not_found' }, 'an unknown id is rejected without throwing');

  // System accessibility settings have to reach the real window, not just exist
  // in the stylesheet. Emulate them through the debugger and read what the
  // window actually computes.
  win.webContents.debugger.attach('1.3');
  const readToolbarSurface = () => run(win, `(() => {
    const style = getComputedStyle(document.querySelector('#toolbar'));
    return {
      blur: style.backdropFilter || style.webkitBackdropFilter || '',
      background: style.backgroundColor,
      muted: getComputedStyle(document.documentElement).getPropertyValue('--tx-mut').trim(),
    };
  })()`);
  const normalSurface = await readToolbarSurface();
  assert.match(normalSurface.blur, /blur/, 'the default panel is glass');

  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }],
  });
  const solidSurface = await readToolbarSurface();
  assert.equal(solidSurface.blur, 'none', 'reduce transparency removes the blur');
  assert.equal(solidSurface.background, 'rgb(11, 16, 32)', 'reduce transparency paints an opaque surface');

  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-contrast', value: 'more' }],
  });
  const strongSurface = await readToolbarSurface();
  assert.notEqual(strongSurface.muted, normalSurface.muted, 'increase contrast raises the muted text token');
  assert.match(strongSurface.blur, /blur/, 'the glass returns when only contrast is raised');

  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
  win.webContents.debugger.detach();
  const restoredSurface = await readToolbarSurface();
  assert.equal(restoredSurface.muted, normalSurface.muted, 'the palette returns to its default');

  await run(win, "document.querySelector('#meeting-history-toggle').click()");
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry').length === 2", 'two history rows');

  const countText = await run(win, "document.querySelector('#meeting-history-count').textContent");
  assert.equal(countText, '2 meetings');

  // The record cap is stated up front, and a prune is reported instead of the
  // oldest meeting disappearing with no message.
  await waitFor(win, "/200 saved meetings/.test(document.querySelector('#meeting-history-limit')?.textContent || '')", 'the record cap line');
  const limitText = await run(win, "document.querySelector('#meeting-history-limit').textContent");
  assert.match(limitText, /Up to 200 saved meetings are kept on this device/, 'the pane states the cap');

  win.webContents.send('history:changed', { pruned: 1 });
  await waitFor(win, "document.querySelector('#meeting-history-prune-notice')?.classList.contains('hidden') === false", 'the prune notice');
  const pruneText = await run(win, "document.querySelector('#meeting-history-prune-text').textContent");
  assert.match(pruneText, /1 older saved meeting was removed/, 'the notice says what was removed');
  assert.match(pruneText, /200 saved meetings are kept/, 'the notice repeats the cap');

  await run(win, "document.querySelector('#meeting-history-prune-dismiss').click()");
  await waitFor(win, "document.querySelector('#meeting-history-prune-notice')?.classList.contains('hidden') === true", 'the notice dismissed');
  const dismissedLabel = await run(win, "document.querySelector('#meeting-history-prune-dismiss').textContent");
  assert.equal(dismissedLabel, 'Dismiss');

  // Right-click reaches the same actions as the buttons: a history row opens,
  // and a text field asks for the platform editing menu.
  nextMenuAction = 'open';
  await run(win, `(() => {
    const row = document.querySelector('#meeting-history-list .history-entry');
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  })()`);
  await waitFor(win, "document.querySelector('#meeting-history-detail')?.classList.contains('hidden') === false", 'the row context menu opened the meeting');
  assert.deepEqual(calls.menu.slice(-1), ['history-row'], 'the row asked for the row menu');
  await run(win, "document.querySelector('#meeting-history-back').click()");
  await waitFor(win, "document.querySelector('#meeting-history-detail')?.classList.contains('hidden') === true", 'back to the list');

  nextMenuAction = null;
  await run(win, `(() => {
    const box = document.querySelector('#meeting-history-search');
    box.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  })()`);
  await waitForHost(() => calls.menu[calls.menu.length - 1] === 'editable', 'the field context menu to reach the main process');
  assert.deepEqual(calls.menu.slice(-1), ['editable'], 'a text field asks for the editing roles');

  // The answer is selectable, and right-clicking it offers a copy that actually
  // reaches the clipboard bridge.
  nextMenuAction = 'copy-answer';
  const answerState = await run(win, `(() => {
    const messages = document.querySelector('#messages');
    const bubble = document.createElement('div');
    bubble.className = 'user-bubble';
    bubble.textContent = 'What changed in the deck?';
    const answer = document.createElement('div');
    answer.className = 'ai-text';
    answer.dataset.raw = 'Three slides were reordered.';
    answer.textContent = 'Three slides were reordered.';
    messages.append(bubble, answer);
    const selectable = getComputedStyle(answer).userSelect || getComputedStyle(answer).webkitUserSelect;
    answer.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    return selectable;
  })()`);
  assert.equal(answerState, 'text', 'the answer can be selected like any other content');
  // The menu and the copy both cross IPC; "true" is not a condition, it is a
  // race. Wait until the call the assertion is about has actually arrived.
  await waitForHost(
    () => calls.menu[calls.menu.length - 1] === 'answer'
      && calls.clipboard[calls.clipboard.length - 1] === 'Three slides were reordered.',
    'the answer context menu and its clipboard copy',
  );
  assert.deepEqual(calls.menu.slice(-1), ['answer'], 'the answer asked for the answer menu');
  assert.deepEqual(calls.clipboard.slice(-1), ['Three slides were reordered.'], 'the answer reached the clipboard bridge');
  nextMenuAction = null;

  // A backup says what it wrote, and a restore says what came back.
  await waitFor(win, "document.querySelector('#meeting-history-backup-all') !== null", 'the backup control');
  await run(win, "document.querySelector('#meeting-history-backup-all').click()");
  await waitFor(win, "/Backed up 2 saved meetings/.test(document.querySelector('#meeting-history-backup-status').textContent)", 'the backup status');
  assert.equal(calls.backup.length, 1, 'the pane asked the main process for a backup');
  const backupText = await run(win, "document.querySelector('#meeting-history-backup-status').textContent");
  assert.match(backupText, /\/tmp\/vlx-backup/, 'the status names the folder the records went to');

  await waitFor(win, "document.querySelector('#meeting-history-restore-all') !== null", 'the restore control');
  await run(win, "document.querySelector('#meeting-history-restore-all').click()");
  await waitFor(win, "/Restored 1 saved meeting\\./.test(document.querySelector('#meeting-history-backup-status').textContent)", 'the restore status');
  assert.equal(calls.restore.length, 1, 'the pane asked the main process to restore');

  // A restore that cannot fit is reported as a refusal, not as a success.
  nextRestoreResult = { canceled: false, imported: 0, skipped: 0, pruned: 0, blocked: 4, capacity: 0, reason: 'no_room' };
  await run(win, "document.querySelector('#meeting-history-restore-all').click()");
  await waitFor(win, "/Not enough room: 4 saved meetings would not fit/.test(document.querySelector('#meeting-history-backup-status').textContent)", 'the no-room status');
  nextRestoreResult = { canceled: false, imported: 1, skipped: 0, pruned: 0 };

  // Search reaches the cleaned wording, not just the raw preview.
  await run(win, `(() => {
    const box = document.querySelector('#meeting-history-search');
    box.value = 'pineapple';
    box.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry').length === 2", 'raw search still matches');
  await run(win, `(() => {
    const box = document.querySelector('#meeting-history-search');
    box.value = 'mango';
    box.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  // The search is debounced, so wait for the list to narrow instead of sleeping:
  // a fixed wait measures whatever the timer has done by then, which is how this
  // assertion failed once under load while passing on the next run.
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry').length === 1", 'the cleaned-copy search to narrow the list');
  const mangoRows = await run(win, "document.querySelectorAll('#meeting-history-list .history-entry').length");
  assert.equal(mangoRows, 1, 'a phrase only the cleaned copy and the notes contain still finds the meeting');
  const mangoId = await run(win, "document.querySelector('#meeting-history-list .history-entry').dataset.meetingId");
  assert.equal(mangoId, 'meeting-a');

  await run(win, `(() => {
    const box = document.querySelector('#meeting-history-search');
    box.value = '';
    box.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry').length === 2", 'the cleared search to show both meetings');

  // Keyboard: arrow keys move between meetings.
  await run(win, "document.querySelector('#meeting-history-list .history-entry-open').focus()");
  await run(win, `
    document.querySelector('#meeting-history-list').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  `);
  const secondFocused = await run(win, "document.activeElement.dataset.meetingId || document.activeElement.closest('.history-entry')?.dataset.meetingId");
  assert.equal(secondFocused, 'meeting-b', 'ArrowDown moves focus to the next meeting');

  // Open the first meeting and check the view modes.
  await run(win, "document.querySelector('#meeting-history-list .history-entry[data-meeting-id=\"meeting-a\"] .history-entry-open').click()");
  await waitFor(win, "!document.querySelector('#meeting-history-detail').classList.contains('hidden')", 'detail view');

  const toggleState = await run(win, `({
    label: document.querySelector('#meeting-view-toggle').textContent,
    pressed: document.querySelector('#meeting-view-toggle').getAttribute('aria-pressed'),
    meta: document.querySelector('#meeting-history-detail-meta').textContent,
    speaker: document.querySelector('#meeting-history-turns .history-speaker').textContent,
    firstText: document.querySelector('#meeting-history-turns .history-text').textContent,
  })`);
  assert.equal(toggleState.label, 'Cleaned');
  assert.equal(toggleState.pressed, 'true');
  assert.match(toggleState.meta, /3 of 3 turns cleaned/);
  assert.equal(toggleState.speaker, 'Them');
  assert.match(toggleState.firstText, /pineapple roadmap is going ahead\./, 'the cleaned copy is shown by default');
  const processedNotesSource = await run(win, "document.querySelector('.notes-source').textContent");
  assert.match(processedNotesSource, /processed transcript after deterministic cleanup/);
  assert.match(processedNotesSource, /Regenerate them to use the cleaned copy/);
  assert.doesNotMatch(processedNotesSource, /as it was heard/);

  await run(win, "document.querySelector('#meeting-view-toggle').click()");
  await waitFor(win, "document.querySelector('#meeting-view-toggle').textContent === 'Raw'", 'the raw view to render');
  const rawView = await run(win, `({
    label: document.querySelector('#meeting-view-toggle').textContent,
    firstText: document.querySelector('#meeting-history-turns .history-text').textContent,
  })`);
  assert.equal(rawView.label, 'Raw');
  assert.doesNotMatch(rawView.firstText, /\.$/, 'raw wording has no added punctuation');
  await run(win, "document.querySelector('#meeting-history-export').click()");
  await waitForHost(() => calls.export.some((entry) => entry.id === 'meeting-a' && entry.source === 'raw'), 'the selected Raw view to reach export');
  assert.equal(calls.export.at(-1).source, 'raw');

  await run(win, "document.querySelector('#meeting-view-toggle').click()");
  await waitFor(win, "document.querySelector('#meeting-view-toggle').textContent === 'Processed'", 'the processed view to render');
  const processedView = await run(win, `({
    label: document.querySelector('#meeting-view-toggle').textContent,
    firstText: document.querySelector('#meeting-history-turns .history-text').textContent,
  })`);
  assert.equal(processedView.label, 'Processed');
  assert.match(processedView.firstText, /roadmap/, 'the processed view shows the saved deterministic wording');

  // Ask this meeting: the question reaches the main process for the open
  // meeting, the answer streams in, and a bracketed timestamp is a button that
  // targets the matching turn rather than markup the model styled.
  await run(win, `(() => {
    const input = document.querySelector('#meeting-qa-input');
    input.value = 'What is the plan?';
    document.querySelector('#meeting-qa-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  })()`);
  await waitForHost(() => calls.ask.length === 1, 'the meeting question to reach the main process');
  assert.equal(calls.ask[0].id, 'meeting-a');
  assert.equal(calls.ask[0].question, 'What is the plan?');
  await waitFor(win, "document.querySelector('#meeting-qa-output .citation-chip') !== null", 'the answer with its citation');
  const qaState = await run(win, `(() => {
    const out = document.querySelector('#meeting-qa-output');
    const chip = out.querySelector('.citation-chip');
    chip.click();
    const target = document.querySelector('#meeting-history-turns .history-turn.citation-target');
    return {
      hidden: out.classList.contains('hidden'),
      text: out.textContent,
      chip: chip.textContent,
      chips: out.querySelectorAll('.citation-chip').length,
      markupNodes: out.querySelectorAll('img, script, a').length,
      targetIndex: target ? [...document.querySelectorAll('#meeting-history-turns .history-turn')].indexOf(target) : -1,
      coverage: document.querySelector('#meeting-qa-coverage').textContent,
      coverageHidden: document.querySelector('#meeting-qa-coverage').classList.contains('hidden'),
      inputDisabled: document.querySelector('#meeting-qa-input').disabled,
      inputValue: document.querySelector('#meeting-qa-input').value,
    };
  })()`);
  assert.equal(qaState.hidden, false);
  assert.match(qaState.text, /The plan is on track <img src=x onerror=alert\(1\)>/);
  assert.match(qaState.text, /<img src=x onerror=alert\(1\)>/, 'HTML-shaped model output stays visible as literal text');
  assert.match(qaState.chip, /^\d{2}:\d{2}:\d{2}$/);
  assert.equal(qaState.chips, 1);
  assert.equal(qaState.markupNodes, 0, 'the answer is built from text nodes and buttons only');
  assert.equal(qaState.targetIndex, 1, 'the second-turn citation targets the second turn, not the first');
  assert.match(qaState.coverage, /Sent 1 of 3 turns, selected locally/);
  assert.equal(qaState.coverageHidden, false);
  assert.equal(qaState.inputDisabled, false);
  assert.equal(qaState.inputValue, 'What is the plan?', 'the question stays so it can be edited or resent');

  await run(win, `(() => {
    const toggle = document.querySelector('#meeting-view-toggle');
    let guard = 0;
    while (toggle.textContent !== 'Changes' && guard < 6) { toggle.click(); guard += 1; }
  })()`);
  await waitFor(win, "document.querySelector('#meeting-view-toggle').textContent === 'Changes'", 'Changes view for the citation check');

  const changesView = await run(win, `({
    label: document.querySelector('#meeting-view-toggle').textContent,
    rows: document.querySelectorAll('#meeting-history-turns .history-turn').length,
    before: document.querySelector('#meeting-history-turns .history-text-before')?.textContent,
    after: document.querySelector('#meeting-history-turns .history-text-after')?.textContent,
    summary: [...document.querySelectorAll('#meeting-history-turns .history-empty')].map((node) => node.textContent).join(' '),
  })`);
  assert.equal(changesView.label, 'Changes');
  assert.equal(changesView.rows, 1, 'only turns whose words changed are listed');
  assert.match(changesView.before, /road map/);
  assert.match(changesView.after, /roadmap/);
  assert.match(changesView.summary, /punctuation or capitalisation on 2 turns/);

  // In Changes view the rows are a subset of the transcript; a citation must
  // still land on the right turn, so the pane returns to a full view first.
  await run(win, "document.querySelector('#meeting-qa-output .citation-chip').click()");
  await waitFor(win, "document.querySelector('#meeting-view-toggle').textContent !== 'Changes'", 'the pane to leave Changes view for a citation');
  const citationFromChanges = await run(win, `(() => {
    const rows = [...document.querySelectorAll('#meeting-history-turns .history-turn')];
    const target = document.querySelector('#meeting-history-turns .history-turn.citation-target');
    return { rows: rows.length, targetIndex: target ? rows.indexOf(target) : -1 };
  })()`);
  assert.equal(citationFromChanges.rows, 3, 'the full transcript is visible again');
  assert.equal(citationFromChanges.targetIndex, 1, 'the citation from Changes view reaches the second turn');
  await run(win, `(() => {
    const toggle = document.querySelector('#meeting-view-toggle');
    let guard = 0;
    while (toggle.textContent !== 'Changes' && guard < 6) { toggle.click(); guard += 1; }
  })()`);
  await waitFor(win, "document.querySelector('#meeting-view-toggle').textContent === 'Changes'", 'Changes view restored for later checks');

  // Leaving the pane mid-question cancels the provider request in the main
  // process instead of letting it run unseen and block other history jobs.
  deferredAsk = { id: 'meeting-a' };
  await run(win, `(() => {
    document.querySelector('#meeting-qa-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  })()`);
  await waitForHost(() => calls.ask.length === 2, 'a second, held question');
  await run(win, "document.querySelector('#meeting-history-back').click()");
  await waitForHost(() => calls.abortAsk === 1, 'the ask to be aborted when the pane closes');
  await waitFor(win, "document.querySelector('#meeting-history-detail').classList.contains('hidden')", 'the pane to close while the ask was pending');
  deferredAsk = null;
  await run(win, "document.querySelector('#meeting-history-list .history-entry[data-meeting-id=\"meeting-a\"] .history-entry-open').click()");
  await waitFor(win, "!document.querySelector('#meeting-history-detail').classList.contains('hidden')", 'the meeting reopened after the aborted ask');
  await run(win, `(() => {
    const toggle = document.querySelector('#meeting-view-toggle');
    let guard = 0;
    while (toggle.textContent !== 'Changes' && guard < 6) { toggle.click(); guard += 1; }
  })()`);
  await waitFor(win, "document.querySelector('#meeting-view-toggle').textContent === 'Changes'", 'Changes view restored after the reopened meeting');

  // A bracket in the answer is only a citation when it points at a real turn
  // with the clock shown. Even if an older main process failed to remove an
  // invented reference, the renderer must keep it as literal text and tell the
  // reader it was ignored rather than jumping to an unrelated turn.
  const citedClock = localClock(records[0].turns[1].ts);
  const inventedClock = localClock(records[0].turns[1].ts + 3600000);
  nextAskScenario = {
    result: {
      ok: true,
      id: 'meeting-a',
      text: `Plan is on track [${citedClock} #2] and [${inventedClock} #2] and [${citedClock} #9].`,
      coverage: 'excerpts',
      truncated: true,
      sourceCount: 1,
      totalTurns: 3,
    },
  };
  await run(win, `(() => {
    document.querySelector('#meeting-qa-input').value = 'What is the plan?';
    document.querySelector('#meeting-qa-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  })()`);
  await waitForHost(() => calls.ask.length === 3, 'the fabricated-citation question to reach the main process');
  await waitFor(win, "!document.querySelector('#meeting-qa-input').disabled && document.querySelector('#meeting-qa-output').textContent.includes('Plan is on track')", 'the ungrounded answer to render');
  const fabricated = await run(win, `(() => {
    const out = document.querySelector('#meeting-qa-output');
    return {
      text: out.textContent,
      chips: [...out.querySelectorAll('.citation-chip')].map((chip) => chip.textContent),
      coverage: document.querySelector('#meeting-qa-coverage').textContent,
    };
  })()`);
  assert.deepEqual(fabricated.chips, [citedClock], 'only the citation with a real turn and clock becomes a button');
  assert.match(fabricated.text, new RegExp(`\\[${inventedClock} #2\\]`), 'the invented clock stays literal text');
  assert.match(fabricated.text, new RegExp(`\\[${citedClock} #9\\]`), 'the missing turn stays literal text');
  assert.match(fabricated.coverage, /Ignored 2 citations that did not match this meeting's transcript\./);

  // A meeting with no readable transcript is an error with its own message,
  // not an empty answer box and not a provider request.
  nextAskScenario = { result: { ok: false, code: 'no_transcript', message: 'This meeting has no transcript text to answer from.' } };
  await run(win, `(() => {
    document.querySelector('#meeting-qa-input').value = 'What happened?';
    document.querySelector('#meeting-qa-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  })()`);
  await waitForHost(() => calls.ask.length === 4, 'the empty-record question to reach the main process');
  await waitFor(win, "document.querySelector('#volyx-lens-status').textContent === 'This meeting has no transcript text to answer from.'", 'the empty-record notice');
  const emptyRecord = await run(win, `({
    outputHidden: document.querySelector('#meeting-qa-output').classList.contains('hidden'),
    coverageHidden: document.querySelector('#meeting-qa-coverage').classList.contains('hidden'),
    inputDisabled: document.querySelector('#meeting-qa-input').disabled,
    buttonDisabled: document.querySelector('#meeting-qa-ask').disabled,
  })`);
  assert.equal(emptyRecord.outputHidden, true, 'no answer box is left behind');
  assert.equal(emptyRecord.coverageHidden, true, 'no send disclosure is shown for a failed request');
  assert.equal(emptyRecord.inputDisabled, false, 'the question field is usable again');
  assert.equal(emptyRecord.buttonDisabled, false, 'the Ask button is usable again');

  // The settled answer owns the output. An empty grounded answer must clear a
  // draft that was already streamed instead of leaving the draft on screen.
  nextAskScenario = {
    token: 'A partial streamed draft',
    result: { ok: true, id: 'meeting-a', text: '', coverage: 'excerpts', truncated: true, sourceCount: 1, totalTurns: 3 },
  };
  await run(win, `(() => {
    document.querySelector('#meeting-qa-input').value = 'What is the plan?';
    document.querySelector('#meeting-qa-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  })()`);
  await waitForHost(() => calls.ask.length === 5, 'the empty settled answer to reach the renderer');
  await waitFor(win, "!document.querySelector('#meeting-qa-input').disabled && document.querySelector('#meeting-qa-output').textContent === ''", 'the streamed draft to be cleared by the settled empty answer');
  await waitFor(win, "document.querySelector('#volyx-lens-status').textContent === 'The provider returned an empty answer.'", 'the empty-answer notice');
  const emptyAnswer = await run(win, `({
    text: document.querySelector('#meeting-qa-output').textContent,
    coverage: document.querySelector('#meeting-qa-coverage').textContent,
    coverageHidden: document.querySelector('#meeting-qa-coverage').classList.contains('hidden'),
    inputDisabled: document.querySelector('#meeting-qa-input').disabled,
  })`);
  assert.equal(emptyAnswer.text, '', 'no streamed text survives an empty settled answer');
  assert.equal(emptyAnswer.coverageHidden, false, 'what was sent is still disclosed');
  assert.match(emptyAnswer.coverage, /Sent 1 of 3 turns/);
  assert.equal(emptyAnswer.inputDisabled, false);


  // Naming the other speaker updates the transcript and is persisted.
  await run(win, `
    const input = document.querySelector('#meeting-participant');
    input.value = '  Ada Lovelace  ';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  `);
  // The change handler awaits historyParticipant before it re-renders the
  // speaker label, so wait for both the IPC payload and the rendered name.
  await waitForHost(
    () => {
      const last = calls.participant[calls.participant.length - 1];
      return Boolean(last) && last.id === 'meeting-a' && last.participant === '  Ada Lovelace  ';
    },
    'the speaker name to reach the main process',
  );
  await waitFor(win, "document.querySelector('#meeting-history-turns .history-speaker').textContent === 'Ada Lovelace'", 'the renamed speaker to render');
  assert.deepEqual(calls.participant.at(-1), { id: 'meeting-a', participant: '  Ada Lovelace  ' });
  const namedSpeaker = await run(win, "document.querySelector('#meeting-history-turns .history-speaker').textContent");
  assert.equal(namedSpeaker, 'Ada Lovelace');

  // Discarding the cleaned copy keeps the raw transcript.
  await run(win, "document.querySelector('#meeting-view-toggle').click()");
  await waitFor(win, "document.querySelector('#meeting-view-toggle').textContent === 'Cleaned'", 'the cleaned view before discarding the copy');
  await run(win, "document.querySelector('#meeting-discard-cleaned').click()");
  await waitFor(win, "document.querySelector('#meeting-view-toggle').textContent === 'Raw'", 'the original wording view after discarding the copy');
  await waitForHost(() => calls.discard.includes('meeting-a'), 'the discard to reach the main process');
  assert.deepEqual(calls.discard, ['meeting-a']);
  const afterDiscard = await run(win, `({
    toggleHidden: document.querySelector('#meeting-view-toggle').classList.contains('hidden'),
    label: document.querySelector('#meeting-view-toggle').textContent,
    firstText: document.querySelector('#meeting-history-turns .history-text').textContent,
  })`);
  assert.equal(afterDiscard.toggleHidden, false, 'rawText still provides a processed/raw toggle without AI-cleaned texts');
  assert.equal(afterDiscard.label, 'Raw');
  assert.match(afterDiscard.firstText, /pineapple road map is going ahead$/, 'original recognizer wording remains available');
  await run(win, "document.querySelector('#meeting-view-toggle').click()");
  await waitFor(win, "document.querySelector('#meeting-view-toggle').textContent === 'Processed'", 'the processed view without AI-cleaned texts');
  assert.match(await run(win, "document.querySelector('#meeting-history-turns .history-text').textContent"), /pineapple roadmap is going ahead$/);

  // Back returns focus to the row it came from.
  await run(win, "document.querySelector('#meeting-history-back').click()");
  await waitFor(win, "document.querySelector('#meeting-history-detail').classList.contains('hidden')", 'back to the list');
  const focusedAfterBack = await run(win, "document.activeElement.closest('.history-entry')?.dataset.meetingId");
  assert.equal(focusedAfterBack, 'meeting-a');

  // A record with rawText but no AI-cleaned texts still exposes both the
  // deterministically processed wording and the original recognizer wording.
  await run(win, "document.querySelector('#meeting-history-list .history-entry[data-meeting-id=\"meeting-b\"] .history-entry-open').click()");
  await waitFor(win, "!document.querySelector('#meeting-history-detail').classList.contains('hidden')", 'the rawText-only meeting detail');
  const processedOnly = await run(win, `({
    label: document.querySelector('#meeting-view-toggle').textContent,
    firstText: document.querySelector('#meeting-history-turns .history-text').textContent,
    speaker: document.querySelector('#meeting-history-turns .history-speaker').textContent,
    participantHint: document.querySelector('#meeting-participant-hint')?.textContent || '',
    diarizationHidden: document.querySelector('#meeting-diarization').classList.contains('hidden'),
    diarizationText: document.querySelector('#meeting-diarization').textContent,
    diarizationTitle: document.querySelector('#meeting-diarization .history-diarization-run h3')?.textContent || '',
    diarizationTitles: [...document.querySelectorAll('#meeting-diarization .history-diarization-run h3')].map((node) => node.textContent),
    diarizationItems: [...document.querySelectorAll('#meeting-diarization .history-diarization-list li')].map((item) => item.textContent),
    diarizationSlots: [...document.querySelectorAll('#meeting-diarization .history-diarization-list li')].map((item) => item.className),
    diarizationList: (() => {
      const list = document.querySelector('#meeting-diarization .history-diarization-list');
      if (!list) return null;
      const style = getComputedStyle(list);
      return { listStyle: style.listStyleType, overflowY: style.overflowY, maxHeight: style.maxHeight };
    })(),
  })`);
  assert.equal(processedOnly.label, 'Processed');
  assert.match(processedOnly.firstText, /Volyx Lens$/);
  assert.equal(processedOnly.speaker, 'Ada Lovelace', 'diarization never relabels the capture channel');
  assert.match(processedOnly.participantHint, /may include more than one person/);
  assert.equal(processedOnly.diarizationHidden, false);
  assert.match(processedOnly.diarizationText, /arrival order within this recording/);
  assert.match(processedOnly.diarizationText, /label all system audio as “Ada Lovelace”/);
  const expectedStart = new Date(1700005060000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const expectedEnd = new Date(1700005065000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  assert.ok(
    processedOnly.diarizationTitle.startsWith('Recording 1 · System audio · ')
      && processedOnly.diarizationTitle.includes(expectedStart)
      && processedOnly.diarizationTitle.includes(expectedEnd),
    'the run header is anchored to the meeting clock plus the recording offset',
  );
  // A run without an offset stays anchored to the meeting start, as before.
  const meetingStart = new Date(1700005000000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  assert.ok(
    processedOnly.diarizationTitles.length === 2
      && processedOnly.diarizationTitles[1].startsWith('Recording 2 · System audio · ')
      && processedOnly.diarizationTitles[1].includes(meetingStart),
    'a legacy run without an offset still starts at the meeting start',
  );
  assert.deepEqual(processedOnly.diarizationItems.map((item) => item.replace(/ · .*$/, '')), [
    'System Speaker 1',
    'System Speaker 2',
  ], 'segments are chronological and labelled by model slot');
  for (const item of processedOnly.diarizationItems) {
    assert.match(item, /^System Speaker \d · \d{1,2}:\d{2}:\d{2}/, 'segment rows use the meeting wall clock');
  }
  assert.deepEqual(processedOnly.diarizationSlots, [
    'history-diarization-segment speaker-slot-1',
    'history-diarization-segment speaker-slot-2',
  ], 'speaker slots are visually distinguishable');
  assert.equal(processedOnly.diarizationList.listStyle, 'none', 'the ordered-list marker cannot be mistaken for a speaker number');
  assert.equal(processedOnly.diarizationList.overflowY, 'auto', 'a long timeline scrolls instead of stretching the pane');
  assert.notEqual(processedOnly.diarizationList.maxHeight, 'none', 'the timeline is height-capped');
  await run(win, "document.querySelector('#meeting-view-toggle').click()");
  await waitFor(win, "document.querySelector('#meeting-view-toggle').textContent === 'Raw'", 'the original wording for the rawText-only meeting');
  assert.match(await run(win, "document.querySelector('#meeting-history-turns .history-text').textContent"), /volyx lens$/);
  await run(win, "document.querySelector('#meeting-history-back').click()");
  await waitFor(win, "document.querySelector('#meeting-history-detail').classList.contains('hidden')", 'back from the rawText-only meeting');

  // Bulk delete through one confirmation.
  await run(win, "document.querySelector('#meeting-history-select').click()");
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry-select').length === 2", 'select checkboxes');
  await run(win, `(() => {
    const boxes = [...document.querySelectorAll('#meeting-history-list .history-entry-select')];
    for (const box of boxes) { box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })); }
  })()`);
  await waitFor(win, "document.querySelector('#meeting-history-delete-selected').textContent === 'Delete 2'", 'both selected meetings to be counted');
  const bulkLabel = await run(win, "document.querySelector('#meeting-history-delete-selected').textContent");
  assert.equal(bulkLabel, 'Delete 2');
  await run(win, "document.querySelector('#meeting-history-delete-selected').click()");
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry').length === 0", 'list emptied');
  assert.equal(calls.deleteMany.length, 1);
  assert.deepEqual(calls.deleteMany[0].sort(), ['meeting-a', 'meeting-b']);

  // Deleting is recoverable: the pane offers Undo and puts the meetings back.
  await waitFor(win, "document.querySelector('#meeting-history-undo-row')?.classList.contains('hidden') === false", 'the undo row after a bulk delete');
  const bulkUndoText = await run(win, "document.querySelector('#meeting-history-undo-text').textContent");
  assert.match(bulkUndoText, /Deleted 2 saved meetings\. Undo keeps them recoverable for 30 days\./);
  await run(win, "document.querySelector('#meeting-history-undo').click()");
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry').length === 2", 'both meetings came back');
  assert.equal(calls.undo.length, 1, 'undo asked the main process to restore the deleted ids');
  assert.deepEqual(calls.undo[0].slice().sort(), ['meeting-a', 'meeting-b']);
  await waitFor(win, "document.querySelector('#meeting-history-undo-row')?.classList.contains('hidden') === true", 'the undo row cleared after a full restore');

  // The single delete goes through the same affordance.
  await run(win, "document.querySelector('#meeting-history-list .history-entry .history-entry-delete').click()");
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry').length === 1", 'one row left after a single delete');
  await waitFor(win, "/Deleted 1 saved meeting/.test(document.querySelector('#meeting-history-undo-text').textContent)", 'the single undo row');
  await run(win, "document.querySelector('#meeting-history-undo').click()");
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry').length === 2", 'the single meeting came back');
  assert.equal(calls.undo.length, 2);

  // After a relaunch the undo row is gone but the copies are not: the pane
  // reports how many are still restorable and restores them in one action.
  await run(win, "document.querySelector('#meeting-history-list .history-entry .history-entry-delete').click()");
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry').length === 1", 'one row left before the relaunch case');
  await waitFor(win, "/Restore deleted \\(1\\)/.test(document.querySelector('#meeting-history-restore-trash').textContent)", 'the restore-deleted count');
  await run(win, "document.querySelector('#meeting-history-restore-trash').click()");
  await waitFor(win, "document.querySelectorAll('#meeting-history-list .history-entry').length === 2", 'the copy came back after the relaunch case');
  assert.equal(calls.restoreTrash, 1, 'the pane asked to restore everything still in the trash');
  await waitFor(win, "document.querySelector('#meeting-history-restore-trash')?.classList.contains('hidden') === true", 'the restore-deleted control hides once the trash is empty');

  // Notes come from a model reading a transcript, so a hostile string must render
  // as text in the real pane rather than as an element.
  records[0].notes = {
    summary: '<img src=x onerror=alert(1)>',
    keyPoints: ['<script>alert(2)</script>'],
    decisions: [],
    actionItems: [],
    followUp: [],
    source: 'raw',
  };
  await run(win, "document.querySelector('#meeting-history-toggle').click()");
  await run(win, "document.querySelector('#meeting-history-list .history-entry-open').click()");
  await waitFor(win, "document.querySelector('#meeting-notes-output')?.textContent.includes('Meeting Summary')", 'the notes pane');
  const notesPwn = await run(win, `(() => {
    const out = document.querySelector('#meeting-notes-output');
    return { imgs: out.querySelectorAll('img').length, scripts: out.querySelectorAll('script').length, text: out.textContent };
  })()`);
  assert.equal(notesPwn.imgs, 0, 'a markup-shaped note is rendered as text, not as an image');
  assert.equal(notesPwn.scripts, 0, 'a script-shaped note is rendered as text');
  assert.match(notesPwn.text, /<img src=x onerror=alert\(1\)>/, 'the payload is visible as the text it is');

  // A recap that comes back after the pane moved to another meeting must not
  // write into the meeting that is open now, and must leave its controls usable.
  deferredRecap = { id: 'meeting-a' };
  await run(win, "document.querySelector('#meeting-notes-generate').click()");
  await waitForHost(() => !!deferredRecap.resolve, 'the held recap request');
  await run(win, "document.querySelector('#meeting-history-back').click()");
  await waitFor(win, "document.querySelector('#meeting-history-detail').classList.contains('hidden')", 'the meeting list after Back');
  await run(win, "document.querySelector('.history-entry[data-meeting-id=\"meeting-b\"] .history-entry-open').click()");
  await waitFor(win, "!document.querySelector('#meeting-history-detail').classList.contains('hidden') && document.querySelector('#meeting-notes-output').classList.contains('hidden')", 'meeting B opened with no notes');
  const staleResult = { ok: true, text: 'Stale recap for A', notes: { summary: 'Stale recap for A', keyPoints: [], decisions: [], actionItems: [], followUp: [], source: 'raw' } };
  deferredRecap.resolve(staleResult);
  deferredRecap = null;
  await waitFor(win, "document.querySelector('#meeting-notes-generate').disabled === false", 'Generate enabled after the stale recap settles');
  const afterStale = await run(win, `(() => {
    const out = document.querySelector('#meeting-notes-output');
    return {
      hidden: out.classList.contains('hidden'),
      text: out.textContent,
      generateDisabled: document.querySelector('#meeting-notes-generate').disabled,
      memoryDisabled: document.querySelector('#meeting-memory-save').disabled,
    };
  })()`);
  assert.equal(afterStale.hidden, true, 'a stale recap does not reveal the notes box');
  assert.doesNotMatch(afterStale.text, /Stale recap/);
  assert.equal(afterStale.generateDisabled, false, 'Generate is usable again once the stale request ends');
  assert.equal(afterStale.memoryDisabled, true, 'Save to memory stays off for a meeting without notes');

  // Editing one memory must not erase unfinished edits in another when an
  // enable/save/delete action rerenders the list.
  await run(win, "document.querySelector('#more-btn').click()");
  await waitFor(win, "!document.querySelector('#settings-scrim').classList.contains('hidden') && document.querySelectorAll('#meeting-memory-list .memory-content-editor').length === 2", 'two inspectable memories');
  await run(win, `(() => {
    const editors = document.querySelectorAll('#meeting-memory-list .memory-content-editor');
    editors[0].value = 'Unfinished draft A';
    editors[0].dispatchEvent(new Event('input', { bubbles: true }));
    const enabled = document.querySelectorAll('#meeting-memory-list .context-enable input')[1];
    enabled.checked = false;
    enabled.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitForHost(() => calls.memoryEnable.some((call) => call.id === 'memory-b' && call.enabled === false), 'the second memory toggle');
  await waitFor(win, "document.querySelector('#meeting-memory-status').textContent === 'This memory is disabled and will not be included in answers.'", 'the second memory disabled');
  let memoryValues = await run(win, "[...document.querySelectorAll('#meeting-memory-list .memory-content-editor')].map((editor) => editor.value)");
  assert.deepEqual(memoryValues, ['Unfinished draft A', 'Saved memory B.'], 'an enable rerender preserves another entry’s unfinished draft');

  await run(win, `(() => {
    const editor = document.querySelectorAll('#meeting-memory-list .memory-content-editor')[1];
    editor.value = 'Unfinished draft B';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  nextMemoryFailure = 'enable';
  await run(win, `(() => {
    const enabled = document.querySelector('#meeting-memory-list .context-enable input');
    enabled.checked = false;
    enabled.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitForHost(() => calls.memoryEnable.some((call) => call.id === 'memory-a' && call.enabled === false), 'the failed first memory toggle');
  await waitFor(win, "document.querySelector('#meeting-memory-status').textContent === 'This saved memory is no longer available.'", 'the failed enable notice');
  let memoryListCount = calls.memoryList;
  win.webContents.send('history:changed', {});
  await waitForHost(() => calls.memoryList > memoryListCount, 'a rerender after the failed enable');
  memoryValues = await run(win, "[...document.querySelectorAll('#meeting-memory-list .memory-content-editor')].map((editor) => editor.value)");
  assert.deepEqual(memoryValues, ['Unfinished draft A', 'Unfinished draft B'], 'failed settings changes and rerenders preserve drafts');

  await run(win, "document.querySelector('#meeting-memory-list .context-document .context-actions button').click()");
  await waitForHost(() => calls.memoryUpdate.some((call) => call.id === 'memory-a' && call.content === 'Unfinished draft A'), 'the first memory save');
  await waitFor(win, "document.querySelector('#meeting-memory-status').textContent === 'Saved memory updated.'", 'the first memory saved');
  memoryValues = await run(win, "[...document.querySelectorAll('#meeting-memory-list .memory-content-editor')].map((editor) => editor.value)");
  assert.deepEqual(memoryValues, ['Unfinished draft A', 'Unfinished draft B'], 'a successful save clears only its own draft and preserves the other');
  memories = memories.map((entry) => entry.id === 'memory-a'
    ? { ...entry, memory: { ...entry.memory, content: 'Persisted memory A.' } }
    : entry);
  memoryListCount = calls.memoryList;
  win.webContents.send('history:changed', {});
  await waitForHost(() => calls.memoryList > memoryListCount, 'a rerender after the successful save');
  memoryValues = await run(win, "[...document.querySelectorAll('#meeting-memory-list .memory-content-editor')].map((editor) => editor.value)");
  assert.deepEqual(memoryValues, ['Persisted memory A.', 'Unfinished draft B'], 'the saved draft stays cleared across later rerenders');

  nextMemoryFailure = 'update';
  await run(win, "document.querySelectorAll('#meeting-memory-list .context-document')[1].querySelector('.context-actions button').click()");
  await waitForHost(() => calls.memoryUpdate.some((call) => call.id === 'memory-b' && call.content === 'Unfinished draft B'), 'the failed second memory save');
  await waitFor(win, "document.querySelector('#meeting-memory-status').textContent === 'This saved memory is no longer available.'", 'the failed save notice');
  memoryListCount = calls.memoryList;
  win.webContents.send('history:changed', {});
  await waitForHost(() => calls.memoryList > memoryListCount, 'a rerender after the failed save');
  memoryValues = await run(win, "[...document.querySelectorAll('#meeting-memory-list .memory-content-editor')].map((editor) => editor.value)");
  assert.deepEqual(memoryValues, ['Persisted memory A.', 'Unfinished draft B'], 'a failed save preserves the edited draft');

  nextMemoryFailure = 'remove';
  await run(win, "document.querySelectorAll('#meeting-memory-list .context-document')[1].querySelector('.context-actions button:last-child').click()");
  await waitForHost(() => calls.memoryRemove.includes('memory-b'), 'the failed second memory delete');
  await waitFor(win, "document.querySelector('#meeting-memory-status').textContent === 'This saved memory is no longer available.'", 'the failed delete notice');
  memoryListCount = calls.memoryList;
  win.webContents.send('history:changed', {});
  await waitForHost(() => calls.memoryList > memoryListCount, 'a rerender after the failed delete');
  memoryValues = await run(win, "[...document.querySelectorAll('#meeting-memory-list .memory-content-editor')].map((editor) => editor.value)");
  assert.deepEqual(memoryValues, ['Persisted memory A.', 'Unfinished draft B'], 'a failed delete preserves the edited draft');

  await run(win, "document.querySelector('#meeting-memory-list .context-document .context-actions button:last-child').click()");
  await waitForHost(() => calls.memoryRemove.includes('memory-a'), 'the successful first memory delete');
  await waitFor(win, "document.querySelectorAll('#meeting-memory-list .memory-content-editor').length === 1", 'one memory remains');
  assert.equal(await run(win, "document.querySelector('#meeting-memory-list .memory-content-editor').value"), 'Unfinished draft B', 'deleting one memory preserves another draft');

  await run(win, "document.querySelector('#meeting-memory-list .context-actions button:last-child').click()");
  await waitForHost(() => calls.memoryRemove.filter((id) => id === 'memory-b').length === 2, 'the successful second memory delete');
  await waitFor(win, "document.querySelectorAll('#meeting-memory-list .memory-content-editor').length === 0", 'both memories deleted');
  memories = [memoryEntry('memory-b', 'Saved memory B.', 1_700_000_090_000)];
  memoryListCount = calls.memoryList;
  win.webContents.send('history:changed', {});
  await waitForHost(() => calls.memoryList > memoryListCount, 'the deleted memory reloaded from storage');
  assert.equal(await run(win, "document.querySelector('#meeting-memory-list .memory-content-editor').value"), 'Saved memory B.', 'a successful delete clears that entry’s draft');
  await run(win, "document.querySelector('#s-close').click()");
  await waitFor(win, "document.querySelector('#settings-scrim').classList.contains('hidden')", 'settings closed');

  console.log('History UI behavior passed: inactive window state, context menus, accessibility preferences, suppressed echo Show/Restore, search, keyboard, cleaned/raw/changes views, speaker name, discard, bulk delete, undo, restore deleted, record cap notice, backup/restore status, and inspectable memory draft preservation.');
  await guards.finish(0);
}).catch(async (error) => {
  await guards.finish(1, error);
});
