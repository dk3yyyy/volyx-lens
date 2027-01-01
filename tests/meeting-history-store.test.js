'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMeetingStore, snapshotTurns, fingerprint, isSafeId, MAX_RECORDS, MAX_RECORD_TURNS } = require('../src/meeting-store');
const { getDefaultSettings } = require('../src/provider-config');

const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const storeSrc = fs.readFileSync(path.join(root, 'src', 'store.js'), 'utf8');

function temporaryDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'volyx-lens-meetings-'));
}

function sampleTurns(count = 3) {
  const turns = [];
  for (let i = 0; i < count; i += 1) {
    turns.push({ id: i + 1, channel: i % 2 ? 'them' : 'you', text: `Turn ${i + 1}`, ts: 1000 + i });
  }
  return turns;
}

test('history is opt-in: disabled finalize never writes a file', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: path.join(directory, 'meetings') });
  const result = store.finalize({ turns: sampleTurns(), enabled: false });
  assert.deepEqual(result, { saved: false, reason: 'disabled' });
  assert.equal(fs.existsSync(path.join(directory, 'meetings')), false);
  assert.deepEqual(store.list(), []);
});

test('empty transcripts are skipped', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  assert.deepEqual(store.finalize({ turns: [], enabled: true }), { saved: false, reason: 'empty' });
  assert.deepEqual(store.finalize({ turns: [{ text: '   ' }], enabled: true }), { saved: false, reason: 'empty' });
  assert.deepEqual(store.list(), []);
});

test('finalize writes an atomic 0600 record and list/get round-trip it', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  const result = store.finalize({ turns: sampleTurns(), enabled: true, reason: 'capture-stop', startedAt: 500, endedAt: 2000 });
  assert.equal(result.saved, true);
  assert.equal(result.turnCount, 3);
  assert.match(result.id, /^[0-9a-f-]{36}$/);

  const file = path.join(directory, `${result.id}.json`);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
  const recordMode = fs.statSync(file).mode & 0o777;
  // Windows has no POSIX mode bits; chmod 0600 only clears the read-only flag.
  if (process.platform === 'win32') assert.equal(recordMode & 0o200, 0o200);
  else assert.equal(recordMode, 0o600);

  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(persisted.version, 1);
  assert.equal(persisted.reason, 'capture-stop');
  assert.equal(persisted.startedAt, 500);
  assert.equal(persisted.endedAt, 2000);
  assert.equal(persisted.turnCount, 3);
  assert.equal(persisted.turns.length, 3);
  assert.equal(persisted.turns[0].text, 'Turn 1');

  assert.deepEqual(store.list(), [{
    id: result.id,
    participant: null,
    reason: 'capture-stop',
    meeting: false,
    startedAt: 500,
    endedAt: 2000,
    turnCount: 3,
    preview: 'Turn 1',
    hasNotes: false,
    hasCleaned: false,
    previewCleaned: '',
    notesSummary: '',
    notesSource: null,
  }]);
  assert.equal(store.get(result.id).turns.length, 3);
  assert.equal(store.get(result.id).turns[2].text, 'Turn 3');
});

test('finalize is idempotent: identical transcript is not written twice', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  const turns = sampleTurns();
  const first = store.finalize({ turns, enabled: true });
  assert.equal(first.saved, true);
  const second = store.finalize({ turns, enabled: true });
  assert.deepEqual(second, { saved: false, reason: 'no_new_content' });
  assert.equal(store.list().length, 1);
  assert.equal(fs.readdirSync(directory).filter((name) => name.endsWith('.json')).length, 1);

  const grown = store.finalize({ turns: [...turns, { id: 4, channel: 'you', text: 'Turn 4', ts: 4000 }], enabled: true });
  assert.equal(grown.saved, true);
  assert.equal(store.list().length, 2);
});

test('finalize saves grown text on the last turn after a capture restart', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  const base = [{ id: 3, channel: 'you', text: 'First', ts: 1000 }];
  const first = store.finalize({ turns: base, enabled: true });
  assert.equal(first.saved, true);
  // Restart keeps the same last turn id/ts and count but the text grows.
  const grown = [{ id: 3, channel: 'you', text: 'First, then more', ts: 1000 }];
  const second = store.finalize({ turns: grown, enabled: true });
  assert.equal(second.saved, true, 'grown text must not be dropped as no_new_content');
  assert.equal(store.list().length, 2);
  const saved = store.get(second.id);
  assert.equal(saved.turns[0].text, 'First, then more');
});

