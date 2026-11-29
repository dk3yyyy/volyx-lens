'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const readme = read('README.md');
const architecture = read('docs/architecture.md');
const website = read('website/index.html');
const renderer = read('renderer/renderer.js');
const rendererHtml = read('renderer/index.html');

test('current unsigned releases promise notifications and manual updates on every platform', () => {
  assert.ok(readme.includes('This unsigned beta ships no updater metadata on any platform'), 'README must disclose the current release set');
  assert.ok(readme.includes('| Auto-update | Manual for v0.9.0; notify only | Manual for v0.9.0; notify only | Manual for v0.9.0; notify only |'), 'every platform table cell must describe manual v0.9.0 updates');
  assert.ok(website.includes('All v0.9.0 builds are unsigned and notify only. Download and install updates manually from the release page.'), 'website must describe current unsigned update behavior');
  assert.ok(architecture.includes('The current unsigned v0.9.0 packages publish no updater metadata on macOS, Windows, or Linux.'), 'architecture must separate current unsigned packages from installable release builds');
  for (const source of [readme, website, architecture]) {
    assert.equal(source.includes('✅ AppImages update in place; no signing step exists for them'), false, 'README must not attach in-place updates to current unsigned AppImages');
    assert.equal(source.includes('Unsigned Windows and macOS builds only notify; Linux AppImages update in place'), false, 'website must not promise Linux in-place updates');
    assert.equal(source.includes('the tag-triggered Linux release publishes it for the unsigned AppImages and they do update in place'), false, 'architecture must not attach updater metadata to current unsigned AppImages');
  }
});

test('local-speech documentation leads with the cross-platform GGUF worker', () => {
  for (const sentence of [
    'The GGUF worker runs on macOS, Windows, and Linux after you download a model in Settings → Listening → On-device model.',
    'Parakeet Unified English and Nemotron support streaming; other models use batch transcription.',
    'Legacy Local Whisper is optional and separate; it needs a configured whisper-server binary on macOS.',
  ]) {
    assert.ok(website.includes(sentence), `website must say: ${sentence}`);
  }
  const onboardingCopy = renderer.replace(/<[^>]+>/g, '');
  assert.ok(onboardingCopy.includes('Local GGUF speech works on macOS, Windows, and Linux after a model download in Settings → Listening.'), 'onboarding must name the GGUF path and setup location');
  assert.ok(onboardingCopy.includes('No API key.'), 'onboarding must explain keyless local speech without crowding the step');
  assert.ok(rendererHtml.includes('Download a GGUF model to transcribe on macOS, Windows, or Linux without an API key.'), 'Settings must explain keyless cross-platform GGUF speech');
  assert.ok(readme.includes('use a downloaded local GGUF model'), 'README must not require a key for local GGUF speech');
  assert.equal(readme.includes('local Whisper key'), false);
  assert.ok(architecture.includes('attempts a separate model session per channel'), 'architecture must describe the native per-channel model sessions');
  assert.equal(architecture.includes('The worker loads one model in one session and keeps per-channel stream state'), false, 'architecture must not claim a shared single-model worker contract');
  assert.equal(website.includes('macOS needs a configured whisper-server binary.'), false, 'legacy Whisper must not be presented as the only macOS local path');
});

test('provider roles and onboarding counts match the shipped product', () => {
  assert.ok(readme.includes('| **Groq** | responses + batch transcription |'), 'README must include Groq batch transcription');
  assert.equal(readme.includes('| **Groq** | text responses |'), false);
  assert.ok(website.includes('<strong>Groq</strong><span>Responses + batch transcription</span>'), 'website must label Groq transcription as batch-only');
  assert.ok(readme.includes('six steps on first run — eleven when reopened from Settings'), 'README must use the actual first-run and full-guide counts');

  const start = renderer.indexOf('const OB_STEPS = [');
  const end = renderer.indexOf('\n  ];', start);
  assert.ok(start >= 0 && end > start, 'onboarding step definitions are present');
  const steps = renderer.slice(start, end);
  const total = (steps.match(/stepLabel:/g) || []).length;
  const reopenedOnly = (steps.match(/firstRun: false/g) || []).length;
  assert.deepEqual({ total, reopenedOnly, firstRun: total - reopenedOnly }, { total: 11, reopenedOnly: 5, firstRun: 6 });
  assert.ok(rendererHtml.includes('<span id="ob-step-count">1 of 6</span>'), 'initial onboarding counter must match the first-run steps');
});

test('public documentation gives Slides its independent persistent lifecycle', () => {
  for (const source of [readme, architecture]) {
    assert.ok(source.includes('independent of Listening'), 'Slides must be described as independent of Listening');
    assert.ok(source.includes('Stopping Listening does not change slide tracking or clear its previews.'), 'Stopping Listening must not be described as stopping or clearing Slides');
    assert.ok(source.includes('Turning it off, starting a New Session, or clearing the transcript clears tracked previews.'), 'the actual preview-clearing actions must be listed');
  }
  for (const stale of [
    'optional local slide-change detection while listening',
    'They are cleared when Listening stops',
    'samples the screen while listening',
  ]) {
    assert.equal(readme.includes(stale), false, `README must not say: ${stale}`);
    assert.equal(architecture.includes(stale), false, `architecture must not say: ${stale}`);
  }
  assert.ok(architecture.includes('`slideTrackingClear`, `slideTrackingSetEnabled`, `slideTrackingReview`'), 'the preload table must include the dedicated Slides enable bridge');
  assert.ok(architecture.includes('Slide tracking has its own opt-in screen-sampling lifecycle.'), 'architecture must separate Slides from answer and Task Context capture');
});
