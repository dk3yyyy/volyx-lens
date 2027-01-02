const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { hashFrame, hammingDistance, createSlideTracker } = require('../src/slide-tracking');
const { MODES } = require('../src/prompts');
const { shouldAttachScreen } = require('../src/response-context');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function slideFrame(brightColumns, width = 16, height = 16) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    const bright = index % width < brightColumns ? 255 : 0;
    rgba[index * 4] = bright;
    rgba[index * 4 + 1] = bright;
    rgba[index * 4 + 2] = bright;
    rgba[index * 4 + 3] = 255;
  }
  return rgba;
}

function textSlide(titleWidth, rows, width = 160, height = 90) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    rgba[index * 4] = 245;
    rgba[index * 4 + 1] = 245;
    rgba[index * 4 + 2] = 245;
    rgba[index * 4 + 3] = 255;
  }
  const fill = (x, y, blockWidth, blockHeight, value) => {
    for (let py = y; py < y + blockHeight; py += 1) {
      for (let px = x; px < x + blockWidth; px += 1) {
        const offset = (py * width + px) * 4;
        rgba[offset] = value;
        rgba[offset + 1] = value;
        rgba[offset + 2] = value;
      }
    }
  };
  fill(40, 10, titleWidth, 8, 20);
  rows.forEach((length, index) => fill(20, 30 + index * 14, length, 4, 30));
  return rgba;
}

test('slide tracking rejects invalid frame dimensions and buffers', () => {
  assert.equal(hashFrame(0, 16, Buffer.alloc(16)), null);
  assert.equal(hashFrame(7, 16, Buffer.alloc(7 * 16 * 4)), null);
  assert.equal(hashFrame(16, 16, Buffer.alloc(10)), null);
});

test('slide frame hash averages each image cell so localized text changes are detected', () => {
  const width = 90;
  const height = 80;
  const plain = Buffer.alloc(width * height * 4);
  for (let offset = 3; offset < plain.length; offset += 4) plain[offset] = 255;
  const changed = Buffer.from(plain);
  for (let y = 1; y < 4; y += 1) {
    for (let x = 1; x < 4; x += 1) {
      const offset = (y * width + x) * 4;
      changed[offset] = 255;
      changed[offset + 1] = 255;
      changed[offset + 2] = 255;
    }
  }

  assert.ok(hammingDistance(hashFrame(width, height, plain), hashFrame(width, height, changed)) > 0);
});

test('difference hash separates ordinary text slides that the old coarse hash collapsed', () => {
  const first = textSlide(90, [100, 80, 110]);
  const second = textSlide(70, [90, 120, 70]);
  const firstHash = hashFrame(160, 90, first);
  const secondHash = hashFrame(160, 90, second);

  assert.equal(firstHash.length, 66);
  assert.ok(hammingDistance(firstHash, secondHash) > 4, 'a different title and bullet list must cross the default threshold');
  assert.equal(hammingDistance(firstHash, hashFrame(160, 90, textSlide(90, [100, 80, 110]))), 0, 'the same slide must keep the same hash');
});

test('tracker emits a text slide change after two stable samples', () => {
  const tracker = createSlideTracker();
  const first = hashFrame(160, 90, textSlide(90, [100, 80, 110]));
  const second = hashFrame(160, 90, textSlide(70, [90, 120, 70]));

  assert.equal(tracker.observe(first).emitted, null);
  assert.equal(tracker.observe(second).emitted, null);
  assert.equal(tracker.observe(second).emitted.sequence, 1);
});

test('slide review markup has no orphaned recovery dialog content', () => {
  const html = read('renderer/index.html');
  assert.doesNotMatch(html, /<\/dialog>\s*<div\b[^>]*class="[^"]*recovery-dialog-content/);
  assert.equal((html.match(/<dialog\b/g) || []).length, (html.match(/<\/dialog>/g) || []).length);
});

test('first frame establishes a baseline and stable changes emit one slide', () => {
  let now = 100;
  const tracker = createSlideTracker({ now: () => now });
  const first = hashFrame(16, 16, slideFrame(4));
  const second = hashFrame(16, 16, slideFrame(12));

  assert.equal(tracker.observe(first).emitted, null);
  now += 3000;
  assert.equal(tracker.observe(second).emitted, null);
  now += 3000;
  const result = tracker.observe(second);

  assert.equal(result.emitted.sequence, 1);
  assert.equal(result.emitted.detectedAt, now);
  assert.deepEqual(tracker.list().slides, [result.emitted]);
});

test('transient changes do not emit until consecutive samples agree', () => {
  const tracker = createSlideTracker();
  const baseline = hashFrame(16, 16, slideFrame(4));
  const changedA = hashFrame(16, 16, slideFrame(12));
  const changedB = hashFrame(16, 16, slideFrame(8));

  tracker.observe(baseline);
  tracker.observe(changedA);
  assert.equal(tracker.observe(changedB).emitted, null);
  assert.equal(tracker.list().total, 0);
});