test('remove and clear delete records', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  const first = store.finalize({ turns: sampleTurns(2), enabled: true });
  store.finalize({ turns: sampleTurns(4), enabled: true });
  // Delete is a move to the undo folder, so the meeting stays restorable.
  assert.deepEqual(store.remove(first.id), { removed: true, trashed: true });
  assert.deepEqual(store.remove(first.id), { removed: false, reason: 'not_found' });
  assert.equal(store.get(first.id), null);
  assert.equal(store.list().length, 1);
  // Clear all is the permanent path and takes the undo copies with it.
  assert.deepEqual(store.clear(), { cleared: 1, trashCleared: 1 });
  assert.deepEqual(store.list(), []);
});

test('a JSON array is not a meeting record', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  fs.writeFileSync(path.join(directory, 'array.json'), JSON.stringify([{ text: 'not a record' }]));
  fs.writeFileSync(path.join(directory, 'no-turns.json'), JSON.stringify({ version: 1, reason: 'capture-stop' }));
  fs.writeFileSync(path.join(directory, 'real.json'), JSON.stringify({
    id: 'real', version: 1, turns: [{ id: 1, channel: 'you', text: 'a real meeting', ts: 1 }], endedAt: 1000,
  }));
  assert.deepEqual(store.list().map((record) => record.id), ['real'], 'only records with turns are listed');
  assert.equal(store.get('array'), null, 'an array is not readable as a record');
  assert.equal(store.get('no-turns'), null, 'a record with no turns array is not readable');
  assert.ok(store.get('real'), 'a real record still reads');
});

test('unsafe ids are rejected and cannot traverse outside the directory', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  for (const id of ['..', '.', '../../etc/passwd', 'a/b', 'a\\b', '', ' ', 'a'.repeat(200)]) {
    assert.equal(isSafeId(id), false);
    assert.throws(() => store.get(id), /Invalid meeting id/);
    assert.throws(() => store.remove(id), /Invalid meeting id/);
  }
  assert.equal(isSafeId('1f4c0f2d-4b7a-4f8a-9b0e-3c2f1d0a5e6b'), true);
  assert.equal(fs.readdirSync(directory).length, 0);
});

test('corrupt and non-record files are skipped by list and get', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  fs.writeFileSync(path.join(directory, 'junk.json'), 'not json at all');
  fs.writeFileSync(path.join(directory, 'other.txt'), 'ignored');
  assert.deepEqual(store.list(), []);
  assert.equal(store.get('junk'), null);
});

test('prune keeps at most MAX_RECORDS, oldest records removed first', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  const firstIds = [];
  for (let i = 0; i < MAX_RECORDS + 5; i += 1) {
    const result = store.finalize({
      turns: [{ id: i + 1, channel: 'you', text: `Meeting ${i + 1}`, ts: 1000 + i }],
      enabled: true,
      endedAt: 2000 + i,
    });
    assert.equal(result.saved, true);
    if (i < 5) firstIds.push(result.id);
  }
  const records = store.list();
  assert.equal(records.length, MAX_RECORDS);
  const remaining = new Set(records.map((record) => record.id));
  for (const id of firstIds) assert.equal(remaining.has(id), false);
});

test('finalize reports how many saved meetings the cap removed', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  let last;
  let firstId = null;
  for (let i = 0; i < MAX_RECORDS; i += 1) {
    last = store.finalize({
      turns: [{ id: i + 1, channel: 'you', text: `Under the cap ${i + 1}`, ts: 1000 + i }],
      enabled: true,
      endedAt: 2000 + i,
    });
    assert.equal(last.saved, true);
    if (i === 0) firstId = last.id;
    // A save that fits removes nothing, so the caller never shows a notice.
    assert.equal(last.pruned, 0);
  }
  const over = store.finalize({
    turns: [{ id: 999, channel: 'you', text: 'One past the cap', ts: 9000 }],
    enabled: true,
    endedAt: 9000,
  });
  assert.equal(over.saved, true);
  assert.equal(over.pruned, 1, 'the save that crosses the cap reports the record it removed');
  assert.equal(store.list().length, MAX_RECORDS);
  assert.equal(store.get(firstId), null, 'the oldest record is the one removed');
  assert.ok(store.get(last.id), 'the newest record under the cap survives');
});

