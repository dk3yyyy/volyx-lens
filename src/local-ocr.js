const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_STDOUT_BYTES = 512 * 1024;
const MAX_TEXT_CHARACTERS = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;

// Short, fixed explanations for every reason local OCR can report. The UI shows
// these verbatim, so they must stay path-free and never echo helper stderr or any
// other string that came off the filesystem.
const OCR_REASON_LABELS = Object.freeze(Object.assign(Object.create(null), {
  unsupported_platform: 'not available on this platform',
  helper_missing: 'helper not installed in this build',
  tesseract_missing: 'Tesseract is not installed',
  unsafe_helper: 'helper failed its safety check',
  spawn_failed: 'helper could not start',
  timeout: 'helper timed out',
  output_oversized: 'helper returned too much data',
  helper_reported_error: 'helper reported an error',
  helper_exit: 'helper stopped unexpectedly',
  invalid_output: 'helper returned unreadable output',
  invalid_image: 'screen image could not be read',
  internal_error: 'recognition failed unexpectedly',
}));
const OCR_REASON_FALLBACK = 'reason not reported';

// Map an internal reason code to one stable user-facing clause. Unknown codes
// (including prototype keys) get the neutral fallback instead of being echoed.
function ocrReasonLabel(reason) {
  const key = typeof reason === 'string' ? reason.trim() : '';
  return OCR_REASON_LABELS[key] || OCR_REASON_FALLBACK;
}

function decodeImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') throw new Error('invalid_image');
  const match = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(dataUrl);
  if (!match) throw new Error('invalid_image');
  const image = Buffer.from(match[1].replace(/[\r\n]/g, ''), 'base64');
  if (!image.length || image.length > MAX_IMAGE_BYTES) throw new Error('invalid_image');
  return image;
}

function resolveVisionHelper({ app = null, resourcesPath = process.resourcesPath, projectDir = path.resolve(__dirname, '..') } = {}) {
  return app && app.isPackaged
    ? path.join(resourcesPath, 'native', 'volyx-lens-vision-ocr')
    : path.join(projectDir, 'native-bin', 'volyx-lens-vision-ocr');
}

function hasUnsafeHelperSymlink(helperPath) {
  try {
    if (fs.lstatSync(helperPath).isSymbolicLink()) return true;
    if (fs.lstatSync(path.dirname(path.resolve(helperPath))).isSymbolicLink()) return true;
    return fs.lstatSync(fs.realpathSync(helperPath)).isSymbolicLink();
  } catch {
    return false;
  }
}

// Execution is only as trustworthy as the file and the directory holding it.
// Root-owned system binaries and files owned by the current user are trusted;
// anything owned by another local user could be swapped in by that user.
function ownerIsTrusted(stat) {
  if (typeof process.getuid !== 'function') return true;
  const uid = process.getuid();
  return stat.uid === uid || stat.uid === 0;
}

// Group- or world-writable files and directories can be replaced by another
// local user. POSIX mode bits are meaningless on Windows hosts.
function permissionsAreSafe(stat) {
  if (process.platform === 'win32') return true;
  return (stat.mode & 0o022) === 0;
}

function parentDirectoryIsSafe(filePath) {
  try {
    const parent = fs.lstatSync(path.dirname(path.resolve(filePath)));
    return parent.isDirectory() && permissionsAreSafe(parent) && ownerIsTrusted(parent);
  } catch {
    return false;
  }
}

function validateVisionHelper(helperPath, platform = process.platform) {
  if (platform !== 'darwin') return { ready: false, reason: 'unsupported_platform' };
  try {
    // Reject when the helper itself or its containing dir (e.g. native-bin) is
    // a symlink, so a swapped link cannot redirect the privileged helper. This
    // is scoped to the helper + parent dir: a root-anchored walk such as
    // identity-migration's hasSymlinkComponent would also flag benign system
    // links like /var -> private/var on macOS.
    if (hasUnsafeHelperSymlink(helperPath)) return { ready: false, reason: 'unsafe_helper' };
    const resolved = fs.realpathSync(helperPath);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return { ready: false, reason: 'unsafe_helper' };
    // POSIX mode bits and the exec bit are meaningless on Windows hosts.
    if (process.platform !== 'win32') {
      fs.accessSync(resolved, fs.constants.X_OK);
      if (!permissionsAreSafe(stat) || !ownerIsTrusted(stat)) return { ready: false, reason: 'unsafe_helper' };
      if (!parentDirectoryIsSafe(resolved)) return { ready: false, reason: 'unsafe_helper' };
    }
    return { ready: true, helper: resolved };
  } catch {
    return { ready: false, reason: 'helper_missing' };
  }
}

