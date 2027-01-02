const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSTT } = require('../src/stt');

const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'renderer', 'styles.css'), 'utf8');
const screenSource = fs.readFileSync(path.join(root, 'src', 'screen.js'), 'utf8');
const permissionsSource = fs.readFileSync(path.join(root, 'src', 'permissions.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src', 'store.js'), 'utf8');
const pkg = require('../package.json');
const releaseWorkflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'release-macos.yml'), 'utf8');

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('Gemini batch STT uses its independently configured model without a network call', async () => {
  let observed = null;
  const stt = createSTT({
    apiKeys: { gemini: 'configured' },
    transcription: { mode: 'batch', geminiFallbackModel: 'gemini-audio-test' },
  }, {
    env: {},
    geminiTranscribe: async (key, wav, model) => {
      observed = { key, model, wavHeader: wav.subarray(0, 4).toString('ascii') };
      return 'hello';
    },
  });
  const result = await stt.transcribe(Buffer.alloc(4000, 1));
  assert.deepEqual(result, { text: 'hello', provider: 'gemini' });
  assert.deepEqual(observed, { key: 'configured', model: 'gemini-audio-test', wavHeader: 'RIFF' });
});

test('all primary Settings fields have explicit programmatic labels', () => {
  const ids = [
    'provider-fallback', 'key-openai', 'key-anthropic', 'key-gemini', 'key-azure', 'key-deepseek', 'key-groq', 'key-openrouter', 'key-opencodeGo',
    'endpoint-azure', 'model-fast', 'model-smart', 'endpoint-fast', 'endpoint-smart', 'key-fast', 'key-smart', 'provider-test-tier', 'stt-mode', 'auto-answer-enabled', 'auto-answer-confidence', 'auto-answer-cooldown',
    'stt-realtime-provider', 'key-azureRealtime', 'endpoint-azure-realtime', 'stt-azure-deployment',
    'key-deepgram', 'stt-deepgram-model',
    'stt-language', 'stt-custom-vocabulary', 'stt-transcript-rules', 'stt-postprocess-enabled', 'stt-normalize-spoken-digits', 'stt-delay', 'stt-fallback-model', 'stt-gemini-fallback-model',
    'stt-offline-enabled', 'stt-offline-cloud-fallback', 'stt-local-model', 'stt-speech-backend', 'audio-input-device', 'audio-mic-enabled',
    'audio-system-enabled', 'audio-browser-processing', 'audio-sensitivity', 'audio-silence', 'audio-cost-warning',
    'audio-session-limit', 'question-detection-enabled'
  ];
  for (const id of ids) {
    const labeledByElement = new RegExp(`<label[^>]+for="${escapeRegex(id)}"`).test(html);
    const labeledDirectly = new RegExp(`<[^>]+id="${escapeRegex(id)}"[^>]+aria-label="[^"]+"`).test(html);
    assert.ok(labeledByElement || labeledDirectly, `missing label for ${id}`);
  }
  assert.match(html, /<textarea id="input"[^>]+aria-label="Ask Volyx Lens"/);
  assert.match(styles, /\.sr-only/);
});