test('slide tracker bounds its history and clear resets baseline and sequence', () => {
  const tracker = createSlideTracker({ maxSlides: 2, maxDistance: 0 });
  const frames = [2, 6, 10, 14].map((columns) => hashFrame(16, 16, slideFrame(columns)));

  tracker.observe(frames[0]);
  for (const frame of frames.slice(1)) {
    tracker.observe(frame);
    tracker.observe(frame);
  }

  assert.deepEqual(tracker.list().slides.map((slide) => slide.sequence), [2, 3]);
  assert.equal(tracker.clear().cleared, 2);
  assert.equal(tracker.list().total, 0);
  assert.equal(tracker.observe(frames[0]).emitted, null);
});

test('slide tracker reports evicted slides so their pending OCR can be cancelled', () => {
  const tracker = createSlideTracker({ maxSlides: 2, maxDistance: 0 });
  const frames = [2, 6, 10, 14].map((columns) => hashFrame(16, 16, slideFrame(columns)));
  tracker.observe(frames[0]);
  tracker.observe(frames[1]);
  tracker.observe(frames[1]);
  tracker.observe(frames[2]);
  tracker.observe(frames[2]);
  tracker.observe(frames[3]);
  const finalResult = tracker.observe(frames[3]);

  assert.deepEqual(finalResult.removed.map((slide) => slide.sequence), [1]);
  assert.deepEqual(tracker.list().slides.map((slide) => slide.sequence), [2, 3]);
});

test('slide previews and transcript excerpts stay bounded and clear together', () => {
  const tracker = createSlideTracker({ stableRequired: 1 });
  const baseline = hashFrame(16, 16, slideFrame(4));
  const changed = hashFrame(16, 16, slideFrame(12));

  tracker.observe(baseline);
  const { emitted } = tracker.observe(changed, { transcriptExcerpt: 'Them: ' + 'x'.repeat(2000) });
  assert.equal(emitted.transcriptExcerpt.length, 1200);
  assert.equal(tracker.attachPreview(emitted.sequence, `data:image/jpeg;base64,${Buffer.alloc(16).toString('base64')}`), true);
  assert.equal(tracker.attachPreview(emitted.sequence, 'not-an-image'), false);
  assert.match(tracker.list().slides[0].preview, /^data:image\/jpeg;base64,/);

  tracker.clear();
  assert.equal(tracker.list().slides.length, 0);
});

test('local OCR text is normalized, bounded, and part of the reviewable slide state', () => {
  const tracker = createSlideTracker({ stableRequired: 1 });
  const baseline = hashFrame(16, 16, slideFrame(4));
  const changed = hashFrame(16, 16, slideFrame(12));
  tracker.observe(baseline);
  const { emitted } = tracker.observe(changed);

  assert.equal(tracker.attachText(emitted.sequence, '  Agenda\n  Roadmap  ', 'ready'), true);
  assert.equal(tracker.list().slides[0].text, 'Agenda\n  Roadmap');
  assert.equal(tracker.list().slides[0].ocrStatus, 'ready');
  assert.equal(tracker.attachText(emitted.sequence, 'x'.repeat(9000), 'ready'), true);
  assert.equal(tracker.list().slides[0].text.length, 4000);
  assert.equal(tracker.attachText(99, 'not present'), false);
  assert.equal(tracker.clear().cleared, 1);
});

test('slide review uses supplied slide text and transcript without attaching a screenshot', () => {
  const prompt = MODES['slide-review'].build({
    transcript: [{ channel: 'them', text: 'We will launch in June.' }],
    slideContext: 'Slide 1: Launch plan',
  });

  assert.match(prompt, /Slide 1: Launch plan/);
  assert.match(prompt, /We will launch in June\./);
  assert.equal(shouldAttachScreen({ mode: 'slide-review', userText: prompt }), false);
});

