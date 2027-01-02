'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

function body(startMarker, endMarker) {
  const start = main.indexOf(startMarker);
  const end = main.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `could not slice ${startMarker}`);
  return main.slice(start, end);
}

test('saved-meeting jobs refuse to run while a response-provider test is active', () => {
  const jobs = {
    recap: body('async function recapMeetingRecord(', 'async function askMeetingRecord('),
    ask: body('async function askMeetingRecord(', 'async function cleanMeetingTranscript('),
    clean: body('async function cleanMeetingTranscript(', 'async function testResponseConfiguration('),
  };
  for (const [name, job] of Object.entries(jobs)) {
    assert.match(job, /if \(state\.busy\) return \{ ok: false, code: 'answer_active'/, `${name} checks a live answer`);
    assert.match(job, /if \(activeHistoryJob\) return \{ ok: false, code: 'history_busy'|if \(activeHistoryJob\) return \{ ok: false, code: 'recap_active'/, `${name} checks the shared history slot`);
    assert.match(
      job,
      /if \(responseDiagnosticPromise\) return \{ ok: false, code: 'test_active', message: 'A response-provider test is already running\. Wait for it to finish before /,
      `${name} must not start a second paid request during a provider test`,
    );
  }
});

test('a response-provider test refuses to run while a saved-meeting job is active', () => {
  const diagnostic = body('async function testResponseConfiguration(', 'async function testRealtimeConfiguration(');
  assert.match(diagnostic, /if \(responseDiagnosticPromise\) return \{ ok: false, code: 'test_active'/);
  assert.match(diagnostic, /if \(activeHistoryJob\) return \{ ok: false, code: 'history_busy', message: historyJobBusyMessage\(\) \};/);
  assert.match(diagnostic, /runResponseDiagnostic\(\{/);
});
