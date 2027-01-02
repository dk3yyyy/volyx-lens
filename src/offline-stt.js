const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { WhisperServerSession } = require('./whisper-server-session');
const { normalizeWhisperLanguage } = require('./whisper-language');

const MAX_TRANSCRIPT_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_CHARACTERS = 20000;
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_CHILD_LIFETIME_MS = (timeoutMs) => Math.max(timeoutMs * 2, 60000);
const activeChildren = new Map();
const pendingJobs = new Set();
let cancellationGeneration = 0;
let offlineQueue = Promise.resolve();
let whisperSession = null;

function offlineError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateOfflineConfig(env = process.env) {
  // Two backends: the CLI adapter (spawn per job) or a persistent whisper
  // server (one process for the whole capture session). The server mode is
  // chosen by setting VOLYX_LENS_WHISPER_SERVER instead of the CLI path.
  const serverExecutable = String(env.VOLYX_LENS_WHISPER_SERVER || '').trim();
  const executable = serverExecutable || String(env.VOLYX_LENS_WHISPER_CLI || '').trim();
  const model = String(env.VOLYX_LENS_WHISPER_MODEL || '').trim();
  if (!executable || !model) return { ready: false, error: 'Set VOLYX_LENS_WHISPER_CLI and VOLYX_LENS_WHISPER_MODEL (or VOLYX_LENS_WHISPER_SERVER with a model) before launching Volyx Lens.' };
  if (!path.isAbsolute(executable) || !path.isAbsolute(model)) return { ready: false, error: 'Offline transcription paths must be absolute.' };
  try {
    const resolvedExecutable = fs.realpathSync(executable);
    const resolvedModel = fs.realpathSync(model);
    const executableStat = fs.statSync(resolvedExecutable);
    const modelStat = fs.statSync(resolvedModel);
    if (!executableStat.isFile()) throw new Error('adapter is not a regular file');
    if (!modelStat.isFile()) throw new Error('model is not a regular file');
    // POSIX mode bits and the exec bit are meaningless on Windows: files there
    // are protected by ACLs, and chmod only toggles the read-only attribute.
    // Skip the world-writable and X_OK checks on a Windows host.
    if (process.platform !== 'win32') {
      fs.accessSync(resolvedExecutable, fs.constants.X_OK);
      if ((executableStat.mode & 0o002) || (modelStat.mode & 0o002)) throw new Error('adapter and model must not be world-writable');
    }
    return { ready: true, executable: resolvedExecutable, model: resolvedModel, server: !!serverExecutable };
  } catch (error) {
    return { ready: false, error: `Offline transcription is unavailable: ${error.message}` };
  }
}

async function runWhisperCli({ executable, model, wav, language = '', prompt = '', timeoutMs = DEFAULT_TIMEOUT_MS, spawnImpl = spawn, jobState = { cancelled: false } }) {
  // The audio WAV is streamed to whisper.cpp over stdin (`-f -`) so no audio
  // file is ever written to disk. Only the text transcript touches the
  // private temp directory, which is removed before this call returns.
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'volyx-lens-offline-stt-'));
  const outputPrefix = path.join(directory, 'transcript');
  const output = `${outputPrefix}.txt`;
  try {
    await fs.promises.chmod(directory, 0o700);
    if (jobState.cancelled) throw offlineError('Offline transcription was cancelled.', 'offline_cancelled');
    const args = ['-m', model, '-f', '-', '--output-txt', '--output-file', outputPrefix, '--no-timestamps'];
    const whisperLanguage = normalizeWhisperLanguage(language);
    if (whisperLanguage) args.push('-l', whisperLanguage);
    // Seed the recognizer with expected domain terms to reduce mis-spelling of
    // model names, product names, and acronyms (whisper.cpp --prompt).
    if (prompt) args.push('--prompt', prompt);
    return await new Promise((resolve, reject) => {
      const child = spawnImpl(executable, args, {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
        env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' },
      });
      const childState = jobState;
      childState.timedOut = false;
      childState.maxLifetime = MAX_CHILD_LIFETIME_MS(timeoutMs);
      activeChildren.set(child, childState);
      let stderrBytes = 0;
      let settled = false;
      let timer = null;
      let maxLifetimeTimer = null;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(maxLifetimeTimer);
        activeChildren.delete(child);
        callback(value);
      };
      if (child.stdin) {
        child.stdin.once('error', () => {});
        child.stdin.write(wav);
        child.stdin.end();
      }
      child.stderr.on('data', (chunk) => { stderrBytes = Math.min(65536, stderrBytes + chunk.length); });
      timer = setTimeout(() => {
        childState.timedOut = true;
        child.kill('SIGKILL');
      }, Math.max(1000, Math.min(300000, timeoutMs)));
      maxLifetimeTimer = setTimeout(() => {
        if (!settled) {
          child.kill('SIGKILL');
          finish(reject, offlineError('Offline transcription exceeded maximum lifetime.', 'offline_timeout'));
        }
      }, childState.maxLifetime);
      if (maxLifetimeTimer.unref) maxLifetimeTimer.unref();
      child.once('error', (error) => finish(reject, offlineError(error.message, 'offline_spawn_failed')));
      child.once('close', async (code) => {
        if (settled) return;
        if (childState.cancelled) return finish(reject, offlineError('Offline transcription was cancelled.', 'offline_cancelled'));
        if (childState.timedOut) return finish(reject, offlineError('Offline transcription timed out.', 'offline_timeout'));
        if (code !== 0) return finish(reject, offlineError(`Offline transcription failed with exit code ${code}${stderrBytes ? ' (adapter reported an error)' : ''}.`, 'offline_exit'));
        try {
          const stat = await fs.promises.stat(output);
          if (stat.size > MAX_TRANSCRIPT_BYTES) throw offlineError('Offline transcript exceeded the 64 KiB safety limit.', 'offline_output_oversized');
          const text = (await fs.promises.readFile(output, 'utf8')).trim();
          if (text.includes('\0') || text.length > MAX_TRANSCRIPT_CHARACTERS) throw offlineError('Offline transcript output was invalid or oversized.', 'offline_output_invalid');
          finish(resolve, text);
        } catch (error) { finish(reject, error); }
      });
    });
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

