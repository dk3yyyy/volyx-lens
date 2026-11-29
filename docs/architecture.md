# Volyx Lens Architecture

Volyx Lens is an Electron application with a strict split between a privileged main process and a sandboxed renderer. This document describes the process model, the preload bridge, provider routing, and the capture pipelines.

## Process model

```
┌─────────────────────────────────────────────────────────┐
│  Main process (Node.js, no sandbox)                     │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐  │
│  │  Capture      │  │  Provider    │  │  Credential  │  │
│  │  controllers  │  │  router      │  │  vault       │  │
│  └──────┬───────┘  └──────┬───────┘  └──────────────┘  │
│         │                  │                             │
│  ┌──────┴──────────────────┴──────────────────────────┐  │
│  │  IPC handlers (ipcMain)                             │  │
│  └────────────────────────┬───────────────────────────┘  │
└───────────────────────────┼──────────────────────────────┘
                            │ contextBridge (preload.js)
┌───────────────────────────┼──────────────────────────────┐
│  Renderer process (Chromium, sandboxed)                  │
│  ┌────────────────────────┴───────────────────────────┐  │
│  │  window.volyxLens (preload bridge surface)         │  │
│  └────────────────────────┬───────────────────────────┘  │
│         │                  │                             │
│  ┌──────┴───────┐  ┌──────┴───────┐                     │
│  │  UI state    │  │  Audio worklet│                     │
│  │  (React-free)│  │  (24 kHz PCM) │                     │
│  └──────────────┘  └──────────────┘                     │
└─────────────────────────────────────────────────────────┘
```

- **Main process** (`main.js`): owns all native resources — the BrowserWindow, capture pipelines, provider clients, credential storage, and OS integrations. It never executes renderer code.
- **Renderer process** (`renderer/`): a sandboxed Chromium context with `nodeIntegration: false`, `contextIsolation: true`, and `sandbox: true`. It has no direct access to Node.js, the filesystem, or native APIs.
- **Deep links** (`src/deep-link.js`): the parser accepts only `volyxlens://updates` (or `update`), `volyxlens://release`, `volyxlens://settings` with an optional allowlisted `pane`, and `volyxlens://open`. macOS delivers a link through `open-url`, Windows and Linux through argv on `second-instance` and at launch, and `main.js` holds the newest link in a single slot until `app:renderer-ready` so a cold start still routes it.

## Preload bridge surface

The preload script (`preload.js`) is the only sanctioned channel between the two processes. It uses `contextBridge.exposeInMainWorld('volyxLens', { ... })` to expose a narrow, audited API surface:

| Category | Methods |
|---|---|
| Settings | `settingsGet`, `settingsSet` |
| Credentials | `clearCredential` |
| Personal context | `personalContextGet`, `personalContextImport`, `personalContextRemove`, `personalContextSetEnabled` |
| Local speech models | `speechModelsGet`, `speechModelDownload`, `speechModelCancelDownload`, `speechModelRemove`, `speechModelWarm`, `speechModelUnload` |
| Workspace index | `workspaceIndexGet`, `workspaceIndexAdd`, `workspaceIndexRefresh`, `workspaceIndexRebuild`, `workspaceIndexSetEnabled`, `workspaceIndexRemove` |
| Conversation | `ask`, `cancelResponse` |
| Capture | `captureToggle`, `captureStop`, `captureState`, `setDisplayCaptureIntent` |
| Session | `newSession` |
| Task context | `taskContextGet`, `taskContextList`, `taskContextCapture`, `taskContextUndo`, `taskContextRemove`, `taskContextPin`, `taskContextClear` |
| Transcript | `transcriptGet`, `transcriptSuppressedList`, `transcriptRestoreSuppressed`, `recapPlan`, `transcriptCopy`, `transcriptCopyTurn`, `transcriptClear`, `transcriptExport` |
| History | `historyList`, `historyLimits`, `historyGet`, `historyDelete`, `historyDeleteMany`, `historyUndoDelete`, `historyRestoreTrash`, `historyClear`, `historyExport`, `historyBackupAll`, `historyRestoreAll`, `historyRecap`, `historyClean`, `historyParticipant`, `historyDiscardCleaned`, `meetingMemoryList`, `meetingMemorySave`, `meetingMemoryUpdate`, `meetingMemorySetEnabled`, `meetingMemoryRemove` |
| Recovery | `recoveryGet`, `recoveryRestore`, `recoveryDiscard` |
| Diagnostics | `diagnosticsGet`, `diagnosticsCopy` |
| Clipboard | `copyText` |
| Shortcuts | `shortcutsGet`, `shortcutsRetry`, `shortcutsSet`, `shortcutsReset`, `shortcutsValidate` |
| Updates | `updateGetState`, `updateCheck`, `updateDownload`, `updateInstall`, `updateOpenReleases` |
| Provider testing | `testResponseProvider`, `providerCapability`, `testRealtime`, `startLiveTranscriptionTest`, `finishLiveTranscriptionTest`, `liveTranscriptionPcm`, `retryRealtime` |
| Permissions | `requestPermission`, `permissionStatus`, `openPermissionSettings` |
| Slide tracking | `slideTrackingClear`, `slideTrackingSetEnabled`, `slideTrackingReview` |
| Context menu | `showContextMenu` |
| Audio streaming | `micPcm`, `systemPcm` |
| Window | `setIgnoreMouse`, `setWindowCollapsed`, `setModalState`, `openPane` |
| Lifecycle | `rendererReady`, `quit`, `relaunch`, `log` |
| Events | `on(channel, cb)`, a filtered allowlist of 34 IPC channels, including `update:open` and `deeplink:open` |

