<div align="center">

<img src="renderer/assets/volyx-lens-logo.svg" width="112" alt="Volyx Lens sage aperture logo" />

# Volyx Lens

**A user-controlled, context-aware AI assistant for macOS, Windows, and Linux.**

Use your screen, voice, meeting audio, and saved Task Context with the AI provider you choose. Requests go directly from the app to that provider rather than through a Volyx Lens-operated server. You choose when to capture and what context to send. On macOS, the overlay uses the operating system's protected-window mechanism to reduce accidental exposure of its contents in supported capture tools; this is a privacy safeguard, not a way to conceal use. Support varies by platform and capture tool, and exclusion is never guaranteed.

<p>
  <a href="https://github.com/dk3yyyy/volyx-lens/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/dk3yyyy/volyx-lens?label=release"></a>
  <a href="LICENSE.md"><img alt="Apache 2.0 license" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <img alt="Platforms: macOS, Windows, Linux" src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-2f6b43">
</p>

[**Explore the live site**](https://volyxlens.pages.dev/) · [Download](#download) · [Product tour](#product-tour) · [Architecture](docs/architecture.md) · [Privacy](#privacy-and-security) · [Privacy policy](https://volyxlens.pages.dev/privacy)

<br />

<a href="https://volyxlens.pages.dev/">
  <img src="docs/live-site-preview.webp" width="100%" alt="Volyx Lens landing page with the app-chrome product preview, showing attached screen and microphone context and a Lens answer" />
</a>

<sub>Live product site: <a href="https://volyxlens.pages.dev/">volyxlens.pages.dev</a></sub>

</div>

<details>
<summary><strong>Contents</strong></summary>

- [What it is](#what-it-is)
- [Highlights](#highlights)
- [Product tour](#product-tour)
- [Download](#download)
- [Platform support](#platform-support)
- [What it can do](#what-it-can-do)
- [Setup](#setup)
- [Task Context](#task-context)
- [Meetings](#meetings)
- [Slide tracking](#slide-tracking)
- [How it works](#how-it-works)
- [Privacy and security](#privacy-and-security)
- [Troubleshooting](#troubleshooting)
- [Build from source](#build-from-source)
- [Release integrity](#release-integrity)
- [License](#license)

</details>

---

> [!IMPORTANT]
> **Use Volyx Lens transparently and with consent.** Tell people when you are capturing or transcribing conversations, and get any consent required by law, policy, or the people involved. Disclose AI assistance when an exam, interview, workplace, platform, or other setting requires it. Do not use capture protection to hide recording or assistance, or to bypass those rules. Capture exclusion is best-effort, never guaranteed; modern capture tools or a physical camera may still show the app.

## What it is

Volyx Lens is a compact glass overlay, a private AI assistant for macOS, Windows, and Linux (Linux support is experimental), that can use three intentionally separate inputs:

- **Screen:** screenshots are captured for explicit screen-based actions. Opt-in Slides also samples the display independently of Listening.
- **Microphone / “You”:** your voice is transcribed on its own channel.
- **System audio / “Them”:** meeting audio is captured per platform — ScreenCaptureKit helper on macOS, system-audio loopback on Windows, and a PulseAudio/PipeWire monitor on Linux (best-effort).

Nothing is routed through a Volyx Lens-operated server. Provider requests go directly from the app to the AI or transcription provider you configure.

### Highlights

- **Screen-aware assistance:** ask about the visible screen, a conversation, or both.
- **Separated meeting transcript:** stable timestamped **You** and **Them** turns.
- **Task Context:** save multiple screens locally, pin important captures, deduplicate near-identical views, and attach a bounded relevant set only when you explicitly ask.
- **Project workspaces:** index selected source/text folders locally and retrieve matching file/line citations for explicit answer requests; indexing is off for answers until you enable a folder.
- **Meeting detection:** opt-in detection flags a sustained two-sided conversation while listening, tags the session, and shows a "Meeting in progress" indicator. Local and in-session only: no audio watcher, no disk writes, no model calls.
- **Meeting history and recovery:** when enabled, finalized meetings and an in-progress transcript checkpoint are saved on device. After an unexpected exit, choose whether to restore or discard the draft.
- **Meeting notes:** generate structured notes (Summary, Key Points, Decisions, Action Items, Follow-Up) for saved records using your configured provider, with long-meeting confirmation before paid requests. Notes persist in meeting history.
- **Ask this meeting:** ask a question about a saved meeting and get a short answer with clickable `[hh:mm:ss]` citations. Short meetings are sent in full; longer ones send only locally selected excerpts, and the pane states how much was sent.
- **Inspectable meeting memory:** explicitly save generated notes, inspect and edit each saved entry, disable individual entries, and delete them without changing the source transcript.
- **Slide tracking:** optional local slide-change detection independent of Listening, with bounded in-memory previews and nearby transcript context; no automatic provider requests.
- **Local speech models:** download a version-pinned model on demand, verify its SHA-256 before loading, and transcribe offline on macOS, Windows, and Linux. The registry includes Parakeet Unified English, Parakeet Ultra (batch-only), Whisper large-v3-turbo, Qwen3-ASR, Cohere Transcribe, SenseVoice, and Nemotron ASR. Parakeet Unified English and Nemotron support native streaming; other models, including Parakeet Ultra, use local batch inference. A pinned Silero neural VAD model gates speechless batch audio, with RMS detection retained as fallback. Settings can select Automatic, CPU-only, or GPU-when-available compute; GPU load failure or batch inference OOM falls back to CPU.
- **Provider choice:** 12 response providers (OpenAI, Anthropic, Gemini, Azure Foundry, DeepSeek, Groq, OpenRouter, NVIDIA, a local Ollama server, Opencode, Opencode Go, or any Custom OpenAI-compatible server). Realtime transcription runs on OpenAI, Azure Foundry, Deepgram, or Azure AI Speech; batch transcription can use OpenAI, Gemini, Groq Whisper, legacy local Whisper, or the local GGUF engine. OpenAI and Azure support both roles.
- **Transcription language:** pick a language or let providers auto-detect; the selection is honored per job and normalized for cloud and local speech routes.
- **Vocabulary and transcript rules:** add custom recognition terms and deterministic `heard => replacement` corrections. Processing runs once on finalized text, leaves partials untouched, and preserves original recognizer wording with saved history for review.
- **AI rules:** add up to 2,000 characters of standing instructions to every live answer, with an on/off switch and a local-only warning about secrets.
- **Personal context:** import a resume/CV and job description with bounded extraction and relevance selection.
- **Local controls:** clear sessions, export transcripts, inspect sanitized diagnostics, and stop capture immediately.
- **Keys persist across restarts:** API keys are sealed with the OS credential store and reopened once the app is ready, so a restart keeps using the saved keys instead of asking again.
- **Native macOS and Windows behavior:** compact draggable overlay, edge-aware expanded docking, Keychain-backed credential storage, and best-effort capture exclusion.
- **Overlay privacy:** the overlay asks the operating system to keep itself out of supported capture tools: `NSWindowSharingNone` on macOS and `WDA_EXCLUDEFROMCAPTURE` on Windows 10 2004 and later. Support varies by tool, older Windows versions capture a black window, and Linux has no equivalent API. This is not guaranteed and is not intended to conceal use; see [Platform support](#platform-support).

## Product tour

These captures come from the current Electron UI test harness. Provider values shown in Settings are sanitized examples.

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/onboarding-welcome.png">
        <img src="docs/onboarding-welcome.png" alt="Volyx Lens welcome screen introducing screen, voice, and assistance features" />
      </a>
      <br />
      <sub><strong>Guided onboarding</strong>: six steps on first run — eleven when reopened from Settings — for permissions, providers, sharing, and readiness.</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/settings-providers.png">
        <img src="docs/settings-providers.png" alt="Volyx Lens AI provider settings with Azure Foundry selected and OpenAI configured as fallback" />
      </a>
      <br />
      <sub><strong>Provider control</strong>: choose the default and fallback without exposing stored secrets to the renderer.</sub>
    </td>
  </tr>
</table>

## Download

### Current release: v0.9.0

What changed in this release:

- **Local GGUF speech engine.** Run Parakeet, Whisper, Qwen3-ASR, Cohere, SenseVoice or Nemotron on-device through a separate Rust worker. Models are version-pinned and SHA-256 verified, with CPU fallback and optional GPU acceleration.
- **Streaming and batch transcription.** Parakeet and Nemotron stream with Silero VAD, bounded windows, vocabulary boosting and per-model language handling. Other models run local batch inference.
- **You and Them stay separate.** Microphone and system audio use independent channels. Speaker echo is suppressed without dropping overlapping speech, silent system capture is detected, and hidden echo lines can be shown and restored.
- **Speaker diarization.** Optional post-session Sortformer analysis separates system speakers with bounded in-memory audio and no audio written to disk.
- **Local-first setup.** Onboarding recommends a model from available RAM, downloads resume after interruption, and Listening exposes Speakers / Headphones / Auto plus a Faster live text option.

v0.9.0 publishes a Windows NSIS installer, Linux AppImages (x64 and arm64), and unsigned macOS DMGs for Apple Silicon and Intel. Windows, Linux and the attached macOS DMGs are all unsigned; Windows shows a SmartScreen warning and macOS needs the right-click Open step below. This unsigned beta ships no updater metadata on any platform, so updates are manual until signed release credentials are configured.

### Install with one command

macOS and Linux:

```sh
curl -fsSL https://volyxlens.pages.dev/install.sh | sh
```

[View install.sh](https://github.com/dk3yyyy/volyx-lens/blob/main/website/install.sh)

Windows PowerShell:

```powershell
irm https://volyxlens.pages.dev/install.ps1 | iex
```

[View install.ps1](https://github.com/dk3yyyy/volyx-lens/blob/main/website/install.ps1)

The installer resolves the newest release, downloads the asset for your OS and architecture, verifies the published SHA-256, and installs it — `/Applications` on macOS (or `~/Applications` with `--user`), `~/.local/bin` plus a desktop entry on Linux, and the per-user installer on Windows. It needs no Node or package manager. Pass `--version v0.9.0` to install a specific release, `--dry-run` to see the URL, or `--no-launch` to skip opening the app.

| Mac | Installer |
|---|---|
| **Apple Silicon:** M1, M2, M3, M4, or newer | [v0.9.0 unsigned DMG](https://github.com/dk3yyyy/volyx-lens/releases/download/v0.9.0/volyx-lens-0.9.0-mac-arm64-unsigned.dmg) · right-click Open |
| **Intel** | [v0.9.0 unsigned DMG](https://github.com/dk3yyyy/volyx-lens/releases/download/v0.9.0/volyx-lens-0.9.0-mac-x64-unsigned.dmg) · right-click Open |

| Windows / Linux | Installer |
|---|---|
| **Windows (x64)** | `volyx-lens-0.9.0-win-x64.exe` |
| **Linux (x64)** | `volyx-lens-0.9.0-linux-x86_64.AppImage` |
| **Linux (arm64)** | `volyx-lens-0.9.0-linux-arm64.AppImage` |

**[Open the v0.9.0 release and download the matching installer →](https://github.com/dk3yyyy/volyx-lens/releases/tag/v0.9.0)**

The Windows installer is unsigned and shows a SmartScreen "Unknown publisher" warning on first launch; the Linux AppImages are unsigned but run directly after `chmod +x`. This release includes per-file SHA-256 checksums and CycloneDX SBOMs alongside the installers. Signed and notarized builds with auto-update will replace them once release signing credentials are configured.

### Install on Windows and Linux

1. **Windows:** run `volyx-lens-0.9.0-win-x64.exe` and follow the installer. If SmartScreen warns the publisher is unknown, choose **More info → Run anyway** after verifying the published SHA-256 checksum.
2. **Linux:** make the matching AppImage executable (`chmod +x volyx-lens-0.9.0-linux-x86_64.AppImage` or `...-linux-arm64.AppImage`) and run it. The Them channel additionally needs `pactl` and `parec` (`pulseaudio-utils`, or PipeWire's PulseAudio compatibility) and an active default audio sink.

### Install the DMG

1. Download the DMG matching your Mac architecture.
2. Open it and drag **Volyx Lens** into **Applications**.
3. Clear quarantine once, then launch:

```bash
xattr -cr "/Applications/Volyx Lens.app"
open "/Applications/Volyx Lens.app"
```

The current DMGs are unsigned, so a bare double-click is refused and macOS may call the app damaged. Right-click → **Open** also works on most versions, but the `xattr` command is the reliable fix. Signed and notarized builds will skip this step once credentials are configured.
4. Grant Microphone and Screen & System Audio Recording access when prompted.

Ad-hoc verification builds are produced as workflow artifacts from the Actions tab; they are not published as releases.

## Platform support

| Capability | macOS | Windows | Linux |
|---|---|---|---|
| Release artifact | Unsigned DMG (signed and notarized once credentials are configured) | NSIS installer via release CI | AppImage (x64/arm64) via release CI |
| Auto-update | Manual for v0.9.0; notify only | Manual for v0.9.0; notify only | Manual for v0.9.0; notify only |
| Microphone (You channel) | ✅ | ✅ | ✅ |
| Screen + coding help | ✅ | ✅ | ✅ |
| Meeting audio (Them channel) | ✅ ScreenCaptureKit helper | ✅ system-audio loopback | ⚠️ best-effort via PulseAudio/PipeWire monitor |
| Local OCR for Task Context ranking | ✅ Apple Vision | ❌ falls back to recency/pinned | ✅ bundled Tesseract (English) |
| Capture exclusion from screen shares | ⚠️ best-effort | ⚠️ best-effort (`WDA_EXCLUDEFROMCAPTURE`, Windows 10 2004+) | ❌ no OS capture-exclusion API |

Notes:

- Meeting audio on Windows is captured through the OS system-audio loopback (no permission beyond the microphone grant). It is implemented and exercised in CI but has not yet been validated on a wide range of real Windows machines and audio setups. What a real Windows machine still has to prove: that `restrictOwnAudio: true` on the loopback request actually keeps the app's own speech output out of the Them channel, and that loopback keeps working across different output devices and sample rates.
- Meeting audio on Linux requires `pactl` and `parec` (provided by `pulseaudio-utils`, or PipeWire's PulseAudio compatibility) and an active default audio sink. Linux is experimental; the Them channel fails gracefully with a status message when the tools or a monitor source are unavailable. The controller was verified live against a real PulseAudio null-sink monitor (440 Hz test tone, 116 mono 24 kHz chunks in 4 s); see `tests/linux-monitor-capture.test.js` for the opt-in live test (`VOLYX_LENS_LIVE_LINUX_MONITOR=1`).
- Local OCR on Linux uses the Tesseract engine bundled in the AppImage (English only, `eng.traineddata`), together with its non-base shared libraries and package license notices. Normal glibc/core loader libraries still come from the target system. If the bundled binary cannot start on a given machine, the app falls back to a system Tesseract when one is installed (`sudo apt install tesseract-ocr` on Debian/Ubuntu, or set `VOLYX_LENS_TESSERACT_BIN` to its path); with neither, Task Context ranking falls back to recency/pinned.
- Capture exclusion only exists where the operating system provides it: macOS (`NSWindowSharingNone`) and Windows 10 2004 or later (`WDA_EXCLUDEFROMCAPTURE`). Older Windows builds capture the window as black rather than removing it. Linux has no capture-exclusion API, so the overlay can appear in screen shares there. ScreenCaptureKit-based recorders and a physical camera can still capture the window on any platform.

## What it can do

| Action | Trigger | Context used |
|---|---|---|
| **Assist** | `⌘` `↵` or Assist | screen, conversation, or both (you choose) |
| **Solve what’s on screen** | `⌘` `H` | current screen |
| **Add Task Context screen** | `⌘` `⇧` `C` or Add screen | local capture only; no AI request |
| **What should I say?** | action button | conversation transcript |
| **Follow-up questions** | action button | conversation transcript |
| **Draft answer** | button on a detected question | conversation transcript |
| **Auto-assist** | opt-in Setting (off by default): auto-drafts replies to confidently detected questions; cooldown and confidence are configurable | conversation transcript |
| **Recap** | action button | bounded meeting transcript |
| **Detect meetings** | opt-in Setting (off by default): tags a sustained two-sided conversation while listening, with a "Meeting in progress" indicator | finalized transcript turns only, in memory |
| **Save meeting history** | Setting (on by default for new installs): keeps the session record on device when listening stops | transcript + meeting flag |
| **Use saved meeting context** | Setting (off by default): includes recent meeting summaries and matching user-saved memories in live Assist, Say, Auto-assist, and Ask requests | only the bounded matching text goes through your provider |
| **Search meetings** | history browser | on-device meeting history |
| **Generate meeting notes** | button on a saved meeting | saved transcript through your provider |
| **Clean transcript** | button on a saved meeting | the whole saved transcript through your provider, in one or more requests |
| **Ask anything** | type and press `↵` | selected screen/conversation context |
| **New Session** | `/new` or New Session | clears in-memory session context |
| **Emergency quit** | `⌘` `⇧` `X` or power button | stops capture and clears session media context |

Assist, What should I say?, and typed questions share one conversation: the most recent exchanges, up to 8 turns and 12,000 characters, travel with each new request. New Session clears that conversation, and starting a new listening session starts a new one, so one meeting's answers cannot follow you into the next.

The **Smart** toggle selects the configured higher-capability model. Settings reports whether each global shortcut registered successfully and keeps equivalent visible buttons available.

On Windows, press **Ctrl** wherever **⌘** appears in this table. Volyx Lens relabels its keyboard-shortcut hints automatically on Windows.

## Setup

### 1. Grant macOS permissions

Volyx Lens requests only the permissions its capture features need; it does not request camera access.

- **Microphone:** System Settings → Privacy & Security → **Microphone**
- **Screen and meeting audio:** System Settings → Privacy & Security → **Screen & System Audio Recording**

If access was previously denied, enable Volyx Lens in System Settings, then fully quit and reopen it. macOS associates permission grants with the effective app identity, so replacing an ad-hoc build can require granting access again.

### 2. Configure providers

Open Settings with `⌘` `,` or the `…` button. Choose a response provider, enter its key and model/deployment names, then select **Use as default**. An optional fallback provider is used only when it is capable of the request and the default fails before producing answer text.

**Settings → Appearance** changes the accent without changing the dark graphite surfaces, text, or status colours. The three curated themes are **Sage** (default), **Indigo**, and **Ember**; the choice applies immediately and persists across restarts. A native radio group and text labels distinguish the options, so the setting does not depend on colour alone. ![Appearance settings showing the Indigo, Sage, and Ember options](docs/settings-appearance.png)

Each provider stores separate **Fast** and **Smart** model/deployment names, so the Smart toggle switches tiers without extra configuration. If your fast and smart models live on different APIs, the per-provider **Tier API keys** fields (Fast key / Smart key) let each tier use its own key, and the **Endpoint overrides** fields (Fast URL / Smart URL) route each tier to its own OpenAI-compatible base URL; leaving either blank uses the shared provider key / default endpoint. Tier keys apply to Azure, DeepSeek, Groq, NVIDIA, OpenRouter, Opencode, Opencode Go, and Custom. Azure endpoint overrides still pass through official-endpoint validation.

| Provider | Role | Configuration notes |
|---|---|---|
| **OpenAI** | responses + transcription | API key; compatible response and audio models |
| **Anthropic** | responses | API key; transcription requires another provider |
| **Google Gemini** | responses + batch transcription | Gemini API key |
| **Azure Foundry** | responses + realtime transcription | resource key, official resource endpoint, and exact deployment names |
| **DeepSeek** | text and screen | Flash reads screenshots; Smart (V4 Pro) is text-only, so turn Smart off or pick another provider for screen features |
| **Groq** | responses + batch transcription | API key; fast Llama responses and Groq Whisper batch transcription |
| **OpenRouter** | responses | API key; routes to many hosted models with one key |
| **NVIDIA** | responses | API key from build.nvidia.com; OpenAI-compatible Nemotron and hosted open models (`https://integrate.api.nvidia.com/v1`); vision requires a VLM model (e.g. `meta/llama-3.2-11b-vision-instruct`) |
| **Ollama** | local responses | no key; local server with the OpenAI-compatible API (`http://localhost:11434/v1`); pull a model first |
| **Opencode** | local responses | no key required; OpenAI-compatible server such as `opencode serve` (default `http://127.0.0.1:4096/v1`); set the model IDs your server serves |
| **Opencode Go** | responses | hosted OpenCode Go subscription; `oc_sk_…` API key; default endpoint `https://opencode.ai/inference/go/openai/v1`; bare model IDs (no `opencode-go/` prefix); pay-as-you-go keys use `https://opencode.ai/inference/openai/v1`. Vision is gated per model: text-only models are refused locally because the gateway hangs on images. Reasoning tokens count against the output budget, so Volyx Lens keeps a 2,048 (Fast) / 4,096 (Smart) output floor |
| **Custom (OpenAI-compatible)** | responses | any OpenAI-compatible base URL (LM Studio, vLLM, gateways, self-hosted proxies); endpoint URL required, key optional |
| **Deepgram** | realtime transcription | dedicated key; Nova streaming models |
| **Azure AI Speech** | realtime transcription | Speech resource key and region (bare region name, e.g. `eastus`); no model name required |
| **Local GGUF models** | offline batch; streaming for supported models | macOS x64/arm64, Windows x64, and Linux x64/arm64. Models download only when requested, are stored in `~/.volyx-lens/speech-models`, and are checked against pinned revision, size, and SHA-256 before loading. Once downloaded, inference works offline without an API key. Model licenses vary; review each license in Settings before downloading. |
| **Legacy local Whisper** | optional offline batch transcription | requires a `whisper-server` binary and a downloaded whisper.cpp model. Windows x64 and Linux x64/arm64 packages ship the pinned server. macOS packages do not ship this legacy server; Intel Macs require `VOLYX_LENS_WHISPER_SIDECAR_BIN`. |

On Windows, legacy local Whisper also needs the Microsoft Visual C++ 2015-2022 Redistributable. The local GGUF runtime is based on the pinned [`transcribe.cpp`](https://github.com/anomalyco/transcribe.cpp) backend and ships a portable CPU worker for macOS x64/arm64, Windows x64, and Linux x64/arm64. macOS uses Metal when available. Windows/Linux Vulkan support is an opt-in source build (`VOLYX_LENS_SPEECH_VULKAN=1`) and requires the platform Vulkan loader and driver; normal packages remain CPU-only there. Automatic/GPU load failure or batch inference OOM falls back to CPU, and Settings shows the active backend. For two-channel streaming, the app attempts a separate model session per channel; if the second session cannot load, buffered audio is preserved for one-model local batch fallback. Cloud fallback remains separately controlled by the Listening setting.

Choose a key that covers the features you use. A restricted OpenAI project key that only allows chat returns `403` on transcription. Anthropic has no speech-to-text, so pair it with an OpenAI, Gemini, Deepgram, or Azure key, or use a downloaded local GGUF model for listening. Local inference needs no API key. Gemini covers chat and transcription with one key.

Keys stay in the Electron main process and are protected with `safeStorage` / macOS Keychain where available. The renderer receives credential status, not stored secret values. Settings warns if secure storage is unavailable. An older plaintext credential record is rewritten so the file no longer holds the keys in the clear on first load, whether or not a keyring is available.

### 3. Understand screen-share behavior

Capture behavior depends on your operating system and the app being used to share or record. On macOS, some tools honor Volyx Lens's protected-window flag and ScreenCaptureKit-based tools may not. On Windows 10 2004 or later the window is removed from capture through `WDA_EXCLUDEFROMCAPTURE`; older Windows versions capture it as a black window. Linux has no OS-level capture exclusion. Assume the overlay may be visible, and do not rely on capture protection to conceal recording or AI assistance.

## Deep links

The installed app registers `volyxlens://`, so a link can open a specific view instead of only bringing the window forward:

- `volyxlens://settings?pane=listening` opens Settings on a pane. The pane values are `providers`, `listening`, `context`, `appearance`, `shortcuts`, `updates`, and `help`.
- `volyxlens://updates`, or `volyxlens://update`, opens the Updates pane and refreshes its state.
- `volyxlens://release` opens the Updates pane.
- `volyxlens://open` brings the app forward and focuses the prompt.

The scheme is registered by the installed app, not by `npm start`. Other schemes, unknown routes, extra query parameters, and absolute URLs are refused.

## Task Context

Task Context is for work revealed across multiple screens, for example a problem statement, source files, and test output.

- **Add screen** saves a compressed capture in bounded process memory without contacting a provider.
- Exact SHA-256 and a local visual fingerprint reduce duplicate captures.
- Optional Apple Vision OCR runs locally and is used for overlap detection and relevance ranking; recognized text is not sent as a separate provider payload.
- Pinning protects important screens from ordinary eviction and prioritizes them for later requests.
- Remove, Undo last, Clear, and New Session provide explicit lifecycle control.
- A screen request attaches at most **39 images in total, including the current screen**, or the selected provider's per-request image cap when that is lower (NVIDIA caps at one image). Before eight or more saved screens are uploaded, Volyx Lens shows the selected provider and image count and requires confirmation.
- Screens that are not selected remain local and are not presented as processed.

Task Context cannot read files or code that never appeared on screen. Use it only when external assistance is permitted.

## Project workspaces

Open Settings → Context to select up to 20 project folders. Volyx Lens indexes supported source and text files locally, skips common secret files, credential/private-data directories, obvious private-key/token patterns, dependencies, build output, binaries, symlinks, and lockfiles, and returns matching snippets with relative file paths and line numbers. Choose a specific project folder: Home and filesystem roots are refused, and Volyx Lens's own user-data subtree is never indexed. Limits are 5,000 files per folder, 512 KB per file, and 64 MB total across folders. Refresh updates changed files; Rebuild recreates an index from scratch. Folders are not monitored continuously.

Each folder is disabled for answers until you turn on **Use in answers**. When enabled, matching snippets can be sent to your configured response provider only as part of an explicit answer request. The SQLite index remains on this device under the app's user-data folder, is not encrypted by Volyx Lens, and can be removed from Settings. An incomplete index is not attached to answers.

## Meetings

Meeting detection is opt-in from Settings → Listening and runs locally in-session. Meeting history and crash recovery live in the same section: both are on by default for new installs, persist transcript text on device only, and can be turned off at any time. Profiles created before that default changed keep history off until you enable it.

- **Detect meetings** looks for a sustained two-sided conversation between the Mic and System channels while listening, then shows a subtle "Meeting in progress" indicator and tags the session as a meeting. Detection runs only on finalized in-memory transcript turns: no background audio watcher, no disk writes, and no AI requests.
- **Save meeting history** keeps the session record on device when listening stops (capture stop, new session, or app quit). Saved records are searchable in the history browser and show a meeting badge when the session was detected as a meeting.
- While **Save meeting history** is enabled, the in-progress transcript is atomically checkpointed to a restricted-permission local file so it can be restored after an unexpected exit. On next launch, choose **Restore transcript** or **Discard draft**. No raw audio is saved; turning history off or clearing history removes the recovery draft.
- **Export** a saved record as Markdown, TXT, structured JSON, or SRT/VTT subtitles through a native save dialog.
- **Back up all** writes every saved meeting into a folder you choose, one file per record plus an index. Individual backup files are limited to 16 MiB; if a record is larger, backup is refused before writing anything rather than creating a file Restore cannot read. **Restore** reads that folder back through the same validation a captured meeting goes through, reports how many records it can read and how many older ones the 200 meeting limit will remove, and asks before writing anything. Restoring is refused while Save meeting history is off, because restoring writes saved meetings.
- **Saved meeting memory** is created only when you choose **Save notes to memory** on a saved meeting. It contains the generated notes, not an automatically extracted raw transcript; entries are source-linked, inspectable, editable, individually disableable, and included in live requests only when **Use saved meeting context** is enabled. Conflicting memories remain separate. Deleting a source meeting or expiring it through history retention also deletes its memory; Undo restores the transcript but not its memory. Memory is stored with meeting history on this device and is not encrypted by Volyx Lens.
- **Clean transcript** repairs speech-recognition damage in a saved session so it reads properly: misheard words that are obvious from context, punctuation, capitalisation, and accidental stutters. Every turn keeps its place and nothing is summarised. A turn the provider cannot repair cleanly keeps its original wording, the exact transcript is always kept and one click away, and multi-request cleanups ask for confirmation before any paid request is made.
- **Generate meeting notes** turns a saved transcript into structured notes using your configured provider. Notes include a Summary, Key Points, Decisions, Action Items, and Follow-Up. Notes are saved alongside the meeting and load instantly when reopened. Long meetings need multiple model requests and require explicit confirmation before paid requests are made.
- **Use saved meeting context** is off by default. When enabled, summaries from up to three saved meetings and matching enabled memory entries are included in live Assist, Say, Auto-assist, and Ask requests. Only matching memory is retrieved; distinct entries are never merged. Turn it off to keep saved meeting notes and memories out of live requests.

History and saved memory are stored on device and cleared with the Clear history action; they are never uploaded to a Volyx Lens-operated server. Meeting summaries and memories are only included in live requests when saved meeting context is enabled. Up to 200 saved meetings are kept: when the limit is reached the oldest record is removed to make room, and the history panel says how many were removed. Export any record you need to keep.

Deleting one meeting or a selection is recoverable: the record moves to a delete undo folder for 30 days, the history panel offers Undo right after, and Restore deleted brings back anything still inside that window, including after a relaunch. Clear all is permanent, because it is the action someone takes when they want the transcripts gone, so it removes the saved records and the undo copies with them. The retention window and the 200 meeting limit also remove records permanently, and the panel reports each removal.

## Slide tracking

Slide tracking is off by default. Turn it on with the **Slides** switch in the transcript toolbar, or in **Settings → Listening → Track presentation slides**. It is independent of Listening: starting or stopping the microphone never changes it. Turning it on starts tracking, and turning it off clears the tracked previews immediately. Volyx Lens samples the display containing its window about every three seconds. Frame comparison happens locally; a preview is retained only after a stable visual change, with up to four nearby finalized transcript turns when available. The in-memory history is limited to 20 previews and 8 MB total.

Tracked previews and transcript excerpts are bounded, kept in memory only, and shown in the transcript workspace while tracking is active. Use **Clear** at any time. Stopping Listening does not change slide tracking or clear its previews. Turning it off, starting a New Session, or clearing the transcript clears tracked previews. This feature does not send screenshots or transcript excerpts to a provider automatically.

## How it works

<div align="center">
  <img src="docs/architecture.svg" width="100%" alt="Volyx Lens architecture showing separate screen, microphone, and system-audio pipelines entering local controls before explicit routing to response and transcription providers" />
</div>

Volyx Lens is an Electron application with a sandboxed renderer and a privileged main process:

1. **Capture stays separated.** Screens, microphone PCM, and system-audio PCM have distinct lifecycles.
2. **Local controls run first.** Permission checks, memory budgets, deduplication, OCR ranking, cancellation, and secure credential access happen locally.
3. **The user triggers a request.** Screen and transcript context is attached only for the selected action.
4. **The main process routes directly.** Requests go to the configured response or transcription provider, never through a Volyx Lens-operated intermediary.
5. **Results stream into the overlay.** Provider failures are reduced to sanitized, actionable states rather than exposing credentials or raw SDK errors.

Realtime microphone audio is deterministically resampled to 24 kHz mono PCM. System audio stays a separate **Them** channel and comes from a bundled ScreenCaptureKit helper on macOS, Chromium system-audio loopback on Windows, or a PulseAudio/PipeWire monitor helper on Linux. Selecting offline transcription with a supported local model uses the model registry and on-device inference; downloads are user-initiated, integrity-checked, and retained locally until removed. Local inference does not silently fall back to cloud unless cloud fallback is separately enabled.

With speakers, the microphone also hears the remote side. Before routing mic audio, the app compares it against the system track and drops a chunk when delayed system audio explains it; a chunk where you talk over the remote is kept as double-talk. The second line of defence is text-level: a finalized Them turn that a You turn duplicates within a few seconds removes the You copy. Headphones avoid the problem entirely and give the cleanest attribution.

For a deeper dive into the process split, preload bridge surface, provider routing, and capture pipelines, see [docs/architecture.md](docs/architecture.md).

## Privacy and security

- **No Volyx Lens-operated account, intermediary server, or product telemetry.** Selected third-party providers still receive the data required for explicit requests and apply their own terms and pricing.
- **Consent and disclosure matter.** Get any required consent before capturing or transcribing other people's speech, and disclose AI assistance wherever rules or expectations require it. Never use privacy controls to evade those obligations.
- **No persistent screenshots or audio.** Volyx Lens keeps active session media in memory; New Session or emergency quit clears it.
- **Bounded personal context.** Imported documents store extracted text and status, not the original file path or raw document, and keep answer excerpts bounded. Relevant excerpts are sent when an answer is generated, including Auto-assist if enabled. Realtime transcription can seed providers and models that support recognition hints with up to 40 document-derived names and product terms when the session starts. Batch transcription can attach up to 60 document-derived names and product terms, subject to a 900-character cap, to later audio requests. Local speech keeps those terms on this device unless cloud fallback is enabled. Disable the documents and they stop being sent; a short fixed list of generic transcription words remains.
- **Sandboxed UI.** Chromium sandboxing, context isolation, no renderer Node integration, restrictive CSP, denied popup/navigation requests, and bounded IPC payloads are enabled.
- **Protected secrets.** Credentials are accessed in the main process and use `safeStorage` / Keychain when available.
- **Explicit expensive requests.** Large multi-image requests, multi-part long-meeting recaps, and multi-request transcript cleanups require confirmation.
- **Opt-in slide tracking.** Screen samples are compared locally while slide tracking is enabled; only stable-change previews are held in bounded memory and nothing is sent to a provider automatically.
- **Opt-in meeting context.** Previous meeting summaries and matching user-saved, enabled memories stay out of live requests unless Use saved meeting context is enabled; when enabled, relevant text goes to the selected response provider with the request.
- **Update checks are bounded and disclosed.** While update notifications are on (the default), a packaged build asks GitHub for the newest version shortly after launch, every six hours, and once more after the machine wakes when that interval passed while it slept. A signed build that can install updates uses the updater's release feed; a build that cannot install in place, such as an unsigned DMG or installer, asks the public GitHub Releases API for the newest tag instead. Both necessarily carry your IP address, a user agent, and on the updater path a random updater ID stored in the app's data folder plus the platform-specific channel (which encodes the architecture on macOS and Linux); nothing else is sent. Nothing is downloaded or installed without your action. The Updates pane shows when the last check finished. Update notices are silent, wait for the screen to unlock, stay away while you are listening or the window is focused, and announce a version once rather than on every launch. Turn the toggle off in Settings → Updates and the scheduled check stops.
- **Best-effort overlay privacy.** `setContentProtection(true)` / `NSWindowSharingNone` may reduce accidental capture on macOS, but is not a security guarantee or a concealment feature.

## Transcript workspace

While listening, confirmed provider chunks are grouped into timestamped **You** and **Them** turns. Partial text remains visually distinct and is replaced by confirmed text. The workspace can:

- copy one turn or the complete confirmed transcript;
- export TXT, Markdown, structured JSON, or SRT/VTT subtitles through a native save dialog;
- clear the session with confirmation;
- show sanitized diagnostics without keys, endpoints, raw audio, images, personal-context text, or transcript content.

When the final drain gives up on audio that was still buffered, the workspace shows a transcript gap with the affected channel and an approximate duration instead of a silent hole.

Long answer requests use bounded recent context. Longer recaps use bounded part summaries and require confirmation before multiple paid provider requests are made.

## Troubleshooting

<details>
<summary><strong>macOS says the app is damaged or cannot be opened</strong></summary>

Delete the copy and download the matching DMG from this repository’s release page again. Verify its SHA-256 checksum. For the current ad-hoc test build, use Finder’s Control-click/right-click → **Open** flow. Never disable Gatekeeper globally.
</details>

<details>
<summary><strong>Permission is enabled but capture still fails</strong></summary>

You may have granted permission to an older ad-hoc build. Toggle Volyx Lens off and on in the relevant Privacy & Security pane, then fully quit and reopen the current app. Rebuilt ad-hoc apps can receive a different effective identity.
</details>

<details>
<summary><strong>Listening connects but no transcript appears</strong></summary>

Verify the selected realtime provider and exact deployment/model configuration. For Azure, use the official resource endpoint, resource key, and exact realtime transcription deployment name. Stop listening before changing settings, then use **Test Live Mic** to send a bounded five-second sample and require a real transcript. Provider billing may apply.
</details>

<details>
<summary><strong>Volyx Lens appears in a Zoom share</strong></summary>

Select **Advanced capture with window filtering** in Zoom as shown above. Capture exclusion remains best-effort, especially on newer macOS capture paths.
</details>

<details>
<summary><strong>Windows: the installer shows an “Unknown publisher” (SmartScreen) warning</strong></summary>

Windows may warn that a build is unsigned. Choose **More info → Run anyway** and verify the SHA-256 checksum published with the release before installing.
</details>

<details>
<summary><strong>Windows: listening connects but your mic stays silent</strong></summary>

Turn on **Settings → Privacy & security → Microphone → Let desktop apps access your microphone**. The top-level Microphone toggle alone is not enough for desktop apps. Screenshots and meeting audio need no extra permission on Windows.
</details>

<details>
<summary><strong>Volyx Lens fails to start with “Cannot read properties of undefined (reading 'getPath')”</strong></summary>

Something in your environment set `ELECTRON_RUN_AS_NODE=1`, which makes Electron boot as plain Node. Some editors and terminals set it, notably VS Code's integrated terminal. Clear it and relaunch: `unset ELECTRON_RUN_AS_NODE` (PowerShell: `Remove-Item Env:\ELECTRON_RUN_AS_NODE`).
</details>

<details>
<summary><strong>The overlay reloads itself or closes after a renderer crash</strong></summary>

A renderer crash reloads the overlay up to twice a minute, with clicks passing through to your screen while it restarts; a crash past that budget shuts the app down cleanly instead of looping.
</details>

<details>
<summary><strong>An answer or transcription returns “403” / “no access to model”</strong></summary>

Your API key is restricted. An OpenAI project key that only allows chat returns `403` on transcription (Whisper). Use an unrestricted key, enable audio on the key, or add a separate transcription key as described under Configure providers.
</details>

<details>
<summary><strong>Local Whisper is slow or runs out of memory</strong></summary>

Prefer `base.en` or an int8-quantized model in Settings → Listening. The model label (e.g. 139M params) is a parameter count, not a runtime memory requirement; larger models need substantially more memory and CPU/GPU time.
</details>

<details>
<summary><strong>Realtime transcription reports a rate limit, auth failure, or transport error</strong></summary>

Match the code to the cause: `realtime_rate_limited` means back off and retry, `realtime_authentication_failed` means the key, endpoint, or deployment name is wrong, and `realtime_transport_failed` / `realtime_audio_failed` point at the network or the selected input device. Azure needs the official resource endpoint and exact deployment name; Azure AI Speech needs a bare region (e.g. `eastus`), not a URL. Use **Test Live Mic** after each change.
</details>

<details>
<summary><strong>Gemini or Groq transcription has no realtime option</strong></summary>

That is by design: Gemini and Groq serve batch transcription only. Pick OpenAI, Azure Foundry, Deepgram, or Azure AI Speech as the realtime provider; Gemini or Groq Whisper remains available as the batch fallback.
</details>

<details>
<summary><strong>Personal context import rejects a PDF</strong></summary>

Scanned PDFs are images, not text, and are not supported — export or OCR the document first. Password-protected PDFs are rejected, as are binaries detected as non-text and `.docx` files that trip the zip-bomb guards. Supported types are `.pdf`, `.docx`, `.txt`, and `.md` (5 MB / 50k chars / 50 PDF pages).
</details>

<details>
<summary><strong>Opencode, Opencode Go, or Custom reports a configuration error</strong></summary>

`endpoint URL is required` means the per-tier Fast/Smart URL is empty — set the OpenAI-compatible base URL in Settings (e.g. `http://127.0.0.1:4096/v1` for `opencode serve`). `must be a valid HTTPS URL` means a keyed endpoint must use HTTPS; plain HTTP is only accepted for keyless localhost servers. A local Opencode or Custom key is optional; when set it is sent as Bearer. Opencode Go always needs a key: use the `oc_sk_…` key from your Go plan, enter bare model ids without the `opencode-go/` prefix, and keep the Go endpoint (`https://opencode.ai/inference/go/openai/v1`) unless you are deliberately using a pay-as-you-go key, which uses `https://opencode.ai/inference/openai/v1`.
</details>

## Build from source

Requirements:

- macOS 13+, Windows 10/11, or a recent Linux distribution
- [Node.js](https://nodejs.org) 22+ installed
- npm (bundled with Node.js)
- Rust stable and CMake 3.20+ for the local GGUF speech worker
- A C++ toolchain: Xcode Command Line Tools on macOS, Visual Studio C++ build tools on Windows, or `build-essential` on Linux
- Linux only (for the Them channel at runtime): `pactl` and `parec` from `pulseaudio-utils` (or PipeWire's PulseAudio compatibility) and an active default audio sink
- Linux only (for local OCR at runtime): no install needed — the AppImage bundles Tesseract (English); a system `tesseract` is used only as a fallback, or set `VOLYX_LENS_TESSERACT_BIN` to point at one
- Debian/Ubuntu package builds: install `tesseract-ocr` with its package metadata and dependencies. Provisioning resolves every copied binary, library, and tessdata source with `dpkg-query -S`, copies each owning package's `/usr/share/doc/<package>/copyright` plus referenced `/usr/share/common-licenses` texts, and fails if any notice is missing

```bash
git clone https://github.com/dk3yyyy/volyx-lens.git
cd volyx-lens
npm ci
npm start
```

Run the verification suite:

```bash
npm test
npm run check:syntax
npm run security:secrets
npm audit --audit-level=low
npm run release:check
```

`npm run coverage` and the c8 threshold check measure `src/`. `main.js`, `preload.js` and `renderer/` are exercised by the Electron harnesses (`check:settings-ui`, `check:onboarding-ui`, `check:history-ui`, `check:e2e-smoke`) rather than by that percentage, so treat the coverage number as a `src/` figure, not a whole-app one.

Create an unpacked local app:

```bash
npm run pack
```

Local builds are unsigned unless a valid signing identity is installed. Rebuilding can reset macOS permission grants.

## Release integrity

The ad-hoc test workflow builds Apple Silicon and Intel artifacts on native GitHub-hosted macOS runners. Before uploading artifacts, it runs tests, syntax and secret checks, release-readiness checks, native-helper self-tests, ad-hoc signature verification, executable architecture checks, renderer smoke tests, DMG verification/mounting, and SHA-256 generation.

Unsigned macOS releases are built by `.github/workflows/build-macos-unsigned.yml` on GitHub's macOS runners. It produces a DMG and ZIP per architecture with a `.sha256`, a CycloneDX SBOM and a build-provenance attestation, and deliberately writes no `latest-mac.yml` because auto-update is only offered for signed builds.

The trusted production path (tag-triggered) builds all three platforms. Windows and Linux jobs run the test, syntax, secret, and audit checks, then publish the installer/AppImages with per-file SHA-256 checksums and CycloneDX SBOMs. The Windows job verifies the installer's Authenticode signature when a signing certificate is configured, and only then publishes `latest.yml` and enables in-place updates; without a certificate the installer ships unsigned with no updater metadata at all, so no installed client can be moved onto it automatically. Linux publishes architecture-specific update metadata; its launch smoke test is advisory. The macOS job fails closed unless Developer ID signing and Apple notarization credentials are available, and verifies signatures, notarization staples, Gatekeeper assessment, and updater metadata before publication.

## License

Copyright © 2026 Joshua Nwachinemere and VolyxAI contributors.

Volyx Lens is open source under the [Apache License 2.0](LICENSE.md). You are free to use, modify, and redistribute the software, including commercially, under the terms of the license.

## Contributing

Volyx Lens is open source and contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow, and please keep changes focused, preserve the privacy boundaries above, and include tests for behavior changes.