async function transcribeOffline(wav, { env = process.env, language = '', prompt = '', timeoutMs, spawnImpl, sessionFactory } = {}) {
  const config = validateOfflineConfig(env);
  if (!config.ready) throw offlineError(config.error, 'offline_not_configured');
  const generation = cancellationGeneration;
  const jobState = { cancelled: false, timedOut: false };
  pendingJobs.add(jobState);
  const job = offlineQueue.catch(() => {}).then(async () => {
    if (jobState.cancelled || generation !== cancellationGeneration) throw offlineError('Offline transcription was cancelled.', 'offline_cancelled');
    const text = config.server
      ? await transcribeViaServer(wav, { config, language, prompt, sessionFactory })
      : await runWhisperCli({ ...config, wav, language, prompt, timeoutMs, spawnImpl, jobState });
    // A cancel that landed while the job was finishing must not let its audio
    // travel any further down the STT chain.
    if (jobState.cancelled || generation !== cancellationGeneration) {
      throw offlineError('Offline transcription was cancelled.', 'offline_cancelled');
    }
    return text;
  }).finally(() => pendingJobs.delete(jobState));
  offlineQueue = job.catch(() => {});
  return job;
}

function cancelOfflineTranscriptions() {
  cancellationGeneration += 1;
  for (const state of pendingJobs) state.cancelled = true;
  for (const [child, state] of activeChildren) {
    state.cancelled = true;
    child.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (activeChildren.has(child)) child.kill('SIGKILL');
    }, 1000);
    if (timer.unref) timer.unref();
  }
  if (whisperSession) {
    whisperSession.stop().catch(() => {});
    whisperSession = null;
  }
}

/** Lazily start (or reuse) the persistent whisper server and transcribe one WAV. */
async function transcribeViaServer(wav, { config, language, prompt, sessionFactory }) {
  const generation = cancellationGeneration;
  if (!whisperSession || !whisperSession.running) {
    if (whisperSession) await whisperSession.stop().catch(() => {});
    // A cancel that landed while the old session was stopping must not go on
    // to construct and start a fresh server.
    if (generation !== cancellationGeneration) {
      throw offlineError('Offline transcription was cancelled.', 'offline_cancelled');
    }
    const session = sessionFactory
      ? sessionFactory(config)
      : new WhisperServerSession({ executable: config.executable, modelPath: config.model });
    whisperSession = session;
    try {
      await session.start();
    } catch (error) {
      if (whisperSession === session) whisperSession = null;
      if (generation !== cancellationGeneration) {
        throw offlineError('Offline transcription was cancelled.', 'offline_cancelled');
      }
      throw error;
    }
    // A cancel that landed while the server was starting stops this session in
    // place; transcribing on it would fail on a lost session instead of
    // reporting the cancellation.
    if (generation !== cancellationGeneration || whisperSession !== session || !session.running) {
      session.stop().catch(() => {});
      if (whisperSession === session) whisperSession = null;
      throw offlineError('Offline transcription was cancelled.', 'offline_cancelled');
    }
  }
  const session = whisperSession;
  let text;
  try {
    text = await session.transcribe(wav, { language, prompt });
  } catch (error) {
    // cancelOfflineTranscriptions() stops the server while /inference is in
    // flight, so the transport failure surfaces as whisper_session_lost. Report
    // the cancellation instead, or the STT chain would retry the same audio on
    // a cloud provider after the user already pressed Stop.
    if (generation !== cancellationGeneration) {
      throw offlineError('Offline transcription was cancelled.', 'offline_cancelled');
    }
    throw error;
  }
  if (generation !== cancellationGeneration) {
    throw offlineError('Offline transcription was cancelled.', 'offline_cancelled');
  }
  return text;
}

module.exports = {
  validateOfflineConfig,
  runWhisperCli,
  transcribeOffline,
  cancelOfflineTranscriptions,
  DEFAULT_TIMEOUT_MS,
  MAX_TRANSCRIPT_BYTES,
  MAX_TRANSCRIPT_CHARACTERS,
};