The bridge exposes 112 members in total: 109 methods plus the `platform`, `audioConfig`, and `initialAccentTheme` values; the table groups the methods by purpose. Credentials are written through `settingsSet` (`apiKeyUpdates`), not a separate call.

The `on()` listener uses a strict allowlist of event channels. Any channel not in the allowlist is silently ignored, preventing the renderer from subscribing to unintended IPC traffic.

## Settings and appearance

Settings live in `src/store.js` and reach the renderer through `settingsGet` / `settingsSet`. `appearance.theme` is a closed enum (`indigo`, `sage`, `ember`) owned by `src/appearance-themes.js`; `load()` normalises a missing, corrupt, or unknown value to `sage` after the defaults merge, and `sanitizeSettingsPatch` accepts only the three ids. No arbitrary theme name or CSS can be written through IPC.

The accent is applied by a data attribute on `<html>`, which every theme block in `renderer/styles.css` keys off. To avoid a first-frame flash of Indigo on a Sage or Ember install, the main process reads the stored id before creating the window and appends `--volyx-accent=<id>` to `additionalArguments`. The sandboxed preload re-validates that argument and exposes only the resulting string as `initialAccentTheme`; `renderer/theme-boot.js` runs in the head before the stylesheet, uses the store argument on a cold start and the non-sensitive `volyx.accentTheme` paint hint only after a reload (detected with `sessionStorage`), then sets the attribute. Nothing blocks on a synchronous IPC call. Once `settingsGet` resolves, the renderer reconciles the attribute from the store, which is the authority, and writes the hint for the next reload.

Changing the radio in **Settings → Appearance** applies the attribute immediately, calls `settingsSet({ appearance: { theme } })`, and restores the previous radio, attribute, and status message if the save is rejected.

## Provider routing

Provider routing lives entirely in the main process. The renderer sends an `ask` or `transcription:*` IPC message; the main process resolves the configured provider and streams results back.

### Response routing (`src/response-router.js`)

```
createResponseRoute(settings)
  ├── primary   = createLLM({ provider: settings.provider })
  └── fallback  = createLLM({ provider: settings.fallbackProvider })  // optional

chooseInitialProvider(route, { requiresVision })
  ├── primary ready and compatible? → use primary
  ├── fallback ready and compatible? → use fallback, mark usedFallback
  └── neither → return `{ llm: null, reason: 'No compatible provider is configured.' }`

streamWithFallback({ llm, fallback, params, onFallback })
  ├── try primary.stream()
  ├── on error: if compatible fallback exists and no tokens emitted yet → fallback.stream()
  └── abort signal preserved across fallback
```

### Response providers (`src/llm.js`, `src/provider-config.js`)

12 response providers, each identified by a stable key:

| Key | SDK / path | Notes |
|---|---|---|
| `openai` | OpenAI SDK | OpenAI-compatible; also handles transcription |
| `anthropic` | Anthropic SDK | Messages API; no transcription |
| `gemini` | `@google/genai` | Also handles batch transcription |
| `azure` | OpenAI SDK (`api-key` header) | Azure Foundry; separate from Azure AI Speech |
| `deepseek` | OpenAI SDK (`baseURL`) | Vision on `deepseek-flash` only |
| `groq` | OpenAI SDK (`baseURL`) | No vision |
| `nvidia` | OpenAI SDK (`baseURL`) | `maxImagesPerRequest: 1` |
| `openrouter` | OpenAI SDK (`baseURL`) | Vision-capable |
| `ollama` | OpenAI SDK (`baseURL`) | Keyless, local |
| `opencode` | OpenAI SDK (`baseURL`) | Keyless, local; default `http://127.0.0.1:4096/v1` |
| `opencodeGo` | OpenAI SDK (`baseURL` + `x-opencode-session`) | Hosted Go subscription; default `https://opencode.ai/inference/go/openai/v1`; per-model vision allow list; 2048/4096 output floor for reasoning |
| `custom` | OpenAI SDK (`baseURL`) | User-supplied endpoint (required), key optional |

`provider-config.js` is the single source of truth for provider metadata (labels, models, vision support, base URLs). `src/llm.js` implements the streaming adapters.

### Transcription routing (`src/realtime-stt.js`, `src/stt.js`)

Realtime transcription runs on four providers. Batch transcription is a fallback chain plus legacy local Whisper and a model-registry-backed local GGUF runtime.

| Key | Mode | Notes |
|---|---|---|
| `openai` | Realtime | `gpt-realtime-whisper` model |
| `azure` | Realtime | Azure Realtime endpoint |
| `deepgram` | Realtime | Nova-3 streaming |
| `azureSpeech` | Realtime | Azure AI Speech (region-based, separate credentials) |
| `gemini` | Batch | Gemini batch transcription |
| `groq` | Batch | Groq Whisper, enabled by a Groq key rather than a separate selector |
| `local Whisper` | Offline batch | whisper.cpp server; bundled on Windows x64 and Linux x64/arm64; disabled by default |
| `local GGUF` | Offline batch or native streaming | Cross-platform desktop worker backed by pinned `transcribe.cpp`; Parakeet, Whisper large-v3-turbo, Qwen3-ASR, Cohere Transcribe, SenseVoice, and Nemotron ASR |

`REALTIME_PROVIDERS` in `provider-config.js` lists the four realtime keys. The batch fallback order lives in `src/stt.js`. Local Whisper is gated by `transcription.offlineEnabled` and needs a `whisper-server` binary. Packaging provisions the pinned whisper.cpp server for Windows x64 and Linux x64/arm64 through `scripts/prepare-whisper-runtime.js`: it downloads the pinned release (v1.9.5, nightly tag `b5454`), verifies the SHA-256 of the archive and of every extracted file, and installs the server plus its shared libraries into `native-bin/` for `electron-builder` to ship. `VOLYX_LENS_SKIP_WHISPER_RUNTIME=1` skips that step. whisper.cpp publishes no macOS server, so the legacy Local Whisper path stays off there unless `VOLYX_LENS_WHISPER_SIDECAR_BIN` points at one. The Windows build needs the Microsoft Visual C++ 2015-2022 Redistributable at runtime for that legacy server. The model is downloaded into a private cache when one is not present.

The local GGUF path is separate from the legacy whisper.cpp server:

- `src/speech-model-registry.js` is the single source of truth for model metadata, immutable Hugging Face revisions, file sizes, SHA-256 digests, language coverage, streaming capability, and license links. Adding a model does not add model-specific inference branches.
- `src/speech-model-artifact-store.js` downloads only on explicit request, writes into `~/.volyx-lens/speech-models/<model>/<revision>/`, verifies the pinned size and digest, installs atomically, and supports cancellation and removal across all cached revisions. The worker verifies the full digest again before loading.
- `src/speech-worker.js` owns the JSON-lines worker process and lifecycle. `native/speech-worker/src/main.rs` uses the pinned `transcribe.cpp` runtime for model loading, warm-up, batch inference, streaming feed/finalize, and unload.
- `src/local-speech-stream-manager.js` routes **You** and **Them** PCM independently. Parakeet and Nemotron expose native streaming. For two-channel streaming, the app attempts a separate model session per channel; if the second session cannot load, buffered audio is preserved for one-model local batch fallback. Each channel holds a 10-second lease that refreshes on audio or an explicit heartbeat; an idle channel is cancelled with `speech_stream_lease_expired` instead of holding its model forever. Undelivered audio is bounded at 120 seconds per channel (further audio is refused with `speech_stream_backlog_exceeded`), and `stream-finish` settles within 3 seconds or the channel is cancelled so Stop cannot hang. A runtime stream failure cancels active streams, reports a transcript gap, and switches to that batch path.
- `scripts/build-speech-worker.js` builds the packaged worker for macOS x64/arm64, Windows x64, and Linux x64/arm64. CPU builds disable host-native SIMD and system BLAS; macOS enables Metal, while Windows/Linux Vulkan is an explicit source-build option.
- The worker exposes `hardware-info` and accepts `auto`, `cpu`, or `gpu` backend preferences. Auto uses the best compiled backend; an unavailable requested GPU or a batch warm-up/inference OOM retries once on CPU. The fallback is cached for the loaded model so CPU-only systems do not reload between utterances, and Settings reports the active backend/fallback.
- `scripts/verify-speech-worker-package.js` inspects ELF/PE/Mach-O architecture, rejects unsafe POSIX permissions, and runs the packaged worker's model-free self-test whenever the host matches the target.
- Silero VAD v6.2 runs on the CPU inside the native worker for batch speech gating. Its pinned artifact is downloaded with a transcription model; RMS remains the fallback when the detector or worker is unavailable.
- Each model retains its own license metadata and the Settings UI asks users to review the license. The pinned Cohere artifact is the selected public GGUF conversion; upstream model license terms still apply.

- `src/transcript-postprocess.js` applies bounded, deterministic correction rules and optional spoken-digit normalization once inside `recordTranscript()`, after the generation guard and before cross-talk detection/grouping. Configuration is snapshotted when a transcription pipeline starts; partials, diagnostics, restored drafts, imports, and exports are never reprocessed.
- Recognition vocabulary is separate from replacement rules. `src/transcript-hygiene.js` merges custom terms ahead of personal-context terms and generic seeds for provider prompts/keyterms/phrase lists where supported. Processed turns retain optional `rawText`; grouping, cross-talk removal, recovery, history, JSON export, and raw history/export views preserve it without changing the existing AI-cleaned copy.

## Capture pipelines

Volyx Lens keeps microphone, system audio, and answer/Task Context screen capture in separate pipelines. Slide tracking has its own opt-in screen-sampling lifecycle. Each has its own trigger, format, and transport to the main process.

### Screen capture

- **Trigger:** explicit answer action (Assist, Solve) or explicit **Add Task Context** capture. Recurring slide sampling is separate; see **Slide tracking** below.
- **macOS:** `desktopCapturer` + optional Apple Vision OCR (`volyx-lens-vision-ocr` native helper).
- **Windows:** `desktopCapturer`; no local OCR (falls back to recency/pinned ranking).
- **Linux:** `desktopCapturer` + bundled Tesseract OCR (`native/tesseract/`, English only; falls back to a system `tesseract` if the bundle cannot start, then to recency/pinned ranking).
  - **Bundle policy:** `scripts/prepare-tesseract-runtime.js` copies the binary, `eng.traineddata`, and the recursive non-base `ldd` closure. It resolves every source's owning Debian package(s) with `dpkg-query -S` (stripping architecture qualifiers), then copies each distinct owner's nonempty `/usr/share/doc/<package>/copyright` and any referenced `/usr/share/common-licenses` texts. `libstdc++.so.6` and `libgcc_s.so.1` are bundled to avoid C++ runtime version skew. Only glibc/core runtime libraries are omitted: `libc.so.6`, `libm.so.6`, `libdl.so.2`, `librt.so.1`, `libpthread.so.0`, `libresolv.so.2`, `libnss_*.so.2`, the virtual `linux-vdso.so.1`, and `ld-linux*` (the Linux loader is never bundled). Targets still need a compatible glibc and kernel.
  - **Integrity:** provisioning stages a sibling temporary directory, dereferences source symlinks into regular SONAME-named files, verifies it, and only then replaces `native-bin/tesseract`. `MANIFEST.json` records schema/target/version plus every payload file's SHA-256, role (`binary`, `library`, `tessdata`, or `license`), source-package ownership, and common-license references, with SONAMEs for libraries and no build-machine source paths. Only the binary is `0755`; payload files and the manifest are `0644`.
  - **Verification:** `scripts/verify-tesseract-package.js` requires the exact manifest and file set, safe paths/modes, matching ELF64 little-endian x64/arm64 architecture, a package copyright notice for every referenced owner, all referenced common-license texts, and isolated `ldd` resolution of every non-base dependency inside the bundle. It then runs `--version` and a deterministic OCR fixture with `PATH` empty and `LD_LIBRARY_PATH` containing only the bundle library directory.