test('slide tracking is opt-in, independent of listening, visible, and clearable', () => {
  const html = read('renderer/index.html');
  const renderer = read('renderer/renderer.js');
  const main = read('main.js');
  const preload = read('preload.js');
  const defaults = read('src/provider-config.js');
  const store = read('src/store.js');

  assert.match(defaults, /slideTracking: false/);
  assert.match(store, /typeof value\.slideTracking === 'boolean'\) transcription\.slideTracking/);
  assert.match(html, /id="stt-slide-tracking" type="checkbox"/);
  assert.match(html, /id="stt-slide-tracking"[^>]*class="s-switch"[^>]*role="switch"/);
  assert.match(html, /id="slide-tracking-toggle"[^>]*role="switch"[^>]*aria-checked="false"/);
  assert.match(html, /id="slide-tracking-indicator"/);
  assert.match(html, /id="slide-tracking-toolbar-indicator"/);
  assert.match(renderer, /slideTracking: \$\('#stt-slide-tracking'\)\.checked/);
  assert.match(renderer, /trackingToggle\.setAttribute\('aria-checked'/);
  assert.match(renderer, /settings\.transcription\.slideTracking = slideTracking\.enabled/);
  assert.match(renderer, /slideTrackingSetEnabled/);
  assert.match(preload, /slideTrackingSetEnabled: \(enabled\) => ipcRenderer\.invoke\('slide-tracking:set-enabled'/);
  assert.match(main, /handleTrusted\('slide-tracking:set-enabled'/);
  assert.match(main, /if \(!current\) \{[\s\S]*?startSlideTracking\(\)/);
  assert.match(main, /else if \(current \|\| persisted[\s\S]*?stopSlideTracking\(\)/);
  assert.match(main, /function pauseSlideTracking\(\)/);
  assert.match(main, /pauseSlideTracking\(\);\n\s*send\('status'/);
  assert.match(renderer, /slideSettingDirty/);
  assert.match(renderer, /volyxLens\.on\('slide-tracking:state'/);
  assert.match(preload, /slideTrackingClear: \(\) => ipcRenderer\.invoke\('slide-tracking:clear'\)/);
  assert.match(preload, /'slide-tracking:state'/);
  assert.match(main, /startSlideTracking\(\)/);
  assert.match(main, /stopSlideTracking\(\)/);
  assert.match(main, /onTrusted\('app:renderer-ready',[\s\S]*?publishSlideTrackingState\(\)/);
  const clearTaskContext = main.match(/function clearTaskContext\(\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(clearTaskContext, /for \(const captureId of pendingTaskContextOcr\) localOcr\.cancel\(captureId\)/);
  assert.doesNotMatch(clearTaskContext, /cancelAll/);
  assert.match(main, /fallback: mode === 'slide-review' \? null : selection\.fallback/);
  const confirmReview = main.match(/function confirmSlideReview\(token\) \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(confirmReview, /if \(state\.busy \|\| responseDiagnosticPromise\)[\s\S]*?const review = pendingSlideReview/);
  assert.match(main, /handleTrusted\('slide-tracking:clear'/);
  assert.match(main, /localOcr\.recognize\(preview/);
  assert.match(main, /for \(const removed of result\.removed\) cancelSlideOcr\(removed\.sequence\)/);
  assert.match(main, /MAX_PENDING_SLIDE_OCR_JOBS/);
  assert.match(main, /localOcr\.cancelQueued\(jobId\)/);
  assert.match(main, /handleTrusted\('slide-tracking:review'/);
  assert.match(renderer, /slideTrackingReview/);
  assert.match(html, /id="slide-tracking-review"/);
});

test('slide review confirmation previews and sends the same transcript snapshot', () => {
  const main = read('main.js');
  const renderer = read('renderer/renderer.js');

  assert.match(main, /transcriptSnapshot:.*map\(publicTranscriptTurn\)/);
  assert.match(main, /transcriptContext: formatPromptTranscript/);
  assert.match(main, /slideReviewTranscript: review\.transcriptSnapshot/);
  assert.match(main, /Array\.isArray\(slideReviewTranscript\) \? slideReviewTranscript/);
  assert.match(renderer, /review\.transcriptContext/);
});

test('clearing slide tracking invalidates in-flight sampling and resumes when enabled', () => {
  const main = read('main.js');
  const clearFunction = main.match(/function clearSlideTrackingData\(\) \{[\s\S]*?\n\}/)?.[0] || '';

  assert.match(clearFunction, /clearInterval\(slideTrackingTimer\)/);
  assert.match(clearFunction, /slideTrackingGeneration \+= 1/);
  assert.match(clearFunction, /if \(restartTracking\) startSlideTracking\(\)/);
});

test('microphone capture does not start or stop slide tracking', () => {
  const main = read('main.js');
  const captureFunction = main.match(/async function applyCaptureState\(active\) \{[\s\S]*?\n\}/)?.[0] || '';
  const startFunction = main.match(/function startSlideTracking\(\) \{[\s\S]*?\n\}/)?.[0] || '';
  const sampleFunction = main.match(/async function sampleSlideFrame\(generation\) \{[\s\S]*?\n\}/)?.[0] || '';
  const stateFunction = main.match(/function slideTrackingState\(\) \{[\s\S]*?\n\}/)?.[0] || '';

  assert.doesNotMatch(captureFunction, /startSlideTracking|stopSlideTracking/);
  assert.doesNotMatch(startFunction, /state\.capturing/);
  assert.doesNotMatch(sampleFunction, /state\.capturing/);
  assert.doesNotMatch(stateFunction, /state\.capturing/);
  assert.match(main, /app\.whenReady\(\)\.then\([\s\S]*?startSlideTracking\(\)/);
  assert.match(main, /permission === 'display-capture'[\s\S]*?slideTrackingState\(\)\.enabled/);
});

test('shutdown stops slide sampling and its queued OCR before async teardown', () => {
  const main = read('main.js');
  const shutdown = main.slice(main.indexOf('async function shutdownAll()'), main.indexOf('function stopAllAndQuit()'));
  const stopAt = shutdown.indexOf('stopSlideTracking();');
  assert.ok(stopAt > 0, 'shutdownAll stops slide tracking');
  assert.ok(stopAt < shutdown.indexOf('await systemAudioCapture.stop({ immediate: true })'), 'slides stop before audio/system teardown waits');
  assert.ok(stopAt < shutdown.indexOf('await stopTranscriptionPipeline({ immediate: true })'));
  assert.match(shutdown, /localOcr\.cancelAll\(\);/);
});

test('the real stop path cancels queued slide OCR and blocks a late screenshot from enqueueing', async () => {
  const main = read('main.js');
  const functionSource = (name) => {
    const asyncStart = main.indexOf(`async function ${name}(`);
    const start = asyncStart >= 0 ? asyncStart : main.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} must exist`);
    const next = main.slice(start + 1).match(/\n[ \t]*(?:async\s+)?function\s+/);
    return main.slice(start, next ? start + 1 + next.index : main.length);
  };
  const cancelledJobs = [];
  const sent = [];
  const observeCalls = [];
  let captureCalls = 0;
  let intervalCleared = null;
  let resolveCapture;
  const pendingCapture = new Promise((resolve) => { resolveCapture = resolve; });
  const interval = { id: 'slide-interval' };
  const jobs = new Map([[1, 'slide-ocr-old']]);
  const context = {
    slideTrackingInFlight: false,
    slideTrackingGeneration: 5,
    slideTrackingPaused: false,
    slideTrackingTimer: interval,
    slideOcrJobs: jobs,
    slideOcrJobSequence: 0,
    MAX_PENDING_SLIDE_OCR_JOBS: 4,
    pendingSlideReview: { token: 'review' },
    store: { getSettings: () => ({ transcription: { slideTracking: true } }) },
    slideTracker: {
      observe: (hash) => { observeCalls.push(hash); return { removed: [], emitted: { sequence: 1 } }; },
      attachPreview: () => true,
      clear: () => ({ cleared: 0 }),
    },
    localOcr: {
      cancel: (jobId) => { cancelledJobs.push(jobId); return true; },
      cancelQueued: () => true,
      recognize: () => { throw new Error('a stopped session must not start OCR'); },
    },
    captureScreenshot: () => { captureCalls += 1; return pendingCapture; },
    activeDisplayId: () => 'display-1',
    nativeImage: { createFromDataURL: () => ({ getSize: () => ({ width: 10, height: 10 }), getBitmap: () => Buffer.alloc(0) }) },
    hashFrame: () => 'hash',
    recentSlideTranscriptExcerpt: () => '',
    publishSlideTrackingState: () => { sent.push('slide-tracking:state'); },
    send: (channel) => sent.push(channel),
    clearInterval: (timer) => { intervalCleared = timer; },
    startSlideTracking: () => { throw new Error('shutdown must not restart tracking'); },
    console: { log: () => {} },
  };
  vm.createContext(context);
  for (const name of ['cancelSlideOcr', 'clearSlideTrackingData', 'stopSlideTracking', 'sampleSlideFrame']) {
    vm.runInContext(functionSource(name), context);
  }

  const pendingSample = vm.runInContext('sampleSlideFrame(5)', context);
  assert.equal(captureCalls, 1, 'the screenshot is in flight');
  assert.equal(jobs.size, 1);

  vm.runInContext('stopSlideTracking()', context);
  assert.deepEqual(cancelledJobs, ['slide-ocr-old'], 'queued OCR is cancelled through the real cancellation path');
  assert.equal(jobs.size, 0);
  assert.equal(context.slideTrackingTimer, null);
  assert.equal(context.slideTrackingGeneration, 7);
  assert.equal(intervalCleared, interval);
  assert.equal(context.pendingSlideReview, null);

  resolveCapture('data:image/jpeg;base64,AA==');
  await pendingSample;
  assert.equal(observeCalls.length, 0, 'the late screenshot cannot feed the cleared tracker');
  assert.equal(jobs.size, 0, 'the late screenshot cannot enqueue another OCR job');
  assert.equal(context.slideTrackingInFlight, false);
});