test('restored records with a future endedAt do not make the next save delete itself', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  const future = Date.now() + 365 * 24 * 60 * 60 * 1000;
  const imported = store.importRecords(Array.from({ length: MAX_RECORDS }, (_, i) => ({
    id: `future-${i}`,
    turns: [{ channel: 'you', text: `Future meeting ${i}`, ts: i }],
    endedAt: future + i,
  })));
  assert.equal(imported.imported, MAX_RECORDS);
  const saved = store.finalize({
    turns: [{ channel: 'you', text: 'Saved just now', ts: 1 }],
    enabled: true,
    endedAt: Date.now(),
  });
  assert.equal(saved.saved, true);
  assert.equal(saved.pruned, 1, 'the cap still evicts one record');
  assert.ok(store.get(saved.id), 'the meeting just saved is still readable');
  assert.ok(store.list().some((entry) => entry.id === saved.id), 'the meeting just saved is still listed');
  assert.equal(store.list().length, MAX_RECORDS);
});

test('appending turns to a saved meeting keeps the per-record cap', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  const first = Array.from({ length: 4500 }, (_, i) => ({ id: i + 1, channel: 'you', text: `Turn ${i}`, ts: i }));
  const saved = store.finalize({ turns: first, enabled: true, endedAt: 5000 });
  assert.equal(saved.turnCount, 4500);
  const more = Array.from({ length: 800 }, (_, i) => ({ id: 4501 + i, channel: 'you', text: `Turn ${4500 + i}`, ts: 4500 + i }));
  const appended = store.finalize({ turns: more, recordId: saved.id, enabled: true, endedAt: 9000 });
  assert.equal(appended.saved, true);
  assert.equal(appended.turnCount, MAX_RECORD_TURNS);
  assert.equal(store.list()[0].turnCount, MAX_RECORD_TURNS);
  const record = store.get(saved.id);
  assert.equal(record.turns.length, MAX_RECORD_TURNS);
  assert.equal(record.turns[0].ts, 300, 'the oldest 300 turns were dropped, not the newest');
});

test('snapshotTurns normalizes channels, drops blank text, and caps turn count', () => {
  const normalized = snapshotTurns([
    { id: 1, channel: 'you', text: 'hello', ts: 1 },
    { id: 2, channel: 'them', text: '   ', ts: 2 },
    { text: 'world', ts: 3 },
    { id: 4, channel: 'unknown', text: 'other', ts: 4 },
    null,
  ]);
  assert.equal(normalized.length, 3);
  assert.equal(normalized[0].channel, 'you');
  assert.equal(normalized[1].channel, 'them');
  assert.equal(normalized[2].channel, 'them');
  assert.equal(fingerprint([]), null);
  const fp = fingerprint([{ id: 7, channel: 'you', text: 'x', ts: 9 }]);
  assert.equal(fp.count, 1);
  assert.equal(fp.lastId, 7);
  assert.equal(fp.lastTs, 9);
  assert.equal(typeof fp.contentHash, 'string');
  assert.notEqual(fp.contentHash, fingerprint([{ id: 7, channel: 'you', text: 'y', ts: 9 }]).contentHash, 'text must affect the fingerprint');
});