- **Format:** compressed JPEG/PNG data URL, SHA-256 deduplicated, bounded in-memory store (max 39 images per request, including the current screen).
- **Transport:** captured in the main process through `desktopCapturer`; the `ask` payload carries only mode, text, and confirmation flags. Main attaches the selected images after the user asks.

### Slide tracking

- **Trigger:** the opt-in **Slides** switch or **Settings → Listening → Track presentation slides**. A previously enabled setting starts sampling at app readiness.
- **Lifecycle:** independent of Listening. The display is sampled about every three seconds. Stopping Listening does not change slide tracking or clear its previews. Turning it off, starting a New Session, or clearing the transcript clears tracked previews.
- **Storage and routing:** `src/slide-tracking.js` keeps at most 20 stable-change previews (8 MB) in memory. Frame comparison is local, and no screenshot or transcript excerpt goes to a provider until the user explicitly confirms a slide review.

### Microphone (You channel)

- **Trigger:** user toggles capture or starts a session.
- **Format:** raw PCM, resampled to 24 kHz mono in the audio worklet.
- **Transport:** renderer sends `mic:pcm` IPC messages with `ArrayBuffer` payloads. The main process feeds PCM to the active realtime provider or, when offline local streaming is selected, to the native local worker.
- **Processing:** realtime providers and streaming-capable local models emit partial → confirmed transcript turns. Other local models use bounded batch buffers. Turns are tagged as **You**.

### System audio (Them channel)

- **Trigger:** user toggles capture (independent of microphone).
- **macOS:** bundled ScreenCaptureKit helper (`volyx-lens-system-audio`) — captures system audio without a loopback cable.
- **Windows:** Chromium system-audio loopback (no extra permission needed).
- **Linux:** PulseAudio/PipeWire monitor source via `pactl` / `parec` (best-effort; fails gracefully if unavailable).
- **Format:** raw PCM, kept separate from the microphone channel.
- **Transport:** renderer sends `system:pcm` IPC messages. The main process feeds PCM to the selected realtime provider or local worker and tags turns as **Them**.

### Capture exclusion

- **macOS:** `win.setContentProtection(true)` maps to `NSWindowSharingNone`. Many capture tools honor it; ScreenCaptureKit-based recorders may not.
- **Windows:** the same call maps to `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`. Windows 10 2004 and later remove the window from capture; older builds capture a black window.
- **Linux:** no capture-exclusion API. The overlay can appear in screen shares.

## Request lifecycle

1. User triggers an action (shortcut, button, or `/command`).
2. Renderer sends an `ask` IPC message with mode, text, and confirmation flags. The main process captures the screen, selects transcript turns, personal-context excerpts, and bounded workspace matches, retrieves matching source-grounded meeting memories when saved meeting context is enabled, and applies the budgets.
3. Main process runs local controls: permission checks, memory budgets, deduplication, image cap, confirmation for expensive requests.
4. `createResponseRoute` builds primary + fallback LLM instances.
5. `chooseInitialProvider` selects the best compatible provider.
6. `streamWithFallback` streams tokens back to the renderer via `llm:token` IPC.
7. On completion, the main process normalizes the finished answer before it sends `llm:done` (`src/answer-normalize.js`): em and en dashes become commas, a dash between digits becomes a hyphen, and curly quotes become straight ones, while fenced code blocks are copied through byte for byte.
8. Renderer displays the streaming answer and re-renders the normalized text carried by `llm:done`; on error, `llm:error` fires with a sanitized message.