// Linux local OCR prefers the bundled Tesseract, then falls back to a system
// binary. An explicit override wins ahead of both. System candidates are found
// through VOLYX_LENS_TESSERACT_BIN, PATH, then the usual install locations. No
// shell is involved.
const TESSERACT_CANDIDATE_PATHS = Object.freeze([
  '/usr/bin/tesseract',
  '/usr/local/bin/tesseract',
  '/bin/tesseract',
]);

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Shared validation for Tesseract binaries. The helper and its containing
// directory must not be symlinks, must be owned by the current user or root,
// and must not be group/world writable.
function inspectTesseractHelper(tesseractPath) {
  if (!tesseractPath) return { ready: false, reason: 'tesseract_missing' };
  try {
    if (hasUnsafeHelperSymlink(tesseractPath)) return { ready: false, reason: 'unsafe_helper' };
    const resolved = fs.realpathSync(tesseractPath);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return { ready: false, reason: 'tesseract_missing' };
    fs.accessSync(resolved, fs.constants.X_OK);
    if (process.platform !== 'win32' && (!permissionsAreSafe(stat) || !ownerIsTrusted(stat))) {
      return { ready: false, reason: 'unsafe_helper' };
    }
    if (!parentDirectoryIsSafe(resolved)) return { ready: false, reason: 'unsafe_helper' };
    return { ready: true, helper: resolved, engine: 'tesseract' };
  } catch {
    return { ready: false, reason: 'tesseract_missing' };
  }
}

function inspectBundleDirectory(dirPath) {
  try {
    const stat = fs.lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return 'unsafe';
    if (!permissionsAreSafe(stat) || !ownerIsTrusted(stat)) return 'unsafe';
    return 'safe';
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'missing' : 'unsafe';
  }
}

function inspectBundleFile(filePath) {
  try {
    if (hasUnsafeHelperSymlink(filePath)) return 'unsafe';
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return 'unsafe';
    if (!permissionsAreSafe(stat) || !ownerIsTrusted(stat)) return 'unsafe';
    if (!parentDirectoryIsSafe(filePath)) return 'unsafe';
    return 'safe';
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'missing' : 'unsafe';
  }
}

// Tesseract loads every shared library it needs from the directory on
// LD_LIBRARY_PATH, so each entry there must be as trustworthy as the helper
// itself. The same applies to tessdata, which Tesseract reads for language
// data. Bundle directories are flat; symlinks and nested entries are rejected.
function inspectBundleEntries(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath);
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'missing' : 'unsafe';
  }
  for (const entry of entries) {
    const state = inspectBundleFile(path.join(dirPath, entry));
    if (state !== 'safe') return state;
  }
  return 'safe';
}

function resolveTesseractHelper({ tesseractPath, env = process.env, candidatePaths = TESSERACT_CANDIDATE_PATHS } = {}) {
  if (typeof tesseractPath === 'string' && tesseractPath) return tesseractPath;
  const override = env && typeof env.VOLYX_LENS_TESSERACT_BIN === 'string' ? env.VOLYX_LENS_TESSERACT_BIN : '';
  if (override) return override;
  const pathEnv = env && typeof env.PATH === 'string' ? env.PATH : '';
  const candidates = [];
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue;
    const candidate = path.join(dir, 'tesseract');
    if (isExecutableFile(candidate)) candidates.push(candidate);
  }
  for (const candidate of candidatePaths) {
    if (isExecutableFile(candidate)) candidates.push(candidate);
  }
  // Prefer the first candidate that also passes the safety checks. Keep an
  // unsafe executable as a last resort so validation can report why it was
  // rejected instead of claiming Tesseract is missing.
  return candidates.find((candidate) => inspectTesseractHelper(candidate).ready) || candidates[0] || null;
}

function validateTesseractHelper(tesseractPath, platform = process.platform) {
  if (platform !== 'linux') return { ready: false, reason: 'unsupported_platform' };
  return inspectTesseractHelper(tesseractPath);
}

// The bundled Tesseract shipped inside the Linux AppImage: native/tesseract/
// under Resources when packaged, native-bin/tesseract/ in a dev checkout.
// It needs its own libraries and tessdata, so the spawn environment carries
// LD_LIBRARY_PATH and TESSDATA_PREFIX pointing at the bundle.
function resolveBundledTesseractHelper({ app = null, resourcesPath = process.resourcesPath, projectDir = path.resolve(__dirname, '..') } = {}) {
  const bundle = app && app.isPackaged
    ? path.join(resourcesPath, 'native', 'tesseract')
    : path.join(projectDir, 'native-bin', 'tesseract');
  return {
    bundle,
    helper: path.join(bundle, 'tesseract'),
    lib: path.join(bundle, 'lib'),
    tessdata: path.join(bundle, 'tessdata'),
  };
}

