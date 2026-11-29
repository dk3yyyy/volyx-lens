const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'renderer', 'styles.css'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const onboardingHarness = fs.readFileSync(path.join(root, 'scripts', 'check-onboarding-ui.js'), 'utf8');
const appIcon = fs.readFileSync(path.join(root, 'build', 'icon.svg'), 'utf8');
const rendererLogo = fs.readFileSync(path.join(root, 'renderer', 'assets', 'volyx-lens-logo.svg'), 'utf8');

test('onboarding buttons request native microphone and screen permissions', () => {
  assert.match(renderer, /requestPermission\('microphone'\)/);
  assert.match(renderer, /requestPermission\('screen'\)/);
  assert.match(renderer, /kind: 'microphone', icon: 'mic', label: 'Microphone'/);
  assert.match(renderer, /kind: 'screen', icon: 'camera', label: 'Screen Recording'/);
});

test('permission grants stay inside the app instead of opening System Settings', () => {
  assert.match(renderer, /result\.requiresSettings/);
  assert.match(renderer, /volyxLens\.openPermissionSettings\(kind\)/);
  assert.match(renderer, /window\.addEventListener\('focus'/);
  assert.match(renderer, /macOS applies it after the app restarts/);
  assert.doesNotMatch(renderer, /result\.settingsOpened/);
  assert.match(preload, /openPermissionSettings: \(kind\) => ipcRenderer\.invoke\('permissions:open-settings', kind\)/);
  assert.match(main, /handleTrusted\('permissions:open-settings'/);
});

test('onboarding uses an accessible split setup layout with clear progress and permission cards', () => {
  for (const id of ['ob-brand-mark', 'ob-step-label', 'ob-stage', 'ob-content', 'ob-title', 'ob-body', 'ob-buttons', 'ob-permission-status']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /id="onboard"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="ob-title"/);
  assert.match(renderer, /stepLabel:\s*'Permissions'/);
  assert.match(renderer, /icon:\s*'mic'/);
  assert.match(renderer, /permission-card/);
  assert.match(renderer, /ob-step-label/);
  assert.match(renderer, /aria-current/);
});

test('toolbar and onboarding use the approved packaged Volyx Lens logo', () => {
  assert.equal(rendererLogo, appIcon);
  assert.match(renderer, /assets\/volyx-lens-logo\.svg/);
  assert.match(renderer, /brandLogo\('toolbar-brand-logo'\)/);
  assert.match(renderer, /brandLogo\('onboarding-brand-logo'\)/);
  assert.match(renderer, /brandLogo\('onboarding-hero-logo'\)/);
  assert.doesNotMatch(renderer, /\$\('#logo-btn'\)\.innerHTML = icon\('logo'/);
});

test('onboarding dialog declares and implements keyboard focus containment and restoration', () => {
  assert.match(html, /id="ob-title"[^>]*tabindex="-1"/);
  assert.doesNotMatch(html, /id="ob-content"[^>]*aria-live/);
  assert.match(html, /id="ob-permission-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(renderer, /function handleOnboardKeydown\(event\)/);
  assert.match(renderer, /event\.key !== 'Tab'/);
  assert.match(renderer, /event\.key === 'Escape'/);
  assert.match(renderer, /requestAnimationFrame\(\(\) => \{/);
  assert.match(renderer, /if \(document\.activeElement === title\) return;/, 'focus stops once it lands on the heading');
  assert.match(renderer, /if \(focusAttempts < 30\) setTimeout\(focusTitle, 50\);/, 'a swallowed focus call is retried on later frames');
  assert.match(renderer, /obPreviousFocus && obPreviousFocus\.isConnected/);
  // The ring moved from cyan to the accent family so a focused control and the
  // live-capture indicator are not the same colour (VR-36).
  assert.match(styles, /button:focus-visible[\s\S]*outline:\s*2px solid var\(--accent-soft\)/);
  assert.doesNotMatch(styles, /button:focus\s*\{\s*outline:\s*none/);
  assert.match(onboardingHarness, /Shift\+Tab from the heading should wrap to the last visible control/);
  assert.match(onboardingHarness, /global Settings shortcut must be suppressed while onboarding is open/);
  assert.match(onboardingHarness, /closing onboarding should restore focus/);
  assert.equal(pkg.scripts['check:onboarding-ui'], 'electron scripts/check-onboarding-ui.js');
});

test('onboarding honors reduced motion and constrains resizable compact layouts', () => {
  assert.match(styles, /prefers-reduced-motion:\s*reduce[\s\S]*#onboard[\s\S]*\.ob-orbit::before/);
  assert.match(styles, /@media \(max-width:\s*560px\)[\s\S]*\.ob-footer[\s\S]*grid-template-rows:\s*auto auto/);
  assert.match(main, /minWidth:\s*500/);
  assert.match(main, /minHeight:\s*480/);
});

test('onboarding footer stays compact and uses rounded navigation controls', () => {
  assert.match(styles, /\.ob-footer\s*\{[^}]*min-height:\s*54px[^}]*padding:\s*0 16px 0 20px/);
  assert.match(styles, /\.ob-ghost\s*\{[^}]*min-height:\s*34px[^}]*border-radius:\s*999px/);
  assert.match(styles, /\.ob-primary\s*\{[^}]*min-width:\s*96px[^}]*min-height:\s*38px[^}]*border-radius:\s*999px/);
  assert.match(styles, /@media \(max-width:\s*560px\)[\s\S]*\.ob-footer\s*\{[^}]*min-height:\s*70px/);
});

test('permission recovery restart action is an intentional rounded glass control', () => {
  assert.match(renderer, /restart\.className = 'ob-restart'/);
  assert.match(renderer, /obPermissionStatus\.className = 'ob-permission-status denied has-action'/);
  assert.match(styles, /\.ob-restart\s*\{[^}]*border-radius:\s*999px[^}]*background:\s*rgba\(255,255,255,0\.08\)/);
  assert.match(styles, /\.ob-permission-status\.has-action\s*\{[^}]*display:\s*flex[^}]*align-items:\s*center/);
});

test('permission actions expose optionality and visible text states', () => {
  assert.match(renderer, /Each permission is optional/);
  assert.match(renderer, /const browserManagedPermissions = volyxLens\.platform !== 'darwin'/);
  assert.match(renderer, /microphone: \{ text: browserManagedPermissions \? 'Ask on use' : 'Not requested'/);
  assert.match(renderer, /trailing\.className = `ob-permission-state \$\{state\.className\}`/);
  for (const state of ['Requesting…', 'Granted', 'Needs settings', 'Access blocked', 'Unavailable', 'Request failed']) {
    assert.match(renderer, new RegExp(state));
  }
  assert.match(styles, /\.ob-permission-state\.granted/);
  assert.match(styles, /\.ob-permission-state\.denied/);
});

test('permission request crosses a narrow invoke IPC boundary', () => {
  assert.match(preload, /requestPermission:\s*\(kind\)\s*=>\s*ipcRenderer\.invoke\('permissions:request', kind\)/);
  assert.match(main, /handleTrusted\('permissions:request'/);
});

test('development permission mismatch does not offer an ineffective relaunch', () => {
  assert.match(main, /mediaPermissionStatus\(String\(kind \|\| ''\)/);
  assert.match(main, /isPackaged:\s*app\.isPackaged/);
  assert.match(renderer, /result\.developmentClient/);
  assert.match(renderer, /npm start/i);
  assert.match(renderer, /separate from Volyx Lens\.app/i);
});

test('application declares only permissions it actually requests', () => {
  assert.equal(pkg.build.mac.extendInfo.NSCameraUsageDescription, undefined);
  assert.match(pkg.build.mac.extendInfo.NSMicrophoneUsageDescription, /microphone/i);
  assert.match(pkg.build.mac.extendInfo.NSScreenCaptureUsageDescription, /screen/i);
  assert.doesNotMatch(html, /camera permission/i);
});

test('replayable tutorial covers channels, task context, auto-assist, smart toggle, and local vs cloud STT', () => {
  assert.match(renderer, /stepLabel: 'Channels'/);
  assert.match(renderer, /You · Mic/);
  assert.match(renderer, /Them · System/);
  assert.match(renderer, /stepLabel: 'Task context'/);
  assert.match(renderer, /⌘⇧C/);
  assert.match(renderer, /duplicate captures are folded together/);
  assert.match(renderer, /stepLabel: 'Auto-assist'/);
  assert.match(renderer, /stepLabel: 'Smart toggle'/);
  assert.match(renderer, /fast.*model|fast.*model/);
  assert.match(renderer, /exact model IDs for each tier, including on custom OpenAI-compatible endpoints like Ollama/);
  assert.match(renderer, /stepLabel: 'Transcription'/);
  assert.match(renderer, /Local whisper/);
  assert.match(renderer, /Cloud STT/);
  assert.match(renderer, /transcribed in memory and never written to disk/);
  assert.match(renderer, /function updateSmartToggleModelIds\(\)/);
  assert.match(renderer, /smartBtn\.title = `Smart/);
  assert.match(renderer, /smartBtn\.setAttribute\('aria-label', `Smart toggle/);
  assert.match(renderer, /firstRun: false/);
  assert.match(renderer, /obSteps = full \? OB_STEPS : OB_STEPS\.filter\(\(step\) => step\.firstRun !== false\);/);
  assert.match(renderer, /\$\('#logo-btn'\)\.addEventListener\('click', \(\) => \{ obReplay = true; showOnboard\(\{ full: true \}\)/);
  assert.match(renderer, /obReplay/);
  assert.match(renderer, /finalStep \? \(obFromSettings \|\| obReplay \? 'Done' : \(providerReady \? 'Start using Lens' : 'Finish setup'\)\)/);
  assert.match(renderer, /obResumeAfterSettings = true;\n        obScrim\.classList\.add\('hidden'\);\n        await openSettings\(\);/);
  assert.doesNotMatch(renderer, /if \(await finishOnboard\(\{ restoreFocus: false, keepModalState: true \}\)\) await openSettings\(\);/);
  assert.match(renderer, /Screen Recording is allowed now\. macOS applies it after the app restarts\./);
  assert.match(renderer, /No AI provider is configured yet/);
});

test('browser-managed microphone permission is described as ask-on-use, not unavailable', () => {
  const renderer = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(renderer, /volyxLens\.platform !== 'darwin' && result\.status === 'not-determined'/);
  assert.match(renderer, /setPermissionState\(kind, 'Ask on use', ''\)/);
});

function extractedFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const next = source.slice(start + 1).match(/\n[ \t]*function\s+/);
  return source.slice(start, next ? start + 1 + next.index : source.length);
}

test('screen-capture guidance names macOS settings only on macOS', () => {
  const source = extractedFunction(main, 'screenCapturePermissionGuidance');
  const linux = vm.runInNewContext(`${source}\nscreenCapturePermissionGuidance();`, { process: { platform: 'linux' } });
  const macos = vm.runInNewContext(`${source}\nscreenCapturePermissionGuidance();`, { process: { platform: 'darwin' } });

  assert.match(linux, /display-capture availability/i);
  assert.doesNotMatch(linux, /System Settings|macOS/);
  assert.match(macos, /System Settings/);
});

test('live microphone denial guidance is platform-specific', () => {
  const source = extractedFunction(renderer, 'microphonePermissionDeniedMessage');
  const linux = vm.runInNewContext(`${source}\nmicrophonePermissionDeniedMessage();`, { volyxLens: { platform: 'linux' } });
  const macos = vm.runInNewContext(`${source}\nmicrophonePermissionDeniedMessage();`, { volyxLens: { platform: 'darwin' } });

  assert.match(linux, /browser or operating system prompt/i);
  assert.doesNotMatch(linux, /System Settings|macOS/);
  assert.match(macos, /System Settings → Privacy & Security → Microphone/);
  assert.match(renderer, /volyxLens\.platform === 'darwin' && permission\.developmentClient/);
  assert.match(main, /if \(process\.platform !== 'darwin'\) return \{ ok: false, error: 'unsupported' \}/);
});