## On-device state

- `src/meeting-store.js` keeps at most 200 records, writes atomically, and holds sanitized deleted records for 30 days before pruning. Linked memory is removed before the live source record is deleted and is intentionally not restored by Undo. A restore that does not fit is refused rather than pruned.
- `src/meeting-recovery.js` writes a 0600 checkpoint of an in-progress transcript and offers restore or discard after an unexpected exit.
- `src/meeting-backup.js` exports one file per record plus an index with a shared 16 MiB per-file limit for planning and restore; import validates each record and never overwrites an existing id.
- `src/meeting-notes.js` and `src/transcript-cleanup.js` run one model job at a time over saved meetings, require confirmation for multi-request work, and store the source hash with generated notes.
- `src/workspace-index.js` stores an FTS5 index of explicitly selected text/source files in the app's local user-data folder. Folder selection and index removal are main-process IPC operations; workspace search is disabled until the user enables that folder. The index is not encrypted by Volyx Lens, refresh is user-triggered, and incomplete indexes are excluded from answer context.
- `src/inspectable-memory.js` formats notes into a bounded versioned memory record and performs lexical retrieval. Memory is stored inside its source meeting record, so retention, backups, and deletion remain tied to meeting history; entries are included only after explicit user save and per-entry/global enablement.
- `src/slide-tracking.js` samples the screen independently of Listening and keeps at most 20 previews (8 MB) in memory; it never calls a provider automatically.

## Update path

A build is described by two separate capabilities. `installable` means it can download and install in place, which requires a packaged release build marked installable. `supported` means it can check at all, which is true for any packaged build on a supported platform: an unsigned DMG, installer, or AppImage checks through `src/release-check.js` and `src/release-check-client.js` against the public GitHub Releases API, reports `available` with `installable: false`, and the renderer's action opens the release page instead of downloading. The scheduler and the notification path only require `supported`.

`src/update-manager.js` uses `electron-updater` with per-platform publish metadata (`latest.yml` for Windows; on Linux the name is the channel plus the platform suffix, `latest-x64-linux.yml` and `latest-arm64-linux-arm64.yml`, composed by `src/update-metadata.js` so the workflow publishes the name the client requests). The current unsigned v0.9.0 packages publish no updater metadata on macOS, Windows, or Linux. They notify through the public release checker and require a manual download and install. A future signed release can publish updater metadata and install in place; that is separate from the current unsigned packages.

Before a release job uploads, `scripts/verify-release-assets.js` checks the file set against `src/release-assets.js`: no duplicate installer, AppImage, or macOS archive for an architecture, a checksum beside each Windows and Linux artifact, and a `latest*.yml` name that matches the channel the client requests (or no metadata where the build intentionally publishes none). Five workflows run it before upload.

### Update notifications

`src/update-scheduler.js` polls `updateManager.check()` once shortly after launch and then every six hours (defaults in that module; timers are injected so the cadence is unit-tested). The relative timer measures awake time, so `main.js` calls `updateScheduler.onResume()` on `powerMonitor`'s `resume`; when the six-hour interval elapsed in wall time while the machine slept, the scheduler arms a short catch-up check instead of waiting out a fresh interval. Polling is armed only while `settings.notifications.updates` is true **and** the build reports `supported: true`; a build that can only point at the release page still qualifies, because knowing a release exists is useful on its own. `main.js` calls `updateScheduler.sync()` whenever settings change and `stop()` during `shutdownAll`. `update-manager` records `lastCheckedAt` when a check finishes, including a failed one, and the Updates pane shows it.

`src/update-notifications.js` is pure: given the previous state, the next state, and whether the preference is on, it returns an OS notification for the `available`, `unavailable`, and `downloaded` edges or `null`. Each notice carries a `key` (`available:<version>`), and `main.js` persists the keys it has announced through `store.recordNotifiedUpdateKey`, so a relaunch does not announce the same version again; a periodic check re-enters `available` every cycle, so the transition alone would notify every six hours. `src/notification-policy.js` decides delivery: a banner is silent, a locked screen defers the notice until unlock, and listening or a focused window drops it. Clicking a notification focuses the window, sends `update:open`, and the renderer opens Settings → Updates.