function validateBundledTesseractHelper(bundle, platform = process.platform) {
  if (platform !== 'linux') return { ready: false, reason: 'unsupported_platform' };
  try {
    const helper = inspectTesseractHelper(bundle.helper);
    if (!helper.ready) return { ready: false, reason: helper.reason === 'unsafe_helper' ? 'unsafe_helper' : 'tesseract_missing' };
    // LD_LIBRARY_PATH and TESSDATA_PREFIX point at these directories, so a
    // writable directory lets another local user swap in a shared library or
    // traineddata.
    if (bundle.lib) {
      const lib = inspectBundleDirectory(bundle.lib);
      if (lib === 'unsafe') return { ready: false, reason: 'unsafe_helper' };
      if (lib === 'safe') {
        const libraries = inspectBundleEntries(bundle.lib);
        if (libraries === 'unsafe') return { ready: false, reason: 'unsafe_helper' };
        if (libraries === 'missing') return { ready: false, reason: 'tesseract_missing' };
      }
    }
    const tessdata = inspectBundleDirectory(bundle.tessdata);
    if (tessdata === 'unsafe') return { ready: false, reason: 'unsafe_helper' };
    if (tessdata === 'missing') return { ready: false, reason: 'tesseract_missing' };
    const tessdataEntries = inspectBundleEntries(bundle.tessdata);
    if (tessdataEntries === 'unsafe') return { ready: false, reason: 'unsafe_helper' };
    if (tessdataEntries === 'missing') return { ready: false, reason: 'tesseract_missing' };
    const traineddata = inspectBundleFile(path.join(bundle.tessdata, 'eng.traineddata'));
    if (traineddata === 'unsafe') return { ready: false, reason: 'unsafe_helper' };
    if (traineddata === 'missing') return { ready: false, reason: 'tesseract_missing' };
    return {
      ready: true,
      helper: helper.helper,
      engine: 'tesseract',
      extraEnv: {
        LD_LIBRARY_PATH: bundle.lib,
        TESSDATA_PREFIX: bundle.tessdata,
      },
    };
  } catch {
    return { ready: false, reason: 'tesseract_missing' };
  }
}

function cleanText(value) {
  return String(value || '')
    .replace(/\0/g, '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, MAX_TEXT_CHARACTERS);
}

function runOcrHelper({ helper, args = [], image, spawnImpl = spawn, timeoutMs = DEFAULT_TIMEOUT_MS, activeChildren = new Map(), jobState = { cancelled: false }, parseStdout, extraEnv = {} }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(helper, args, {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          HOME: process.env.HOME || '',
          LANG: process.env.LANG || 'en_US.UTF-8',
          ...extraEnv,
          // A bundled helper's libraries must win over any system copy of the
          // same name, so its lib directory goes first, not last.
          ...(extraEnv.LD_LIBRARY_PATH
            ? { LD_LIBRARY_PATH: [extraEnv.LD_LIBRARY_PATH, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') }
            : {}),
        },
      });
    } catch {
      resolve({ status: 'unavailable', reason: 'spawn_failed' });
      return;
    }
    activeChildren.set(child, jobState);
    let stdout = Buffer.alloc(0);
    let stdoutOversized = false;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve(result);
    };
    child.stdout.on('data', (chunk) => {
      if (stdoutOversized) return;
      if (stdout.length + chunk.length > MAX_STDOUT_BYTES) {
        stdoutOversized = true;
        child.kill('SIGKILL');
        return;
      }
      stdout = Buffer.concat([stdout, chunk]);
    });
    child.stderr.on('data', (chunk) => { stderrBytes = Math.min(65536, stderrBytes + chunk.length); });
    child.once('error', () => finish({ status: 'unavailable', reason: 'spawn_failed' }));
    child.once('close', (code) => {
      if (jobState.cancelled) return finish({ status: 'cancelled' });
      if (timedOut) return finish({ status: 'failed', reason: 'timeout' });
      if (stdoutOversized) return finish({ status: 'failed', reason: 'output_oversized' });
      if (code !== 0) return finish({ status: 'failed', reason: stderrBytes ? 'helper_reported_error' : 'helper_exit' });
      try {
        return finish(parseStdout(stdout));
      } catch {
        return finish({ status: 'failed', reason: 'invalid_output' });
      }
    });
    child.stdin.once('error', () => {});
    child.stdin.end(image);
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, Math.max(1000, Math.min(60000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS)));
    if (timer.unref) timer.unref();
  });
}