test('provider selector implements keyboard-operable tab semantics', () => {
  assert.match(html, /id="provider-seg" role="tablist"/);
  assert.match(html, /role="tab" aria-controls="provider-config-panel"/);
  assert.match(html, /id="provider-config-panel" role="tabpanel"/);
  assert.match(renderer, /button\.setAttribute\('aria-selected'/);
  assert.match(renderer, /\['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'\]/);
  const panelStart = html.indexOf('id="provider-config-panel"');
  const panelEnd = html.indexOf('</section>', panelStart);
  const panel = html.slice(panelStart, panelEnd);
  assert.match(panel, /id="key-openai"/);
  assert.match(panel, /id="model-fast"/);
  assert.match(panel, /id="provider-test-btn"/);
});

test('privileged IPC, navigation, and media permission paths are bound to the exact renderer', () => {
  assert.match(main, /APP_ENTRY_URL = pathToFileURL/);
  assert.match(main, /url !== APP_ENTRY_URL/);
  assert.match(main, /function assertTrustedIpc/);
  assert.match(main, /event\.senderFrame/);
  assert.match(main, /function handleTrusted/);
  assert.match(main, /function onTrusted/);
  assert.match(main, /isTrustedRenderer\(webContents/);
  assert.match(main, /isTrustedRenderer\(win\.webContents, request\.frame\)/);
  assert.match(main, /details\.isMainFrame === true/);
  assert.match(main, /request\.userGesture !== true/);
  assert.match(main, /function isTrustedFileOrigin/);
  assert.match(main, /new URL\(value\)\.protocol === 'file:'/);
  assert.match(main, /isTrustedFileOrigin\(request\.securityOrigin\)/);
  assert.match(main, /request\.videoRequested !== true/);
  assert.doesNotMatch(main, /\|\| sources\[0\]/);
  assert.match(main, /permission === 'display-capture'\) return pendingDisplayCapture \|\| state\.capturing/);
  assert.match(main, /onTrusted\('capture:display-intent'/);
  assert.match(preload, /setDisplayCaptureIntent:/);
  assert.match(renderer, /setDisplayCaptureIntent\(true\)/);
  assert.match(renderer, /\['dragover', 'drop'\]/);
});

test('main-process shortcuts honor modal state while emergency quit remains available', () => {
  const { DEFAULT_SHORTCUT_DEFS } = require('../src/shortcut-defaults');
  assert.match(preload, /setModalState: \(open\)/);
  assert.match(preload, /rendererReady: \(\)/);
  assert.match(main, /let uiModalOpen = true/);
  assert.match(main, /did-start-loading[\s\S]*uiModalOpen = true[\s\S]*rendererModalStateReported = false/);
  assert.match(main, /render-process-gone[\s\S]*uiModalOpen = true[\s\S]*rendererModalStateReported = false/);
  assert.match(main, /onTrusted\('ui:modal-state'/);
  assert.match(main, /const whileUnblocked/);
  assert.match(main, /handler: whileUnblocked\(\(\) => runFeature/);
  assert.equal(DEFAULT_SHORTCUT_DEFS.find((def) => def.id === 'quit').feature, 'Stop all and quit');
  assert.match(main, /\{ \.\.\.quit, handler: stopAllAndQuit \}/);
  assert.match(renderer, /volyxLens\.setModalState\(true\)/);
  assert.match(renderer, /volyxLens\.setModalState\(false\)/);
});

test('transcript clear invalidates old async results and restarts active transcription', () => {
  assert.match(main, /let transcriptEpoch = 0/);
  assert.match(main, /epoch !== transcriptEpoch/);
  const start = main.indexOf("handleTrusted('transcript:clear'");
  const block = main.slice(start, main.indexOf("handleTrusted('transcript:export'", start));
  assert.match(block, /handleTrusted\('transcript:clear', async \(\)/);
  assert.match(block, /transcriptEpoch \+= 1/);
  assert.match(block, /retryQueues\.you = \[\]; retryQueues\.them = \[\]/);
  assert.match(block, /captureTransition = captureTransition\.then\(operation, operation\)/);
  assert.ok(block.indexOf('await stopTranscriptionPipeline') < block.indexOf('await startTranscriptionPipeline'), 'clear must finish teardown before restarting');
});

test('capture selection, disconnect cleanup, and settings durability are explicit', () => {
  assert.match(screenSource, /displayId = null/);
  assert.match(screenSource, /getDisplayNearestPoint\(screen\.getCursorScreenPoint\(\)\)/);
  assert.match(main, /displayId: activeDisplayId\(\)/);
  assert.match(renderer, /handleUnexpectedTrackEnd/);
  assert.match(renderer, /Listening stopped to prevent an idle billable session/);
  assert.match(storeSource, /fs\.fsyncSync\(fd\)/);
  assert.match(storeSource, /fs\.renameSync\(temporary, FILE\)/);
  assert.match(storeSource, /function updateSettingsAndApiKeys/);
  assert.match(storeSource, /throw new Error\('Settings could not be saved to disk/);
});

test('cancellation and realtime failures expose one bounded announcement and fixed error categories', () => {
  const realtime = fs.readFileSync(path.join(root, 'src', 'realtime-stt.js'), 'utf8');
  const realtimeErrors = fs.readFileSync(path.join(root, 'src', 'realtime-errors.js'), 'utf8');
  assert.doesNotMatch(html, /class="act[^>]+aria-live=/);
  const cancelStart = renderer.indexOf("volyxLens.on('llm:canceled'");
  const cancelEnd = renderer.indexOf("volyxLens.on('llm:confirm-task-context'", cancelStart);
  const cancellation = renderer.slice(cancelStart, cancelEnd);
  assert.match(cancellation, /#assistant-status/);
  assert.doesNotMatch(cancellation, /showStatus\(/);
  assert.match(realtimeErrors, /code: 'realtime_authentication_failed'/);
  assert.match(realtimeErrors, /code: 'realtime_audio_failed'/);
  assert.match(realtimeErrors, /code: 'realtime_transport_failed'/);
  assert.match(realtime, /classifyRealtimeError\(error, channel\)/);
  assert.doesNotMatch(realtimeErrors, /code,\s*message,\s*channel/);
});

test('permission state is refreshed from macOS rather than trusted as a cached grant', () => {
  assert.match(preload, /permissionStatus: \(kind\)/);
  assert.match(main, /handleTrusted\('permissions:status'/);
  assert.match(main, /mediaPermissionStatus\(String\(kind \|\| ''\)/);
  assert.match(permissionsSource, /systemPreferences\.getMediaAccessStatus\(kind\)/);
  assert.match(renderer, /async function refreshPermissionStates/);
  assert.match(renderer, /void refreshPermissionStates\(\)/);
});

test('source startup builds required native helpers before launching Electron', () => {
  assert.equal(pkg.scripts.prestart, 'node scripts/build-native.js');
  const buildNative = fs.readFileSync(path.join(root, 'scripts', 'build-native.js'), 'utf8');
  assert.match(buildNative, /buildVisionOcr/);
  assert.match(buildNative, /buildSpeechWorker/);
  assert.match(buildNative, /catch\(.*process\.exitCode = 1/s);
});

test('transient STT errors back off instead of latching transcription off', () => {
  assert.match(main, /const permanent = status === 403 \|\| status === 401 \|\| code === 'model_not_found'/);
  assert.match(main, /sttDisabled = true; \/\/ auth\/model errors are not transient/);
  assert.match(main, /STT_RETRY_BASE_MS \* Math\.pow\(2, sttFailures - 1\)/);
  assert.match(main, /sttBackoffUntil \&\& Date\.now\(\) < sttBackoffUntil/);
  assert.match(main, /if \(sttFailures \|\| sttBackoffUntil\) \{ sttFailures = 0; sttBackoffUntil = 0; \} \/\/ recovered/);
});

test('transient STT backoff postpones instead of discarding buffered speech', () => {
  assert.match(main, /async function flushChannel\(channel, \{ drain = false \} = \{\}\)/);
  assert.match(main, /if \(!drain && sttBackoffUntil && Date\.now\(\) < sttBackoffUntil\) return;/);
  assert.doesNotMatch(main, /if \(sttBackoffUntil && Date\.now\(\) < sttBackoffUntil\) \{ buffers\[channel\] = \[\]; return; \}/);
  // The final drain is bounded in src/drain-batch-buffers.js, so a provider that
  // keeps rejecting the audio finishes the stop instead of spinning here.
  assert.match(main, /drainPendingAudio\(\{/);
  assert.doesNotMatch(main, /do \{ await flushChannel\([^)]*\);\s*\} while/);
});

test('shutdown is centralized into one awaited shutdownAll', () => {
  assert.match(main, /async function shutdownAll\(\)/);
  assert.match(main, /await systemAudioCapture\.stop\(\{ immediate: true \}\)/);
  assert.match(main, /await stopTranscriptionPipeline\(\{ immediate: true \}\)/);
  assert.match(main, /app\.on\('before-quit', \(event\) => \{[\s\S]*relaunchRequested = false;[\s\S]*event\.preventDefault\(\)[\s\S]*shutdownAll\(\)\.finally\(\(\) => app\.quit\(\)\)/);
  assert.match(main, /function relaunchApp\(\) \{[\s\S]*shutdownAll\(\)\.finally/);
  assert.match(main, /if \(!relaunchRequested\) return; \/\/ superseded by a quit issued during cleanup/);
  assert.match(main, /app\.on\('will-quit', \(\) => \{[\s\S]*globalShortcut\.unregisterAll\(\)/);
  assert.doesNotMatch(main, /function stopAllAndQuit\(\) \{[\s\S]{0,120}stopTranscriptionPipeline/);
  assert.doesNotMatch(main, /function relaunchApp\(\) \{[\s\S]{0,120}stopTranscriptionPipeline/);
});

test('release tags must point to a commit reachable from main', () => {
  assert.match(releaseWorkflow, /fetch-depth:\s*0/);
  assert.match(releaseWorkflow, /git fetch origin main/);
  assert.match(releaseWorkflow, /git merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/);
});

test('every relative require in main.js resolves to a real module', () => {
  const specs = [...main.matchAll(/require\('(\.[^']+)'\)/g)].map((match) => match[1]);
  assert.ok(specs.length > 20, 'main.js requires the local modules the app depends on');
  for (const spec of specs) {
    const base = path.resolve(root, spec);
    const candidates = [base, `${base}.js`, path.join(base, 'index.js')];
    assert.ok(
      candidates.some((candidate) => fs.existsSync(candidate)),
      `main.js requires ${spec}, which does not exist in the repository`
    );
  }
});

test('every export format offered in the save dialog has a working writer', () => {
  const transcriptTools = fs.readFileSync(path.join(root, 'src', 'transcript-tools.js'), 'utf8');
  const meetingNotes = fs.readFileSync(path.join(root, 'src', 'meeting-notes.js'), 'utf8');
  const offered = (fn) => {
    const block = main.match(new RegExp(`async function ${fn}\\([^)]*\\) \\{\n  const normalizedFormat = \\[([^\\]]+)\\]`));
    return block ? [...block[1].matchAll(/'([a-z0-9]+)'/g)].map((match) => match[1]) : [];
  };
  const transcriptFormats = offered('exportTranscript');
  const meetingFormats = offered('exportMeetingRecord');
  assert.ok(transcriptFormats.length >= 3, 'exportTranscript declares its supported formats');
  assert.ok(meetingFormats.length >= 3, 'exportMeetingRecord declares its supported formats');
  // Both formatters implement their plain-text format as the default branch
  // rather than an explicit `format === '...'` case.
  const FALLBACK_FORMAT = { exportTranscript: 'txt', exportMeetingRecord: 'txt' };
  for (const [fn, formats, source, label] of [
    ['exportTranscript', transcriptFormats, transcriptTools, 'transcript'],
    ['exportMeetingRecord', meetingFormats, meetingNotes, 'meeting'],
  ]) {
    for (const format of formats) {
      if (format === FALLBACK_FORMAT[fn]) continue;
      assert.match(source, new RegExp(`format === '${format}'`), `${label} writer missing for offered format ${format}`);
    }
  }
});

test('offline whisper bounds child lifetime without a global process sweeper', () => {
  const offlineStt = fs.readFileSync(path.join(root, 'src', 'offline-stt.js'), 'utf8');
  assert.match(offlineStt, /const MAX_CHILD_LIFETIME_MS = \(timeoutMs\) => Math\.max\(timeoutMs \* 2, 60000\);/);
  assert.match(offlineStt, /maxLifetimeTimer = setTimeout\(\(\) => \{/);
  assert.doesNotMatch(offlineStt, /setInterval\(/);
});

test('capture reconciliation cannot spin when applying makes no progress', () => {
  assert.match(main, /while \(true\) \{\n    const target = desiredCapturing;\n    if \(state\.capturing === target\) break;\n    await applyCaptureState\(target\);/);
  assert.match(main, /if \(state\.capturing !== target && desiredCapturing === target\) break;/);
});