test('history defaults on for new installs and is sanitized only as a boolean', () => {
  assert.equal(getDefaultSettings().transcription.historyEnabled, true);
  assert.match(storeSrc, /historyEnabled'\) && typeof value\.historyEnabled === 'boolean'/);
  assert.match(storeSrc, /resolveHistoryEnabled\(\{/);
  assert.match(storeSrc, /storedValue: storedHistoryValue/);
  assert.match(storeSrc, /hadSettingsFile: fs\.existsSync\(FILE\)/);
});

test('settings UI exposes the history toggle and persists it', () => {
  assert.match(html, /id="stt-history-enabled"[^>]*type="checkbox"/);
  assert.match(html, /id="stt-meeting-memory"[^>]*class="s-switch"[^>]*role="switch"/);
  assert.match(renderer, /\$\('#stt-meeting-memory'\)\.checked = transcription\.meetingMemory === true/);
  assert.match(renderer, /meetingMemory: \$\('#stt-meeting-memory'\)\.checked/);
  assert.match(html, /On by default for new installs; profiles created earlier keep their current setting\. Finalized sessions are saved.*in-progress transcript is checkpointed locally for recovery/);
  assert.match(renderer, /\$\('#stt-history-enabled'\)\.checked = transcription\.historyEnabled === true/);
  assert.match(renderer, /historyEnabled: \$\('#stt-history-enabled'\)\.checked/);
});

test('main process wires the store, finalize points, and trusted IPC', () => {
  assert.match(main, /const \{ createMeetingStore \} = require\('\.\/src\/meeting-store'\)/);
  assert.match(main, /createMeetingStore\(\{ dir: path\.join\(currentUserDataPath, 'meetings'\) \}\)/);
  assert.match(main, /function finalizeMeeting\(reason = 'capture-stop'/);
  assert.match(main, /historyEnabled/);
  assert.match(main, /finalizeMeeting\('new-session'\)/);
  assert.match(main, /finalizeMeeting\('app-quit'\)/);
  assert.match(main, /finalizeMeeting\(reason \|\| 'capture-stop', \{ startedAt: captureStartedAtEnd/);
  assert.match(main, /reason !== 'suspend' && reason !== 'lock'/);
  assert.match(main, /const startedAt = opts\.startedAt \|\| captureStartedAt \|\| lastCaptureStartedAt/);
  assert.match(main, /const endedAt = opts\.endedAt \|\| lastCaptureEndedAt/);
  assert.match(main, /async function writePrivateExport\(filePath, content\)/);
  assert.match(main, /writeFile\(tmpPath, content, \{ encoding: 'utf8', mode: 0o600 \}\)/);
  assert.match(main, /rename\(tmpPath, filePath\)/);
  assert.match(main, /writePrivateExport\(result\.filePath, formatTranscript/);
  assert.match(main, /writePrivateExport\(result\.filePath, formatMeetingRecord/);
  assert.ok(!/chmod\(result\.filePath, 0o600\)/.test(main), 'no separate path-based chmod after write');
  for (const channel of ['history:list', 'history:get', 'history:delete', 'history:clear']) {
    assert.match(main, new RegExp(`handleTrusted\\('${channel}'`));
  }
  assert.match(main, /send\('history:changed'/);
  // The record cap removes a saved meeting, so the save reports how many it
  // removed and the pane is told the cap rather than guessing it.
  assert.match(main, /pruned: result\.pruned/);
  assert.match(main, /handleTrusted\('history:limits'/);
  assert.match(main, /maxRecords: meetingStore\.maxRecords/);
  assert.match(main, /trashRetentionDays: meetingStore\.trashRetentionDays/);
  assert.match(main, /trashCount: meetingStore\.trashIds\(\)\.length/);
  assert.match(main, /only \$\{meetingStore\.maxRecords\} are kept on this device/);
  for (const method of ['historyList', 'historyGet', 'historyDelete', 'historyClear']) {
    assert.match(preload, new RegExp(`${method}: \\(.*ipcRenderer\\.invoke\\('history:`));
  }
  assert.match(preload, /historyLimits: \(\) => ipcRenderer\.invoke\('history:limits'\)/);
  assert.match(preload, /'history:changed'/);
});

test('finalize captures only turns new since the last finalize (independent meetings)', () => {
  assert.match(main, /function pendingFinalizeTurns\(\)/);
  assert.match(main, /segment\.id > finalizedSegmentWatermark/);
  assert.match(main, /function advanceFinalizeWatermark\(\)/);
  assert.match(main, /finalizedSegmentWatermark = 0;/);
  assert.match(main, /turns: historyRewriteRequired \? fullTranscriptTurns\(\) : pendingFinalizeTurns\(\)/);
  const watermarkOrder = main.indexOf('finalizedSegmentWatermark = 0;');
  const advanceDef = main.indexOf('function advanceFinalizeWatermark()');
  const resetDef = main.indexOf('function resetTranscriptData()');
  assert.ok(watermarkOrder > -1 && advanceDef > -1 && resetDef > -1, 'watermark is declared, advanced, and reset');
});

test('finalize falls back to capture timestamps for new-session and app-quit paths', () => {
  assert.match(main, /startedAt = opts\.startedAt \|\| captureStartedAt \|\| lastCaptureStartedAt/);
  assert.match(main, /endedAt = opts\.endedAt \|\| lastCaptureEndedAt/);
  assert.match(main, /finalizeMeeting\('new-session'\)/);
  assert.match(main, /finalizeMeeting\('app-quit'\)/);
});
test('a protectId that is not in the candidate list does not evict an extra meeting', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  for (let i = 0; i < MAX_RECORDS; i += 1) {
    store.finalize({
      turns: [{ id: i + 1, channel: 'you', text: `Saved ${i + 1}`, ts: 1000 + i }],
      enabled: true,
      endedAt: 2000 + i,
    });
  }
  // A record another instance wrote (list() would show it) pushes the count over.
  fs.writeFileSync(path.join(directory, 'extra-record.json'), JSON.stringify({
    id: 'extra-record',
    turns: [{ id: 1, channel: 'you', text: 'Extra', ts: 9999 }],
    endedAt: 9999,
  }));
  const result = store.prune({ protectId: 'never-written' });
  assert.equal(result.removed, 1, 'only the over-cap record is removed');
  assert.equal(store.list().length, MAX_RECORDS);
});

test('a legacy record without endedAt ranks last, matching list()', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  for (let i = 0; i < MAX_RECORDS - 1; i += 1) {
    store.finalize({
      turns: [{ id: i + 1, channel: 'you', text: `Timed ${i + 1}`, ts: 1000 + i }],
      enabled: true,
      endedAt: 2000 + i,
    });
  }
  const legacyPath = path.join(directory, 'legacy-record.json');
  fs.writeFileSync(legacyPath, JSON.stringify({
    id: 'legacy-record',
    turns: [{ id: 1, channel: 'you', text: 'Legacy', ts: 1 }],
  }));
  // Fresh mtime, no endedAt: list() shows it at the bottom, so prune must rank it there.
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(legacyPath, future, future);
  const saved = store.finalize({
    turns: [{ id: 1, channel: 'you', text: 'Over the cap', ts: 99999 }],
    enabled: true,
    endedAt: 99999,
  });
  assert.equal(saved.pruned, 1);
  assert.equal(fs.existsSync(legacyPath), false, 'the endedAt-less record is the one removed');
  assert.ok(store.list().some((entry) => entry.endedAt === 2000), 'the oldest timed record survives');
});

test('a cleaned copy is dropped when an append at the turn cap replaces a turn', () => {
  const directory = temporaryDirectory();
  const store = createMeetingStore({ dir: directory });
  const turns = Array.from({ length: MAX_RECORD_TURNS }, (_, i) => ({
    id: i + 1, channel: 'you', text: `Turn ${i}`, ts: i,
  }));
  const saved = store.finalize({ turns, enabled: true, endedAt: 5000 });
  const cleaned = store.updateCleaned(saved.id, {
    texts: turns.map((turn) => `${turn.text} cleaned`),
    model: 'test-model',
    provider: 'test',
  });
  assert.equal(cleaned.updated, true);
  assert.ok(store.get(saved.id).cleaned, 'the cleaned copy is stored');
  // One more turn at the cap trims the oldest and adds the newest: same count,
  // different content, so the old cleaned copy no longer describes the record.
  const appended = store.finalize({
    turns: [{ id: 999999, channel: 'them', text: 'A new last turn', ts: 999999 }],
    recordId: saved.id,
    enabled: true,
    endedAt: 6000,
  });
  assert.equal(appended.turnCount, MAX_RECORD_TURNS);
  assert.equal(store.get(saved.id).cleaned, null);
  const listed = store.list().find((entry) => entry.id === saved.id);
  assert.equal(listed.hasCleaned, false, 'the list stops advertising the stale cleaned copy');
});