function runVisionHelper(options) {
  return runOcrHelper({
    ...options,
    args: [],
    parseStdout: (stdout) => {
      const payload = JSON.parse(stdout.toString('utf8'));
      if (!payload || payload.ok !== true || typeof payload.text !== 'string') throw new Error('invalid_output');
      return { status: 'ready', text: cleanText(payload.text), truncated: payload.truncated === true || payload.text.length > MAX_TEXT_CHARACTERS };
    },
  });
}

// Tesseract reads the image from stdin and writes plain recognised text to
// stdout: `tesseract stdin stdout --psm 6`. --psm 6 assumes a uniform block
// of text, which is what a screen capture usually is. Anything on stderr is
// counted but never returned, exactly like the Vision helper.
function runTesseractHelper(options) {
  return runOcrHelper({
    ...options,
    args: ['stdin', 'stdout', '--psm', '6'],
    parseStdout: (stdout) => {
      const text = stdout.toString('utf8');
      return { status: 'ready', text: cleanText(text), truncated: text.length > MAX_TEXT_CHARACTERS };
    },
  });
}

// A missing candidate can sit ahead of a rejected one (for example, no bundled
// Tesseract but a system helper that failed its safety check). Prefer a ready
// candidate, then a safety failure, so the UI does not claim Tesseract is
// simply not installed when a helper was found and rejected.
function pickOcrCandidate(candidates) {
  return candidates.find((candidate) => candidate.ready)
    || candidates.find((candidate) => candidate.reason === 'unsafe_helper')
    || candidates[0];
}

function createLocalOcr({
  platform = process.platform,
  helperPath,
  tesseractPath,
  bundledTesseract,
  candidatePaths = TESSERACT_CANDIDATE_PATHS,
  env = process.env,
  app = null,
  resourcesPath = process.resourcesPath,
  projectDir = path.resolve(__dirname, '..'),
  spawnImpl = spawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const resolvedPath = helperPath || resolveVisionHelper({ app, resourcesPath, projectDir });
  const resolvedTesseract = resolveTesseractHelper({ tesseractPath, env, candidatePaths });
  const activeChildren = new Map();
  const pendingJobs = new Set();
  const queuedJobs = [];
  let generation = 0;
  let running = false;

  function validateOcrHelper() {
    if (platform === 'darwin') {
      const config = validateVisionHelper(resolvedPath, platform);
      return [{ ready: config.ready, engine: config.ready ? 'macos-vision' : null, reason: config.ready ? null : config.reason, helper: config.helper || null, extraEnv: {} }];
    }
    if (platform === 'linux') {
      const candidates = [];
      const helperIndexes = new Map();
      const addCandidate = (config) => {
        if (!config.helper) {
          candidates.push(config);
          return;
        }
        const existingIndex = helperIndexes.get(config.helper);
        if (existingIndex === undefined) {
          helperIndexes.set(config.helper, candidates.length);
          candidates.push(config);
          return;
        }
        // The same realpath can be reached through an explicit override and the
        // bundled candidate. Keep the first candidate's priority, but retain any
        // bundle-specific environment instead of silently dropping it.
        const existing = candidates[existingIndex];
        const ready = existing.ready || config.ready;
        candidates[existingIndex] = {
          ...existing,
          ready,
          engine: ready ? existing.engine || config.engine : null,
          reason: ready ? null : existing.reason || config.reason,
          extraEnv: { ...existing.extraEnv, ...config.extraEnv },
        };
      };
      // An explicit override wins, then the bundled engine, then the system
      // one. Each distinct candidate is tried in order when recognising, so a
      // bundled binary that cannot start on a given machine falls through to a
      // system Tesseract instead of failing the capture outright.
      if (tesseractPath) {
        const config = validateTesseractHelper(tesseractPath, platform);
        addCandidate({ ready: config.ready, engine: config.ready ? 'tesseract' : null, reason: config.ready ? null : config.reason, helper: config.helper || null, extraEnv: {} });
      }
      const bundled = bundledTesseract === null
        ? { ready: false, reason: 'tesseract_missing' }
        : validateBundledTesseractHelper(
          typeof bundledTesseract === 'string'
            ? { bundle: bundledTesseract, helper: path.join(bundledTesseract, 'tesseract'), lib: path.join(bundledTesseract, 'lib'), tessdata: path.join(bundledTesseract, 'tessdata') }
            : resolveBundledTesseractHelper({ app, resourcesPath, projectDir }),
          platform,
        );
      addCandidate({ ready: bundled.ready, engine: bundled.ready ? 'tesseract' : null, reason: bundled.ready ? null : bundled.reason, helper: bundled.helper || null, extraEnv: bundled.extraEnv || {} });
      const system = validateTesseractHelper(resolvedTesseract, platform);
      addCandidate({ ready: system.ready, engine: system.ready ? 'tesseract' : null, reason: system.ready ? null : system.reason, helper: system.helper || null, extraEnv: {} });
      return candidates;
    }
    return [{ ready: false, engine: null, reason: 'unsupported_platform', helper: null, extraEnv: {} }];
  }

  function availability() {
    const candidates = validateOcrHelper();
    const config = pickOcrCandidate(candidates);
    return { available: config.ready, engine: config.engine, reason: config.reason };
  }

  async function pump() {
    if (running) return;
    const queued = queuedJobs.shift();
    if (!queued) return;
    running = true;
    pendingJobs.add(queued.state);
    let result;
    if (queued.state.cancelled || queued.generation !== generation) {
      result = { status: 'cancelled' };
    } else {
      const allCandidates = validateOcrHelper();
      const candidates = allCandidates.filter((candidate) => candidate.ready);
      if (!candidates.length) {
        result = { status: 'unavailable', reason: pickOcrCandidate(allCandidates).reason };
      } else {
        let image;
        try { image = decodeImageDataUrl(queued.dataUrl); }
        catch { result = { status: 'failed', reason: 'invalid_image' }; }
        if (image) {
          // Try each ready candidate in order; a helper that fails to start
          // or reports an error falls through to the next one.
          for (const candidate of candidates) {
            const runOptions = { helper: candidate.helper, image, spawnImpl, timeoutMs, activeChildren, jobState: queued.state, extraEnv: candidate.extraEnv };
            result = candidate.engine === 'tesseract'
              ? await runTesseractHelper(runOptions)
              : await runVisionHelper(runOptions);
            if (result.status === 'ready' || result.status === 'cancelled') break;
          }
        }
      }
    }
    pendingJobs.delete(queued.state);
    running = false;
    queued.resolve(result);
    setImmediate(pump);
  }

  function recognize(dataUrl, { jobId = null } = {}) {
    return new Promise((resolve) => {
      queuedJobs.push({ dataUrl, resolve, generation, state: { cancelled: false, jobId } });
      pump();
    });
  }

  function cancelQueued(jobId) {
    if (!jobId) return false;
    for (let index = queuedJobs.length - 1; index >= 0; index -= 1) {
      if (queuedJobs[index].state.jobId !== jobId) continue;
      const [queued] = queuedJobs.splice(index, 1);
      queued.state.cancelled = true;
      queued.resolve({ status: 'cancelled' });
      return true;
    }
    return false;
  }

  function cancel(jobId) {
    if (!jobId) return false;
    let cancelled = cancelQueued(jobId);
    for (const [child, state] of activeChildren) {
      if (state.jobId !== jobId) continue;
      state.cancelled = true;
      child.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (activeChildren.has(child)) child.kill('SIGKILL');
      }, 1000);
      if (timer.unref) timer.unref();
      cancelled = true;
    }
    return cancelled;
  }

  function cancelAll() {
    generation += 1;
    while (queuedJobs.length) {
      const queued = queuedJobs.shift();
      queued.state.cancelled = true;
      queued.resolve({ status: 'cancelled' });
    }
    for (const state of pendingJobs) state.cancelled = true;
    for (const [child, state] of activeChildren) {
      state.cancelled = true;
      child.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (activeChildren.has(child)) child.kill('SIGKILL');
      }, 1000);
      if (timer.unref) timer.unref();
    }
  }

  return { availability, recognize, cancel, cancelQueued, cancelAll, helperPath: resolvedPath, tesseractPath: resolvedTesseract };
}

module.exports = {
  MAX_IMAGE_BYTES,
  MAX_STDOUT_BYTES,
  MAX_TEXT_CHARACTERS,
  DEFAULT_TIMEOUT_MS,
  OCR_REASON_LABELS,
  OCR_REASON_FALLBACK,
  TESSERACT_CANDIDATE_PATHS,
  ocrReasonLabel,
  decodeImageDataUrl,
  resolveVisionHelper,
  resolveTesseractHelper,
  resolveBundledTesseractHelper,
  validateVisionHelper,
  validateTesseractHelper,
  validateBundledTesseractHelper,
  runVisionHelper,
  runTesseractHelper,
  createLocalOcr,
};
