/* Volyx Lens renderer — UI state, mic capture, IPC, streaming render. */
(function () {
  const { icon } = window.ICONS;
  const { renderNotesHtml } = window.volyxLensNotesMarkup;
  const { formatLastChecked } = window.volyxLensRelativeTime;
  const captureGuards = window.volyxLensCaptureGuards;
  const transcriptSearch = window.volyxLensTranscriptSearch;
  const volyxLens = window.volyxLens; // exposed by preload
  const $ = (s) => document.querySelector(s);

  // ---- inactive window state ---------------------------------------------
  // The overlay spends most of its life unfocused, sitting over whatever the
  // user is actually working in. It has to read as inactive without vanishing:
  // the accent loses its charge and the glass stops competing for attention.
  // Styles hang off body.window-inactive, so this is the only wiring needed.
  function applyWindowFocusState(focused) {
    document.body.classList.toggle('window-inactive', !focused);
  }
  window.addEventListener('focus', () => applyWindowFocusState(true));
  window.addEventListener('blur', () => applyWindowFocusState(false));
  applyWindowFocusState(document.hasFocus());

  // ---- paint icons -------------------------------------------------------
  const brandLogo = (className = '') => `<img class="volyx-brand-logo ${className}" src="assets/volyx-lens-logo.svg" alt="">`;
  $('#logo-btn').innerHTML = brandLogo('toolbar-brand-logo');
  $('.tb-hide .chev').innerHTML = icon('chevron-down', { size: 14 });
  $('#new-session-btn .new-icon').innerHTML = icon('refresh-cw', { size: 14 });
  $('#kill-btn').innerHTML = icon('power', { size: 15 });
  document.querySelector('.act[data-mode="assist"] .ic').innerHTML = icon('sparkles', { size: 16 });
  document.querySelector('.act[data-mode="say"] .ic').innerHTML = icon('wand-sparkles', { size: 16 });
  document.querySelector('.act[data-mode="followup"] .ic').innerHTML = icon('message-circle', { size: 16 });
  document.querySelector('.act[data-mode="recap"] .ic').innerHTML = icon('refresh-cw', { size: 16 });
  $('#task-context-toggle .ic').innerHTML = icon('camera', { size: 16 });
  $('#meeting-history-toggle .ic').innerHTML = icon('history', { size: 16 });
  $('#smart-toggle .ic').innerHTML = icon('zap', { size: 14 });
  $('#more-btn').innerHTML = icon('more-horizontal', { size: 18 });
  $('#send-btn').innerHTML = icon('play', { size: 15 });

  // ---- state -------------------------------------------------------------
  let settings = null;
  let personalContext = null;
  let workspaceIndexState = [];
  let taskContext = { count: 0, maxCaptures: null, maxTotalBytes: 96 * 1024 * 1024, totalBytes: 0, pinnedCount: 0, lastCapturedAt: null, revision: 0, lastEviction: null, nearDuplicatesRejected: 0, fingerprintFailures: 0, ocrBytes: 0, ocrReadyCount: 0, ocrPendingCount: 0, ocrUnavailableCount: 0, ocrFailedCount: 0, ocrEvictedCount: 0, overlapLinkedCount: 0 };
  const taskContextPage = { offset: 0, limit: 50, total: 0, captures: [], revision: -1 };
  let taskContextListRequest = 0;
  let providerView = 'openai';
  let providerTestActive = false;
  // Whether this build can install an update, set by renderUpdateState.
  let updateInstallable = true;
  let shortcutStatus = [];
  let busy = false;
  let transcriptTurns = [];
  let transcriptGaps = [];
  let suppressedTranscript = [];
  const openSuppressedTranscript = new Set();
  let transcriptSearchQuery = '';
  let transcriptSearchIndex = 0;
  const partialTranscript = { you: null, them: null };
  let listeningActive = false;
  let meetingDetectedSince = null;
  let slideTracking = { enabled: false, active: false, paused: false, slides: [], total: 0 };
  let slideSettingDirty = false;
  let diagnosticsTimer = null;
  let activeRequestMode = null;
  let lastRequest = null; // the last request sent, so a failed answer can be retried
  let aiEl = null;       // current streaming <div class="ai-text">
  let caretEl = null;

  const messages = $('#messages');
  const AUDIO_SAMPLE_RATE = volyxLens.audioConfig.sampleRate;

  function updateListeningButton(active) {
    const button = $('#stop-btn');
    const label = active ? 'Stop Listening' : 'Start Listening';
    button.classList.toggle('active', active);
    button.querySelector('.listen-icon').innerHTML = icon(active ? 'stop-square' : 'mic', { size: 15 });
    button.title = label;
    button.setAttribute('aria-label', label);
  }
  updateListeningButton(false);

  function microphonePermissionDeniedMessage() {
    return volyxLens.platform === 'darwin'
      ? 'Allow Volyx Lens in System Settings → Privacy & Security → Microphone, then restart the app.'
      : 'Allow microphone access in your browser or operating system prompt, then try again.';
  }

  function formatTaskContextBytes(bytes) {
    const value = Math.max(0, Number(bytes) || 0);
    if (!value) return '0 MB';
    if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  }

  function taskContextTime(value) {
    const time = new Date(Number(value));
    return Number.isNaN(time.getTime()) ? 'Unknown time' : time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  // The transcript workspace also hosts the Slides toggle and panel. While
  // Slides is on (or has slides to show) it must stay visible even when no
  // Listening session and no transcript rows exist.
  function slidesShowWorkspace() {
    return slideTracking.active || slideTracking.paused || slideTracking.slides.length > 0;
  }

  function renderSlideTracking(value) {
    const slidesHadWorkspace = slideTracking.active || slideTracking.paused || slideTracking.slides.length > 0;
    // Called from both exits below. It is local to this function so the
    // isolated vm harness in tests/slide-failure-state.test.js can still load
    // renderSlideTracking on its own.
    const syncWorkspace = () => {
      const slidesHaveWorkspace = slideTracking.active || slideTracking.paused || slideTracking.slides.length > 0;
      if (slidesHaveWorkspace !== slidesHadWorkspace && typeof renderTranscriptWorkspace === 'function') renderTranscriptWorkspace();
    };
    if (value && typeof value === 'object') {
      const active = value.enabled === true && value.active === true;
      slideTracking = {
        enabled: active,
        active,
        paused: value.paused === true || (value.enabled === true && value.active !== true),
        slides: Array.isArray(value.slides) ? value.slides : [],
        total: Math.max(0, Number(value.total) || 0),
      };
    }
    $('#slide-tracking-indicator').classList.toggle('hidden', !slideTracking.active);
    $('#slide-tracking-toolbar-indicator').classList.toggle('hidden', !slideTracking.active);
    const trackingToggle = $('#slide-tracking-toggle');
    if (trackingToggle) {
      trackingToggle.setAttribute('aria-checked', slideTracking.enabled ? 'true' : 'false');
      trackingToggle.classList.toggle('active', slideTracking.active);
      trackingToggle.title = slideTracking.paused
        ? 'Slide tracking is paused after a capture failure. Click to retry.'
        : slideTracking.enabled
          ? 'Slide tracking is on. Click to turn it off.'
          : 'Track presentation slides independently of Listening.';
    }
    const settingsToggle = $('#stt-slide-tracking');
    const settingsOpen = !$('#settings-scrim').classList.contains('hidden');
    if (!settingsOpen || !slideSettingDirty) {
      if (settingsToggle) {
        settingsToggle.checked = slideTracking.enabled;
        settingsToggle.setAttribute('aria-checked', slideTracking.enabled ? 'true' : 'false');
      }
      if (settings && settings.transcription) settings.transcription.slideTracking = slideTracking.enabled;
    }
    $('#slide-tracking-panel').classList.toggle('hidden', !slideTracking.active && slideTracking.slides.length === 0);
    $('#slide-tracking-count').textContent = `${slideTracking.total} ${slideTracking.total === 1 ? 'slide' : 'slides'}`;
    $('#slide-tracking-clear').disabled = slideTracking.total === 0;
    $('#slide-tracking-review').disabled = !slideTracking.slides.some((slide) => slide.ocrStatus === 'ready' && String(slide.text || '').trim());
    $('#slide-tracking-note').textContent = slideTracking.active
      ? 'Slide previews and nearby transcript stay in memory on this device and are never uploaded automatically.'
      : slideTracking.paused
        ? 'Slide tracking paused because screen capture was unavailable. Existing previews were kept; turn Slides on to retry.'
        : 'Slide previews stay in memory until tracking is turned off or the session is cleared.';

    const list = $('#slide-tracking-list');
    list.replaceChildren();
    if (!slideTracking.slides.length) {
      const empty = document.createElement('div');
      empty.className = 'task-context-empty';
      empty.textContent = slideTracking.active ? 'Waiting for a stable slide change…' : 'No slide changes detected.';
      list.appendChild(empty);
      syncWorkspace();
      return;
    }
    for (const slide of slideTracking.slides) {
      const row = document.createElement('div');
      row.className = 'slide-tracking-entry';
      row.setAttribute('role', 'listitem');
      if (typeof slide.preview === 'string' && slide.preview.startsWith('data:image/jpeg;base64,')) {
        const preview = document.createElement('img');
        preview.className = 'slide-tracking-preview';
        preview.src = slide.preview;
        preview.alt = `Preview of detected slide ${slide.sequence}`;
        row.appendChild(preview);
      }
      const copy = document.createElement('div');
      copy.className = 'slide-tracking-copy';
      const title = document.createElement('strong');
      title.textContent = `Slide ${slide.sequence} · ${taskContextTime(slide.detectedAt)}`;
      const excerpt = document.createElement('span');
      excerpt.textContent = String(slide.transcriptExcerpt || '').trim() || 'No nearby finalized transcript turns.';
      copy.append(title, excerpt);
      const ocr = document.createElement('span');
      if (slide.ocrStatus === 'ready' && String(slide.text || '').trim()) {
        ocr.textContent = `Local slide text (OCR; may contain errors):\n${slide.text}`;
      } else if (slide.ocrStatus === 'pending') {
        ocr.textContent = 'Local text recognition is processing…';
      } else if (slide.ocrStatus === 'unavailable') {
        ocr.textContent = 'Local text recognition is unavailable on this build.';
      } else if (slide.ocrStatus === 'failed') {
        ocr.textContent = 'Local text recognition failed for this slide.';
      } else {
        ocr.textContent = 'No text was recognized on this slide.';
      }
      copy.appendChild(ocr);
      row.appendChild(copy);
      list.appendChild(row);
    }
    syncWorkspace();
  }

  // Main sends one fixed clause per capture (and a state-level fallback for older
  // rows). Showing it turns "Text: Unavailable" into a reason the user can act on;
  // bounding it here keeps a malformed payload from stretching the metadata row.
  function taskContextOcrReason(capture) {
    // Evicted means the text was dropped to stay inside the memory budget, not
    // that recognition failed, so the availability reason does not apply to it.
    if (!capture || !['unavailable', 'failed'].includes(capture.ocrStatus)) return '';
    const label = String(capture.ocrReasonLabel || (taskContext.ocr && taskContext.ocr.label) || '').trim();
    return label.length > 120 ? `${label.slice(0, 117)}…` : label;
  }

  function taskContextOcrLabel(capture) {
    const characters = Math.max(0, Number(capture.ocrCharacters) || 0);
    const reason = taskContextOcrReason(capture);
    const suffix = reason ? ` — ${reason}` : '';
    if (capture.ocrStatus === 'pending') return 'Text: Processing';
    if (capture.ocrStatus === 'ready') return `Text: ${characters.toLocaleString()} chars${capture.ocrTruncated ? '+' : ''}`;
    if (capture.ocrStatus === 'failed') return `Text: Failed${suffix}`;
    if (capture.ocrStatus === 'evicted') return 'Text: Evicted';
    return `Text: Unavailable${suffix}`;
  }

  function taskContextOverlapLabel(capture) {
    if (!capture.overlapPreviousId || !capture.overlapLines) return '';
    const source = Number.isSafeInteger(capture.overlapPreviousSequence) ? `Screen ${capture.overlapPreviousSequence}` : 'an earlier screen';
    if (Number.isSafeInteger(capture.overlapLineStart) && Number.isSafeInteger(capture.overlapLineEnd)) {
      return `Overlap: lines ${capture.overlapLineStart}–${capture.overlapLineEnd} with ${source}`;
    }
    return `Overlap: ~${capture.overlapLines} lines with ${source}`;
  }

  function renderTaskContextEntries() {
    const list = $('#task-context-list');
    list.replaceChildren();
    if (!taskContextPage.captures.length) {
      const empty = document.createElement('div');
      empty.className = 'task-context-empty';
      empty.textContent = taskContextPage.total ? 'No captures on this page.' : 'No saved screens.';
      list.appendChild(empty);
    } else {
      for (const capture of taskContextPage.captures) {
        const row = document.createElement('div');
        row.className = `task-context-entry${capture.pinned ? ' pinned' : ''}`;
        row.dataset.captureId = capture.id;
        row.setAttribute('role', 'listitem');

        const copy = document.createElement('div');
        copy.className = 'task-context-entry-copy';
        const title = document.createElement('strong');
        title.textContent = `Screen ${capture.sequence}${capture.pinned ? ' · Pinned' : ''}`;
        const meta = document.createElement('span');
        const overlapLabel = taskContextOverlapLabel(capture);
        meta.textContent = `${taskContextTime(capture.capturedAt)} · ${formatTaskContextBytes(capture.bytes)} · ${taskContextOcrLabel(capture)}${overlapLabel ? ` · ${overlapLabel}` : ''}`;
        const ocrReason = taskContextOcrReason(capture);
        if (ocrReason) meta.title = `Local text recognition: ${ocrReason}.`;
        copy.append(title, meta);

        const pin = document.createElement('button');
        pin.type = 'button';
        pin.className = 'task-context-pin';
        pin.dataset.taskContextAction = 'pin';
        pin.setAttribute('aria-pressed', String(capture.pinned === true));
        pin.textContent = capture.pinned ? 'Unpin' : 'Pin';

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'task-context-remove';
        remove.dataset.taskContextAction = 'remove';
        remove.textContent = 'Remove';
        row.append(copy, pin, remove);
        list.appendChild(row);
      }
    }

    const pages = $('#task-context-pages');
    pages.classList.toggle('hidden', taskContextPage.total <= taskContextPage.limit);
    const start = taskContextPage.total ? taskContextPage.offset + 1 : 0;
    const end = Math.min(taskContextPage.total, taskContextPage.offset + taskContextPage.captures.length);
    $('#task-context-page-label').textContent = `${start}–${end} of ${taskContextPage.total}`;
    $('#task-context-prev').disabled = taskContextPage.offset <= 0;
    $('#task-context-next').disabled = taskContextPage.offset + taskContextPage.limit >= taskContextPage.total;
  }

  async function refreshTaskContextList({ offset = taskContextPage.offset, goLast = false } = {}) {
    const requestedOffset = goLast
      ? Math.max(0, Math.floor(Math.max(0, Number(taskContext.count) - 1) / taskContextPage.limit) * taskContextPage.limit)
      : Math.max(0, Number(offset) || 0);
    const requestId = ++taskContextListRequest;
    try {
      const result = await volyxLens.taskContextList(requestedOffset, taskContextPage.limit);
      if (requestId !== taskContextListRequest) return;
      if (result.total > 0 && result.offset >= result.total) {
        await refreshTaskContextList({ offset: Math.floor((result.total - 1) / taskContextPage.limit) * taskContextPage.limit });
        return;
      }
      taskContextPage.offset = result.offset;
      taskContextPage.total = result.total;
      taskContextPage.captures = Array.isArray(result.captures) ? result.captures : [];
      taskContextPage.revision = result.revision;
      renderTaskContextEntries();
    } catch (error) {
      if (requestId === taskContextListRequest) showStatus(error && error.message ? error.message : 'Task Context metadata is unavailable.');
    }
  }

  function renderTaskContext(value) {
    if (value && typeof value === 'object') taskContext = { ...taskContext, ...value };
    const count = Math.max(0, Number(taskContext.count) || 0);
    const pinned = Math.max(0, Number(taskContext.pinnedCount) || 0);
    const similarSkipped = Math.max(0, Number(taskContext.nearDuplicatesRejected) || 0);
    const fingerprintFailures = Math.max(0, Number(taskContext.fingerprintFailures) || 0);
    const overlapLinked = Math.max(0, Number(taskContext.overlapLinkedCount) || 0);
    $('#task-context-count').textContent = `${count} ${count === 1 ? 'screen' : 'screens'} · ${formatTaskContextBytes(taskContext.totalBytes)}${pinned ? ` · ${pinned} pinned` : ''}${overlapLinked ? ` · ${overlapLinked} overlap ${overlapLinked === 1 ? 'link' : 'links'}` : ''}${similarSkipped ? ` · ${similarSkipped} similar skipped` : ''}${fingerprintFailures ? ` · ${fingerprintFailures} visual ${fingerprintFailures === 1 ? 'check' : 'checks'} unavailable` : ''}`;
    $('#task-context-clear').disabled = count === 0;
    $('#task-context-undo').disabled = count === 0;
    $('#task-context-capture').disabled = false;
    const actionCount = $('#task-context-action-count');
    actionCount.textContent = String(count);
    actionCount.classList.toggle('hidden', count === 0);
    const selectionNote = pinned ? ` ${pinned} pinned ${pinned === 1 ? 'screen is' : 'screens are'} protected from ordinary eviction and prioritized for requests.` : '';
    $('#task-context-request-note').textContent = count > 39
      ? `A request attaches at most 39 images in total, including the current screen, using local OCR relevance, pins, and context priority; ${count - 39} saved screens remain local.${selectionNote}`
      : `A single request uses a bounded visual window.${selectionNote || ' Volyx Lens discloses if saved screens are omitted.'}`;

    const eviction = $('#task-context-eviction');
    const event = taskContext.lastEviction;
    if (event && Number(event.count) > 0) {
      const labels = (Array.isArray(event.captures) ? event.captures : []).map((capture) => `Screen ${capture.sequence}`);
      const omitted = Math.max(0, Number(event.omitted) || 0);
      eviction.textContent = `Memory limit: ${event.count} oldest unpinned ${event.count === 1 ? 'screen was' : 'screens were'} evicted at ${taskContextTime(event.occurredAt)}${labels.length ? ` (${labels.join(', ')}${omitted ? ` and ${omitted} more` : ''})` : ''}.`;
      eviction.classList.remove('hidden');
    } else {
      eviction.textContent = '';
      eviction.classList.add('hidden');
    }

    if (count === 0) {
      taskContextListRequest += 1;
      Object.assign(taskContextPage, { offset: 0, total: 0, captures: [], revision: Number(taskContext.revision) || 0 });
      renderTaskContextEntries();
    } else if (!$('#task-context-panel').classList.contains('hidden') && taskContextPage.revision !== taskContext.revision) {
      refreshTaskContextList({ goLast: value && value.added === true });
    }
  }

  function setTaskContextOpen(open) {
    $('#task-context-panel').classList.toggle('hidden', !open);
    $('#task-context-toggle').setAttribute('aria-expanded', String(open));
    if (open && taskContextPage.revision !== taskContext.revision) refreshTaskContextList();
  }

  $('#task-context-toggle').addEventListener('click', () => {
    setTaskContextOpen($('#task-context-toggle').getAttribute('aria-expanded') !== 'true');
  });

  async function captureTaskContext() {
    const button = $('#task-context-capture');
    button.disabled = true;
    const original = button.innerHTML;
    button.textContent = 'Capturing…';
    try {
      renderTaskContext(await volyxLens.taskContextCapture());
    } catch (error) {
      showStatus(error && error.message ? error.message : 'Task context could not capture the screen.');
    } finally {
      button.innerHTML = original;
      renderTaskContext(taskContext);
    }
  }

  $('#task-context-capture').addEventListener('click', captureTaskContext);
  $('#task-context-undo').addEventListener('click', async () => {
    try {
      renderTaskContext(await volyxLens.taskContextUndo());
      showStatus('Last Task Context screen removed.');
    } catch (error) { showStatus(error && error.message ? error.message : 'The last Task Context screen could not be removed.'); }
  });
  $('#task-context-clear').addEventListener('click', async () => {
    try {
      renderTaskContext(await volyxLens.taskContextClear());
      showStatus('Task context cleared from memory.');
    } catch (error) { showStatus(error && error.message ? error.message : 'Task context could not be cleared.'); }
  });
  $('#task-context-list').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-task-context-action]');
    const row = button && button.closest('.task-context-entry');
    if (!button || !row) return;
    const id = row.dataset.captureId;
    const capture = taskContextPage.captures.find((entry) => entry.id === id);
    if (!capture) { await refreshTaskContextList(); return; }
    button.disabled = true;
    try {
      if (button.dataset.taskContextAction === 'pin') {
        const result = await volyxLens.taskContextPin(id, !capture.pinned);
        renderTaskContext(result);
        showStatus(result.updated ? `Screen ${capture.sequence} ${capture.pinned ? 'unpinned' : 'pinned'}.` : 'That Task Context screen is no longer available.');
      } else if (button.dataset.taskContextAction === 'remove') {
        const result = await volyxLens.taskContextRemove(id);
        renderTaskContext(result);
        showStatus(result.removed ? `Screen ${capture.sequence} removed from Task Context.` : 'That Task Context screen is no longer available.');
      }
      await refreshTaskContextList();
    } catch (error) {
      showStatus(error && error.message ? error.message : 'Task Context could not be updated.');
      await refreshTaskContextList();
    }
  });
  $('#task-context-prev').addEventListener('click', () => refreshTaskContextList({ offset: Math.max(0, taskContextPage.offset - taskContextPage.limit) }));
  $('#task-context-next').addEventListener('click', () => refreshTaskContextList({ offset: taskContextPage.offset + taskContextPage.limit }));
  $('#slide-tracking-toggle').addEventListener('click', async () => {
    const button = $('#slide-tracking-toggle');
    if (button.disabled) return;
    const next = !slideTracking.enabled;
    button.disabled = true;
    try {
      const result = await volyxLens.slideTrackingSetEnabled(next);
      const nextState = result && typeof result === 'object' ? result : slideTracking;
      renderSlideTracking(nextState);
      showStatus(nextState.enabled
        ? 'Slide tracking on. It watches for stable slide changes independently of Listening.'
        : nextState.paused
          ? 'Slide tracking is paused because screen capture is unavailable. Existing previews were kept; click Slides to retry.'
          : 'Slide tracking off. Tracked slide previews and transcript excerpts were cleared from memory.');
    } catch (error) {
      showStatus(error && error.message ? error.message : 'Slide tracking could not be changed.');
    } finally {
      button.disabled = false;
    }
  });
  $('#slide-tracking-clear').addEventListener('click', async () => {
    try {
      renderSlideTracking(await volyxLens.slideTrackingClear());
      showStatus('Tracked slide previews and transcript excerpts cleared from memory.');
    } catch (error) {
      showStatus(error && error.message ? error.message : 'Tracked slides could not be cleared.');
    }
  });
  $('#slide-tracking-review').addEventListener('click', async () => {
    const button = $('#slide-tracking-review');
    button.disabled = true;
    try {
      const review = await volyxLens.slideTrackingReview();
      $('#slide-review-destination').textContent =
        `This will send locally recognized text from ${review.slideCount} slide${review.slideCount === 1 ? '' : 's'} and the current session transcript to ${review.provider}. Screenshots are not sent. Review the exact slide text below.`;
      $('#slide-review-preview').textContent = `SLIDE TEXT (local OCR; may contain errors)\n${review.slideContext}\n\nMEETING TRANSCRIPT\n${review.transcriptContext || '(no transcript captured)'}`;
      $('#slide-review-confirm').dataset.reviewToken = review.token;
      $('#slide-review-confirm').disabled = false;
      document.getElementById('slide-review-dialog').showModal();
    } catch (error) {
      showStatus(error && error.message ? error.message : 'Slide review could not be prepared.');
    } finally {
      button.disabled = !slideTracking.slides.some((slide) => slide.ocrStatus === 'ready' && String(slide.text || '').trim());
    }
  });
  $('#slide-review-confirm').addEventListener('click', async () => {
    const button = $('#slide-review-confirm');
    const token = button.dataset.reviewToken;
    if (!token) return;
    button.disabled = true;
    try {
      const result = await volyxLens.slideTrackingReview({ confirmed: true, token });
      delete button.dataset.reviewToken;
      document.getElementById('slide-review-dialog').close();
      showStatus(`Sent text from ${result.slideCount} tracked slides to ${result.provider}; screenshots were not sent.`);
    } catch (error) {
      const message = error && error.message ? error.message : 'Slide review could not be sent.';
      showStatus(message);
      if (/expired|session changed|selected provider changed/i.test(message)) {
        delete button.dataset.reviewToken;
        button.disabled = true;
        document.getElementById('slide-review-dialog').close();
        void volyxLens.slideTrackingReview({ cancelled: true, token }).catch(() => {});
      }
    } finally {
      button.disabled = !button.dataset.reviewToken;
    }
  });
  document.getElementById('slide-review-dialog').addEventListener('close', () => {
    const button = $('#slide-review-confirm');
    const token = button.dataset.reviewToken;
    if (!token) return;
    delete button.dataset.reviewToken;
    button.disabled = true;
    void volyxLens.slideTrackingReview({ cancelled: true, token }).catch(() => {});
  });
  async function getRecoverySummary() {
    try {
      return await volyxLens.recoveryGet();
    } catch (error) {
      console.error('[meeting-recovery] lookup failed', String(error && error.message || 'unknown').slice(0, 160));
      showStatus('Meeting recovery could not be checked. You can continue using Volyx Lens.');
      return { unavailable: true };
    }
  }

  const meetingRecoveryDialog = document.getElementById('meeting-recovery-dialog');
  meetingRecoveryDialog.addEventListener('cancel', (event) => event.preventDefault());
  $('#meeting-recovery-restore').addEventListener('click', async () => {
    const button = $('#meeting-recovery-restore');
    button.disabled = true;
    try {
      const result = await volyxLens.recoveryRestore();
      transcriptTurns = result.turns.map((turn) => normalizeTranscriptTurn(turn)).filter(Boolean);
      suppressedTranscript = normalizeSuppressedTranscriptEntries(result.suppressedYouSegments);
      renderTranscriptWorkspace();
      meetingRecoveryDialog.close();
      volyxLens.setModalState(false);
      showStatus(`Restored ${transcriptTurns.length} transcript turns from the interrupted meeting.`);
    } catch (error) {
      showStatus(error && error.message ? error.message : 'The recovery draft could not be restored.');
    } finally {
      button.disabled = false;
    }
  });
  $('#meeting-recovery-discard').addEventListener('click', async () => {
    const button = $('#meeting-recovery-discard');
    button.disabled = true;
    try {
      await volyxLens.recoveryDiscard();
      meetingRecoveryDialog.close();
      volyxLens.setModalState(false);
      showStatus('The interrupted meeting draft was permanently discarded.');
    } catch (error) {
      showStatus(error && error.message ? error.message : 'The recovery draft could not be discarded.');
    } finally {
      button.disabled = false;
    }
  });

  // ---- meeting history ---------------------------------------------------
  let meetingHistoryRecords = [];
  let meetingHistorySearch = '';
  let meetingHistoryRequest = 0;
  let meetingDetail = null;
  let meetingNotesText = '';
  let meetingQaText = '';
  let meetingQaBusy = false;
  let meetingQaRequest = 0;
  let meetingMemoryEntries = [];
  // Unfinished editor text survives list rerenders. Entries leave this map only
  // after their own save or delete succeeds.
  const meetingMemoryDrafts = new Map();
  let meetingHistorySearchTimer = null;
  // How many records the store keeps, and how long a deleted one stays
  // recoverable. Both are fetched rather than hardcoded so the sentences the
  // pane shows cannot drift from the store's own limits.
  let meetingHistoryMax = null;
  let meetingTrashDays = null;
  let meetingTrashCount = 0;
  // Ids from the delete that just happened, so Undo restores exactly those and
  // nothing else. Cleared once used or superseded.
  let meetingLastDeleted = [];
  // Which copy of a saved transcript the pane shows: the cleaned one when the
  // user asked for it, otherwise exactly what was heard.
  let meetingViewMode = 'cleaned';
  let meetingSelectMode = false;
  const meetingSelected = new Set();

  function meetingReasonLabel(reason) {
    if (reason === 'capture-stop') return 'listening stopped';
    if (reason === 'new-session') return 'new session started';
    if (reason === 'app-quit') return 'app quit';
    return reason || 'saved meeting';
  }

  function meetingDateLabel(ms) {
    try { return new Date(Number(ms)).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
    catch { return 'Unknown time'; }
  }

  function renderHistoryLimit() {
    const line = $('#meeting-history-limit');
    if (!line) return;
    line.textContent = meetingHistoryMax
      ? `Up to ${meetingHistoryMax} saved meetings are kept on this device; the oldest are removed first.`
      : 'Saved meetings are kept on this device.';
  }

  function renderRestoreDeleted() {
    const button = $('#meeting-history-restore-trash');
    if (!button) return;
    const has = meetingTrashCount > 0;
    button.classList.toggle('hidden', !has);
    button.textContent = has ? `Restore deleted (${meetingTrashCount})` : 'Restore deleted';
  }

  // Re-read the store's limits instead of caching them: the trash count changes
  // with every delete, undo and clear, and the pane has to keep up.
  async function refreshHistoryLimits() {
    try {
      const limits = await volyxLens.historyLimits();
      const max = Number(limits && limits.maxRecords);
      if (Number.isFinite(max) && max > 0) meetingHistoryMax = max;
      const trashDays = Number(limits && limits.trashRetentionDays);
      if (Number.isFinite(trashDays) && trashDays > 0) meetingTrashDays = trashDays;
      const trashCount = Number(limits && limits.trashCount);
      meetingTrashCount = Number.isFinite(trashCount) && trashCount > 0 ? trashCount : 0;
    } catch {
      // The pane works without the sentences; a failure here needs no message.
    }
    renderHistoryLimit();
    renderRestoreDeleted();
  }

  // A pruned record is a saved meeting the user can no longer open, so it gets
  // a line in the pane instead of only a toast that scrolls away.
  function showHistoryPruneNotice(count) {
    const removed = Number(count);
    if (!Number.isFinite(removed) || removed <= 0) return;
    const notice = $('#meeting-history-prune-notice');
    const text = $('#meeting-history-prune-text');
    if (!notice || !text) return;
    text.textContent = meetingHistoryMax
      ? `${removed} older saved meeting${removed === 1 ? ' was' : 's were'} removed because only ${meetingHistoryMax} saved meetings are kept.`
      : `${removed} older saved meeting${removed === 1 ? ' was' : 's were'} removed to stay within the meeting history limit.`;
    notice.classList.remove('hidden');
  }

  function renderMeetingHistory() {
    const list = $('#meeting-history-list');
    const query = meetingHistorySearch.trim().toLowerCase();
    const records = query
      ? meetingHistoryRecords.filter((record) => [
        meetingDateLabel(record.endedAt || record.startedAt),
        meetingReasonLabel(record.reason),
        record.participant || '',
        record.preview || '',
        record.previewCleaned || '',
        record.notesSummary || '',
      ].join(' ').toLowerCase().includes(query))
      : meetingHistoryRecords;
    list.replaceChildren();
    $('#meeting-history-count').textContent = `${records.length} ${records.length === 1 ? 'meeting' : 'meetings'}`;
    $('#meeting-history-action-count').textContent = String(meetingHistoryRecords.length);
    $('#meeting-history-action-count').classList.toggle('hidden', meetingHistoryRecords.length === 0);
    $('#meeting-history-clear').disabled = meetingHistoryRecords.length === 0;
    if (!records.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = meetingHistoryRecords.length
        ? 'No saved meetings match this search.'
        : 'No meeting history yet. Enable "Save meeting history" in Settings → Listening, then stop listening or start a new session to save one.';
      list.appendChild(empty);
      return;
    }
    for (const record of records) {
      const row = document.createElement('div');
      row.className = 'history-entry';
      row.dataset.meetingId = record.id;
      row.setAttribute('role', 'listitem');
      if (meetingSelectMode) {
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.className = 'history-entry-select';
        check.checked = meetingSelected.has(record.id);
        check.setAttribute('aria-label', `Select meeting from ${meetingDateLabel(record.endedAt || record.startedAt)}`);
        check.addEventListener('change', () => {
          if (check.checked) meetingSelected.add(record.id);
          else meetingSelected.delete(record.id);
          updateMeetingSelectionUi();
        });
        row.appendChild(check);
      }
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'history-entry-open';
      const when = document.createElement('strong');
      when.textContent = meetingDateLabel(record.endedAt || record.startedAt);
      if (record.meeting) {
        const badge = document.createElement('span');
        badge.className = 'history-meeting-badge';
        badge.textContent = 'Meeting';
        when.append(' ', badge);
      }
      if (record.hasNotes) {
        const notesBadge = document.createElement('span');
        notesBadge.className = 'history-notes-badge';
        notesBadge.textContent = record.notesSource === 'cleaned'
          ? 'Notes · cleaned'
          : (record.notesSource === 'processed' ? 'Notes · processed' : 'Notes');
        when.append(' ', notesBadge);
      }
      if (record.hasCleaned) {
        const cleanedBadge = document.createElement('span');
        cleanedBadge.className = 'history-cleaned-badge';
        cleanedBadge.textContent = 'Cleaned';
        when.append(' ', cleanedBadge);
      }
      const meta = document.createElement('span');
      const who = record.participant ? ` · ${record.participant}` : '';
      const shown = record.previewCleaned || record.preview;
      meta.textContent = `${record.turnCount} ${record.turnCount === 1 ? 'turn' : 'turns'}${who} · ${meetingReasonLabel(record.reason)}${shown ? ' · ' + shown : ''}`;
      open.append(when, meta);
      const whoPrefix = record.participant ? `${record.participant}, ` : '';
      open.setAttribute('aria-label', `${meetingDateLabel(record.endedAt || record.startedAt)}, ${whoPrefix}${record.turnCount} ${record.turnCount === 1 ? 'turn' : 'turns'}, ${meetingReasonLabel(record.reason)}`);
      open.addEventListener('click', () => openMeetingDetail(record.id));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'history-entry-delete';
      remove.textContent = '×';
      remove.title = 'Delete this meeting';
      remove.setAttribute('aria-label', 'Delete meeting');
      remove.addEventListener('click', async () => {
        if (!window.confirm('Delete this saved meeting? Any saved memory linked to it will also be deleted and will not return on Undo.')) return;
        try {
          const result = await volyxLens.historyDelete(record.id);
          meetingSelected.delete(record.id);
          setHistoryUndo(result && result.removed ? [record.id] : []);
          showStatus(result && result.removed
            ? `Meeting deleted.${result.memoryRemoved ? ' Its saved memory was also deleted.' : ''} Undo is in the history pane.`
            : 'That meeting is no longer available.');
          await refreshHistoryLimits();
          await loadMeetingHistory();
        } catch (error) { showStatus(error && error.message ? error.message : 'The meeting could not be deleted.'); }
      });
      row.append(open, remove);
      list.appendChild(row);
    }
    updateMeetingSelectionUi();
  }

  async function loadMeetingHistory({ quiet = false } = {}) {
    const request = ++meetingHistoryRequest;
    try {
      const records = await volyxLens.historyList();
      if (request !== meetingHistoryRequest) return;
      meetingHistoryRecords = Array.isArray(records) ? records : [];
      renderMeetingHistory();
    } catch (error) {
      if (request !== meetingHistoryRequest) return;
      if (!quiet) showStatus(error && error.message ? error.message : 'Meeting history could not be loaded.');
    }
  }

  function setMeetingHistoryOpen(open) {
    $('#meeting-history-panel').classList.toggle('hidden', !open);
    $('#meeting-history-toggle').setAttribute('aria-expanded', String(open));
    if (open) {
      refreshHistoryLimits();
      loadMeetingHistory({ quiet: true });
    }
  }

  $('#meeting-history-toggle').addEventListener('click', () => {
    setMeetingHistoryOpen($('#meeting-history-toggle').getAttribute('aria-expanded') !== 'true');
  });

  $('#meeting-history-prune-dismiss').addEventListener('click', () => {
    $('#meeting-history-prune-notice').classList.add('hidden');
  });

  // A delete is recoverable for a while, so the pane says so and offers the one
  // action that matters. The button carries the ids, not a "last action".
  function setHistoryUndo(ids) {
    meetingLastDeleted = Array.isArray(ids) ? ids.slice() : [];
    const row = $('#meeting-history-undo-row');
    if (!row) return;
    row.classList.toggle('hidden', meetingLastDeleted.length === 0);
    const text = $('#meeting-history-undo-text');
    if (!text) return;
    const count = meetingLastDeleted.length;
    text.textContent = count
      ? `Deleted ${count} saved meeting${count === 1 ? '' : 's'}. Undo keeps ${count === 1 ? 'it' : 'them'} recoverable for ${meetingTrashDays || 30} days.`
      : '';
  }

  $('#meeting-history-undo').addEventListener('click', async () => {
    const button = $('#meeting-history-undo');
    if (!meetingLastDeleted.length || button.disabled) return;
    const ids = meetingLastDeleted.slice();
    button.disabled = true;
    try {
      const result = await volyxLens.historyUndoDelete(ids);
      const restored = Number(result && result.restored) || 0;
      const blocked = Number(result && result.blocked) || 0;
      const missing = Array.isArray(result && result.missing) ? result.missing.length : 0;
      const parts = [restored
        ? `Restored ${restored} saved meeting${restored === 1 ? '' : 's'}.`
        : 'Nothing was restored.'];
      if (blocked) parts.push(`${blocked} could not come back because only ${meetingHistoryMax || 'the limit'} saved meetings are kept. Delete one and undo again.`);
      if (missing) parts.push(`${missing} ${missing === 1 ? 'copy is' : 'copies are'} no longer in the undo folder.`);
      showStatus(parts.join(' '));
      if (!blocked && !missing) setHistoryUndo([]);
      await refreshHistoryLimits();
      await loadMeetingHistory({ quiet: true });
    } catch (error) {
      showStatus(error && error.message ? error.message : 'Those meetings could not be restored.');
    } finally {
      button.disabled = false;
    }
  });

  // Backing up is the safety net for a store that deletes permanently, so the
  // outcome is reported in the pane with its counts, not only in a toast.
  function setHistoryBackupStatus(message) {
    const line = $('#meeting-history-backup-status');
    if (!line) return;
    line.textContent = message || '';
    line.title = message || '';
  }

  function backupCountLabel(count) {
    return `${count} saved meeting${count === 1 ? '' : 's'}`;
  }

  $('#meeting-history-restore-trash').addEventListener('click', async () => {
    const button = $('#meeting-history-restore-trash');
    if (button.disabled) return;
    button.disabled = true;
    try {
      const result = await volyxLens.historyRestoreTrash();
      const restored = Number(result && result.restored) || 0;
      const blocked = Number(result && result.blocked) || 0;
      showStatus(restored
        ? `Restored ${restored} deleted meeting${restored === 1 ? '' : 's'}.${blocked ? ` ${blocked} could not come back because only ${meetingHistoryMax || 'the limit'} saved meetings are kept.` : ''}`
        : 'There is nothing to restore.');
      setHistoryUndo([]);
      await refreshHistoryLimits();
      await loadMeetingHistory({ quiet: true });
    } catch (error) {
      showStatus(error && error.message ? error.message : 'The deleted meetings could not be restored.');
    } finally {
      button.disabled = false;
    }
  });

  $('#meeting-history-backup-all').addEventListener('click', async () => {
    const button = $('#meeting-history-backup-all');
    if (button.disabled) return;
    button.disabled = true;
    setHistoryBackupStatus('Writing the backup…');
    try {
      const result = await volyxLens.historyBackupAll();
      if (!result || result.canceled) {
        setHistoryBackupStatus('');
        return;
      }
      const count = Number(result.records) || 0;
      const unreadable = Number(result.unreadable) || 0;
      setHistoryBackupStatus(
        `Backed up ${backupCountLabel(count)} to ${result.directory}.`
        + (unreadable ? ` ${unreadable} record${unreadable === 1 ? '' : 's'} could not be read and ${unreadable === 1 ? 'is' : 'are'} not in the backup.` : ''),
      );
    } catch (error) {
      setHistoryBackupStatus(error && error.message ? error.message : 'The backup could not be written.');
    } finally {
      button.disabled = false;
    }
  });

  $('#meeting-history-restore-all').addEventListener('click', async () => {
    const button = $('#meeting-history-restore-all');
    if (button.disabled) return;
    button.disabled = true;
    setHistoryBackupStatus('Restoring…');
    try {
      const result = await volyxLens.historyRestoreAll();
      if (!result || result.canceled) {
        setHistoryBackupStatus('');
        return;
      }
      if (!result.imported) {
        const blocked = Number(result.blocked) || 0;
        setHistoryBackupStatus(
          result.reason === 'no_room' && blocked
            ? `Not enough room: ${blocked} saved meeting${blocked === 1 ? '' : 's'} would not fit beside the ${meetingHistoryMax || 200} already kept. Nothing was restored.`
            : result.reason === 'no_records'
              ? 'That folder has no saved meetings Volyx Lens can read.'
              : 'Nothing was restored.',
        );
        return;
      }
      const skipped = Number(result.skipped) || 0;
      const pruned = Number(result.pruned) || 0;
      setHistoryBackupStatus(
        `Restored ${backupCountLabel(result.imported)}.`
        + (skipped ? ` ${skipped} file${skipped === 1 ? '' : 's'} could not be read.` : '')
        + (pruned ? ` ${pruned} older meeting${pruned === 1 ? ' was' : 's were'} removed to stay within the limit.` : ''),
      );
    } catch (error) {
      setHistoryBackupStatus(error && error.message ? error.message : 'The backup could not be restored.');
    } finally {
      button.disabled = false;
    }
  });

  function meetingEntryButtons() {
    return [...document.querySelectorAll('#meeting-history-list .history-entry-open')];
  }

  $('#meeting-history-list').addEventListener('keydown', (event) => {
    const buttons = meetingEntryButtons();
    if (!buttons.length) return;
    const index = buttons.indexOf(document.activeElement);
    const focusAt = (position) => {
      const target = buttons[Math.max(0, Math.min(buttons.length - 1, position))];
      if (target) target.focus();
    };
    if (event.key === 'ArrowDown') { event.preventDefault(); focusAt(index < 0 ? 0 : index + 1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); focusAt(index < 0 ? 0 : index - 1); }
    else if (event.key === 'Home') { event.preventDefault(); focusAt(0); }
    else if (event.key === 'End') { event.preventDefault(); focusAt(buttons.length - 1); }
    else if (event.key === 'Escape' && meetingSelectMode) {
      event.preventDefault();
      meetingSelectMode = false;
      meetingSelected.clear();
      renderMeetingHistory();
    }
  });

  function updateMeetingSelectionUi() {
    const toggle = $('#meeting-history-select');
    if (toggle) {
      toggle.setAttribute('aria-pressed', String(meetingSelectMode));
      toggle.textContent = meetingSelectMode ? 'Cancel' : 'Select';
    }
    const remove = $('#meeting-history-delete-selected');
    if (remove) {
      remove.classList.toggle('hidden', !meetingSelectMode || meetingSelected.size === 0);
      remove.textContent = meetingSelected.size ? `Delete ${meetingSelected.size}` : 'Delete selected';
    }
  }

  $('#meeting-history-select').addEventListener('click', () => {
    meetingSelectMode = !meetingSelectMode;
    if (!meetingSelectMode) meetingSelected.clear();
    renderMeetingHistory();
    updateMeetingSelectionUi();
  });

  $('#meeting-history-delete-selected').addEventListener('click', async () => {
    const ids = [...meetingSelected];
    if (!ids.length) return;
    if (!window.confirm(`Delete ${ids.length} saved meeting${ids.length === 1 ? '' : 's'}? Any linked memories will also be deleted and will not return on Undo.`)) return;
    try {
      const result = await volyxLens.historyDeleteMany(ids);
      meetingSelected.clear();
      meetingSelectMode = false;
      setHistoryUndo(result && result.removed ? (Array.isArray(result.ids) ? result.ids : ids) : []);
      const memoryFailureNotice = result && result.memoryFailures
        ? ` ${result.memoryFailures} meeting${result.memoryFailures === 1 ? '' : 's'} could not be deleted with its linked memory.`
        : '';
      showStatus(result && result.removed
        ? `Deleted ${result.removed} saved meeting${result.removed === 1 ? '' : 's'}${result.memoriesRemoved ? ` and ${result.memoriesRemoved} linked memor${result.memoriesRemoved === 1 ? 'y' : 'ies'}` : ''}.${memoryFailureNotice} Undo is in the history pane.`
        : memoryFailureNotice || 'Nothing was deleted.');
      await refreshHistoryLimits();
      await loadMeetingHistory();
      updateMeetingSelectionUi();
    } catch (error) { showStatus(error && error.message ? error.message : 'Those meetings could not be deleted.'); }
  });

  function hasCleanedView() {
    return !!meetingDetail
      && meetingDetail.cleaned
      && Array.isArray(meetingDetail.cleaned.texts)
      && meetingDetail.cleaned.texts.length === meetingDetail.turns.length;
  }

  function hasOriginalWording() {
    return !!meetingDetail && Array.isArray(meetingDetail.turns)
      && meetingDetail.turns.some((turn) => typeof turn.rawText === 'string' && turn.rawText !== turn.text);
  }

  // The deterministic processed copy is the saved turn.text. It deserves its own
  // stop only when an AI-cleaned copy would otherwise be the only readable view
  // and the recognizer's raw wording is also present.
  function hasProcessedView() {
    return hasCleanedView() && hasOriginalWording();
  }

  function readableMeetingTurns() {
    if (!meetingDetail) return [];
    if (meetingViewMode === 'raw') {
      return meetingDetail.turns.map((turn) => turn.rawText ? { ...turn, text: turn.rawText } : turn);
    }
    if (meetingViewMode === 'processed') return meetingDetail.turns;
    if (meetingViewMode !== 'cleaned' || !hasCleanedView()) return meetingDetail.turns;
    return meetingDetail.turns.map((turn, index) => ({
      ...turn,
      text: String(meetingDetail.cleaned.texts[index] || '').trim() || turn.text,
    }));
  }

  const VIEW_ORDER = ['cleaned', 'raw', 'processed', 'changes'];
  const VIEW_LABELS = { cleaned: 'Cleaned', raw: 'Raw', processed: 'Processed', changes: 'Changes' };
  const VIEW_TITLES = {
    cleaned: 'Showing the cleaned copy. Click for the exact wording that was heard.',
    raw: 'Showing the exact wording that was heard. Click to see what cleanup changed.',
    processed: 'Showing the saved deterministic processing result. Click to see what cleanup changed.',
    changes: 'Showing only the turns where the wording changed. Click to return to the cleaned copy.',
  };

  // Processed joins the cycle only when all three copies exist; with two copies
  // the existing Cleaned/Raw (or Processed/Raw) cycle is unchanged.
  function meetingViewOrder() {
    if (!hasCleanedView()) return ['cleaned', 'raw'];
    return hasProcessedView() ? VIEW_ORDER : ['cleaned', 'raw', 'changes'];
  }

  function updateMeetingViewToggle() {
    const toggle = $('#meeting-view-toggle');
    if (!toggle) return;
    const available = hasCleanedView() || hasOriginalWording();
    toggle.classList.toggle('hidden', !available);
    toggle.setAttribute('aria-pressed', String(available && meetingViewMode === 'cleaned'));
    toggle.textContent = meetingViewMode === 'cleaned' && !hasCleanedView() ? 'Processed' : (VIEW_LABELS[meetingViewMode] || 'Raw');
    toggle.title = meetingViewMode === 'cleaned' && !hasCleanedView()
      ? 'Showing the processed transcript. Click for original recognizer wording.'
      : (VIEW_TITLES[meetingViewMode] || VIEW_TITLES.raw);
  }

  // Compare what was said, not how it was punctuated. Cleanup adds a full stop
  // to most turns, and listing every one of those would bury the repairs that
  // actually changed words.
  function normalizeMeetingText(text) {
    return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  }

  // Turns whose words changed, plus a count of turns the pass only punctuated,
  // so the user can audit the pass instead of trusting it.
  function changedMeetingTurns() {
    if (!hasCleanedView()) return { rows: [], punctuationOnly: 0 };
    const rows = [];
    let punctuationOnly = 0;
    meetingDetail.turns.forEach((turn, index) => {
      const cleaned = String(meetingDetail.cleaned.texts[index] || '').trim();
      const original = String(turn.rawText || turn.text || '').trim();
      if (!cleaned || cleaned === original) return;
      if (normalizeMeetingText(cleaned) === normalizeMeetingText(original)) {
        punctuationOnly += 1;
        return;
      }
      rows.push({ channel: turn.channel, raw: original, cleaned, ts: turn.ts });
    });
    return { rows, punctuationOnly };
  }

  function speakerLabelFor(channel) {
    if (channel === 'you') return 'You';
    const named = meetingDetail && meetingDetail.participant ? String(meetingDetail.participant).trim() : '';
    return named || 'Them';
  }

  function diarizationTime(ms) {
    const total = Math.max(0, Math.floor(Number(ms) || 0));
    const minutes = Math.floor(total / 60000);
    const seconds = Math.floor((total % 60000) / 1000);
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  // Speaker activity used to print elapsed mm:ss, which could not be matched to
  // the transcript's wall-clock rows. A run starts when its recorder was armed,
  // which can be after the meeting began (a settings change or a stop/start that
  // appends to the same record), so the anchor is the meeting start plus that
  // run's own offset. Missing offsets mean the run began with the meeting.
  function diarizationAnchor(offsetMs = 0) {
    const startedAt = Number(meetingDetail && meetingDetail.startedAt);
    if (!Number.isFinite(startedAt) || startedAt <= 0) return 0;
    const offset = Number(offsetMs);
    return startedAt + (Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0);
  }

  function diarizationClock(ts) {
    return transcriptTime(ts);
  }

  function diarizationRange(startMs, endMs, anchored, offsetMs = 0) {
    if (!anchored) return `${diarizationTime(startMs)}–${diarizationTime(endMs)}`;
    const base = diarizationAnchor(offsetMs);
    return `${diarizationClock(base + startMs)}–${diarizationClock(base + endMs)}`;
  }

  // Each failure reason maps to the action that can actually change it. An
  // unknown code stays visible as a fallback instead of being flattened into
  // "unavailable", which hid whether a download, a shorter meeting, or a retry
  // was the only possible next step.
  function diarizationFailureMessage(run) {
    const reason = String((run && run.reason) || '').slice(0, 80);
    switch (reason) {
      case 'diarizer_not_installed':
      case 'speech_diarizer_not_installed':
      case 'speech_model_not_installed':
        return 'The speaker model is not downloaded, so this meeting was saved without speaker activity. Open Settings → Listening → Speaker activity to download it before your next meeting.';
      case 'duration_limit_exceeded':
        return 'This meeting ran longer than the speaker-analysis limit, so no part of it was analyzed. Raise the limit in Settings → Listening → Speaker activity before the next meeting.';
      case 'insufficient_system_audio':
        return 'Less than a second of system audio was captured, so there was nothing to analyze.';
      case 'diarization_cancelled':
        return 'Speaker analysis was cancelled. Nothing was saved for this run.';
      case 'speech_diarizer_integrity_mismatch':
      case 'speech_model_integrity_mismatch':
        return 'The speaker model failed its SHA-256 integrity check. Remove it in Settings → Listening → Speaker activity and download it again.';
      case 'speech_worker_exited':
      case 'speech_worker_spawn_failed':
      case 'speech_worker_stopped':
      case 'speech_worker_unavailable':
        return 'The local speech worker stopped before analysis finished. Stop Listening and restart it; if it stops again, reinstall the on-device speech worker or choose another transcription route.';
      default:
        break;
    }
    return run && run.status === 'failed'
      ? `Speaker analysis failed (${reason || 'unknown error'}).`
      : `Speaker analysis is unavailable${reason ? ` (${reason})` : ''}.`;
  }

  // Adjacent segments from one slot are one stretch of speech. Merging them
  // keeps a busy call readable and keeps the rendered log well below the
  // thousands of segments an over-limit call can otherwise produce.
  function mergeDiarizationSegments(segments) {
    const merged = [];
    for (const segment of segments) {
      const last = merged[merged.length - 1];
      if (last && last.speakerId === segment.speakerId && segment.t0Ms - last.t1Ms <= 1000) {
        last.t1Ms = Math.max(last.t1Ms, segment.t1Ms);
        continue;
      }
      merged.push({ ...segment });
    }
    return merged;
  }

  const MAX_RENDERED_DIARIZATION_SEGMENTS = 400;

  // A read-only sidecar. Every label says "System Speaker N" and the copy
  // repeats that slots are local to the recording, so the pane never suggests
  // a persistent identity or a name for the other participant.
  function renderMeetingDiarization() {
    const container = $('#meeting-diarization');
    container.replaceChildren();
    const runs = meetingDetail && Array.isArray(meetingDetail.diarizationRuns) ? meetingDetail.diarizationRuns : [];
    container.classList.toggle('hidden', runs.length === 0);
    if (!runs.length) return;
    const heading = document.createElement('h3');
    heading.id = 'meeting-diarization-title';
    heading.textContent = 'System speaker activity';
    const note = document.createElement('p');
    note.className = 'history-diarization-note';
    const participant = meetingDetail && meetingDetail.participant ? String(meetingDetail.participant).trim() : '';
    // Naming the other speaker relabels every system-audio turn, so the old
    // "turns remain You/Them" note was false once a name was saved. State the
    // merge instead of denying it.
    note.textContent = participant
      ? `Speaker labels are arrival order within this recording (first new voice is 1): local to it, not names. Transcript rows above label all system audio as “${participant}”; these slots do not split that name. Times use this device's clock, anchored to the meeting start; they are not word-aligned to transcript rows.`
      : "Speaker labels are arrival order within this recording (first new voice is 1): local to it, not names. Transcript rows above still show You/Them because the system channel is not split by speaker. Times use this device's clock, anchored to the meeting start; they are not word-aligned to transcript rows.";
    container.append(heading, note);
    runs.forEach((run, runIndex) => {
      const section = document.createElement('section');
      section.className = 'history-diarization-run';
      const title = document.createElement('h3');
      const start = Number(run.durationMs) || 0;
      // Each run carries its own recording start. A record from before this
      // field exists has no offset and still renders against the meeting start.
      const runOffset = Number(run.audioStartOffsetMs) || 0;
      const anchored = diarizationAnchor(runOffset) > 0;
      if (run.reason === 'duration_limit_exceeded') {
        // durationMs here is the truncated buffer length, not coverage. Never
        // print it as if the meeting had been analyzed up to that point.
        title.textContent = 'System audio · not analyzed (time limit)';
      } else if (run.status === 'ready') {
        const prefix = runs.length > 1 ? `Recording ${runIndex + 1} · ` : '';
        title.textContent = `${prefix}System audio · ${diarizationRange(0, start, anchored, runOffset)}`;
      } else {
        title.textContent = 'System audio · not analyzed';
      }
      section.appendChild(title);
      if (run.status !== 'ready') {
        const status = document.createElement('p');
        status.textContent = diarizationFailureMessage(run);
        section.appendChild(status);
      } else if (!run.segments.length) {
        const empty = document.createElement('p');
        empty.textContent = 'No system speaker activity was detected.';
        section.appendChild(empty);
      } else {
        const list = document.createElement('ol');
        list.className = 'history-diarization-list';
        // The timeline is a named list so heading/list navigation reaches it and
        // the visual title is also its accessible name.
        list.setAttribute('aria-labelledby', 'meeting-diarization-title');
        // The store already orders segments, but a record read from an older
        // build may not be; display order is chronological either way.
        const segments = [...run.segments].sort((left, right) => left.t0Ms - right.t0Ms || left.t1Ms - right.t1Ms || left.speakerId - right.speakerId);
        const merged = mergeDiarizationSegments(segments);
        const visible = merged.slice(0, MAX_RENDERED_DIARIZATION_SEGMENTS);
        for (const segment of visible) {
          const item = document.createElement('li');
          const slot = Math.max(1, Math.min(4, Number(segment.speakerId) || 1));
          item.className = `history-diarization-segment speaker-slot-${slot}`;
          item.textContent = `System Speaker ${segment.speakerId} · ${diarizationRange(segment.t0Ms, segment.t1Ms, anchored, runOffset)}`;
          list.appendChild(item);
        }
        section.appendChild(list);
        if (merged.length > visible.length) {
          const more = document.createElement('p');
          more.className = 'history-diarization-more';
          more.textContent = `Showing the first ${visible.length} of ${merged.length} stretches of speech in this recording.`;
          section.appendChild(more);
        }
      }
      container.appendChild(section);
    });
  }

  function renderMeetingTurns() {
    const container = $('#meeting-history-turns');
    container.replaceChildren();
    if (!meetingDetail) return;
    if (meetingViewMode === 'changes' && hasCleanedView()) {
      const { rows: changes, punctuationOnly } = changedMeetingTurns();
      if (!changes.length) {
        const empty = document.createElement('div');
        empty.className = 'history-empty';
        empty.textContent = punctuationOnly
          ? 'Cleanup only fixed punctuation and capitalisation.'
          : 'Cleanup left every turn as it was heard.';
        container.appendChild(empty);
      }
      if (punctuationOnly) {
        const summary = document.createElement('div');
        summary.className = 'history-empty';
        summary.textContent = `Cleanup fixed punctuation or capitalisation on ${punctuationOnly} turn${punctuationOnly === 1 ? '' : 's'}.`;
        container.appendChild(summary);
      }
      for (const change of changes) {
        const row = document.createElement('div');
        row.className = `history-turn ${change.channel === 'you' ? 'you' : 'them'}`;
        const speaker = document.createElement('span');
        speaker.className = 'history-speaker';
        speaker.textContent = speakerLabelFor(change.channel);
        const body = document.createElement('span');
        const before = document.createElement('span');
        before.className = 'history-text history-text-before';
        before.textContent = change.raw;
        const after = document.createElement('span');
        after.className = 'history-text history-text-after';
        after.textContent = change.cleaned;
        body.append(before, after);
        const time = document.createElement('time');
        time.className = 'history-time';
        time.dateTime = new Date(change.ts).toISOString();
        time.textContent = transcriptTime(change.ts);
        row.append(speaker, body, time);
        container.appendChild(row);
      }
    } else {
      for (const turn of readableMeetingTurns()) {
        const row = document.createElement('div');
        row.className = `history-turn ${turn.channel === 'you' ? 'you' : 'them'}`;
        const speaker = document.createElement('span'); speaker.className = 'history-speaker'; speaker.textContent = speakerLabelFor(turn.channel);
        const text = document.createElement('span'); text.className = 'history-text'; text.textContent = turn.text;
        const time = document.createElement('time'); time.className = 'history-time'; time.dateTime = new Date(turn.ts).toISOString(); time.textContent = transcriptTime(turn.ts);
        row.append(speaker, text, time);
        container.appendChild(row);
      }
    }
    const count = meetingDetail.turns.length;
    const parts = [`${count} ${count === 1 ? 'turn' : 'turns'} · ${meetingReasonLabel(meetingDetail.reason)} · ${meetingDateLabel(meetingDetail.endedAt || meetingDetail.startedAt)}`];
    if (meetingDetail.meeting) parts.unshift('Meeting detected');
    if (hasCleanedView() && meetingViewMode === 'cleaned') parts.push('cleaned for readability');
    const stats = hasCleanedView() && meetingDetail.cleaned.stats;
    if (stats && Number.isFinite(stats.cleanedTurns)) {
      const kept = Number.isFinite(stats.rawFallbacks) ? stats.rawFallbacks : 0;
      parts.push(`${stats.cleanedTurns} of ${count} turns cleaned${kept ? `, ${kept} kept as heard` : ''}`);
    }
    $('#meeting-history-detail-meta').textContent = parts.join(' · ');
    updateMeetingViewToggle();
    updateMeetingExtras();
    renderMeetingDiarization();
  }

  let meetingDetailOpenerId = null;

  function hasMeetingNotes(notes) {
    return Boolean(notes && (
      notes.summary || notes.keyPoints?.length || notes.decisions?.length
      || notes.actionItems?.length || notes.followUp?.length
    ));
  }

  // A late diarization result only changes the timeline. Re-opening the whole
  // pane would wipe a participant name the user is typing and move focus.
  async function refreshMeetingDiarization(id) {
    try {
      const record = await volyxLens.historyGet(id);
      if (!record || !meetingDetail || meetingDetail.id !== id) return;
      meetingDetail = { ...meetingDetail, diarizationRuns: record.diarizationRuns || [] };
      renderMeetingDiarization();
    } catch {}
  }

  // New turns for the open meeting: update the transcript in place so the
  // user keeps Raw/Cleaned and focus stays where it was.
  async function refreshMeetingTurns(id) {
    try {
      const record = await volyxLens.historyGet(id);
      if (!record || !meetingDetail || meetingDetail.id !== id) return;
      meetingDetail = record;
      renderMeetingTurns();
    } catch {}
  }

  function localCitationClock(ts) {
    if (!Number.isFinite(ts)) return '';
    const date = new Date(ts);
    const pad = (value) => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  // A reference is only real when it names a turn that exists and whose clock
  // matches the one shown in the answer. A turn number alone is not enough:
  // the model can pair a real #N with an invented time, and that must not
  // silently jump to a turn that says something else. A clock-only reference
  // is accepted only when exactly one turn has that clock.
  function resolveMeetingCitation(clock, turnNumber, turns) {
    const list = Array.isArray(turns) ? turns : [];
    if (turnNumber !== null && turnNumber !== undefined) {
      const turn = list[turnNumber - 1];
      if (!turn) return -1;
      const actual = localCitationClock(turn.ts);
      if (clock === '--:--:--') return actual === '' ? turnNumber - 1 : -1;
      return actual === clock ? turnNumber - 1 : -1;
    }
    if (clock === '--:--:--') return -1;
    let found = -1;
    let matches = 0;
    for (let index = 0; index < list.length; index += 1) {
      if (localCitationClock(list[index].ts) !== clock) continue;
      matches += 1;
      if (found < 0) found = index;
    }
    return matches === 1 ? found : -1;
  }

  function resetMeetingQa() {
    if (meetingQaBusy) volyxLens.historyAbortAsk().catch(() => {});
    meetingQaRequest += 1;
    meetingQaBusy = false;
    meetingQaText = '';
    const input = $('#meeting-qa-input');
    if (input) { input.value = ''; input.disabled = false; }
    const button = $('#meeting-qa-ask');
    if (button) button.disabled = false;
    const out = $('#meeting-qa-output');
    if (out) { out.classList.add('hidden'); out.replaceChildren(); }
    const coverage = $('#meeting-qa-coverage');
    if (coverage) { coverage.classList.add('hidden'); coverage.textContent = ''; }
  }

  // Citations in the answer become buttons that scroll to the cited turn.
  // Built with text nodes, never innerHTML: a model answer is plain text and
  // must not be able to inject markup. A reference that does not resolve to a
  // real turn with that clock stays literal text instead of becoming a button.
  function renderMeetingAnswer(text = meetingQaText) {
    const out = $('#meeting-qa-output');
    if (!out) return 0;
    out.replaceChildren();
    const pattern = /\[((?:\d{2}:){2}\d{2}|--:--:--)(?: #(\d+))?(?: (?:You|Them))?\]/g;
    const turns = readableMeetingTurns();
    let unsupported = 0;
    let last = 0;
    let match;
    while ((match = pattern.exec(text))) {
      if (match.index > last) out.append(document.createTextNode(text.slice(last, match.index)));
      const clock = match[1];
      const turnNumber = match[2] !== undefined ? Number(match[2]) : null;
      const index = resolveMeetingCitation(clock, turnNumber, turns);
      if (index < 0) {
        unsupported += 1;
        out.append(document.createTextNode(match[0]));
        last = pattern.lastIndex;
        continue;
      }
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'citation-chip';
      chip.textContent = clock === '--:--:--' ? `turn ${turnNumber}` : clock;
      chip.title = 'Show this part of the transcript';
      chip.addEventListener('click', () => {
        // Changes view lists only changed turns, so its rows do not line up
        // with the transcript index. Return to a full view before targeting.
        if (meetingViewMode === 'changes') {
          meetingViewMode = hasCleanedView() ? 'cleaned' : 'processed';
          renderMeetingTurns();
        }
        const current = readableMeetingTurns();
        const target = resolveMeetingCitation(clock, turnNumber, current);
        const row = target >= 0 ? document.querySelectorAll('#meeting-history-turns .history-turn')[target] : null;
        if (!row) { showStatus('That turn is not in the transcript view.'); return; }
        row.scrollIntoView({ block: 'center' });
        row.classList.add('citation-target');
        setTimeout(() => row.classList.remove('citation-target'), 1600);
      });
      out.append(chip);
      last = pattern.lastIndex;
    }
    if (last < text.length) out.append(document.createTextNode(text.slice(last)));
    return unsupported;
  }

  async function openMeetingDetail(id) {
    try {
      const record = await volyxLens.historyGet(id);
      if (!record) { showStatus('That meeting is no longer available.'); return; }
      meetingDetail = record;
      const memoryButton = $('#meeting-memory-save');
      memoryButton.disabled = !hasMeetingNotes(record.notes);
      memoryButton.textContent = record.memory ? 'Update saved memory' : 'Save notes to memory';
      meetingDetailOpenerId = id;
      meetingNotesText = '';
      meetingViewMode = 'cleaned';
      resetMeetingQa();
      const out = $('#meeting-notes-output');
      out.classList.add('hidden');
      out.textContent = '';
      renderMeetingTurns();
      if (hasMeetingNotes(record.notes)) {
        const out = $('#meeting-notes-output');
        out.innerHTML = renderNotesHtml(record.notes, '');
        const source = document.createElement('p');
        source.className = 'notes-source';
        if (record.notes.source === 'cleaned') source.textContent = 'These notes were generated from the cleaned transcript.';
        else if (record.notes.source === 'processed') source.textContent = 'These notes were generated from the processed transcript after deterministic cleanup.';
        else if (record.notes.source === 'raw') source.textContent = 'These notes were generated from the transcript as it was heard.';
        if (source.textContent) {
          if ((record.notes.source === 'raw' || record.notes.source === 'processed') && hasCleanedView()) source.textContent += ' Regenerate them to use the cleaned copy.';
          out.prepend(source);
        }
        out.classList.remove('hidden');
      }
      $('#meeting-history-list').classList.add('hidden');
      $('#meeting-history-detail').classList.remove('hidden');
      $('#meeting-history-back').focus();
    } catch (error) { showStatus(error && error.message ? error.message : 'That meeting could not be opened.'); }
  }

  function closeMeetingDetail() {
    meetingDetail = null;
    const openerId = meetingDetailOpenerId;
    meetingDetailOpenerId = null;
    meetingNotesText = '';
    meetingViewMode = 'cleaned';
    resetMeetingQa();
    $('#meeting-notes-output').classList.add('hidden');
    $('#meeting-history-detail').classList.add('hidden');
    $('#meeting-history-list').classList.remove('hidden');
    const opener = openerId
      ? document.querySelector(`#meeting-history-list .history-entry[data-meeting-id="${openerId}"] .history-entry-open`)
      : null;
    const target = opener || meetingEntryButtons()[0];
    if (target) target.focus();
  }

  $('#meeting-history-back').addEventListener('click', closeMeetingDetail);

  $('#meeting-history-export').addEventListener('click', async () => {
    if (!meetingDetail) return;
    const button = $('#meeting-history-export'); button.disabled = true;
    try {
      const exportSource = meetingViewMode === 'raw' ? 'raw' : (meetingViewMode === 'processed' ? 'processed' : 'auto');
      const result = await volyxLens.historyExport(meetingDetail.id, $('#meeting-history-export-format').value, exportSource);
      if (result && !result.canceled) showStatus(`Exported ${result.turns} ${result.turns === 1 ? 'turn' : 'turns'} to ${result.filename}.`);
    } catch (error) { showStatus(error && error.message ? error.message : 'This meeting could not be exported.'); }
    finally { button.disabled = false; }
  });

  $('#meeting-history-delete').addEventListener('click', async () => {
    if (!meetingDetail) return;
    if (!window.confirm('Delete this saved meeting? Any saved memory linked to it will also be deleted and will not return on Undo.')) return;
    const deletedId = meetingDetail.id;
    try {
      const result = await volyxLens.historyDelete(meetingDetail.id);
      setHistoryUndo(result && result.removed ? [deletedId] : []);
      await refreshHistoryLimits();
      closeMeetingDetail();
      await loadMeetingHistory();
      showStatus(result && result.removed
        ? `Meeting deleted.${result.memoryRemoved ? ' Its saved memory was also deleted.' : ''}`
        : 'That meeting is no longer available.');
    } catch (error) { showStatus(error && error.message ? error.message : 'The meeting could not be deleted.'); }
  });

  $('#meeting-history-clear').addEventListener('click', async () => {
    if (!meetingHistoryRecords.length) return;
    if (!window.confirm('Delete ALL saved meetings and their linked memories? This cannot be undone, and it permanently removes the undo copies of earlier deletes.')) return;
    try {
      const result = await volyxLens.historyClear();
      setHistoryUndo([]);
      await refreshHistoryLimits();
      closeMeetingDetail();
      await loadMeetingHistory();
      const recoveredNotice = result.recoverySuppressed
        ? ' The current transcript stays in this session but will not be saved or recovered; start a new session to resume history.'
        : '';
      const cleanupNotice = result.recoveryDraftCleared === false
        ? ' The on-device recovery draft could not be removed and will be offered again on the next launch.'
        : '';
      showStatus(`Deleted ${result.cleared} saved ${result.cleared === 1 ? 'meeting' : 'meetings'} and their linked memories.${recoveredNotice}${cleanupNotice}`);
    } catch (error) { showStatus(error && error.message ? error.message : 'Meeting history could not be cleared.'); }
  });

  
$('#meeting-notes-generate').addEventListener('click', async () => {
    if (!meetingDetail || meetingNotesGenerating) return;
    // Hold the id: the pane can be closed or switched to another meeting while
    // the provider is working, and the slow path must not touch the new one.
    const requestedId = meetingDetail.id;
    const stillOpen = () => !!meetingDetail && meetingDetail.id === requestedId;
    const button = $('#meeting-notes-generate');
    const memoryButton = $('#meeting-memory-save');
    const original = button.textContent;
    meetingNotesGenerating = true;
    button.disabled = true;
    meetingNotesText = '';
    const out = $('#meeting-notes-output');
    out.classList.add('hidden');
    out.textContent = '';
    try {
      let confirmed = false;
      for (;;) {
        const result = await volyxLens.historyRecap(requestedId, confirmed);
        if (!stillOpen()) break;
        if (result && result.ok) {
          meetingNotesText = result.text || '';
          meetingDetail = { ...meetingDetail, notes: result.notes };
          memoryButton.disabled = !hasMeetingNotes(result.notes);
          memoryButton.textContent = meetingDetail.memory ? 'Update saved memory' : 'Save notes to memory';
          out.innerHTML = renderNotesHtml(result.notes || null, meetingNotesText);
          out.classList.remove('hidden');
          showStatus('Meeting notes ready.');
          break;
        }
        if (result && result.code === 'requires_confirmation') {
          const plan = result.plan || {};
          if (!window.confirm(`${result.message} This uses ${plan.requestCount} model request${plan.requestCount === 1 ? '' : 's'} and may incur a small provider charge. Continue?`)) {
            showStatus('Meeting notes canceled.');
            break;
          }
          confirmed = true;
          continue;
        }
        showStatus(result && result.message ? result.message : 'Meeting notes could not be generated.');
        break;
      }
    } catch (error) { showStatus(error && error.message ? error.message : 'Meeting notes could not be generated.'); }
    finally {
      meetingNotesGenerating = false;
      // The shared buttons belong to whichever meeting is open now. Derive
      // their state instead of forcing them enabled: a response that lands
      // after a switch must not re-enable Generate while cleanup or a live
      // answer owns the provider.
      const notesNow = $('#meeting-notes-generate');
      if (notesNow) notesNow.disabled = busy || meetingCleanRunning || meetingNotesGenerating;
      if (stillOpen()) {
        if (notesNow) notesNow.textContent = original;
        memoryButton.disabled = !hasMeetingNotes(meetingDetail && meetingDetail.notes);
      }
    }
  });

  $('#meeting-qa-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!meetingDetail || meetingQaBusy) return;
    const requestedId = meetingDetail.id;
    const question = $('#meeting-qa-input').value.trim();
    if (!question) { showStatus('Type a question about this meeting first.'); return; }
    const stillOpen = () => !!meetingDetail && meetingDetail.id === requestedId;
    const requestToken = ++meetingQaRequest;
    meetingQaBusy = true;
    meetingQaText = '';
    const button = $('#meeting-qa-ask');
    const input = $('#meeting-qa-input');
    const out = $('#meeting-qa-output');
    const coverage = $('#meeting-qa-coverage');
    button.disabled = true;
    input.disabled = true;
    out.classList.remove('hidden');
    out.textContent = '';
    coverage.classList.add('hidden');
    coverage.textContent = '';
    try {
      const result = await volyxLens.historyAsk(requestedId, question);
      if (!stillOpen() || meetingQaRequest !== requestToken) return;
      if (result && result.ok) {
        // The final text is authoritative, including an empty string: when the
        // main process removed every unsupported reference, the copy streamed
        // before the answer settled must not be resurrected.
        if (typeof result.text === 'string') meetingQaText = result.text;
        const unsupported = renderMeetingAnswer(meetingQaText);
        const dropped = Math.max(Number(result.droppedCitations) || 0, unsupported);
        // Disclose what actually left the device: long meetings send only
        // the selected turns, short ones send the whole saved transcript.
        coverage.textContent = result.coverage === 'full'
          ? `Sent the full transcript (${result.totalTurns} ${result.totalTurns === 1 ? 'turn' : 'turns'}) to your provider for this question.`
          : `Sent ${result.sourceCount} of ${result.totalTurns} turns, selected locally for this question, to your provider.`;
        if (dropped > 0) {
          coverage.textContent += ` Ignored ${dropped} citation${dropped === 1 ? '' : 's'} that did not match this meeting's transcript.`;
        }
        coverage.classList.remove('hidden');
        if (!meetingQaText.trim()) showStatus('The provider returned an empty answer.');
      } else if (result && result.code !== 'canceled') {
        out.classList.add('hidden');
        showStatus(result.message || 'That question could not be answered.');
      } else {
        out.classList.add('hidden');
      }
    } catch (error) {
      if (meetingQaRequest === requestToken) out.classList.add('hidden');
      showStatus(error && error.message ? error.message : 'That question could not be answered.');
    } finally {
      // Only the request that still owns the pane may re-enable its controls;
      // a late answer for a meeting the user already left must not unlock the
      // button of a different meeting's in-flight request.
      if (meetingQaRequest === requestToken) {
        meetingQaBusy = false;
        button.disabled = false;
        input.disabled = false;
        if (stillOpen()) input.focus();
      }
    }
  });

  $('#meeting-memory-save').addEventListener('click', async () => {
    if (!meetingDetail || !meetingDetail.notes) return;
    const requestedId = meetingDetail.id;
    const stillOpen = () => !!meetingDetail && meetingDetail.id === requestedId;
    const button = $('#meeting-memory-save');
    button.disabled = true;
    try {
      const result = await volyxLens.meetingMemorySave(requestedId);
      if (!stillOpen()) return;
      meetingDetail = { ...meetingDetail, memory: result.memory };
      button.textContent = 'Update saved memory';
      showStatus(result.created ? 'Meeting notes saved to inspectable memory.' : 'Saved memory updated from meeting notes.');
    } catch (error) {
      if (stillOpen()) showStatus(error && error.message ? error.message : 'Meeting notes could not be saved to memory.');
    } finally {
      if (stillOpen()) button.disabled = false;
    }
  });

  $('#meeting-view-toggle').addEventListener('click', () => {
    if (!meetingDetail || (!hasCleanedView() && !hasOriginalWording())) return;
    const order = meetingViewOrder();
    const next = (order.indexOf(meetingViewMode) + 1) % order.length;
    meetingViewMode = order[next];
    renderMeetingTurns();
  });

  function updateMeetingExtras() {
    const input = $('#meeting-participant');
    if (input) input.value = meetingDetail && meetingDetail.participant ? meetingDetail.participant : '';
    const discard = $('#meeting-discard-cleaned');
    if (discard) discard.classList.toggle('hidden', !hasCleanedView());
  }

  $('#meeting-participant').addEventListener('change', async () => {
    if (!meetingDetail) return;
    const id = meetingDetail.id;
    const value = $('#meeting-participant').value;
    try {
      const result = await volyxLens.historyParticipant(id, value);
      if (!meetingDetail || meetingDetail.id !== id) return;
      if (!result || !result.updated) {
        showStatus('The speaker name could not be saved.');
        return;
      }
      meetingDetail.participant = result.participant;
      renderMeetingTurns();
      renderMeetingDiarization();
      showStatus(result.participant ? `Saved. All system audio is now labeled ${result.participant}; that channel may include more than one person.` : 'Cleared the speaker name.');
    } catch (error) { showStatus(error && error.message ? error.message : 'The speaker name could not be saved.'); }
  });

  $('#meeting-discard-cleaned').addEventListener('click', async () => {
    if (!meetingDetail || !hasCleanedView()) return;
    if (!window.confirm('Discard the cleaned copy? The wording that was heard stays.')) return;
    const id = meetingDetail.id;
    try {
      const result = await volyxLens.historyDiscardCleaned(id);
      if (!meetingDetail || meetingDetail.id !== id) return;
      if (!result || !result.updated) {
        showStatus('The cleaned copy could not be discarded.');
        return;
      }
      const record = await volyxLens.historyGet(id);
      if (record && meetingDetail && meetingDetail.id === id) {
        meetingDetail = record;
        meetingViewMode = 'raw';
        renderMeetingTurns();
      }
      showStatus('Cleaned copy discarded. The transcript is back to the wording that was heard.');
    } catch (error) { showStatus(error && error.message ? error.message : 'The cleaned copy could not be discarded.'); }
  });

  let meetingCleanRunning = false;
  let meetingNotesGenerating = false;

  function setMeetingActionBusy(busy) {
    const clean = $('#meeting-clean');
    const notes = $('#meeting-notes-generate');
    if (clean) clean.disabled = busy;
    if (notes) notes.disabled = busy;
  }

  volyxLens.on('history:clean-progress', (payload) => {
    if (!payload || !meetingDetail || payload.id !== meetingDetail.id) return;
    showStatus(`Cleaning transcript part ${payload.batch} of ${payload.batches}\u2026`);
  });

  $('#meeting-clean').addEventListener('click', async () => {
    if (!meetingDetail || meetingCleanRunning) return;
    // Hold the id: the pane can be closed or switched to another meeting while
    // the provider is working, and the slow path must not touch the new one.
    const requestedId = meetingDetail.id;
    const stillOpen = () => !!meetingDetail && meetingDetail.id === requestedId;
    meetingCleanRunning = true;
    setMeetingActionBusy(true);
    showStatus('Cleaning the transcript\u2026');
    try {
      let confirmed = false;
      for (;;) {
        const result = await volyxLens.historyClean(requestedId, confirmed);
        if (result && result.ok) {
          if (stillOpen()) {
            const record = await volyxLens.historyGet(requestedId);
            if (record && stillOpen()) {
              meetingDetail = record;
              meetingViewMode = 'cleaned';
              renderMeetingTurns();
            }
          }
          const kept = result.rawFallbacks
            ? ` ${result.rawFallbacks} turn${result.rawFallbacks === 1 ? '' : 's'} kept as heard.`
            : '';
          showStatus(`Transcript cleaned.${kept}`);
          break;
        }
        if (result && result.code === 'requires_confirmation') {
          if (!stillOpen()) break;
          if (!window.confirm(`${result.message} Continue?`)) { showStatus('Cleanup canceled.'); break; }
          confirmed = true;
          continue;
        }
        showStatus(result && result.message ? result.message : 'The transcript could not be cleaned.');
        break;
      }
    } catch (error) { showStatus(error && error.message ? error.message : 'The transcript could not be cleaned.'); }
    finally { meetingCleanRunning = false; setMeetingActionBusy(false); }
  });

  $('#meeting-history-search').addEventListener('input', () => {
    meetingHistorySearch = $('#meeting-history-search').value;
    clearTimeout(meetingHistorySearchTimer);
    meetingHistorySearchTimer = setTimeout(renderMeetingHistory, 120);
  });

  function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  function normalizeProseMath(s) {
    if (typeof window.volyxLensPlainMath !== 'function') return s;
    return s.split(/(`[^`]*`)/g).map((part) => part.startsWith('`') ? part : window.volyxLensPlainMath(part)).join('');
  }

  // minimal, safe markdown: fenced code, bullets, inline code, bold, paragraphs
  function renderMarkdown(text) {
    const lines = text.split('\n');
    let html = '', inCode = false, inList = false, buf = [];
    const flushP = () => { if (buf.length) { html += '<p>' + inline(buf.join(' ')) + '</p>'; buf = []; } };
    const inline = (s) => esc(normalizeProseMath(s))
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    for (const raw of lines) {
      const line = raw;
      if (/^```/.test(line.trim())) {
        if (!inCode) { flushP(); if (inList) { html += '</ul>'; inList = false; } html += '<pre><code>'; inCode = true; }
        else { html += '</code></pre>'; inCode = false; }
        continue;
      }
      if (inCode) { html += esc(line) + '\n'; continue; }
      if (/^\s*[-*]\s+/.test(line)) { flushP(); if (!inList) { html += '<ul>'; inList = true; } html += '<li>' + inline(line.replace(/^\s*[-*]\s+/, '')) + '</li>'; continue; }
      if (line.trim() === '') { flushP(); if (inList) { html += '</ul>'; inList = false; } continue; }
      buf.push(line.trim());
    }
    flushP(); if (inList) html += '</ul>'; if (inCode) html += '</code></pre>';
    return html;
  }

  function clearMessages() { messages.innerHTML = ''; aiEl = null; caretEl = null; }

  function addUserBubble(text) {
    const b = document.createElement('div');
    b.className = 'user-bubble';
    b.textContent = text;
    messages.appendChild(b);
  }

  function contextUsagePrefix(badge) {
    const labels = [];
    if (badge.dataset.contextSources) labels.push(`Personal context selected: ${badge.dataset.contextSources}`);
    if (badge.dataset.workspaceContextSources) labels.push(`Workspace files: ${badge.dataset.workspaceContextSources}`);
    if (badge.dataset.meetingMemorySources) labels.push(`Saved meeting memory: ${badge.dataset.meetingMemorySources}`);
    const taskCount = Math.max(0, Number(badge.dataset.taskContextCount) || 0);
    const taskTotal = Math.max(taskCount, Number(badge.dataset.taskContextTotalCount) || 0);
    if (taskCount) labels.push(taskTotal > taskCount ? `Task context: ${taskCount} of ${taskTotal} saved screens attached` : `Task context: ${taskCount} saved ${taskCount === 1 ? 'screen' : 'screens'} attached`);
    return labels.length ? `${labels.join(' · ')} · ` : '';
  }

  function addContextUsage(sources, workspaceSources, meetingMemorySources, taskContextCount, taskContextTotalCount, responseProvider) {
    const badge = document.createElement('div');
    badge.className = 'context-usage';
    badge.id = 'response-provider-usage';
    badge.dataset.contextSources = Array.isArray(sources) ? sources.join(' + ') : '';
    badge.dataset.workspaceContextSources = Array.isArray(workspaceSources) ? workspaceSources.join(' + ') : '';
    badge.dataset.meetingMemorySources = Array.isArray(meetingMemorySources) ? meetingMemorySources.join(' + ') : '';
    badge.dataset.taskContextCount = String(Math.max(0, Number(taskContextCount) || 0));
    badge.dataset.taskContextTotalCount = String(Math.max(0, Number(taskContextTotalCount) || 0));
    badge.textContent = `${contextUsagePrefix(badge)}Response provider: ${responseProvider || settings.provider}`;
    messages.appendChild(badge);
  }

  function updateResponseProvider(label, fallback) {
    const badge = $('#response-provider-usage');
    if (!badge) return;
    badge.textContent = `${contextUsagePrefix(badge)}${fallback ? 'Fallback provider' : 'Response provider'}: ${label}`;
  }

  function startAi(small) {
    aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    aiEl.dataset.raw = '';
    caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(caretEl);
    messages.appendChild(aiEl);
  }

  function appendToken(t) {
    if (!aiEl) startAi(false);
    aiEl.dataset.raw += t;
    const span = document.createElement('span');
    span.className = 'w';
    span.textContent = t;
    aiEl.insertBefore(span, caretEl);
  }

  function appendAnswerError(message) {
    const block = document.createElement('div');
    block.className = 'ai-error';
    const text = document.createElement('p');
    text.textContent = message && String(message).trim() ? String(message) : 'The response could not be completed.';
    block.appendChild(text);
    if (lastRequest) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'ai-retry';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => {
        block.remove();
        setBusy(true, lastRequest.mode);
        volyxLens.ask({ ...lastRequest });
      });
      block.appendChild(retry);
    }
    messages.appendChild(block);
    messages.scrollTop = messages.scrollHeight;
    return block;
  }

  function finalizeAi(announcement = 'Response ready.') {
    if (!aiEl) return;
    const raw = aiEl.dataset.raw || '';
    aiEl.innerHTML = renderMarkdown(raw);
    aiEl = null; caretEl = null;
    $('#assistant-status').textContent = announcement;
  }

  const ACTION_LABELS = Object.freeze({ assist: 'Assist', say: 'What should I say?', followup: 'Follow-up questions', recap: 'Recap' });
  function isAssistMode(mode) { return ['assist', 'assist-screen', 'assist-conversation'].includes(mode); }
  function setBusy(value, mode = activeRequestMode) {
    busy = value;
    if (value && mode) activeRequestMode = mode;
    const processingButtonMode = isAssistMode(activeRequestMode) ? 'assist' : activeRequestMode;
    $('#send-btn').classList.toggle('busy', value);
    $('#cancel-response').classList.toggle('hidden', !value);
    document.querySelectorAll('.act[data-mode]').forEach((button) => {
      const buttonMode = button.dataset.mode;
      const processing = value && buttonMode === processingButtonMode;
      const label = button.querySelector('.assist-label, .action-label');
      button.disabled = value;
      button.classList.toggle('processing', processing);
      button.setAttribute('aria-busy', String(processing));
      if (label) label.textContent = processing ? 'Working' : ACTION_LABELS[buttonMode];
      button.title = processing ? `${ACTION_LABELS[buttonMode]} is processing…` : ACTION_LABELS[buttonMode];
    });
    $('#assist-context').disabled = value;
    // The saved-meeting actions stream to the same provider, so they are not
    // offered while a live answer owns the socket.
    for (const id of ['#meeting-clean', '#meeting-notes-generate']) {
      const button = $(id);
      if (button) button.disabled = value || meetingCleanRunning || meetingNotesGenerating;
    }
    if (!value) activeRequestMode = null;
  }

  // ---- actions -----------------------------------------------------------
  $('#cancel-response').addEventListener('click', () => volyxLens.cancelResponse());

  function selectedAssistMode() {
    const context = $('#assist-context').value;
    return context === 'screen' ? 'assist-screen' : (context === 'conversation' ? 'assist-conversation' : 'assist');
  }
  function runMode(mode, text, options = {}) {
    if (busy) return;
    if (mode === 'assist') mode = selectedAssistMode();
    setBusy(true, mode);
    lastRequest = { mode, text: text || '', confirmedLongRecap: options.confirmedLongRecap === true };
    volyxLens.ask({ ...lastRequest });
  }

  document.querySelectorAll('.act[data-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.mode;
      if (mode === 'recap') {
        try {
          const plan = await volyxLens.recapPlan();
          if (plan.requiresChunking) {
            const sampling = plan.sampled ? ' The session is extremely long, so 12 evenly spaced parts will be sampled.' : '';
            const approved = window.confirm(`This long-meeting recap will make ${plan.requestCount} model requests (${plan.parts} part summaries plus one final recap). Provider charges may apply.${sampling} Continue?`);
            if (!approved) return;
            runMode(mode, '', { confirmedLongRecap: true });
            return;
          }
        } catch (error) {
          showStatus(error && error.message ? error.message : 'Could not estimate recap cost.');
          return;
        }
      }
      runMode(mode, '');
    });
  });

  const input = $('#input');
  const placeholder = $('#placeholder');
  const composer = $('#composer');

  function syncPlaceholder() {
    placeholder.classList.toggle('hidden', input.value.length > 0 || document.activeElement === input);
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  }
  input.addEventListener('input', syncPlaceholder);
  input.addEventListener('focus', () => { composer.classList.add('focused'); placeholder.classList.add('hidden'); });
  input.addEventListener('blur', () => { composer.classList.remove('focused'); syncPlaceholder(); });
  $('#input-area').addEventListener('click', () => input.focus());

  function send() {
    const text = input.value.trim();
    if (text === '/new') {
      input.value = ''; syncPlaceholder();
      volyxLens.newSession();
      return;
    }
    if (!text) { runMode('assist', ''); return; }
    input.value = ''; syncPlaceholder();
    runMode('ask', text);
  }
  $('#send-btn').addEventListener('click', send);
  input.addEventListener('keydown', (e) => {
    const primary = volyxLens.platform === 'darwin' ? e.metaKey : e.ctrlKey;
    if (e.key === 'Enter' && !e.shiftKey && !primary) { e.preventDefault(); send(); }
    if (e.key === 'Enter' && primary) { e.preventDefault(); runMode('assist', ''); }
  });

  // Smart toggle
  const smartBtn = $('#smart-toggle');
  function updateSmartToggleModelIds() {
    const provider = (settings && settings.provider) || 'openai';
    const models = (settings && settings.models && settings.models[provider]) || {};
    const label = (id) => (id && id.trim() ? id.trim() : 'not set in Settings');
    smartBtn.title = `Smart ${settings && settings.smart ? '· active' : ''}\nFast: ${label(models.fast)}\nSmart: ${label(models.smart)}`;
    smartBtn.setAttribute('aria-label', `Smart toggle · Fast: ${label(models.fast)} · Smart: ${label(models.smart)}`);
  }
  $('#assist-context').addEventListener('change', async () => {
    settings.assistContext = $('#assist-context').value;
    await volyxLens.settingsSet({ assistContext: settings.assistContext });
    showStatus(`Assist will use: ${$('#assist-context').selectedOptions[0].textContent}.`);
  });
  smartBtn.addEventListener('click', async () => {
    settings.smart = !settings.smart;
    smartBtn.classList.toggle('on', settings.smart);
    updateSmartToggleModelIds();
    await volyxLens.settingsSet({ smart: settings.smart });
  });

  // Hide / collapse
  $('#hide-btn').addEventListener('click', () => {
    const collapsed = $('#panel').classList.toggle('collapsed');
    $('#hide-btn').classList.toggle('collapsed', collapsed);
    $('#hide-btn').setAttribute('aria-expanded', String(!collapsed));
    $('#live-dot').style.display = collapsed ? 'none' : '';
    volyxLens.setWindowCollapsed(collapsed);
  });

  volyxLens.on('window:dock-state', (dockState = {}) => {
    const side = ['top', 'bottom', 'left', 'right'].includes(dockState.side) ? dockState.side : 'top';
    const collapsed = dockState.collapsed === true;
    $('#app').dataset.dock = side;
    $('#panel').classList.toggle('collapsed', collapsed);
    $('#hide-btn').classList.toggle('collapsed', collapsed);
    $('#hide-btn').setAttribute('aria-expanded', String(!collapsed));
    $('#live-dot').style.display = collapsed ? 'none' : '';
  });

  // Start a fresh context without stopping active microphone/system capture.
  $('#new-session-btn').addEventListener('click', () => { volyxLens.newSession(); });

  function micEnabled() { return !settings || !settings.audio || settings.audio.micEnabled !== false; }
  function systemEnabled() { return !settings || !settings.audio || settings.audio.systemEnabled !== false; }
  function activeChannelCount() { return Number(micEnabled()) + Number(systemEnabled()); }

  // Start/stop listening. Kick off system-audio capture straight from the click so
  // the user-gesture is fresh for getDisplayMedia (loopback capture needs it).
  $('#stop-btn').addEventListener('click', async () => {
    const button = $('#stop-btn');
    if (button.disabled) return;
    const turningOn = !button.classList.contains('active');
    button.disabled = true;
    try {
      // Windows captures meeting audio through the Chromium loopback track;
      // macOS and Linux use a main-process source (ScreenCaptureKit helper or
      // PulseAudio monitor), so only Windows needs the renderer-side start.
      //
      // The start request goes out before the display intent: the main process
      // only honours an intent once it knows a capture is starting (VR-26), and
      // both messages travel the same IPC channel in order. The click's user
      // gesture is still fresh when getDisplayMedia runs.
      const toggle = volyxLens.captureToggle();
      if (turningOn && systemEnabled() && volyxLens.platform === 'win32') startSystemAudio();
      await toggle;
    } catch (error) {
      showStatus(error && error.message ? error.message : 'Listening state could not be changed.');
    } finally {
      button.disabled = false;
    }
  });
  $('#kill-btn').addEventListener('click', () => volyxLens.quit());

  // ---- capture: microphone + system audio via AudioWorklet ----------------
  let micCapture = null, sysCapture = null;
  let micStartPromise = null, sysStartPromise = null;
  let captureEpoch = 0;

  function setAudioHealth(channel, status, level = null) {
    const isMic = channel === 'you';
    const stateEl = $(isMic ? '#mic-health' : '#system-health');
    const meterEl = $(isMic ? '#mic-meter' : '#system-meter');
    stateEl.textContent = status;
    stateEl.dataset.state = status.toLowerCase();
    if (level != null) meterEl.style.width = `${Math.min(100, Math.round(Math.sqrt(Math.max(0, level)) * 100))}%`;
  }
  volyxLens.on('audio:level', (event) => {
    if (!event || event.channel !== 'them') return;
    const level = Number(event.level);
    if (!Number.isFinite(level)) return;
    $('#system-meter').style.width = `${Math.min(100, Math.round(Math.sqrt(Math.max(0, level)) * 100))}%`;
  });

  async function createAudioCapture(stream, channel, sendPcm, onEnded = null) {
    const context = new AudioContext();
    let source = null, worklet = null, sink = null;
    try {
      await context.audioWorklet.addModule('audio-worklet.js');
      const audioTracks = stream.getAudioTracks();
      if (!audioTracks.length) throw new Error('No audio track was provided.');
      source = context.createMediaStreamSource(new MediaStream(audioTracks));
      worklet = new AudioWorkletNode(context, 'volyx-lens-pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { targetSampleRate: AUDIO_SAMPLE_RATE },
      });
      sink = context.createGain();
      sink.gain.value = 0;
      source.connect(worklet); worklet.connect(sink); sink.connect(context.destination);
      const format = { sourceSampleRate: context.sampleRate, targetSampleRate: AUDIO_SAMPLE_RATE };
      worklet.port.onmessage = ({ data }) => {
        if (!data) return;
        if (data.type === 'format') {
          format.sourceSampleRate = Number(data.sourceSampleRate) || context.sampleRate;
          format.targetSampleRate = Number(data.targetSampleRate) || AUDIO_SAMPLE_RATE;
          return;
        }
        if (data.type !== 'pcm') return;
        const sourceKhz = Math.round(format.sourceSampleRate / 100) / 10;
        const targetKhz = Math.round(format.targetSampleRate / 100) / 10;
        const formatLabel = format.sourceSampleRate === format.targetSampleRate ? `${targetKhz} kHz` : `${sourceKhz}→${targetKhz} kHz`;
        setAudioHealth(channel, `Receiving · ${formatLabel}`, data.level || 0);
        sendPcm(data.buffer, { ...format, level: data.level || 0 });
      };
      const capture = { stream, context, source, worklet, sink, format, closing: false };
      for (const track of audioTracks) track.addEventListener('ended', () => {
        if (!capture.closing && onEnded) onEnded();
      }, { once: true });
      return capture;
    } catch (error) {
      try { if (source) source.disconnect(); if (worklet) worklet.disconnect(); if (sink) sink.disconnect(); } catch {}
      try { await context.close(); } catch {}
      throw error;
    }
  }

  async function closeAudioCapture(capture) {
    if (!capture) return;
    capture.closing = true;
    capture.worklet.port.onmessage = null;
    try { capture.source.disconnect(); capture.worklet.disconnect(); capture.sink.disconnect(); } catch {}
    capture.stream.getTracks().forEach((track) => track.stop());
    try { await capture.context.close(); } catch {}
  }

  let unexpectedTrackEndPromise = null;
  function handleUnexpectedTrackEnd(channel) {
    if (unexpectedTrackEndPromise) return unexpectedTrackEndPromise;
    unexpectedTrackEndPromise = (async () => {
      captureEpoch += 1;
      await Promise.all([stopMic(), stopSystemAudio()]);
      await volyxLens.captureStop();
      listeningActive = false;
      $('#live-dot').classList.add('off');
      updateListeningButton(false);
      stopSessionClock();
      setAudioHealth(channel, 'Disconnected', 0);
      showStatus(`${channel === 'you' ? 'Microphone' : 'System audio'} disconnected. Listening stopped to prevent an idle billable session.`);
    })().finally(() => { unexpectedTrackEndPromise = null; });
    return unexpectedTrackEndPromise;
  }

  async function startMic() {
    if (micCapture) return micCapture;
    if (micStartPromise) return micStartPromise;
    setAudioHealth('you', 'Connecting', 0);
    const epoch = captureEpoch;
    micStartPromise = (async () => {
      let stream = null;
      let deviceFallback = null;
      try {
        const requestedDeviceId = settings.audio && settings.audio.inputDeviceId;
        const browserProcessing = !settings.audio || settings.audio.browserMicProcessing !== false;
        stream = await navigator.mediaDevices.getUserMedia({ audio: {
          echoCancellation: browserProcessing,
          noiseSuppression: browserProcessing,
          autoGainControl: browserProcessing,
          channelCount: 1,
          ...(requestedDeviceId ? { deviceId: { exact: requestedDeviceId } } : {}),
        } });
        // A device that reports zero input channels opens but records digital
        // silence. Reopen the default microphone and say why instead of
        // starting a session that cannot hear the user.
        deviceFallback = captureGuards.inputDeviceFallback(requestedDeviceId, stream.getAudioTracks()[0]);
        if (deviceFallback) {
          stream.getTracks().forEach((track) => track.stop());
          stream = null;
          volyxLens.log('mic: ' + deviceFallback.message);
          showStatus(deviceFallback.message);
          stream = await navigator.mediaDevices.getUserMedia({ audio: {
            echoCancellation: browserProcessing,
            noiseSuppression: browserProcessing,
            autoGainControl: browserProcessing,
            channelCount: 1,
          } });
          if (captureGuards.hasNoInputChannels(stream.getAudioTracks()[0])) {
            showStatus('No microphone with input channels is available. Listening will not capture your voice.');
            throw new Error('No microphone with input channels is available.');
          }
        }
        const capture = await createAudioCapture(stream, 'you', (buffer) => volyxLens.micPcm(buffer), () => handleUnexpectedTrackEnd('you'));
        if (epoch !== captureEpoch) { await closeAudioCapture(capture); return null; }
        micCapture = capture;
        setAudioHealth('you', 'Connected', 0);
        return micCapture;
      } catch (error) {
        if (stream) stream.getTracks().forEach((track) => track.stop());
        if (epoch !== captureEpoch) return null;
        setAudioHealth('you', 'Failed', 0);
        volyxLens.log('mic error: ' + (error && error.message));
        return null;
      } finally { micStartPromise = null; }
    })();
    return micStartPromise;
  }

  async function stopMic() {
    const capture = micCapture;
    micCapture = null;
    await closeAudioCapture(capture);
    setAudioHealth('you', 'Idle', 0);
  }

  async function startSystemAudio() {
    if (sysCapture) return sysCapture;
    if (sysStartPromise) return sysStartPromise;
    setAudioHealth('them', 'Connecting', 0);
    const epoch = captureEpoch;
    sysStartPromise = (async () => {
      let stream = null;
      volyxLens.setDisplayCaptureIntent(true);
      try {
        stream = await navigator.mediaDevices.getDisplayMedia(captureGuards.displayMediaConstraints(volyxLens.platform));
        stream.getVideoTracks().forEach((track) => track.stop());
        if (!stream.getAudioTracks().length) {
          stream.getTracks().forEach((track) => track.stop());
          throw new Error('No system-audio loopback track was provided.');
        }
        const capture = await createAudioCapture(stream, 'them', (buffer) => volyxLens.systemPcm(buffer), () => handleUnexpectedTrackEnd('them'));
        if (epoch !== captureEpoch) { await closeAudioCapture(capture); return null; }
        sysCapture = capture;
        setAudioHealth('them', 'Connected', 0);
        volyxLens.log('system audio: capturing loopback');
        return sysCapture;
      } catch (error) {
        if (stream) stream.getTracks().forEach((track) => track.stop());
        if (epoch !== captureEpoch) return null;
        setAudioHealth('them', 'Failed', 0);
        volyxLens.log('system audio error: ' + (error && error.message));
        return null;
      } finally { sysStartPromise = null; volyxLens.setDisplayCaptureIntent(false); }
    })();
    return sysStartPromise;
  }

  async function stopSystemAudio() {
    const capture = sysCapture;
    sysCapture = null;
    await closeAudioCapture(capture);
    setAudioHealth('them', 'Idle', 0);
  }

  let sessionStartedAt = 0;
  let sessionTimer = null;
  function formatDuration(totalSeconds) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}` : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  function stopSessionClock() {
    if (sessionTimer) clearInterval(sessionTimer);
    sessionTimer = null;
    sessionStartedAt = 0;
    $('#session-duration').textContent = '00:00';
  }
  function startSessionClock() {
    stopSessionClock();
    sessionStartedAt = Date.now();
    sessionTimer = setInterval(() => {
      const elapsedSeconds = Math.floor((Date.now() - sessionStartedAt) / 1000);
      $('#session-duration').textContent = formatDuration(elapsedSeconds);
    }, 1000);
  }

  $('#retry-realtime-btn').addEventListener('click', async () => {
    const result = await volyxLens.retryRealtime();
    if (!result.ok) showStatus(result.message);
  });
  window.addEventListener('offline', () => showStatus('Network offline. Realtime remains stopped until you reconnect and press Retry.'));
  window.addEventListener('online', () => showStatus('Network restored. Press Retry to reconnect Realtime.'));

  function transcriptTime(ts) {
    try { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
    catch { return '--:--:--'; }
  }

  function normalizeTranscriptTurn(turn, partial = false) {
    const text = String((turn && turn.text) || '').trim();
    if (!text) return null;
    return {
      id: Number.isFinite(turn.id) ? turn.id : null,
      channel: turn.channel === 'you' ? 'you' : 'them',
      text,
      ts: Number.isFinite(turn.ts) ? turn.ts : Date.now(),
      partial,
    };
  }

  function normalizeSuppressedTranscript(event, index = 0) {
    const text = String((event && event.text) || '').trim();
    if (!text) return null;
    const id = typeof event.id === 'string' && event.id ? event.id : null;
    return {
      id,
      restoreIndex: id ? null : index,
      duplicateOf: Number.isFinite(event.duplicateOf) ? event.duplicateOf : null,
      reason: String((event && event.reason) || '').slice(0, 40),
      text,
      ts: Number.isFinite(event.ts) ? event.ts : Date.now(),
    };
  }

  function normalizeSuppressedTranscriptEntries(entries) {
    if (!Array.isArray(entries)) return [];
    return entries.map((entry, index) => normalizeSuppressedTranscript(entry, index)).filter(Boolean).slice(-200);
  }

  function appendTranscriptDisplayText(current, next) {
    const left = String(current || '').trim();
    const right = String(next || '').trim();
    if (!left) return right;
    if (!right) return left;
    const noSpace = /^[,.;:!?%)}\]]/.test(right) || /[\s([{\-–—/]$/.test(left);
    return `${left}${noSpace ? '' : ' '}${right}`;
  }

  // A gap is the only record of audio that never became text. Normalise the
  // payload before it reaches the DOM: a reason the renderer does not know, an
  // oversized duration, or an unexpected channel must not make the row lie about
  // what was lost. Wording stays fixed so the same loss always reads the same.
  const GAP_REASONS = new Set(['realtime-failed', 'drain-failed', 'realtime-drain-timeout']);
  const MAX_GAP_DURATION_MS = 10 * 60 * 1000;

  function normalizeTranscriptGap(event) {
    const ts = Number(event && event.ts);
    const reason = String((event && event.reason) || '');
    const channels = (Array.isArray(event && event.channels) ? event.channels : [])
      .filter((channel) => channel === 'you' || channel === 'them')
      .slice(0, 2);
    const durationMs = Math.max(0, Math.min(MAX_GAP_DURATION_MS, Math.round(Number(event && event.durationMs) || 0)));
    return {
      ts: Number.isFinite(ts) ? ts : Date.now(),
      reason: GAP_REASONS.has(reason) ? reason : 'unknown',
      channels,
      durationMs,
    };
  }

  function transcriptGapLabel(gap) {
    if (gap.reason === 'realtime-failed') return 'Transcription gap while realtime recovered';
    if (gap.reason === 'drain-failed') {
      const seconds = Math.max(1, Math.round(gap.durationMs / 1000));
      const speaker = gap.channels.length === 1
        ? (gap.channels[0] === 'you' ? 'microphone ' : 'system ')
        : gap.channels.length === 2
          ? 'microphone and system '
          : '';
      return `Transcription gap: about ${seconds}s of ${speaker}audio captured just before the stop was not transcribed`;
    }
    if (gap.reason === 'realtime-drain-timeout') return 'Transcription gap: the last words may have been missed when transcription stopped';
    return 'Transcription gap: some audio was not transcribed';
  }

  function suppressedTranscriptSummary(open) {
    return `1 line hidden as echo · ${open ? 'Hide' : 'Show'}`;
  }

  async function restoreSuppressedTranscript(entry, button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      const result = await volyxLens.transcriptRestoreSuppressed(entry.id || entry.restoreIndex);
      if (!result || result.restored !== true) {
        showStatus('That hidden line is no longer available.');
        return;
      }
      const restoreKey = entry.id || String(entry.restoreIndex);
      suppressedTranscript = suppressedTranscript.filter((candidate) => (candidate.id || String(candidate.restoreIndex)) !== restoreKey);
      openSuppressedTranscript.delete(restoreKey);
      if (result.turn) updateTranscriptTurn(result.turn);
      else renderTranscriptWorkspace();
      showStatus('Hidden line restored to the transcript.');
    } catch (error) {
      showStatus(error && error.message ? error.message : 'The hidden line could not be restored.');
    } finally {
      button.removeAttribute('aria-busy');
      if (button.isConnected) button.disabled = false;
    }
  }

  function createSuppressedTranscriptMarker(entry) {
    const marker = document.createElement('details');
    marker.className = 'transcript-suppressed';
    marker.dataset.suppressedId = entry.id || String(entry.restoreIndex);
    const key = entry.id || String(entry.restoreIndex);
    marker.open = openSuppressedTranscript.has(key);
    const summary = document.createElement('summary');
    summary.textContent = suppressedTranscriptSummary(marker.open);
    const content = document.createElement('div');
    content.className = 'transcript-suppressed-content';
    const text = document.createElement('p');
    text.className = 'transcript-suppressed-text';
    text.textContent = entry.text;
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'transcript-suppressed-restore';
    restore.textContent = 'Restore';
    restore.title = 'Restore this line as a You turn at its original time';
    restore.addEventListener('click', () => restoreSuppressedTranscript(entry, restore));
    content.append(text, restore);
    marker.append(summary, content);
    marker.addEventListener('toggle', () => {
      summary.textContent = suppressedTranscriptSummary(marker.open);
      if (marker.open) openSuppressedTranscript.add(key);
      else openSuppressedTranscript.delete(key);
    });
    return marker;
  }

  // Build the rows once so the renderer and the Enter/Shift+Enter handler agree
  // on what a matching turn is. Search filters only the rendered list; counts,
  // the empty placeholder, and Copy/Export/Clear still describe the whole
  // session.
  function buildTranscriptRows() {
    const partials = Object.values(partialTranscript).filter(Boolean).sort((a, b) => a.ts - b.ts);
    const rows = transcriptTurns.map((turn) => ({ ...turn, partial: false }));
    for (const partial of partials) {
      const activeTurn = rows[rows.length - 1];
      if (activeTurn && activeTurn.channel === partial.channel && !activeTurn.partial) {
        activeTurn.pendingText = partial.text;
        activeTurn.pendingTs = partial.ts;
      } else {
        rows.push({ ...partial, partial: true });
      }
    }
    // A realtime failure or an abandoned drain leaves audio that never became
    // text. Keep the marker in time order so the transcript does not look
    // continuous across the hole (VR-13). Suppressed lines normally attach to
    // their matching Them turn; if that turn is gone, retain a standalone marker
    // at the line's original timestamp instead of silently dropping it.
    const matchedSuppressed = new Set(suppressedTranscript.filter((entry) => (
      entry.duplicateOf !== null && transcriptTurns.some((turn) => turn.id === entry.duplicateOf)
    )));
    const standaloneSuppressed = suppressedTranscript.filter((entry) => !matchedSuppressed.has(entry))
      .map((entry) => ({ ...entry, suppressedEntry: true }));
    const orderedRows = rows.concat(transcriptGaps.map((gap) => ({ ...gap, gap: true })), standaloneSuppressed)
      .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
    const allVisibleRows = orderedRows.slice(-200);
    const query = transcriptSearch.normalizeQuery(transcriptSearchQuery);
    const searching = query !== '';
    const visibleRows = searching
      ? allVisibleRows.filter((row) => !row.gap && !row.suppressedEntry && transcriptSearch.textMatches(appendTranscriptDisplayText(row.text, row.pendingText), query))
      : allVisibleRows;
    return { partials, allVisibleRows, visibleRows, query, searching };
  }

  function appendHighlightedSegments(parent, text, query, marks) {
    for (const segment of transcriptSearch.splitHighlight(text, query)) {
      if (!segment.text) continue;
      if (segment.match) {
        const mark = document.createElement('mark');
        mark.className = 'transcript-match';
        mark.textContent = segment.text;
        parent.appendChild(mark);
        marks.push(mark);
      } else {
        parent.appendChild(document.createTextNode(segment.text));
      }
    }
  }

  // The pending tail is part of the turn's searchable text, so highlight the
  // combined string and split the nodes at the boundary where the italic
  // pending styling starts. A match that spans the boundary becomes two marks.
  function appendHighlightedTranscript(textEl, turn, combined, query, marks) {
    const boundary = String(turn.text || '').length;
    let pendingEl = null;
    const pending = () => {
      if (!pendingEl) {
        pendingEl = document.createElement('span');
        pendingEl.className = 'transcript-pending';
        textEl.appendChild(pendingEl);
      }
      return pendingEl;
    };
    let offset = 0;
    for (const segment of transcriptSearch.splitHighlight(combined, query)) {
      const start = offset;
      const end = offset + segment.text.length;
      offset = end;
      if (!segment.text) continue;
      if (end <= boundary) {
        appendHighlightedSegments(textEl, segment.text, query, marks);
      } else if (start >= boundary) {
        appendHighlightedSegments(pending(), segment.text, query, marks);
      } else {
        appendHighlightedSegments(textEl, segment.text.slice(0, boundary - start), query, marks);
        appendHighlightedSegments(pending(), segment.text.slice(boundary - start), query, marks);
      }
    }
  }

  function scrollCurrentTranscriptMatch() {
    const mark = $('#transcript-list .transcript-match.current');
    if (mark && typeof mark.scrollIntoView === 'function') mark.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function renderTranscriptWorkspace() {
    const workspace = $('#transcript-workspace');
    const list = $('#transcript-list');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 28;
    const { partials, allVisibleRows, visibleRows, query, searching } = buildTranscriptRows();
    if (searching && visibleRows.length && transcriptSearchIndex >= visibleRows.length) {
      transcriptSearchIndex = visibleRows.length - 1;
    }
    const hideWorkspace = !listeningActive && allVisibleRows.length === 0 && !slidesShowWorkspace();
    workspace.classList.toggle('hidden', hideWorkspace);
    if (hideWorkspace) {
      $('#session-diagnostics').classList.add('hidden');
      $('#diagnostics-toggle').setAttribute('aria-expanded', 'false');
      clearInterval(diagnosticsTimer); diagnosticsTimer = null;
    }
    list.replaceChildren();
    let searchPosition = 0;
    for (const turn of visibleRows) {
      if (turn.suppressedEntry) {
        list.appendChild(createSuppressedTranscriptMarker(turn));
        continue;
      }
      if (turn.gap) {
        const row = document.createElement('div');
        row.className = 'transcript-gap';
        row.setAttribute('role', 'note');
        row.textContent = transcriptGapLabel(turn);
        row.title = 'Audio before this marker is missing from the transcript.';
        list.appendChild(row);
        continue;
      }
      const currentSearchTurn = searching && searchPosition === transcriptSearchIndex;
      if (searching) searchPosition += 1;
      const row = document.createElement('div');
      row.className = `transcript-turn ${turn.channel}${turn.partial ? ' partial' : ''}${turn.pendingText ? ' has-partial' : ''}`;
      // Right-click needs to name the turn it applies to.
      if (turn.id !== null && turn.id !== undefined) row.dataset.turnId = String(turn.id);
      const speaker = document.createElement('span'); speaker.className = 'transcript-speaker'; speaker.textContent = turn.channel === 'you' ? 'You' : 'Them';
      const text = document.createElement('span'); text.className = 'transcript-text';
      if (searching) {
        const combined = turn.pendingText ? appendTranscriptDisplayText(turn.text, turn.pendingText) : turn.text;
        const marks = [];
        appendHighlightedTranscript(text, turn, combined, query, marks);
        if (currentSearchTurn && marks.length) marks[0].classList.add('current');
      } else {
        text.textContent = turn.text;
        if (turn.pendingText) {
          const combined = appendTranscriptDisplayText(turn.text, turn.pendingText);
          const pending = document.createElement('span'); pending.className = 'transcript-pending'; pending.textContent = combined.slice(String(turn.text || '').length);
          text.appendChild(pending);
        }
      }
      const time = document.createElement('time'); time.className = 'transcript-time'; time.dateTime = new Date(turn.pendingTs || turn.ts).toISOString(); time.textContent = turn.partial || turn.pendingText ? 'Listening…' : transcriptTime(turn.ts);
      row.append(speaker, text, time);
      if (!turn.partial && turn.id !== null) {
        const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'transcript-turn-copy'; copy.textContent = 'Copy'; copy.title = `Copy ${turn.channel === 'you' ? 'your' : 'their'} transcript turn`;
        copy.addEventListener('click', async () => {
          try { await volyxLens.transcriptCopyTurn(turn.id); showStatus('Transcript turn copied.'); }
          catch (error) { showStatus(error && error.message ? error.message : 'Transcript turn could not be copied.'); }
        });
        row.appendChild(copy);
      }
      list.appendChild(row);
      for (const entry of suppressedTranscript) {
        if (entry.duplicateOf !== turn.id) continue;
        list.appendChild(createSuppressedTranscriptMarker(entry));
      }
    }
    const total = transcriptTurns.length;
    $('#transcript-count').textContent = `${total} ${total === 1 ? 'turn' : 'turns'}`;
    $('#transcript-empty').classList.toggle('hidden', allVisibleRows.length > 0);
    for (const id of ['transcript-copy', 'transcript-export', 'transcript-clear']) $(`#${id}`).disabled = total === 0;
    const searchCount = $('#transcript-search-count');
    if (searching) {
      searchCount.classList.remove('hidden');
      searchCount.textContent = visibleRows.length ? `${Math.min(transcriptSearchIndex + 1, visibleRows.length)} / ${visibleRows.length}` : 'No matches';
    } else {
      searchCount.classList.add('hidden');
      searchCount.textContent = '';
    }
    // While searching, the list is filtered and Enter controls scrolling. The
    // live tail must not yank the user back to the bottom on every new turn.
    if (!searching && (nearBottom || partials.length)) list.scrollTop = list.scrollHeight;
  }

  function addTranscriptTurn(event) {
    const turn = normalizeTranscriptTurn(event);
    if (!turn) return;
    partialTranscript[turn.channel] = null;
    const duplicate = transcriptTurns.some((existing) => turn.id !== null ? existing.id === turn.id : (existing.channel === turn.channel && existing.ts === turn.ts && existing.text === turn.text));
    if (!duplicate) transcriptTurns.push(turn);
    if (transcriptTurns.length > 500) transcriptTurns = transcriptTurns.slice(-500);
    renderTranscriptWorkspace();
  }

  function updateTranscriptTurn(event) {
    const turn = normalizeTranscriptTurn(event);
    if (!turn) return;
    partialTranscript[turn.channel] = null;
    const index = transcriptTurns.findIndex((existing) => existing.id === turn.id);
    if (index >= 0) transcriptTurns[index] = turn;
    else transcriptTurns.push(turn);
    renderTranscriptWorkspace();
  }

  function setPartialTranscript(event) {
    const turn = normalizeTranscriptTurn(event, true);
    if (!turn) return;
    partialTranscript[turn.channel] = turn;
    renderTranscriptWorkspace();
  }

  function removeTranscriptTurn(event) {
    const id = Number(event && event.id);
    transcriptTurns = transcriptTurns.filter((turn) => turn.id !== id);
    if (event && ['you', 'them'].includes(event.channel)) partialTranscript[event.channel] = null;
    renderTranscriptWorkspace();
  }

  function clearSuppressedPartial(event) {
    const channel = event && event.channel === 'them' ? 'them' : 'you';
    partialTranscript[channel] = null;
    const suppressed = normalizeSuppressedTranscript(event, suppressedTranscript.length);
    if (suppressed) {
      const duplicate = suppressedTranscript.some((entry) => (
        suppressed.id ? entry.id === suppressed.id : entry.restoreIndex === suppressed.restoreIndex
          && entry.ts === suppressed.ts && entry.text === suppressed.text
      ));
      if (!duplicate) suppressedTranscript.push(suppressed);
      if (suppressedTranscript.length > 200) suppressedTranscript = suppressedTranscript.slice(-200);
    }
    renderTranscriptWorkspace();
  }

  function clearTranscriptWorkspace() {
    transcriptTurns = [];
    transcriptGaps = [];
    suppressedTranscript = [];
    openSuppressedTranscript.clear();
    partialTranscript.you = null;
    partialTranscript.them = null;
    clearQuestionSuggestion();
    renderTranscriptWorkspace();
  }

  function clearQuestionSuggestion() {
    $('#question-suggestion').classList.add('hidden');
    $('#question-suggestion-text').textContent = '';
  }

  let question = '';
  function showQuestionSuggestion(event) {
    const text = String((event && event.text) || '').trim();
    if (!text) return;
    question = text;
    $('#question-suggestion-text').textContent = text;
    $('#question-suggestion').classList.remove('hidden');
  }

  $('#question-answer').addEventListener('click', () => {
    clearQuestionSuggestion();
    runMode(question ? 'auto-assist' : 'say', question || '');
  });
  $('#question-dismiss').addEventListener('click', clearQuestionSuggestion);

  function durationLabel(ms) {
    const seconds = Math.max(0, Math.floor(Number(ms) / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const rest = seconds % 60;
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}` : `${minutes}:${String(rest).padStart(2, '0')}`;
  }

  async function refreshDiagnostics() {
    if ($('#session-diagnostics').classList.contains('hidden')) return;
    try {
      const data = await volyxLens.diagnosticsGet();
      $('#diag-session').textContent = `${data.session.active ? 'Listening' : 'Idle'} · ${durationLabel(data.session.durationMs)}`;
      $('#diag-transcription').textContent = `${data.transcription.mode} · ${data.transcription.provider || 'none'}`;
      $('#diag-connections').textContent = `${data.transcription.connectedChannels}/${data.transcription.totalChannels}`;
      $('#diag-latency').textContent = data.transcription.lastLatencyMs == null ? '—' : `${data.transcription.lastLatencyMs} ms`;
      $('#diag-response').textContent = data.response.fallbackProvider ? `${data.response.defaultProvider} → ${data.response.fallbackProvider}` : data.response.defaultProvider;
      $('#diag-transcript').textContent = `${data.transcript.turns} turns · ${data.transcript.characters} chars`;
      $('#diag-last-state').textContent = data.transcription.lastStatus;
      const suppressed = Number(data.transcription.crossTalkSuppressed) || 0;
      const acoustic = Number(data.transcription.acousticEchoSuppressed) || 0;
      const delayDropped = Number(data.transcription.micDelayDropped) || 0;
      const correlation = Math.max(0, Math.min(1, Number(data.transcription.maxEchoCorrelation) || 0));
      const browserProcessing = data.audio.browserMicProcessing === false ? 'browser mic raw' : 'browser mic processed';
      $('#diag-cross-talk').textContent = `${suppressed} transcript · ${acoustic} acoustic removed · ${delayDropped} mic queue dropped · peak ${correlation.toFixed(2)} · ${browserProcessing}`;
    } catch (error) { showStatus(error && error.message ? error.message : 'Diagnostics are unavailable.'); }
  }

  // ---- context menus ------------------------------------------------------
  // One delegated listener, because the rows are rebuilt constantly. A text
  // field gets the platform editing roles (the app has no application menu, so
  // that menu is the only place Cut/Copy/Paste and Undo are offered), a history
  // row gets its own actions, and a transcript turn gets copy and export.
  document.addEventListener('contextmenu', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const editable = target.closest('input, textarea, [contenteditable="true"]');
    if (editable && !editable.disabled && !editable.readOnly) {
      event.preventDefault();
      await volyxLens.showContextMenu({ kind: 'editable' });
      return;
    }
    const answer = target.closest('#messages .ai-text');
    if (answer) {
      event.preventDefault();
      const text = String(answer.dataset.raw || answer.textContent || '').trim();
      // The question that produced this answer is the nearest user bubble above
      // it, which is how the conversation is laid out.
      let question = '';
      let previous = answer.previousElementSibling;
      while (previous && !question) {
        if (previous.classList.contains('user-bubble')) question = String(previous.textContent || '').trim();
        previous = previous.previousElementSibling;
      }
      const choice = await volyxLens.showContextMenu({
        kind: 'answer',
        hasAnswer: Boolean(text),
        hasQuestion: Boolean(question),
      });
      const action = choice && choice.action;
      if (action === 'copy-answer' && text) {
        try { await volyxLens.copyText(text); showStatus('Answer copied.'); }
        catch (error) { showStatus(error && error.message ? error.message : 'The answer could not be copied.'); }
      } else if (action === 'copy-answer-and-question' && text) {
        try {
          await volyxLens.copyText(question ? `${question}\n\n${text}` : text);
          showStatus(question ? 'Question and answer copied.' : 'Answer copied.');
        } catch (error) { showStatus(error && error.message ? error.message : 'The answer could not be copied.'); }
      }
      return;
    }
    const meetingRow = target.closest('#meeting-history-list .history-entry');
    if (meetingRow && meetingRow.dataset.meetingId) {
      event.preventDefault();
      const id = meetingRow.dataset.meetingId;
      const choice = await volyxLens.showContextMenu({ kind: 'history-row', canExport: true });
      const action = choice && choice.action;
      if (action === 'open') openMeetingDetail(id);
      else if (action === 'export-md') {
        try {
          const result = await volyxLens.historyExport(id, 'md');
          if (result && !result.canceled) showStatus(`Exported ${result.turns} ${result.turns === 1 ? 'turn' : 'turns'} to ${result.filename}.`);
        } catch (error) { showStatus(error && error.message ? error.message : 'That meeting could not be exported.'); }
      } else if (action === 'backup-all') {
        $('#meeting-history-backup-all').click();
      }
      return;
    }
    const turnRow = target.closest('#transcript-list .transcript-turn');
    if (turnRow) {
      event.preventDefault();
      const turnId = turnRow.dataset.turnId;
      const choice = await volyxLens.showContextMenu({
        kind: 'transcript-turn',
        hasTurn: Boolean(turnId),
        hasConversation: transcriptTurns.length > 0,
      });
      const action = choice && choice.action;
      if (action === 'copy-turn' && turnId) {
        try { await volyxLens.transcriptCopyTurn(Number(turnId)); showStatus('Transcript turn copied.'); }
        catch (error) { showStatus(error && error.message ? error.message : 'Transcript turn could not be copied.'); }
      } else if (action === 'copy-conversation') {
        try { const result = await volyxLens.transcriptCopy(); showStatus(`Copied ${result.turns} transcript ${result.turns === 1 ? 'turn' : 'turns'}.`); }
        catch (error) { showStatus(error && error.message ? error.message : 'Transcript could not be copied.'); }
      } else if (action === 'export-transcript') {
        $('#transcript-export').click();
      }
    }
  });

  const transcriptSearchInput = $('#transcript-search');
  transcriptSearchInput.addEventListener('input', () => {
    transcriptSearchQuery = transcriptSearchInput.value;
    transcriptSearchIndex = 0;
    renderTranscriptWorkspace();
  });
  transcriptSearchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      transcriptSearchInput.value = '';
      transcriptSearchQuery = '';
      transcriptSearchIndex = 0;
      renderTranscriptWorkspace();
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const { visibleRows, searching } = buildTranscriptRows();
    if (!searching || visibleRows.length === 0) return;
    transcriptSearchIndex = transcriptSearch.stepIndex(transcriptSearchIndex, visibleRows.length, event.shiftKey ? -1 : 1);
    renderTranscriptWorkspace();
    scrollCurrentTranscriptMatch();
  });

  $('#transcript-copy').addEventListener('click', async () => {
    try { const result = await volyxLens.transcriptCopy(); showStatus(`Copied ${result.turns} transcript ${result.turns === 1 ? 'turn' : 'turns'}.`); }
    catch (error) { showStatus(error && error.message ? error.message : 'Transcript could not be copied.'); }
  });
  $('#transcript-export').addEventListener('click', async () => {
    const button = $('#transcript-export'); button.disabled = true;
    try {
      const result = await volyxLens.transcriptExport($('#transcript-export-format').value);
      if (!result.canceled) showStatus(`Exported ${result.turns} turns to ${result.filename}.`);
    } catch (error) { showStatus(error && error.message ? error.message : 'Transcript could not be exported.'); }
    finally { button.disabled = transcriptTurns.length === 0; }
  });
  $('#transcript-clear').addEventListener('click', async () => {
    if (!window.confirm('Clear the current transcript? This does not delete exported files.')) return;
    try { await volyxLens.transcriptClear(); clearTranscriptWorkspace(); showStatus('Transcript cleared.'); }
    catch (error) { showStatus(error && error.message ? error.message : 'Transcript could not be cleared.'); }
  });
  $('#diagnostics-toggle').addEventListener('click', async () => {
    const panel = $('#session-diagnostics');
    const opening = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !opening);
    $('#diagnostics-toggle').setAttribute('aria-expanded', String(opening));
    clearInterval(diagnosticsTimer); diagnosticsTimer = null;
    if (opening) {
      await refreshDiagnostics();
      diagnosticsTimer = setInterval(refreshDiagnostics, 2000);
    }
  });
  $('#diagnostics-copy').addEventListener('click', async () => {
    try { await volyxLens.diagnosticsCopy(); showStatus('Sanitized diagnostics copied.'); }
    catch (error) { showStatus(error && error.message ? error.message : 'Diagnostics could not be copied.'); }
  });

  // ---- events from main --------------------------------------------------
  volyxLens.on('meeting:detected', ({ since }) => {
    meetingDetectedSince = Number.isFinite(since) ? since : Date.now();
    $('#meeting-indicator').classList.remove('hidden');
    showStatus('Meeting in progress detected in this session.');
  });
  volyxLens.on('meeting:cleared', () => {
    meetingDetectedSince = null;
    $('#meeting-indicator').classList.add('hidden');
    showStatus('Meeting detection was withdrawn after audio was identified as echo.');
  });
  volyxLens.on('session:cleared', () => {
    meetingDetectedSince = null;
    $('#meeting-indicator').classList.add('hidden');
    clearMessages();
    clearTranscriptWorkspace();
    renderTaskContext({ count: 0, totalBytes: 0, pinnedCount: 0, lastCapturedAt: null, lastEviction: null, nearDuplicatesRejected: 0, fingerprintFailures: 0, ocrBytes: 0, ocrReadyCount: 0, ocrPendingCount: 0, ocrUnavailableCount: 0, ocrFailedCount: 0, ocrEvictedCount: 0, overlapLinkedCount: 0 });
    setTaskContextOpen(false);
    setBusy(false);
    input.value = '';
    syncPlaceholder();
  });
  volyxLens.on('capture:state', ({ active }) => {
    listeningActive = !!active;
    renderTranscriptWorkspace();
    $('#live-dot').classList.toggle('off', !active);
    $('#audio-health').classList.toggle('hidden', !active);
    updateListeningButton(active);
    if (active) {
      startSessionClock();
      if (micEnabled()) startMic(); else setAudioHealth('you', 'Disabled', 0);
      if (!systemEnabled()) setAudioHealth('them', 'Disabled', 0);
      // Only Windows captures system audio in the renderer. macOS and Linux use
      // main-process sources (ScreenCaptureKit helper / PulseAudio monitor), so
      // starting loopback here as well would interleave two "Them" streams.
      else if (volyxLens.platform === 'win32') startSystemAudio();
    } else {
      meetingDetectedSince = null;
      $('#meeting-indicator').classList.add('hidden');
      captureEpoch += 1;
      stopSessionClock();
      stopMic();
      if (volyxLens.platform === 'win32') stopSystemAudio();
      partialTranscript.you = null; partialTranscript.them = null; renderTranscriptWorkspace();
      $('#connection-count').textContent = `0/${activeChannelCount()} connections`;
      $('#transcript-latency').textContent = 'Latency —';
    }
  });
  volyxLens.on('llm:start', ({ userBubble, small, contextSources, workspaceContextSources, meetingMemorySources, taskContextCount, taskContextTotalCount, responseProvider }) => {
    clearMessages();
    if (userBubble) addUserBubble(userBubble);
    addContextUsage(contextSources, workspaceContextSources, meetingMemorySources, taskContextCount, taskContextTotalCount, responseProvider);
    startAi(!!small);
    const inferredMode = String(userBubble || '').startsWith('Assist') ? 'assist' : activeRequestMode;
    setBusy(true, inferredMode);
  });
  volyxLens.on('llm:token', ({ text }) => appendToken(text));
  volyxLens.on('llm:provider', ({ label, fallback }) => updateResponseProvider(label, fallback));
  volyxLens.on('llm:done', ({ text } = {}) => {
    // The main process rewrites the finished answer (no em dashes, straight
    // quotes). Streaming already painted the raw text, so the final render uses
    // the cleaned version instead.
    if (typeof text === 'string' && text && aiEl) aiEl.dataset.raw = text;
    finalizeAi('Response ready.');
    setBusy(false);
  });
  volyxLens.on('llm:canceled', ({ text } = {}) => {
    // A cancelled answer used to keep the raw text, so Stop left the em dashes a
    // completed answer would have lost. The main process now flushes the partial
    // through the same normaliser and sends the cleaned copy.
    if (typeof text === 'string' && text && aiEl) aiEl.dataset.raw = text;
    const partialKept = Boolean(aiEl && (aiEl.dataset.raw || '').trim());
    if (partialKept) finalizeAi('Response canceled. Partial response kept.');
    else {
      if (aiEl) { aiEl.remove(); aiEl = null; caretEl = null; }
      $('#assistant-status').textContent = 'Response canceled.';
    }
    setBusy(false);
  });
  volyxLens.on('llm:confirm-task-context', (event) => {
    setBusy(false);
    const currentNote = event.attachedCount ? ' plus the current screen' : '';
    const approved = window.confirm(`This request can upload ${event.attachedCount} saved Task Context screen${event.attachedCount === 1 ? '' : 's'}${currentNote} to ${event.provider}. Multiple images can increase latency and provider cost. Continue?`);
    if (!approved) { showStatus('Task Context request canceled before any screenshots were uploaded.'); return; }
    setBusy(true, event.mode);
    volyxLens.ask({ mode: event.mode, text: event.text || '', confirmedLongRecap: event.confirmedLongRecap === true, confirmedTaskContext: true });
  });
  volyxLens.on('llm:error', ({ message }) => {
    const streamed = Boolean(aiEl && (aiEl.dataset.raw || '').trim());
    if (streamed) {
      // Tokens already reached the pane. Replacing them with the error string threw
      // away what the user was reading, so keep the answer and mark the failure
      // next to it (VR-11).
      finalizeAi('Response interrupted.');
      appendAnswerError(message);
      setBusy(false);
      return;
    }
    if (aiEl) { aiEl.remove(); aiEl = null; caretEl = null; }
    startAi(true);
    aiEl.dataset.raw = message;
    finalizeAi('Response failed.');
    setBusy(false);
  });
  let statusTimer = null;
  function showStatus(message) {
    const settingsScrim = document.getElementById('settings-scrim');
    if (settingsScrim && !settingsScrim.classList.contains('hidden')) {
      const settingsStatus = $('#s-status');
      settingsStatus.textContent = message;
      settingsStatus.classList.add('show');
      return;
    }
    const el = document.getElementById('volyx-lens-status');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => el.classList.remove('show'), 11000);
  }
  volyxLens.on('status', ({ message }) => {
    volyxLens.log('[status] ' + message);
    const issue = classifySpeechStatus(message);
    if (!issue) { showStatus(message); return; }
    const isNew = !speechIssue || speechIssue.code !== issue.code;
    setSpeechIssue(issue);
    // Keep the transient toast short; the persistent banner carries the action.
    if (isNew) showStatus(`${issue.title}. Open Listening settings for the fix.`);
  });

  volyxLens.on('task-context:state', renderTaskContext);
  volyxLens.on('slide-tracking:state', renderSlideTracking);
  volyxLens.on('history:changed', (event = {}) => {
    if (event.deleted && meetingDetail && event.id === meetingDetail.id) closeMeetingDetail();
    else if (event.cleared) closeMeetingDetail();
    else if (event.id && meetingDetail && event.id === meetingDetail.id) {
      // A late diarization result only changes the timeline and must not wipe a
      // name being typed. Anything else (new turns appended to a resumed
      // meeting) has to re-render the pane or it stays stale.
      if (event.reason === 'diarization') refreshMeetingDiarization(event.id);
      else if (event.participant) {
        // The participant handler owns this update; re-opening the pane here
        // would reset the view while the name is being saved.
      } else if (event.saved) refreshMeetingTurns(event.id);
      else openMeetingDetail(event.id);
    }
    if (event.pruned > 0) showHistoryPruneNotice(event.pruned);
    loadMeetingHistory({ quiet: true });
    loadMeetingMemoryEntries();
  });
  volyxLens.on('history:recap-token', ({ id, text }) => {
    if (!meetingDetail || meetingDetail.id !== id) return;
    const out = $('#meeting-notes-output');
    out.classList.remove('hidden');
    meetingNotesText += text;
    out.textContent = meetingNotesText;
  });
  volyxLens.on('history:ask-token', ({ id, text }) => {
    if (!meetingDetail || meetingDetail.id !== id || !meetingQaBusy) return;
    const out = $('#meeting-qa-output');
    out.classList.remove('hidden');
    meetingQaText += text;
    out.textContent = meetingQaText;
  });
  volyxLens.on('transcript:partial', setPartialTranscript);
  volyxLens.on('transcript', addTranscriptTurn);
  volyxLens.on('transcript:update', updateTranscriptTurn);
  volyxLens.on('transcript:remove', removeTranscriptTurn);
  volyxLens.on('transcript:suppressed', clearSuppressedPartial);
  volyxLens.on('question:detected', showQuestionSuggestion);
  volyxLens.on('question:clear', clearQuestionSuggestion);
  volyxLens.on('transcript:gap', (event) => {
    transcriptGaps.push(normalizeTranscriptGap(event));
    transcriptGaps = transcriptGaps.slice(-50);
    renderTranscriptWorkspace();
  });
  volyxLens.on('transcript:cleared', () => {
    // An answer about a discarded transcript goes with it, and the busy state is
    // cleared here as well as on the terminal event so a missing event cannot
    // leave the controls disabled. finalizeAi() detaches aiEl while leaving the
    // finished node in the DOM, so the node is what has to be removed.
    document.querySelectorAll('#messages .ai-text').forEach((node) => node.remove());
    aiEl = null;
    caretEl = null;
    setBusy(false);
    clearTranscriptWorkspace();
  });
  volyxLens.on('update:state', renderUpdateState);
  // Clicking the update notification lands on the pane that can act on it.
  volyxLens.on('update:open', async () => {
    try {
      await openSettings();
      selectSettingsSection('updates', { focus: true });
      await refreshUpdateState();
    } catch { showStatus('Open Settings to see the available update.'); }
  });
  // Deep links other than updates land here. The payload crossed IPC, so it is
  // re-checked rather than trusted: an unknown route gets a status line instead
  // of a guess. selectSettingsSection falls back to Providers for a pane that is
  // not one of the real pages, so a bad pane cannot leave the dialog blank.
  volyxLens.on('deeplink:open', async (event) => {
    try {
      const route = event && typeof event.route === 'string' ? event.route : '';
      if (route === 'open') { $('#input').focus(); return; }
      if (route === 'settings' || route === 'release') {
        await openSettings();
        const pane = event && typeof event.pane === 'string' ? event.pane : '';
        // Release notes live on the Updates page, so a release link without an
        // explicit pane still lands somewhere useful.
        selectSettingsSection(pane || (route === 'release' ? 'updates' : 'providers'), { focus: true });
        return;
      }
      showStatus('This link does not open anything in Volyx Lens.');
    } catch { showStatus('Open Settings to continue from this link.'); }
  });
  volyxLens.on('transcription:state', (event) => {
    // A connect/active transition means the worker or provider recovered; a
    // stale crash banner would otherwise outlive the failure it described.
    if (speechIssue && ['worker-crash', 'worker-unavailable'].includes(speechIssue.kind)
      && ['connected', 'active'].includes(event.status)) {
      clearSpeechIssue();
    }
    if (event.status === 'source' && event.channel === 'them') {
      const labels = { connecting: 'Connecting', connected: 'Connected', failed: 'Failed', stopped: 'Idle' };
      setAudioHealth('them', labels[event.sourceState] || 'Idle', 0);
    }
    if (event.status === 'channel') {
      $('#connection-count').textContent = `${event.connectedChannels}/${event.totalChannels || 2} connections`;
    }
    if (event.status === 'latency') {
      const label = event.kind === 'first_partial' ? 'Partial' : 'Final';
      $('#transcript-latency').textContent = `${label} ${event.latencyMs} ms`;
    }
    if (event.status === 'activity') {
      const speaker = event.channel === 'you' ? 'You' : 'Them';
      $('#transcript-latency').textContent = event.activity === 'speech' ? `Hearing ${speaker}…` : `Processing ${speaker}…`;
    }
    if (event.status === 'item_failed') {
      const speaker = event.channel === 'you' ? 'You' : 'Them';
      // The provider captured speech and then failed to transcribe it. Calling
      // that "No speech" told the user nothing was said and hid that the audio
      // was skipped.
      const code = String(event.code || '').trim();
      $('#transcript-latency').textContent = `A phrase from ${speaker} could not be transcribed (provider error${code ? `: ${code}` : ''}); that audio was skipped`;
    }
  });

  // ---- settings ----------------------------------------------------------
  const scrim = $('#settings-scrim');
  const AI_RULES_MAX = 2000;
  function readAiRulesForm() {
    const text = $('#ai-rules-text');
    const enabled = $('#ai-rules-enabled');
    return { text: text ? text.value : '', enabled: enabled ? enabled.checked : true };
  }
  function aiRulesWarning(text) {
    const warning = $('#ai-rules-warning');
    if (!warning) return;
    const looksSecret = /(?:sk-(?:ant-|or-v1-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(text);
    warning.textContent = looksSecret ? 'This looks like it contains a credential. Rules are stored locally and sent to your provider with every live answer.' : '';
    warning.classList.toggle('hidden', !looksSecret);
  }
  function renderAiRules() {
    const text = $('#ai-rules-text');
    const enabled = $('#ai-rules-enabled');
    const count = $('#ai-rules-count');
    if (!text || !enabled || !count) return;
    const value = (settings.aiRules && settings.aiRules.text) || '';
    text.value = value;
    enabled.checked = !(settings.aiRules && settings.aiRules.enabled === false);
    count.textContent = `${value.length} / ${AI_RULES_MAX}`;
    aiRulesWarning(value);
  }
  async function saveAiRules() {
    const aiRules = readAiRulesForm();
    const saved = await volyxLens.settingsSet({ aiRules });
    settings = { ...settings, aiRules: saved.aiRules || aiRules };
    $('#ai-rules-count').textContent = `${settings.aiRules.text.length} / ${AI_RULES_MAX}`;
    aiRulesWarning(settings.aiRules.text);
  }
  const ACCENT_THEMES = ['indigo', 'sage', 'ember'];
  let themeSaveToken = 0;
  // The last theme the store confirmed. Optimistic radio changes must never
  // become the value a failed save reverts to.
  let persistedTheme = 'sage';
  function normaliseAccentTheme(value) {
    return ACCENT_THEMES.includes(value) ? value : 'sage';
  }
  function applyAccentTheme(theme, { persistHint = false } = {}) {
    const id = normaliseAccentTheme(theme);
    document.documentElement.setAttribute('data-accent-theme', id);
    if (persistHint) {
      try { localStorage.setItem('volyx.accentTheme', id); } catch (error) { /* private mode or blocked storage */ }
    }
  }
  async function refreshAudioDevices() {
    const select = $('#audio-input-device');
    const selected = (settings.audio && settings.audio.inputDeviceId) || select.value || '';
    try {
      const devices = (await navigator.mediaDevices.enumerateDevices())
        .filter((device) => device.kind === 'audioinput' && captureGuards.isSelectableInput(device));
      select.innerHTML = '<option value="">System default</option>';
      devices.forEach((device, index) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label || `Microphone ${index + 1}`;
        select.appendChild(option);
      });
      // A saved device that disappeared or reports no input channels falls
      // back to the system default rather than being preselected.
      const choice = captureGuards.chooseInputDevice(devices, selected);
      select.value = choice.deviceId;
      if (choice.rejected === 'no-input-channels') volyxLens.log('audio device rejected: zero input channels');
    } catch (error) { volyxLens.log('audio device enumeration failed: ' + (error && error.message)); }
  }
  function renderPersonalContext() {
    const state = personalContext || { documents: {}, backend: 'unknown', secure: false, locked: false, warning: '' };
    for (const kind of ['resume', 'jobDescription']) {
      const documentState = state.documents[kind] || { present: false, enabled: false };
      const label = kind === 'resume' ? 'resume' : 'job description';
      const checkbox = $(`#context-${kind}-enabled`);
      const meta = $(`#context-${kind}-meta`);
      const preview = $(`#context-${kind}-preview`);
      const remove = document.querySelector(`.context-remove[data-kind="${kind}"]`);
      const importer = document.querySelector(`.context-import[data-kind="${kind}"]`);
      checkbox.disabled = !documentState.present || state.locked;
      checkbox.checked = !!documentState.enabled;
      meta.textContent = documentState.present
        ? `${documentState.name || `Saved ${label}`} · ${documentState.characters || 0} characters${documentState.truncated ? ' · truncated to safety limit' : ''}`
        : (state.locked ? `Saved ${label} is locked until secure storage is available.` : `No ${label} imported.`);
      preview.textContent = documentState.preview || '';
      preview.classList.toggle('hidden', !documentState.preview);
      remove.classList.toggle('hidden', !documentState.present);
      remove.disabled = state.locked;
      importer.disabled = state.locked;
    }
    const storage = state.locked ? 'Secure storage is locked; documents cannot be read or changed.'
      : (state.secure ? 'Extracted text is encrypted with safeStorage / macOS Keychain.' : 'Warning: safeStorage is unavailable; extracted text uses a local 0600 plaintext fallback.');
    const warning = state.warning ? ` ${state.warning}` : '';
    const egress = 'Relevant excerpts are sent when an answer is generated, including Auto-assist if enabled. Realtime transcription can seed providers and models that support recognition hints with up to 40 document-derived names and product terms when the session starts. Batch transcription can attach up to 60 document-derived names and product terms, subject to a 900-character cap, to later audio requests. Local speech keeps those terms on this device unless cloud fallback is enabled.';
    $('#context-storage-status').textContent = `PDF, DOCX, TXT, or Markdown · 5 MB maximum. ${storage}${warning} Review “What leaves this device” before enabling documents.`;
    $('#context-egress-detail').textContent = egress;
  }

  // A rejected change can mean secure storage disappeared mid-session. Re-read
  // the summary so Settings shows the lock and disables the document controls.
  async function refreshPersonalContextSummary() {
    try {
      personalContext = await volyxLens.personalContextGet();
      renderPersonalContext();
    } catch {}
  }

  function renderWorkspaceIndex() {
    const list = $('#workspace-index-list');
    list.replaceChildren();
    if (!workspaceIndexState.length) {
      const empty = document.createElement('div');
      empty.className = 'context-meta';
      empty.textContent = 'No project folders indexed.';
      list.appendChild(empty);
      return;
    }

    for (const workspace of workspaceIndexState) {
      const card = document.createElement('div');
      card.className = 'context-document';
      const head = document.createElement('div');
      head.className = 'context-document-head';
      const title = document.createElement('strong');
      title.textContent = workspace.name;
      const useLabel = document.createElement('label');
      useLabel.className = 'context-enable';
      const enabled = document.createElement('input');
      enabled.type = 'checkbox';
      enabled.checked = workspace.enabled;
      enabled.setAttribute('aria-label', `Use ${workspace.name} in answers`);
      useLabel.append(enabled, document.createTextNode(' Use in answers'));
      head.append(title, useLabel);

      const meta = document.createElement('div');
      meta.className = 'context-meta';
      const indexedAt = Number.isFinite(workspace.indexedAt) ? new Date(workspace.indexedAt).toLocaleString() : 'Not indexed';
      const indexStatus = workspace.indexComplete ? 'ready' : 'incomplete or not indexed; unavailable to answers';
      meta.textContent = `${workspace.rootPath} · ${workspace.fileCount} files · ${indexStatus} · ${indexedAt}`;

      const actions = document.createElement('div');
      actions.className = 'context-actions';
      const refresh = document.createElement('button');
      refresh.type = 'button';
      refresh.textContent = 'Refresh index';
      refresh.setAttribute('aria-label', `Refresh ${workspace.name} index`);
      const rebuild = document.createElement('button');
      rebuild.type = 'button';
      rebuild.textContent = 'Rebuild';
      rebuild.setAttribute('aria-label', `Rebuild ${workspace.name} index`);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove ${workspace.name} index`);
      actions.append(refresh, rebuild, remove);
      card.append(head, meta, actions);
      list.appendChild(card);

      enabled.addEventListener('change', async () => {
        enabled.disabled = true;
        try {
          const updated = await volyxLens.workspaceIndexSetEnabled(workspace.id, enabled.checked);
          workspaceIndexState = workspaceIndexState.map((item) => item.id === updated.id ? updated : item);
          $('#workspace-index-status').textContent = updated.enabled
            ? `${updated.name} is enabled. Matching local snippets may be sent to your configured provider when you explicitly request an answer.`
            : `${updated.name} is disabled and will not be included in answers.`;
        } catch (error) {
          enabled.checked = workspace.enabled;
          showStatus(error && error.message ? error.message : 'Workspace settings could not be updated.');
        } finally {
          renderWorkspaceIndex();
        }
      });

      const updateIndex = async (rebuildAll) => {
        if (rebuildAll && !window.confirm(`Rebuild the local index for ${workspace.name}? This will not change source files.`)) return;
        refresh.disabled = true;
        rebuild.disabled = true;
        remove.disabled = true;
        $('#workspace-index-status').textContent = `${rebuildAll ? 'Rebuilding' : 'Refreshing'} ${workspace.name}…`;
        try {
          const result = rebuildAll
            ? await volyxLens.workspaceIndexRebuild(workspace.id)
            : await volyxLens.workspaceIndexRefresh(workspace.id);
          workspaceIndexState = workspaceIndexState.map((item) => item.id === workspace.id ? result.workspace : item);
          const detail = `${result.indexed} added, ${result.updated} updated, ${result.removed} removed, ${result.unchanged} unchanged, ${result.skipped} skipped, ${result.unreadableFiles} unreadable files, ${result.unreadableDirectories} unreadable folders`;
          $('#workspace-index-status').textContent = result.incomplete
            ? `Index ${rebuildAll ? 'rebuild' : 'refresh'} incomplete (${detail}). Some files could not be indexed or limits were reached.`
            : `Index ${rebuildAll ? 'rebuilt' : 'refreshed'} (${detail}).`;
          renderWorkspaceIndex();
        } catch (error) {
          await showWorkspaceIndexError(error);
        } finally {
          refresh.disabled = false;
          rebuild.disabled = false;
          remove.disabled = false;
        }
      };
      refresh.addEventListener('click', () => updateIndex(false));
      rebuild.addEventListener('click', () => updateIndex(true));

      remove.addEventListener('click', async () => {
        if (!window.confirm(`Remove the local index for ${workspace.name}? This will not change source files.`)) return;
        remove.disabled = true;
        try {
          const result = await volyxLens.workspaceIndexRemove(workspace.id);
          workspaceIndexState = result.workspaces;
          $('#workspace-index-status').textContent = `${workspace.name} and its local index were removed.`;
          renderWorkspaceIndex();
        } catch (error) {
          showStatus(error && error.message ? error.message : 'Workspace index could not be removed.');
          remove.disabled = false;
        }
      });
    }
  }

  async function showWorkspaceIndexError(error) {
    let message = error && error.message ? error.message : 'Workspace index operation failed.';
    try {
      workspaceIndexState = await volyxLens.workspaceIndexGet();
      renderWorkspaceIndex();
    } catch (stateError) {
      message += ` Workspace list could not be refreshed: ${stateError && stateError.message ? stateError.message : 'unknown error'}`;
    }
    $('#workspace-index-status').textContent = message;
  }

  function renderMeetingMemoryEntries() {
    const list = $('#meeting-memory-list');
    list.replaceChildren();
    if (!meetingMemoryEntries.length) {
      const empty = document.createElement('div');
      empty.className = 'context-meta';
      empty.textContent = 'No saved meeting memories. Open a meeting with generated notes and choose “Save notes to memory”.';
      list.appendChild(empty);
      return;
    }

    for (const entry of meetingMemoryEntries) {
      const card = document.createElement('div');
      card.className = 'context-document';
      const head = document.createElement('div');
      head.className = 'context-document-head';
      const title = document.createElement('strong');
      const sourceDate = Number.isFinite(entry.memory.source.endedAt)
        ? new Date(entry.memory.source.endedAt).toLocaleString()
        : 'date unavailable';
      title.textContent = `Meeting notes · ${sourceDate}`;
      const enabledLabel = document.createElement('label');
      enabledLabel.className = 'context-enable';
      const enabled = document.createElement('input');
      enabled.type = 'checkbox';
      enabled.checked = entry.memory.enabled;
      enabled.setAttribute('aria-label', `Use memory from ${sourceDate} in answers`);
      enabledLabel.append(enabled, document.createTextNode(' Use in answers'));
      head.append(title, enabledLabel);

      const source = document.createElement('div');
      source.className = 'context-meta';
      const transcriptSource = entry.memory.source.transcriptSource;
      const provenance = ['cleaned', 'raw', 'processed'].includes(transcriptSource) ? transcriptSource : 'unknown provenance';
      source.textContent = `Source: saved meeting notes from the ${provenance} transcript.`;
      const content = document.createElement('textarea');
      content.className = 'memory-content-editor';
      content.rows = 4;
      content.maxLength = 4000;
      const draft = meetingMemoryDrafts.get(entry.id);
      content.value = draft ? draft.text : entry.memory.content;
      content.setAttribute('aria-label', `Edit saved meeting memory from ${sourceDate}`);
      content.addEventListener('input', () => {
        meetingMemoryDrafts.set(entry.id, { text: content.value, base: entry.memory.content });
      });
      const actions = document.createElement('div');
      actions.className = 'context-actions';
      const save = document.createElement('button');
      save.type = 'button';
      save.textContent = 'Save edits';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'context-remove';
      remove.textContent = 'Delete memory';
      actions.append(save, remove);
      card.append(head, source, content, actions);
      list.appendChild(card);

      enabled.addEventListener('change', async () => {
        enabled.disabled = true;
        try {
          const result = await volyxLens.meetingMemorySetEnabled(entry.id, enabled.checked);
          if (!result.updated) throw new Error(meetingMemoryFailureMessage(result));
          meetingMemoryEntries = meetingMemoryEntries.map((item) => item.id === entry.id
            ? { ...item, memory: result.memory }
            : item);
          $('#meeting-memory-status').textContent = result.memory.enabled
            ? 'This memory may be included in relevant live requests when saved meeting context is enabled.'
            : 'This memory is disabled and will not be included in answers.';
          renderMeetingMemoryEntries();
        } catch (error) {
          enabled.checked = entry.memory.enabled;
          $('#meeting-memory-status').textContent = error && error.message ? error.message : 'Memory settings could not be updated.';
        } finally {
          enabled.disabled = false;
        }
      });

      save.addEventListener('click', async () => {
        save.disabled = true;
        const draft = content.value;
        meetingMemoryDrafts.set(entry.id, { text: draft, base: entry.memory.content });
        try {
          const result = await volyxLens.meetingMemoryUpdate(entry.id, draft);
          if (!result.updated) throw new Error(meetingMemoryFailureMessage(result));
          if (meetingMemoryDrafts.get(entry.id)?.text === draft) {
            meetingMemoryDrafts.delete(entry.id);
          } else if (meetingMemoryDrafts.has(entry.id)) {
            // The user kept typing during the save; their newer draft is still
            // unsaved, so its base must be the text that just landed.
            meetingMemoryDrafts.get(entry.id).base = result.memory.content;
          }
          meetingMemoryEntries = meetingMemoryEntries.map((item) => item.id === entry.id
            ? { ...item, memory: result.memory }
            : item);
          $('#meeting-memory-status').textContent = 'Saved memory updated.';
          renderMeetingMemoryEntries();
        } catch (error) {
          $('#meeting-memory-status').textContent = error && error.message ? error.message : 'Saved memory could not be updated.';
        } finally {
          save.disabled = false;
        }
      });

      remove.addEventListener('click', async () => {
        if (!window.confirm(`Delete the saved memory from ${sourceDate}? The meeting transcript and notes will remain.`)) return;
        remove.disabled = true;
        try {
          const result = await volyxLens.meetingMemoryRemove(entry.id);
          if (!result.removed) throw new Error(meetingMemoryFailureMessage(result));
          meetingMemoryDrafts.delete(entry.id);
          meetingMemoryEntries = meetingMemoryEntries.filter((item) => item.id !== entry.id);
          $('#meeting-memory-status').textContent = 'Saved memory deleted. The meeting transcript and notes were not changed.';
          renderMeetingMemoryEntries();
        } catch (error) {
          $('#meeting-memory-status').textContent = error && error.message ? error.message : 'Saved memory could not be deleted.';
          remove.disabled = false;
        }
      });
    }
  }

  function meetingMemoryFailureMessage(result) {
    if (result && result.reason === 'read_failed') return 'The source meeting could not be read from this device.';
    if (result && result.reason === 'write_failed') return 'The saved memory could not be written to this device.';
    return 'This saved memory is no longer available.';
  }

  async function loadMeetingMemoryEntries() {
    try {
      const listed = await volyxLens.meetingMemoryList();
      // A draft belongs to one entry id. If that entry is gone (source deleted,
      // then undone into a re-created memory), the stale draft must not mask the
      // newly saved text when the editor reopens.
      const listedById = new Map(listed.map((item) => [item.id, item]));
      for (const [id, draft] of meetingMemoryDrafts) {
        const live = listedById.get(id);
        if (!live || live.memory.content !== draft.base) meetingMemoryDrafts.delete(id);
      }
      meetingMemoryEntries = listed;
      renderMeetingMemoryEntries();
    } catch (error) {
      $('#meeting-memory-status').textContent = error && error.message ? error.message : 'Saved meeting memory could not be loaded.';
    }
  }

  // Glyph shortcuts that render differently on Windows. main.js registers the
  // same accelerators via CommandOrControl+, so Ctrl is the correct equivalent.
  const SHORTCUT_LABELS = Object.freeze({
    '⌘↵': 'Ctrl+Enter',
    '⌘H': 'Ctrl+H',
    '⌘⇧C': 'Ctrl+Shift+C',
    '⌘⇧X': 'Ctrl+Shift+X',
  });

  function localizeShortcutText(text) {
    if (!text || volyxLens.platform === 'darwin') return text;
    let out = String(text);
    for (const [glyph, label] of Object.entries(SHORTCUT_LABELS)) {
      out = out.split(glyph).join(label);
    }
    return out;
  }

  function localizeKeyLabels() {
    if (volyxLens.platform === 'darwin') return;
    const modKey = $('#composer-mod-key');
    const enterKey = $('#composer-enter-key');
    if (modKey) modKey.textContent = 'Ctrl';
    if (enterKey) enterKey.textContent = 'Enter';
    const captureKbd = $('#task-context-capture-kbd');
    if (captureKbd) captureKbd.textContent = SHORTCUT_LABELS['⌘⇧C'];
    const captureBtn = $('#task-context-capture');
    if (captureBtn) captureBtn.title = 'Add current screen to task context (Ctrl+Shift+C)';
    for (const icon of document.querySelectorAll('.help-topic-icon')) {
      icon.textContent = localizeShortcutText(icon.textContent);
    }
    for (const kbd of document.querySelectorAll('.shortcut-status-row kbd')) {
      kbd.textContent = localizeShortcutText(kbd.textContent);
    }
  }

  function renderShortcutStatus(value) {
    shortcutStatus = Array.isArray(value) ? value : [];
    for (const status of shortcutStatus) {
      const row = document.querySelector(`.shortcut-status-row[data-shortcut="${status.id}"]`);
      if (!row) continue;
      row.classList.toggle('registered', status.registered === true);
      row.classList.toggle('unavailable', status.registered !== true);
      row.querySelector('kbd').textContent = status.displayAccelerator || status.accelerator;
      row.querySelector('strong').textContent = status.feature;
      row.querySelector('span').textContent = status.registered ? 'Registered globally' : `${status.message} ${status.fallback}`;
      const existingError = row.querySelector('.shortcut-row-error');
      if (existingError) existingError.remove();
    }
    const unavailable = shortcutStatus.filter((status) => !status.registered).length;
    const retry = $('#shortcuts-retry');
    retry.disabled = unavailable === 0;
    retry.textContent = unavailable === 0 ? 'All registered' : `Retry unavailable (${unavailable})`;
  }

  let rebindingId = null;
  let rebindKeyDown = null;
  let rebindGeneration = 0;

  function startRebind(id) {
    if (rebindingId) cancelRebind();
    rebindGeneration += 1;
    rebindingId = id;
    rebindKeyDown = (event) => handleRebindKeydown(event);
    const row = document.querySelector(`.shortcut-status-row[data-shortcut="${id}"]`);
    if (row) row.classList.add('shortcut-rebind-active');
    const hint = $('#shortcut-rebind-hint');
    hint.classList.remove('hidden');
    hint.querySelector('span').textContent = `Press a new key combination for ${row ? row.querySelector('strong').textContent : id}…`;
    document.addEventListener('keydown', rebindKeyDown, true);
  }

  function cancelRebind() {
    // Bump even when nothing is armed: a validation request that is still in
    // flight belongs to the old generation and must not touch the UI or remap
    // a shortcut that was armed afterwards.
    rebindGeneration += 1;
    if (!rebindingId) return;
    const prevId = rebindingId;
    rebindingId = null;
    if (rebindKeyDown) document.removeEventListener('keydown', rebindKeyDown, true);
    rebindKeyDown = null;
    const row = document.querySelector(`.shortcut-status-row[data-shortcut="${prevId}"]`);
    if (row) row.classList.remove('shortcut-rebind-active');
    $('#shortcut-rebind-hint').classList.add('hidden');
  }

  async function handleRebindKeydown(event) {
    const id = rebindingId;
    if (!id) return;
    const generation = rebindGeneration;
    const stale = () => rebindingId !== id || generation !== rebindGeneration;
    event.preventDefault();
    event.stopPropagation();

    if (event.key === 'Escape') { cancelRebind(); return; }

    const modifiers = [];
    if (event.ctrlKey) modifiers.push('Control');
    if (event.altKey) modifiers.push('Alt');
    if (event.shiftKey) modifiers.push('Shift');
    if (event.metaKey) modifiers.push('Meta');
    if (modifiers.length === 0) return;

    let key = event.key;
    if (key === ' ') key = 'Space';
    else if (key.length === 1) key = key.toUpperCase();
    const raw = [...modifiers, key].join('+');

    const result = await volyxLens.shortcutsValidate(id, raw);
    if (stale()) return;
    if (!result.ok) {
      const row = document.querySelector(`.shortcut-status-row[data-shortcut="${id}"]`);
      if (row) {
        let errorEl = row.querySelector('.shortcut-row-error');
        if (!errorEl) {
          errorEl = document.createElement('span');
          errorEl.className = 'shortcut-row-error';
          row.appendChild(errorEl);
        }
        errorEl.textContent = result.error;
      }
      return;
    }

    const setResult = await volyxLens.shortcutsSet(id, raw);
    if (setResult && setResult.ok) {
      // The main process applied the change even if the user dismissed or
      // moved to another row while the call was in flight, so the status list
      // it returned is still the truth for every row. Refresh it, but only
      // cancel the rebind if this is still the one that was armed.
      renderShortcutStatus(setResult.status);
      if (!stale()) cancelRebind();
      return;
    }
    if (stale()) return;
    // The OS refused the new binding. Show the returned error and refresh the
    // rows so the displayed state stays accurate.
    if (setResult && setResult.status) renderShortcutStatus(setResult.status);
    else await refreshShortcutStatus();
    if (setResult && setResult.error) {
      const row = document.querySelector(`.shortcut-status-row[data-shortcut="${id}"]`);
      if (row) {
        let errorEl = row.querySelector('.shortcut-row-error');
        if (!errorEl) {
          errorEl = document.createElement('span');
          errorEl.className = 'shortcut-row-error';
          row.appendChild(errorEl);
        }
        errorEl.textContent = setResult.error;
      }
      showStatus(setResult.error);
    }
  }

  async function refreshShortcutStatus({ retry = false } = {}) {
    const button = $('#shortcuts-retry');
    if (retry) { button.disabled = true; button.textContent = 'Retrying…'; }
    try {
      renderShortcutStatus(retry ? await volyxLens.shortcutsRetry() : await volyxLens.shortcutsGet());
    } catch (error) {
      if (retry) { button.disabled = false; button.textContent = 'Retry unavailable'; }
      showStatus(error && error.message ? error.message : 'Shortcut status is unavailable.');
    }
  }

  function renderUpdateState(value) {
    const update = value && typeof value === 'object' ? value : {};
    const status = String(update.status || 'error');
    $('#update-current-version').textContent = update.currentVersion ? `v${update.currentVersion}` : 'Unknown';
    $('#update-status').textContent = String(update.message || 'Update status is unavailable.');
    // This line is informational, not a live region: #update-status already
    // announces the status change, so a second role="status" would double every
    // update for screen-reader users.
    const lastChecked = document.querySelector('[data-updates-last-checked]');
    if (lastChecked) lastChecked.textContent = formatLastChecked(update.lastCheckedAt);
    const checking = status === 'checking';
    const downloading = status === 'downloading';
    // Two capabilities, not one: a build can learn a release exists without
    // being able to install it. Unsigned builds check through the public API.
    const canCheck = update.supported === true;
    const installable = update.installable !== false;
    updateInstallable = installable;
    const button = $('#update-check');
    // 'unavailable' means this build lost its update channel (unsigned Windows
    // from 0.7.5 on). Checking again cannot help, so the button goes straight to
    // the release page instead of repeating a failing request.
    const releaseOnly = status === 'unavailable';
    button.dataset.mode = releaseOnly || !canCheck ? 'releases' : 'check';
    // Every build gets a working button: automatic update where available,
    // otherwise a direct route to the newest published release.
    button.disabled = checking || downloading;
    button.textContent = checking
      ? 'Checking…'
      : (releaseOnly || !canCheck ? 'Open Latest Release' : 'Check for Updates');
    $('#update-download').hidden = status !== 'available';
    $('#update-download').disabled = downloading || checking;
    // When the build cannot install in place, the same button fetches the
    // installer from the release page instead of pretending to download it.
    $('#update-download').textContent = installable ? 'Download Update' : 'Get the Installer';
    $('#update-install').hidden = status !== 'downloaded' || !installable;
    const progress = $('#update-progress');
    progress.classList.toggle('hidden', !downloading);
    progress.setAttribute('aria-hidden', downloading ? 'false' : 'true');
    progress.querySelector('span').style.width = `${Number.isFinite(update.progress) ? Math.max(0, Math.min(100, update.progress)) : 0}%`;
  }

  async function refreshUpdateState() {
    try { renderUpdateState(await volyxLens.updateGetState()); }
    catch { renderUpdateState({ supported: false, status: 'error', message: 'Update status is unavailable.' }); }
  }

  function selectSettingsSection(section, { focus = false } = {}) {
    const target = document.querySelector(`[data-settings-page="${section}"]`) || document.querySelector('[data-settings-page="providers"]');
    document.querySelectorAll('[data-settings-page]').forEach((page) => {
      const active = page === target;
      page.hidden = !active;
      page.classList.toggle('on', active);
    });
    document.querySelectorAll('[data-settings-section]').forEach((button) => {
      const active = button.dataset.settingsSection === target.dataset.settingsPage;
      button.classList.toggle('on', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    $('.s-pages').scrollTop = 0;
    if (focus) target.querySelector('h2').focus();
  }
  document.querySelectorAll('[data-settings-section]').forEach((button) => button.addEventListener('click', () => {
    selectSettingsSection(button.dataset.settingsSection, { focus: true });
  }));

  document.querySelectorAll('input[name="accent-theme"]').forEach((radio) => radio.addEventListener('change', async () => {
    const theme = radio.value;
    if (!ACCENT_THEMES.includes(theme)) return;
    const token = ++themeSaveToken;
    settings.appearance = { ...(settings.appearance || {}), theme };
    applyAccentTheme(theme);
    try {
      const savedSettings = await volyxLens.settingsSet({ appearance: { theme } });
      const saved = normaliseAccentTheme(savedSettings && savedSettings.appearance && savedSettings.appearance.theme);
      // Remember every confirmed save, including one a newer choice supersedes.
      // The newest request still owns the UI if it is the current token.
      persistedTheme = saved;
      if (token !== themeSaveToken) return;
      // Merge only the setting this request owns. Replacing the whole object
      // would discard other edits the user has typed but not saved yet.
      settings = { ...settings, appearance: { theme: saved } };
      applyAccentTheme(saved, { persistHint: true });
      if (saved !== theme) {
        const savedRadio = document.querySelector(`input[name="accent-theme"][value="${saved}"]`);
        if (savedRadio) savedRadio.checked = true;
      }
    } catch (error) {
      if (token !== themeSaveToken) return;
      settings = { ...settings, appearance: { theme: persistedTheme } };
      applyAccentTheme(persistedTheme);
      const restoreThemeRadio = document.querySelector(`input[name="accent-theme"][value="${persistedTheme}"]`);
      if (restoreThemeRadio) restoreThemeRadio.checked = true;
      const message = error && error.message ? error.message : '';
      showStatus(/^Error invoking remote method/.test(message) ? 'The accent theme could not be saved.' : (message || 'The accent theme could not be saved.'));
    }
  }));

  let settingsPreviousFocus = null;
  function settingsFocusable() {
    return [...$('#settings').querySelectorAll('button:not([disabled]):not([tabindex="-1"]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((element) => element.offsetParent !== null && element.style.visibility !== 'hidden')
      // A native radio group is one tab stop: only the checked radio participates.
      .filter((element) => element.type !== 'radio' || element.checked);
  }
  function handleSettingsKeydown(event) {
    if (event.key === 'Escape') { event.preventDefault(); closeSettings(); return; }
    if (event.key !== 'Tab') return;
    const focusable = settingsFocusable();
    if (!focusable.length) { event.preventDefault(); return; }
    const current = focusable.indexOf(document.activeElement);
    if (current === -1) {
      event.preventDefault();
      const active = document.activeElement;
      if (event.shiftKey || !active || !active.compareDocumentPosition) {
        focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
        return;
      }
      const candidate = focusable.find((element) => active.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING);
      (candidate || focusable[0]).focus();
    } else if (!event.shiftKey && current === focusable.length - 1) {
      event.preventDefault();
      focusable[0].focus();
    } else if (event.shiftKey && current === 0) {
      event.preventDefault();
      focusable[focusable.length - 1].focus();
    }
  }

  async function openSettings() {
    const activeElement = document.activeElement;
    settingsPreviousFocus = activeElement instanceof HTMLElement
      && activeElement !== document.body
      && activeElement.isConnected
      && !activeElement.closest('.hidden')
      ? activeElement
      : $('#more-btn');
    if (!personalContext) {
      try { personalContext = await volyxLens.personalContextGet(); }
      catch (error) { showStatus(error && error.message ? error.message : 'Personal context could not be loaded.'); }
    }
    try {
      workspaceIndexState = await volyxLens.workspaceIndexGet();
      renderWorkspaceIndex();
    } catch (error) {
      $('#workspace-index-status').textContent = error && error.message ? error.message : 'Workspace index is unavailable.';
    }
    await loadMeetingMemoryEntries();
    providerView = settings.provider || 'openai';
    fillSettings();
    void refreshDiarizerStatus();
    clearProviderTestResult();
    $('#provider-test-tier').value = settings.smart ? 'smart' : 'fast';
    renderPersonalContext();
    refreshAudioDevices();
    selectSettingsSection('providers');
    scrim.classList.remove('hidden');
    volyxLens.setModalState(true);
    requestAnimationFrame(() => document.querySelector('[data-settings-page="providers"] h2').focus());
    await refreshShortcutStatus();
    await refreshUpdateState();
  }
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', refreshAudioDevices);
  function hideSettingsAndRestoreFocus() {
    // An armed shortcut rebind holds a capture-phase keydown listener that
    // calls preventDefault/stopPropagation on every key. Closing the dialog
    // must release it, or the next keystrokes anywhere in the app disappear.
    cancelRebind();
    scrim.classList.add('hidden');
    volyxLens.setModalState(false);
    const target = settingsPreviousFocus && settingsPreviousFocus.isConnected ? settingsPreviousFocus : $('#more-btn');
    target.focus({ preventScroll: true });
    if (document.activeElement !== target) setTimeout(() => target.focus({ preventScroll: true }), 0);
    if (obResumeAfterSettings) {
      obResumeAfterSettings = false;
      showOnboard({ full: obFull, resumeIndex: obIndex, preservePreviousFocus: true });
    }
  }
  async function closeSettings() {
    if (providerTestActive) { showStatus('Wait for the response-provider test to finish.'); $('#s-status').focus(); return; }
    try {
      await saveSettings();
      hideSettingsAndRestoreFocus();
    } catch (error) {
      showStatus(error && error.message ? error.message : 'Settings could not be saved.');
      $('#s-status').focus();
    }
  }
  $('#more-btn').addEventListener('click', openSettings);
  $('#s-close').addEventListener('click', closeSettings);
  scrim.addEventListener('click', (e) => { if (e.target === scrim) closeSettings(); });
  $('#shortcuts-retry').addEventListener('click', () => refreshShortcutStatus({ retry: true }));
  $('#shortcuts-reset').addEventListener('click', async () => {
    try {
      const result = await volyxLens.shortcutsReset();
      if (result && result.ok) {
        // saveSettings() sends the whole local settings object on close. Keep
        // the local mirror empty so closing does not write the old bindings back.
        settings.shortcuts = {};
        renderShortcutStatus(result.status);
      }
      showStatus('Shortcuts reset to defaults.');
    } catch (error) {
      showStatus(error && error.message ? error.message : 'Could not reset shortcuts.');
    }
  });
  document.querySelectorAll('.shortcut-rebind').forEach((button) => {
    button.addEventListener('click', () => startRebind(button.dataset.shortcutRebind));
  });
  $('#shortcut-rebind-cancel').addEventListener('click', () => cancelRebind());
  $('#update-check').addEventListener('click', async () => {
    if ($('#update-check').dataset.mode === 'releases') {
      try { await volyxLens.updateOpenReleases(); }
      catch { showStatus('The release page could not be opened.'); }
      return;
    }
    try { renderUpdateState(await volyxLens.updateCheck()); }
    catch (error) { showStatus(error && error.message ? error.message : 'The update check failed.'); await refreshUpdateState(); }
  });
  $('#update-download').addEventListener('click', async () => {
    if (!updateInstallable) {
      try { await volyxLens.updateOpenReleases(); }
      catch { showStatus('The release page could not be opened.'); }
      return;
    }
    try { renderUpdateState(await volyxLens.updateDownload()); }
    catch (error) { showStatus(error && error.message ? error.message : 'The update download failed.'); await refreshUpdateState(); }
  });
  $('#update-install').addEventListener('click', async () => {
    try { await volyxLens.updateInstall(); }
    catch (error) { showStatus(error && error.message ? error.message : 'The update could not be installed.'); await refreshUpdateState(); }
  });
  document.querySelectorAll('[data-shortcut-fallback]').forEach((button) => button.addEventListener('click', async () => {
    const action = button.dataset.shortcutFallback;
    if (action === 'quit') { volyxLens.quit(); return; }
    if (busy && (action === 'assist' || action === 'solve')) { showStatus('Stop the active answer before starting another one.'); return; }
    try {
      await saveSettings();
      hideSettingsAndRestoreFocus();
      if (action === 'assist') runMode('assist', '');
      else if (action === 'solve') runMode('leetcode', '');
      else if (action === 'task-context') await captureTaskContext();
    } catch (error) {
      showStatus(error && error.message ? error.message : 'The shortcut fallback could not run.');
    }
  }));

  function updateAudioSessionCount() {
    const mic = $('#audio-mic-enabled').checked;
    const system = $('#audio-system-enabled').checked;
    const count = Number(mic) + Number(system);
    const sources = [mic ? 'Mic' : null, system ? 'System' : null].filter(Boolean).join(' + ');
    const sourceSuffix = sources ? ` — ${sources}` : '';
    // The old line counted enabled channels and called them Realtime sessions,
    // so Batch mode and Offline first both promised two billable sessions they
    // never open. Report the route that will actually run.
    const offline = $('#stt-offline-enabled').checked;
    const batch = $('#stt-mode').value === 'batch';
    if (offline) {
      $('#audio-session-count').textContent = `0 active Realtime sessions when listening — on-device speech${sourceSuffix}.`;
      return;
    }
    if (batch) {
      $('#audio-session-count').textContent = `0 active Realtime sessions when listening — batch transcription${sourceSuffix}.`;
      return;
    }
    $('#audio-session-count').textContent = `${count} active Realtime ${count === 1 ? 'session' : 'sessions'} when listening${sourceSuffix}.`;
  }
  function enforceAudioChannelSelection() {
    if (!$('#audio-mic-enabled').checked && !$('#audio-system-enabled').checked) {
      $('#audio-mic-enabled').checked = true;
      showStatus('At least one audio channel must remain enabled.');
    }
    updateAudioSessionCount();
  }
  $('#audio-mic-enabled').addEventListener('change', enforceAudioChannelSelection);
  $('#audio-system-enabled').addEventListener('change', enforceAudioChannelSelection);
  $('#stt-mode').addEventListener('change', updateAudioSessionCount);
  $('#stt-offline-enabled').addEventListener('change', updateAudioSessionCount);

  const PROVIDER_LABELS = Object.freeze({ openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', azure: 'Azure Foundry', deepseek: 'DeepSeek', groq: 'Groq', nvidia: 'NVIDIA', openrouter: 'OpenRouter', ollama: 'Ollama', opencode: 'Opencode', opencodeGo: 'Opencode Go', custom: 'Custom (OpenAI-compatible)' });
  const PROVIDER_IDS = Object.keys(PROVIDER_LABELS);
  function providerIsConfigured(id) {
    const present = (settings.credentialStatus && settings.credentialStatus.present) || {};
    const models = (settings.models && settings.models[id]) || {};
    const endpoints = (settings.endpointByTier && settings.endpointByTier[id]) || {};
    const hasEndpoint = Boolean(String(endpoints.fast || '').trim() || String(endpoints.smart || '').trim());
    const keyless = id === 'ollama' || id === 'opencode';
    if (keyless) return hasEndpoint || Boolean(String(models.fast || '').trim() || String(models.smart || '').trim());
    return Boolean(
      present[id]
      || present[`${id}.fast`]
      || present[`${id}.smart`]
      || hasEndpoint
    );
  }
  function renderProviderList() {
    const configured = new Set();
    for (const id of PROVIDER_IDS) if (providerIsConfigured(id)) configured.add(id);
    const configuredList = $('#provider-configured');
    const catalogList = $('#provider-catalog-list');
    if (!configuredList || !catalogList) return;
    for (const id of PROVIDER_IDS) {
      const button = document.querySelector(`#provider-seg [data-provider="${id}"]`);
      if (!button) continue;
      (configured.has(id) ? configuredList : catalogList).appendChild(button);
    }
    const count = $('#provider-catalog-count');
    if (count) count.textContent = `(${catalogList.querySelectorAll('[data-provider]').length})`;
    const selected = document.querySelector(`#provider-seg [data-provider="${providerView}"]`);
    const catalog = $('#provider-catalog');
    if (catalog && selected && selected.parentElement === catalogList) catalog.open = true;
  }
  function clearProviderTestResult() {
    const result = $('#provider-test-result');
    result.className = 'provider-test-result hidden';
    result.textContent = '';
  }
  function providerRouteLabel(route) {
    if (route === 'project') return 'Azure project endpoint';
    if (route === 'azure-openai-resource') return 'Azure OpenAI resource endpoint';
    if (route === 'foundry-resource') return 'Azure Foundry resource endpoint';
    return '';
  }
  // Guards against a slow capability reply landing after the form moved on.
  let capabilityNoteRequestId = 0;
  function renderProviderConfig() {
    const label = PROVIDER_LABELS[providerView] || providerView;
    const present = (settings.credentialStatus && settings.credentialStatus.present) || {};
    document.querySelectorAll('#provider-seg button').forEach((button) => {
      const selected = button.dataset.provider === providerView;
      button.classList.toggle('on', selected);
      button.classList.toggle('default-provider', button.dataset.provider === settings.provider);
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    $('#provider-config-panel').setAttribute('aria-labelledby', `provider-tab-${providerView}`);
    document.querySelectorAll('[data-provider-config]').forEach((row) => row.classList.toggle('hidden', row.dataset.providerConfig !== providerView));
    document.querySelectorAll('[data-endpoint-config]').forEach((row) => {
      const providers = String(row.dataset.endpointConfig || '').split(/\s+/).filter(Boolean);
      row.classList.toggle('hidden', !providers.includes(providerView));
    });
    document.querySelectorAll('[data-tier-key-config]').forEach((row) => {
      const providers = String(row.dataset.tierKeyConfig || '').split(/\s+/).filter(Boolean);
      row.classList.toggle('hidden', !providers.includes(providerView));
      // Clear the shared tier inputs even when this provider hides the row.
      // Otherwise a key typed for Azure can be submitted under OpenAI after a
      // provider switch, writing one provider's secret into another provider's slot.
      for (const tier of ['fast', 'smart']) {
        const slot = `${providerView}.${tier}`;
        const input = $(`#key-${tier}`);
        input.value = '';
        input.placeholder = present[slot] ? 'Saved securely — enter to replace' : 'Optional — uses the shared key';
        const clear = document.querySelector(`.key-clear[data-key-tier="${tier}"]`);
        if (clear) clear.disabled = !present[slot];
      }
    });
    $('#provider-view-title').textContent = label;
    const isDefault = providerView === settings.provider;
    const isOllama = providerView === 'ollama';
    const optionalKey = isOllama || providerView === 'opencode' || providerView === 'custom';
    if (optionalKey) {
      $('#provider-view-state').textContent = isDefault ? 'Default response provider · key optional' : (isOllama ? 'Local · no API key required' : 'Key optional · endpoint required for Custom');
    } else {
      $('#provider-view-state').textContent = isDefault ? 'Default response provider' : (present[providerView] ? 'API key saved' : 'Not configured');
    }
    $('#provider-default-btn').disabled = isDefault;
    $('#provider-default-btn').textContent = isDefault ? 'Current default' : 'Use as default';
    $('#provider-key-label').classList.toggle('hidden', isOllama);
    $('#provider-key-label').childNodes[0].nodeValue = `${label} API key `;
    $('#provider-model-hint').textContent = providerView === 'azure' ? 'exact Azure deployment names' : `used by ${label}`;
    const capability = (settings.providerCapabilities || {})[providerView] || {};
    const models = settings.models[providerView] || { fast: '', smart: '' };
    // A provider can mix tiers: DeepSeek's Fast model reads screenshots while
    // Smart does not. The note follows the live form values, so editing a model
    // updates the warning without waiting for a save.
    async function refreshCapabilityNote() {
      const requestId = ++capabilityNoteRequestId;
      const tier = settings.smart ? 'smart' : 'fast';
      const modelInput = $(tier === 'smart' ? '#model-smart' : '#model-fast');
      const endpointInput = $(tier === 'smart' ? '#endpoint-smart' : '#endpoint-fast');
      const liveModel = String((modelInput && modelInput.value) || '').trim();
      const liveEndpoint = String((endpointInput && endpointInput.value) || '').trim();
      const savedModel = String(models[tier] || '').trim();
      const savedEndpoint = String(((settings.endpointByTier || {})[providerView] || {})[tier] || '').trim();
      let supports = capability.visionByTier ? capability.visionByTier[tier] : capability.supportsVision !== false;
      if (capability.supportsVision !== false && (liveModel !== savedModel || liveEndpoint !== savedEndpoint)) {
        try {
          const resolved = await volyxLens.providerCapability({ provider: providerView, tier, model: liveModel, endpoint: liveEndpoint });
          if (requestId !== capabilityNoteRequestId) return;
          if (resolved && typeof resolved.supportsVision === 'boolean') supports = resolved.supportsVision;
        } catch { /* keep the last known answer */ }
      }
      if (requestId !== capabilityNoteRequestId) return;
      const note = $('#provider-capability-note');
      const textOnly = supports === false;
      note.classList.toggle('hidden', !textOnly);
      if (textOnly) {
        note.textContent = capability.supportsVision === false
          ? 'This provider is text-only in Volyx Lens. Meeting and transcript modes work; screen-only analysis requires a vision-capable provider.'
          : tier === 'smart'
            ? `Smart (${liveModel || 'no model set'}) is not enabled for images in Volyx Lens. Pick a Smart model that accepts images, or turn Smart off to use the Fast model.`
            : `Fast (${liveModel || 'no model set'}) is not enabled for images in Volyx Lens. Pick a Fast model that accepts images, or set a vision Smart model and turn Smart on.`;
      }
    }
    $('#model-fast').oninput = () => { void refreshCapabilityNote(); };
    $('#model-smart').oninput = () => { void refreshCapabilityNote(); };
    $('#endpoint-fast').oninput = () => { void refreshCapabilityNote(); };
    $('#endpoint-smart').oninput = () => { void refreshCapabilityNote(); };
    $('#model-fast').value = models.fast || '';
    $('#model-smart').value = models.smart || '';
    const tierEndpoints = (settings.endpointByTier && settings.endpointByTier[providerView]) || {};
    $('#endpoint-fast').value = tierEndpoints.fast || '';
    $('#endpoint-smart').value = tierEndpoints.smart || '';
    void refreshCapabilityNote();
    const fallback = $('#provider-fallback');
    [...fallback.options].forEach((option) => { option.disabled = option.value === settings.provider; });
    if (settings.fallbackProvider === settings.provider) settings.fallbackProvider = '';
    fallback.value = settings.fallbackProvider || '';
    renderProviderList();
  }

  function renderTranscriptionProviderConfig() {
    const selected = $('#stt-realtime-provider').value;
    document.querySelectorAll('.stt-provider-config').forEach((row) => {
      const providers = String(row.dataset.sttProvider || '').split(/\s+/).filter(Boolean);
      row.classList.toggle('hidden', !providers.includes(selected));
    });
  }

  let activeSpeechModelDownload = '';
  function selectedSpeechModel() {
    const id = $('#stt-local-model').value;
    return (settings.speechModels || []).find((model) => model.id === id) || null;
  }

  function renderSpeechModelControls(models = settings.speechModels || [], selectedId) {
    const select = $('#stt-local-model');
    // Read the live selection before rebuilding: replaceChildren clears it, and
    // defaulting to '' here made the control snap back after every choice.
    const desiredId = selectedId !== undefined
      ? selectedId
      : (select.value || (settings.transcription && settings.transcription.localModelId) || '');
    const entries = Array.isArray(models) ? models.filter((model) => model.runtime === 'transcribe-cpp') : [];
    const fallback = document.createElement('option');
    fallback.value = '';
    fallback.textContent = 'Use Whisper model above';
    const options = [fallback];
    for (const model of entries) {
      const option = document.createElement('option');
      option.value = model.id;
      const sizeMb = model.artifact && model.artifact.estimatedSizeMb;
      option.textContent = `${model.name}${sizeMb ? ` · ${sizeMb} MB` : ''}${model.streaming ? ' · streaming-capable' : ''}${model.runtimeAvailable === true ? '' : ' (unavailable)'}`;
      option.disabled = model.runtimeAvailable !== true;
      options.push(option);
    }
    select.replaceChildren(...options);
    select.value = entries.some((model) => model.id === desiredId) ? desiredId : '';

    const model = selectedSpeechModel();
    const status = $('#speech-model-status');
    const downloadButton = $('#speech-model-download');
    const cancelButton = $('#speech-model-cancel');
    const warmButton = $('#speech-model-warm');
    const unloadButton = $('#speech-model-unload');
    const removeButton = $('#speech-model-remove');
    const downloading = Boolean(model && activeSpeechModelDownload === model.id);
    const anyDownloadActive = Boolean(activeSpeechModelDownload);
    // One download at a time: the main process rejects a second, so every
    // Download button is disabled while any model is in flight rather than
    // accepting a click that silently does nothing.
    downloadButton.disabled = !model || model.runtimeAvailable !== true || downloading || anyDownloadActive;
    downloadButton.textContent = model && model.installed ? 'Verify model download' : 'Download model';
    // A download keeps running while another model is selected, so Cancel must
    // stay reachable for the model that is actually downloading.
    cancelButton.disabled = !anyDownloadActive;
    warmButton.disabled = !model || model.runtimeAvailable !== true || model.installed !== true || downloading;
    unloadButton.disabled = !model || model.loaded !== true;
    removeButton.disabled = !model || model.installed !== true || downloading;

    if (!model) {
      const selectable = entries.filter((entry) => entry.runtimeAvailable === true);
      if (!selectable.length) {
        const reason = (settings.localSpeech && settings.localSpeech.gguf && settings.localSpeech.gguf.reason)
          || 'no supported on-device GGUF runtime is included in this build';
        status.textContent = `No on-device GGUF model is available in this build: ${reason}`;
      } else {
        status.textContent = 'Choose a local model to view its download, license, and readiness status.';
      }
      return;
    }
    const details = [
      model.installed ? 'Downloaded; integrity is checked before load' : 'Not downloaded',
      model.license && model.license.name ? `License: ${model.license.name}` : '',
      model.loaded ? (model.warmed ? 'Loaded and warmed' : 'Loaded') : '',
      model.loaded && model.backend ? `Backend: ${model.backend}` : '',
      model.loaded && model.backendFallback ? 'CPU fallback active' : '',
      model.streaming ? 'Streaming-capable model' : 'Utterance transcription',
    ].filter(Boolean);
    if (model.runtimeAvailable !== true) details.push('Runtime unavailable on this build');
    status.textContent = `${details.join(' · ')}.${model.runtimeAvailable !== true ? ' The local GGUF worker is unavailable in this build.' : ''}`;
    if (anyDownloadActive && !downloading) {
      const active = (settings.speechModels || []).find((entry) => entry.id === activeSpeechModelDownload);
      status.textContent += ` Another download is in progress${active && active.name ? ` (${active.name})` : ''}; Download stays disabled until it finishes or is cancelled.`;
    }
  }

  let activeDiarizerDownload = false;
  let diarizerProgressAt = 0;
  let diarizerProgressValue = -1;
  let speechIssue = null;
  let speechIssueDismissedCode = '';

  const DIARIZATION_PRESETS = ['low_latency', 'high_latency', 'very_high_latency'];

  function diarizerModel() {
    return (settings && settings.speechDiarizer) || {};
  }

  function diarizerSizeLabel(info = diarizerModel()) {
    const bytes = Number(info && info.artifact && info.artifact.bytes);
    return Number.isFinite(bytes) && bytes > 0 ? `${Math.round(bytes / 1048576)} MB` : '';
  }

  function renderDiarizerControls() {
    const status = $('#speech-diarizer-status');
    const download = $('#speech-diarizer-download');
    const cancel = $('#speech-diarizer-cancel');
    const remove = $('#speech-diarizer-remove');
    const toggle = $('#stt-diarization-enabled');
    const progress = $('#speech-diarizer-progress');
    if (!status || !download || !cancel || !remove || !toggle) return;
    const info = diarizerModel();
    const installed = info.installed === true;
    const runtimeAvailable = info.runtimeAvailable !== false;
    const size = diarizerSizeLabel(info);
    // The switch cannot be turned on before the weights exist: an enabled
    // feature with an absent model produces a run that can only fail.
    toggle.disabled = runtimeAvailable === false || (!installed && toggle.checked !== true);
    download.disabled = activeDiarizerDownload || runtimeAvailable === false || installed;
    download.textContent = installed ? 'Model installed' : 'Download model';
    cancel.disabled = !activeDiarizerDownload;
    remove.disabled = activeDiarizerDownload || !installed;
    if (progress && !activeDiarizerDownload) progress.classList.add('hidden');
    const details = [];
    if (installed) details.push('Downloaded; integrity is checked before analysis');
    else details.push(`Not downloaded${size ? ` (${size})` : ''} — required before speaker activity can run`);
    if (info.license && info.license.name) details.push(`License: ${info.license.name}`);
    if (info.loaded) details.push(`Loaded${info.backend ? ` on ${info.backend}` : ''}${info.backendFallback ? ' (CPU fallback)' : ''}`);
    if (runtimeAvailable === false) details.push('On-device speech runtime unavailable on this build');
    status.textContent = `${details.join(' · ')}.`;
    if (!installed && runtimeAvailable !== false) {
      status.textContent += ' Choose Download model first; the switch stays off until the model is present.';
    }
  }

  async function refreshDiarizerStatus() {
    if (!volyxLens || typeof volyxLens.speechDiarizerGet !== 'function') return;
    try {
      const info = await volyxLens.speechDiarizerGet();
      if (info && typeof info === 'object') {
        settings.speechDiarizer = info;
        renderDiarizerControls();
        if (speechIssue && speechIssue.kind === 'diarizer-missing' && info.installed === true) clearSpeechIssue();
      }
    } catch (error) {
      // Settings already carries the last known state; a failed refresh must
      // not replace it with an invented one.
    }
  }

  function renderSpeechIssue() {
    const banner = $('#speech-failure-banner');
    const title = $('#speech-failure-title');
    const message = $('#speech-failure-message');
    const note = $('#stt-speech-issue');
    const current = Boolean(speechIssue);
    // Dismiss only silences the transcript banner. The Settings pane keeps
    // showing the current issue so a user who dismissed the toast can still
    // find out what is wrong when they open Listening settings.
    const bannerVisible = current && speechIssue.code !== speechIssueDismissedCode;
    if (banner && title && message) {
      banner.classList.toggle('hidden', !bannerVisible);
      if (bannerVisible) {
        title.textContent = speechIssue.title;
        message.textContent = speechIssue.message;
      }
    }
    if (note) {
      note.classList.toggle('hidden', !current);
      if (current) note.textContent = `${speechIssue.title}. ${speechIssue.message}`;
    }
  }

  function setSpeechIssue(issue) {
    if (!issue) { clearSpeechIssue(); return; }
    const previousCode = speechIssue && speechIssue.code;
    speechIssue = issue;
    // A new failure code deserves attention even after the prior one was
    // dismissed; the same code arriving on every retry does not.
    if (previousCode !== issue.code && speechIssueDismissedCode !== issue.code) speechIssueDismissedCode = '';
    renderSpeechIssue();
  }

  function clearSpeechIssue() {
    speechIssue = null;
    renderSpeechIssue();
  }

  // main.js currently sends one status line per retry with the local error code
  // in parentheses. Branch on the code so a permanent failure is not presented
  // as a transient network problem. Codes the backend does not yet emit (for
  // example a missing Silero detector) are handled here when they start to.
  function classifySpeechStatus(message) {
    const text = String(message || '');
    const match = text.match(/\b(speech_[a-z0-9_]+)\b/);
    if (!match) return null;
    const code = match[1];
    const model = settings ? selectedSpeechModel() : null;
    const modelName = (model && model.name) || 'The selected on-device model';
    const workerReason = (settings && settings.localSpeech && settings.localSpeech.gguf && settings.localSpeech.gguf.reason) || '';
    switch (code) {
      case 'speech_model_not_installed':
        return {
          code,
          kind: 'model-missing',
          title: 'On-device model is not downloaded',
          message: `${modelName} is not downloaded, so offline transcription cannot start. Download it in Settings → Listening → On-device model. Retrying cannot succeed until the file is present.`,
        };
      case 'speech_model_integrity_mismatch':
        return {
          code,
          kind: 'integrity',
          title: 'On-device model failed its integrity check',
          message: `${modelName} does not match its pinned SHA-256. Download it again in Settings → Listening → On-device model; the current file is not usable.`,
        };
      case 'speech_worker_exited':
      case 'speech_worker_spawn_failed':
      case 'speech_worker_stopped':
      case 'speech_worker_timeout':
        return {
          code,
          kind: 'worker-crash',
          title: 'Local speech worker stopped',
          message: 'The on-device speech worker exited while transcription was running. Stop Listening and start it again; if it stops again, check the local model in Settings → Listening before retrying.',
        };
      case 'speech_worker_unavailable':
        return {
          code,
          kind: 'worker-unavailable',
          title: 'Local speech worker is unavailable',
          message: `${workerReason || 'This build has no usable on-device speech worker.'} Use a cloud transcription provider, or download a supported local model in Settings → Listening.`,
        };
      case 'speech_detector_missing':
      case 'speech_detector_not_installed':
      case 'speech_vad_missing':
      case 'speech_vad_not_installed':
        return {
          code,
          kind: 'detector-missing',
          title: 'Speech detector is missing',
          message: 'Silero VAD is not installed, so offline transcription has fallen back to simpler silence detection. Restart the on-device model download in Settings → Listening so the detector can be fetched again.',
        };
      case 'speech_vad_integrity_mismatch':
      case 'speech_detector_integrity_mismatch':
        return {
          code,
          kind: 'detector-integrity',
          title: 'Speech detector failed its integrity check',
          message: 'Silero VAD does not match its pinned SHA-256. Offline transcription is using simpler silence detection until the detector is downloaded again in Settings → Listening.',
        };
      case 'speech_diarizer_not_installed':
        return {
          code,
          kind: 'diarizer-missing',
          title: 'Speaker activity model is not downloaded',
          message: 'Download the Sortformer speaker model in Settings → Listening → Speaker activity before enabling speaker analysis.',
        };
      case 'speech_diarizer_integrity_mismatch':
        return {
          code,
          kind: 'diarizer-integrity',
          title: 'Speaker activity model failed its integrity check',
          message: 'The Sortformer model does not match its pinned SHA-256. Remove it in Settings → Listening → Speaker activity and download it again.',
        };
      default:
        return null;
    }
  }

  function fillSettings() {
    const credentialStatus = settings.credentialStatus || { present: {} };
    const keyPlaceholders = { openai: 'sk-...', anthropic: 'sk-ant-...', gemini: 'AIza...', azure: 'Foundry resource key', deepseek: 'sk-...', groq: 'gsk_...', openrouter: 'sk-or-v1-...', nvidia: 'nvapi-...', opencodeGo: 'oc_sk_...', deepgram: 'Deepgram API key', azureRealtime: 'Optional Realtime key', azureSpeech: 'Azure AI Speech resource key' };
    for (const provider of Object.keys(keyPlaceholders)) {
      const input = $(`#key-${provider}`);
      input.value = '';
      input.placeholder = credentialStatus.present[provider]
        ? (credentialStatus.persisted === false ? 'Kept for this session — enter to replace' : 'Saved securely — enter to replace')
        : keyPlaceholders[provider];
      const clear = document.querySelector(`.key-clear[data-key="${provider}"]`);
      if (clear) clear.disabled = !credentialStatus.present[provider];
    }
    $('#endpoint-azure').value = (settings.endpoints && settings.endpoints.azure) || '';
    $('#endpoint-azure-realtime').value = (settings.endpoints && settings.endpoints.azureRealtime) || '';
    const transcription = settings.transcription || {};
    $('#stt-mode').value = transcription.mode || 'realtime';
    $('#stt-realtime-provider').value = transcription.realtimeProvider || 'openai';
    renderTranscriptionProviderConfig();
    $('#stt-azure-deployment').value = transcription.azureRealtimeDeployment || '';
    $('#stt-deepgram-model').value = transcription.deepgramModel || '';
    $('#stt-azure-speech-region').value = transcription.azureSpeechRegion || '';
    $('#stt-azure-speech-phrases').value = transcription.azureSpeechPhrases || '';
    $('#stt-language').value = transcription.language || '';
    $('#stt-custom-vocabulary').value = transcription.customVocabulary || '';
    $('#stt-transcript-rules').value = transcription.transcriptRules || '';
    $('#stt-postprocess-enabled').checked = transcription.postProcessTranscript !== false;
    $('#stt-normalize-spoken-digits').checked = transcription.normalizeSpokenDigits !== false;
    $('#stt-delay').value = transcription.delay || 'low';
    $('#stt-fallback-model').value = transcription.fallbackModel || '';
    $('#stt-gemini-fallback-model').value = transcription.geminiFallbackModel || '';
    $('#stt-speech-backend').value = transcription.speechBackend || 'auto';
    $('#stt-faster-live').checked = transcription.streamPreset === 'fast';
    $('#stt-speaker-mode').value = (settings.audio || {}).speakerMode || 'auto';
    $('#stt-double-talk-mode').value = (settings.audio || {}).doubleTalkMode === 'envelope' ? 'envelope' : 'residual';
    const offlineWhisper = settings.offlineWhisper || { available: true };
    const localSpeech = settings.localSpeech || { available: offlineWhisper.available !== false };
    const offlineToggle = $('#stt-offline-enabled');
    const offlineUnavailable = localSpeech.available === false;
    offlineToggle.checked = transcription.offlineEnabled === true && !offlineUnavailable;
    offlineToggle.disabled = offlineUnavailable;
    const offlineNote = $('#stt-offline-note');
    if (offlineNote) {
      offlineNote.textContent = offlineUnavailable
        ? (localSpeech.gguf && localSpeech.gguf.reason) || 'No local speech runtime is available in this build. Use a cloud transcription provider or install a supported local runtime.'
        : '';
      offlineNote.classList.toggle('hidden', !offlineUnavailable);
    }
    $('#stt-offline-cloud-fallback').checked = transcription.offlineCloudFallback === true;
    $('#stt-whisper-model').value = transcription.whisperModel || 'base.en';
    renderSpeechModelControls(settings.speechModels || [], transcription.localModelId || '');
    const diarization = transcription.diarization || {};
    const diarizationToggle = $('#stt-diarization-enabled');
    if (diarizationToggle) {
      diarizationToggle.checked = diarization.enabled === true;
      $('#stt-diarization-preset').value = DIARIZATION_PRESETS.includes(diarization.preset) ? diarization.preset : 'very_high_latency';
      const bound = Math.round(Number(diarization.maxMinutes));
      $('#stt-diarization-max-minutes').value = String(Number.isFinite(bound) ? Math.max(1, Math.min(10, bound)) : 5);
      renderDiarizerControls();
    }
    // The worker-unavailable state is exposed through localSpeech. Surface it
    // only when offline routing is actually selected; otherwise the cloud path
    // is unaffected and the notice would be noise.
    if (transcription.offlineEnabled === true && offlineUnavailable) {
      setSpeechIssue({
        code: 'speech_worker_unavailable',
        kind: 'worker-unavailable',
        title: 'Local speech worker is unavailable',
        message: `${localSpeech.gguf.reason || 'No usable on-device GGUF worker was found.'} Offline first cannot run on this build; choose a cloud provider or a supported local runtime.`,
      });
    }
    $('#stt-history-enabled').checked = transcription.historyEnabled === true;
    $('#stt-meeting-memory').checked = transcription.meetingMemory === true;
    if ($('#stt-retention-days')) $('#stt-retention-days').value = String(transcription.historyRetentionDays || 0);
    $('#stt-meeting-detection').checked = transcription.meetingDetection === true;
    $('#stt-slide-tracking').checked = transcription.slideTracking === true;
    $('#stt-slide-tracking').setAttribute('aria-checked', transcription.slideTracking === true ? 'true' : 'false');
    slideSettingDirty = false;
    const audio = settings.audio || {};
    $('#audio-input-device').value = audio.inputDeviceId || '';
    $('#audio-mic-enabled').checked = audio.micEnabled !== false;
    $('#audio-system-enabled').checked = audio.systemEnabled !== false;
    $('#audio-browser-processing').checked = audio.browserMicProcessing !== false;
    // Absent means on: the default belongs to the settings store, not the DOM.
    $('#update-notify').checked = !(settings.notifications && settings.notifications.updates === false);
    $('#question-detection-enabled').checked = settings.questionDetection !== false;
    $('#auto-answer-enabled').checked = settings.autoAnswer === true;
    $('#auto-answer-enabled').disabled = settings.questionDetection === false;
    const confidencePercent = Number(settings.autoAnswerConfidence);
    $('#auto-answer-confidence').value = String(Number.isFinite(confidencePercent) ? Math.round(confidencePercent * 100) : 50);
    $('#auto-answer-cooldown').value = String(Number(settings.autoAnswerCooldownSec) || 60);
    $('#auto-answer-confidence').disabled = settings.autoAnswer !== true;
    $('#auto-answer-cooldown').disabled = settings.autoAnswer !== true;
    updateAudioSessionCount();
    $('#audio-sensitivity').value = audio.sensitivity || 'balanced';
    $('#audio-silence').value = String(audio.silenceMs || 700);
    $('#audio-cost-warning').value = String(audio.costWarningMinutes || 30);
    $('#audio-session-limit').value = String(audio.maxSessionMinutes || 60);
    renderProviderConfig();
    const storageState = settings.credentialStatus || {};
    $('#s-storage-warning').classList.toggle('hidden', !(storageState.secure === false && storageState.backend === 'plaintext-fallback'));
    $('#s-locked-warning').classList.toggle('hidden', storageState.backend !== 'locked-safeStorage');
    const theme = normaliseAccentTheme(settings.appearance && settings.appearance.theme);
    document.querySelectorAll('input[name="accent-theme"]').forEach((radio) => { radio.checked = radio.value === theme; });
    applyAccentTheme(theme);
    renderAiRules();
    $('#s-status').textContent = statusText();
  }
  function statusText() {
    const present = (settings.credentialStatus && settings.credentialStatus.present) || {};
    const transcription = settings.transcription || {};
    let stt = 'none';
    if (transcription.mode === 'batch') stt = present.openai ? 'OpenAI batch' : (present.gemini ? 'Gemini batch' : 'none');
    else if (transcription.realtimeProvider === 'azure') stt = (present.azureRealtime || present.azure) ? 'Azure Realtime' : 'Azure Realtime (key missing)';
    else if (transcription.realtimeProvider === 'deepgram') stt = present.deepgram ? 'Deepgram Realtime' : 'Deepgram Realtime (key missing)';
    else if (transcription.realtimeProvider === 'azureSpeech') stt = present.azureSpeech ? 'Azure AI Speech Realtime' : 'Azure AI Speech Realtime (key missing)';
    else stt = present.openai ? 'OpenAI Realtime' : 'OpenAI Realtime (key missing)';
    const backend = settings.credentialStatus && settings.credentialStatus.backend;
    const storage = settings.credentialStatus && settings.credentialStatus.secure
      ? 'secure storage'
      : (backend === 'locked-safeStorage' ? 'secure storage locked' : 'keys not saved (session only)');
    const defaultLabel = PROVIDER_LABELS[settings.provider] || settings.provider;
    const fallbackLabel = settings.fallbackProvider ? (PROVIDER_LABELS[settings.fallbackProvider] || settings.fallbackProvider) : 'none';
    return `${defaultLabel} default · ${fallbackLabel} fallback · ${stt} · ${storage}`;
  }
  function stashCurrentModels() {
    if (!settings.models[providerView]) settings.models[providerView] = {};
    settings.models[providerView].fast = $('#model-fast').value.trim();
    settings.models[providerView].smart = $('#model-smart').value.trim();
  }
  function stashCurrentEndpoints() {
    if (!settings.endpointByTier) settings.endpointByTier = {};
    // Always write both tier values, empty string when cleared. The store
    // persists empty strings and resolveProvider treats them as unset, so a
    // cleared override survives reload. (Deleting the provider entry cannot:
    // settings patches deep-merge, so a missing key keeps the old value.)
    settings.endpointByTier[providerView] = {
      fast: $('#endpoint-fast').value.trim(),
      smart: $('#endpoint-smart').value.trim(),
    };
  }
  document.querySelectorAll('#provider-seg button').forEach((button) => button.addEventListener('click', () => {
    stashCurrentModels();
    stashCurrentEndpoints();
    providerView = button.dataset.provider;
    clearProviderTestResult();
    renderProviderConfig();
  }));
  $('#provider-seg').addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...document.querySelectorAll('#provider-seg [role="tab"]')];
    const current = Math.max(0, tabs.indexOf(document.activeElement));
    let next = current;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + tabs.length) % tabs.length;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % tabs.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = tabs.length - 1;
    event.preventDefault();
    tabs[next].click();
    tabs[next].focus();
  });
  $('#provider-default-btn').addEventListener('click', () => {
    stashCurrentModels();
    stashCurrentEndpoints();
    settings.provider = providerView;
    if (settings.fallbackProvider === providerView) settings.fallbackProvider = '';
    renderProviderConfig();
    $('#s-status').textContent = statusText();
  });
  $('#provider-fallback').addEventListener('change', (event) => {
    settings.fallbackProvider = event.target.value === settings.provider ? '' : event.target.value;
    renderProviderConfig();
    $('#s-status').textContent = statusText();
  });
  $('#ai-rules-text').addEventListener('input', () => {
    const count = $('#ai-rules-count');
    if (count) count.textContent = `${$('#ai-rules-text').value.length} / ${AI_RULES_MAX}`;
    aiRulesWarning($('#ai-rules-text').value);
  });
  $('#ai-rules-text').addEventListener('change', () => { void saveAiRules().catch((error) => showStatus(error && error.message ? error.message : 'AI rules could not be saved.')); });
  $('#ai-rules-enabled').addEventListener('change', () => { void saveAiRules().catch((error) => showStatus(error && error.message ? error.message : 'AI rules could not be saved.')); });
  $('#stt-realtime-provider').addEventListener('change', renderTranscriptionProviderConfig);
  $('#stt-slide-tracking').addEventListener('change', (event) => {
    slideSettingDirty = true;
    event.currentTarget.setAttribute('aria-checked', event.currentTarget.checked ? 'true' : 'false');
  });
  document.querySelectorAll('.key-clear').forEach((button) => {
    if (!button.hasAttribute('aria-label')) {
      const label = button.dataset.key
        ? `${PROVIDER_LABELS[button.dataset.key] || button.dataset.key} API key`
        : `${providerView} ${button.dataset.keyTier || ''} API key`;
      button.setAttribute('aria-label', `Clear ${label}`);
    }
    button.addEventListener('click', async () => {
    const tier = button.dataset.keyTier;
    const provider = tier ? `${providerView}.${tier}` : button.dataset.key;
    try {
      await saveSettings();
      settings = await volyxLens.clearCredential(provider);
      fillSettings();
      showStatus(`${provider} API key removed.`);
    } catch (error) {
      showStatus(error && error.message ? error.message : 'The API key could not be removed.');
    }
    });
  });
  document.querySelectorAll('.context-import').forEach((button) => button.addEventListener('click', async () => {
    const kind = button.dataset.kind;
    button.disabled = true;
    const original = button.textContent;
    button.textContent = 'Importing…';
    try {
      const result = await volyxLens.personalContextImport(kind);
      personalContext = result;
      renderPersonalContext();
      if (!result.canceled) showStatus(`${kind === 'resume' ? 'Resume' : 'Job description'} imported locally.`);
    } catch (error) {
      showStatus(error && error.message ? error.message : 'The document could not be imported.');
      await refreshPersonalContextSummary();
    } finally {
      button.textContent = original;
      if (!(personalContext && personalContext.locked)) button.disabled = false;
    }
  }));
  $('#workspace-index-add').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    const original = button.textContent;
    button.textContent = 'Choosing folder…';
    $('#workspace-index-status').textContent = 'Choose a folder to index its supported text files locally.';
    try {
      const result = await volyxLens.workspaceIndexAdd();
      if (result.canceled) {
        $('#workspace-index-status').textContent = 'No folder selected.';
        return;
      }
      workspaceIndexState = result.workspaces;
      renderWorkspaceIndex();
      const refresh = result.refresh;
      const detail = `${refresh.indexed} added, ${refresh.updated} updated, ${refresh.removed} removed, ${refresh.unchanged} unchanged, ${refresh.skipped} skipped, ${refresh.unreadableFiles} unreadable files, ${refresh.unreadableDirectories} unreadable folders`;
      $('#workspace-index-status').textContent = refresh.incomplete
        ? `Indexing incomplete (${detail}). Some files could not be indexed or limits were reached.`
        : `Folder indexed (${detail}). Enable “Use in answers” to attach matching snippets to explicit requests.`;
    } catch (error) {
      await showWorkspaceIndexError(error);
    } finally {
      button.textContent = original;
      button.disabled = false;
    }
  });
  document.querySelectorAll('.context-remove').forEach((button) => button.addEventListener('click', async () => {
    const kind = button.dataset.kind;
    const label = kind === 'resume' ? 'resume/CV' : 'job description';
    if (!window.confirm(`Remove Volyx Lens's extracted ${label} text? The original file will not be changed.`)) return;
    try {
      personalContext = await volyxLens.personalContextRemove(kind);
      renderPersonalContext();
      showStatus(`${label} removed from Volyx Lens.`);
    } catch (error) {
      showStatus(error && error.message ? error.message : 'The document could not be removed.');
      await refreshPersonalContextSummary();
    }
  }));
  for (const kind of ['resume', 'jobDescription']) {
    $(`#context-${kind}-enabled`).addEventListener('change', async (event) => {
      event.target.disabled = true;
      try {
        personalContext = await volyxLens.personalContextSetEnabled(kind, event.target.checked);
        renderPersonalContext();
      } catch (error) {
        showStatus(error && error.message ? error.message : 'Personal context could not be updated.');
        await refreshPersonalContextSummary();
      }
    });
  }

  async function saveSettings() {
    const apiKeyUpdates = {};
    for (const provider of ['openai', 'anthropic', 'gemini', 'azure', 'deepseek', 'groq', 'openrouter', 'nvidia', 'opencodeGo', 'deepgram', 'azureRealtime', 'azureSpeech']) {
      const value = $(`#key-${provider}`).value.trim();
      if (value) apiKeyUpdates[provider] = value;
    }
    for (const tier of ['fast', 'smart']) {
      const value = $(`#key-${tier}`).value.trim();
      if (value) apiKeyUpdates[`${providerView}.${tier}`] = value;
    }
    if (!settings.endpoints) settings.endpoints = {};
    settings.endpoints.azure = $('#endpoint-azure').value.trim();
    settings.endpoints.azureRealtime = $('#endpoint-azure-realtime').value.trim();
    settings.questionDetection = $('#question-detection-enabled').checked;
    settings.autoAnswer = $('#auto-answer-enabled').checked;
    const savedPercent = Number($('#auto-answer-confidence').value);
    settings.autoAnswerConfidence = Number.isFinite(savedPercent)
      ? Math.max(0, Math.min(1, savedPercent / 100))
      : 0.5;
    settings.autoAnswerCooldownSec = Math.max(10, Math.min(600, Number($('#auto-answer-cooldown').value) || 60));
    settings.notifications = { ...(settings.notifications || {}), updates: $('#update-notify').checked };
    $('#auto-answer-enabled').disabled = settings.questionDetection === false;
    $('#auto-answer-confidence').disabled = settings.autoAnswer !== true;
    $('#auto-answer-cooldown').disabled = settings.autoAnswer !== true;
    if (!settings.questionDetection) clearQuestionSuggestion();
    const languageValue = $('#stt-language').value.trim();
    const languageSetting = ['auto', 'automatic'].includes(languageValue.toLowerCase()) ? 'auto' : languageValue;
    settings.transcription = {
      ...(settings.transcription || {}),
      mode: $('#stt-mode').value,
      realtimeProvider: $('#stt-realtime-provider').value,
      realtimeModel: (settings.transcription || {}).realtimeModel || '',
      deepgramModel: $('#stt-deepgram-model').value.trim() || (settings.transcription || {}).deepgramModel || '',
      azureRealtimeDeployment: $('#stt-azure-deployment').value.trim(),
      azureSpeechRegion: $('#stt-azure-speech-region').value.trim().toLowerCase(),
      azureSpeechPhrases: $('#stt-azure-speech-phrases').value.trim(),
      fallbackModel: $('#stt-fallback-model').value.trim() || (settings.transcription || {}).fallbackModel || '',
      geminiFallbackModel: $('#stt-gemini-fallback-model').value.trim() || (settings.transcription || {}).geminiFallbackModel || '',
      offlineEnabled: $('#stt-offline-enabled').checked,
      offlineCloudFallback: $('#stt-offline-cloud-fallback').checked,
      speechBackend: $('#stt-speech-backend').value,
      streamPreset: $('#stt-faster-live').checked ? 'fast' : 'default',
      whisperModel: $('#stt-whisper-model').value,
      localModelId: $('#stt-local-model').value,
      language: languageSetting,
      customVocabulary: $('#stt-custom-vocabulary').value.trim(),
      transcriptRules: $('#stt-transcript-rules').value.trim(),
      postProcessTranscript: $('#stt-postprocess-enabled').checked,
      normalizeSpokenDigits: $('#stt-normalize-spoken-digits').checked,
      delay: $('#stt-delay').value,
      diarization: {
        enabled: $('#stt-diarization-enabled').checked,
        preset: DIARIZATION_PRESETS.includes($('#stt-diarization-preset').value) ? $('#stt-diarization-preset').value : 'very_high_latency',
        maxMinutes: Math.max(1, Math.min(10, Math.round(Number($('#stt-diarization-max-minutes').value)) || 5)),
      },
      historyEnabled: $('#stt-history-enabled').checked,
      meetingMemory: $('#stt-meeting-memory').checked,
      historyRetentionDays: Number($('#stt-retention-days').value) || 0,
      meetingDetection: $('#stt-meeting-detection').checked,
      slideTracking: $('#stt-slide-tracking').checked,
    };
    settings.audio = {
      ...(settings.audio || {}),
      inputDeviceId: $('#audio-input-device').value,
      micEnabled: $('#audio-mic-enabled').checked,
      systemEnabled: $('#audio-system-enabled').checked,
      browserMicProcessing: $('#audio-browser-processing').checked,
      sensitivity: $('#audio-sensitivity').value,
      silenceMs: Math.max(300, Math.min(2000, Number($('#audio-silence').value) || 700)),
      preRollMs: 250,
      costWarningMinutes: Math.max(5, Math.min(240, Number($('#audio-cost-warning').value) || 30)),
      maxSessionMinutes: Math.max(10, Math.min(480, Number($('#audio-session-limit').value) || 60)),
      speakerMode: $('#stt-speaker-mode').value,
      doubleTalkMode: $('#stt-double-talk-mode').value,
    };
    stashCurrentModels();
    stashCurrentEndpoints();
    settings.aiRules = readAiRulesForm();
    settings = await volyxLens.settingsSet({ ...settings, apiKeyUpdates });
    persistedTheme = normaliseAccentTheme(settings.appearance && settings.appearance.theme);
    applyAccentTheme(settings.appearance && settings.appearance.theme, { persistHint: true });
    fillSettings();
    updateSmartToggleModelIds();
  }

  $('#stt-local-model').addEventListener('change', () => {
    settings.transcription.localModelId = $('#stt-local-model').value;
    renderSpeechModelControls(settings.speechModels || [], settings.transcription.localModelId);
  });
  let speechModelProgressAt = 0;
  let speechModelProgressValue = -1;
  function setSpeechModelProgress(percent) {
    const bar = $('#speech-model-progress');
    const fill = $('#speech-model-progress-fill');
    if (bar) {
      bar.classList.remove('hidden');
      bar.setAttribute('aria-valuenow', String(percent));
    }
    if (fill) fill.style.width = `${percent}%`;
  }
  volyxLens.on('speech:model-progress', (event) => {
    // Resolve the model from the download that is actually running, not from
    // whatever the picker currently shows: switching the picker must not
    // relabel another model's bytes.
    if (!event || !activeSpeechModelDownload || event.id !== activeSpeechModelDownload) return;
    const model = (settings.speechModels || []).find((entry) => entry.id === activeSpeechModelDownload) || selectedSpeechModel();
    const progress = Math.max(0, Math.min(1, Number(event.progress) || 0));
    const percent = Math.round(progress * 100);
    const now = Date.now();
    // A multi-GB download emits one event per network chunk. Drive the bar at
    // most once a second and keep the polite live region to start/finish plus a
    // throttled percentage, instead of announcing thousands of updates.
    if (percent === speechModelProgressValue) return;
    if (percent < 100 && now - speechModelProgressAt < 1000) return;
    speechModelProgressValue = percent;
    speechModelProgressAt = now;
    setSpeechModelProgress(percent);
    $('#speech-model-status').textContent = `Downloading ${model ? model.name : 'local model'} · ${percent}%.`;
  });
  $('#speech-model-download').addEventListener('click', async () => {
    const model = selectedSpeechModel();
    if (!model) return;
    if (activeSpeechModelDownload) {
      $('#speech-model-status').textContent = 'Another download is in progress. Wait for it to finish or cancel it before starting a second one.';
      return;
    }
    // prepareModel verifies an already-installed artifact and returns without
    // downloading. Remember which action this was so the outcome line cannot
    // claim a download that never happened.
    const wasInstalled = model.installed === true;
    settings.transcription.localModelId = model.id;
    activeSpeechModelDownload = model.id;
    speechModelProgressValue = -1;
    speechModelProgressAt = 0;
    // Verification of an installed file has no meaningful byte progress.
    if (!wasInstalled) setSpeechModelProgress(0);
    renderSpeechModelControls(settings.speechModels || [], model.id);
    $('#speech-model-status').textContent = wasInstalled
      ? `Checking ${model.name} on this device…`
      : `Preparing download for ${model.name}…`;
    let outcomeMessage = '';
    try {
      await saveSettings();
      const result = await volyxLens.speechModelDownload(model.id);
      if (Array.isArray(result.models)) settings.speechModels = result.models;
      if (speechIssue && (speechIssue.kind === 'model-missing' || speechIssue.kind === 'integrity')) clearSpeechIssue();
      outcomeMessage = wasInstalled
        ? `${model.name} passed its SHA-256 check and is ready.`
        : `${model.name} downloaded and SHA-256 verified.`;
    } catch (error) {
      outcomeMessage = error && error.message ? error.message : 'The model download failed.';
    } finally {
      activeSpeechModelDownload = '';
      const bar = $('#speech-model-progress');
      if (bar) bar.classList.add('hidden');
      renderSpeechModelControls();
      if (outcomeMessage) $('#speech-model-status').textContent = outcomeMessage;
    }
  });
  $('#speech-model-cancel').addEventListener('click', async () => {
    if (!activeSpeechModelDownload) return;
    try {
      await volyxLens.speechModelCancelDownload(activeSpeechModelDownload);
      $('#speech-model-status').textContent = 'Cancelling model download…';
    } catch (error) {
      $('#speech-model-status').textContent = error && error.message ? error.message : 'The model download could not be cancelled.';
    }
  });
  $('#speech-model-warm').addEventListener('click', async () => {
    const model = selectedSpeechModel();
    if (!model) return;
    const button = $('#speech-model-warm');
    button.disabled = true;
    try {
      // The backend dropdown is read from the store by the main process, so the
      // choice has to be persisted before warming, not after.
      await saveSettings();
      $('#speech-model-status').textContent = `Loading and warming ${model.name}…`;
      const result = await volyxLens.speechModelWarm(model.id);
      if (Array.isArray(result.models)) settings.speechModels = result.models;
      renderSpeechModelControls(settings.speechModels, model.id);
      // renderSpeechModelControls had just shown "CPU fallback active"; the
      // success line must not erase that. Report the backend that actually
      // warmed, and call out the fallback explicitly.
      const warmed = (settings.speechModels || []).find((entry) => entry.id === model.id);
      const backend = warmed && warmed.backend ? String(warmed.backend) : '';
      const fallback = Boolean(warmed && warmed.backendFallback === true);
      const backendText = fallback
        ? ' on CPU fallback — the GPU was unavailable or not selected, so inference will be slower'
        : backend ? ` on ${backend}` : '';
      $('#speech-model-status').textContent = `${model.name} is loaded and warmed for local inference${backendText}.`;
    } catch (error) {
      // Refresh first: rendering model details here used to overwrite the error.
      renderSpeechModelControls(settings.speechModels, model.id);
      $('#speech-model-status').textContent = error && error.message ? error.message : 'The model could not be warmed up.';
    }
  });
  $('#speech-model-unload').addEventListener('click', async () => {
    const model = selectedSpeechModel();
    if (!model) return;
    try {
      const result = await volyxLens.speechModelUnload(model.id);
      if (Array.isArray(result.models)) settings.speechModels = result.models;
      renderSpeechModelControls();
      $('#speech-model-status').textContent = result.loaded === false
        ? 'No model is currently loaded.'
        : `${model.name} unloaded from memory.`;
    } catch (error) {
      $('#speech-model-status').textContent = error && error.message ? error.message : 'The model could not be unloaded.';
    }
  });
  $('#speech-model-remove').addEventListener('click', async () => {
    const model = selectedSpeechModel();
    if (!model) return;
    try {
      const result = await volyxLens.speechModelRemove(model.id);
      if (Array.isArray(result.models)) settings.speechModels = result.models;
      renderSpeechModelControls();
      $('#speech-model-status').textContent = result.removed ? `${model.name} removed from this device.` : 'The model was not removed.';
    } catch (error) {
      $('#speech-model-status').textContent = error && error.message ? error.message : 'The model could not be removed.';
    }
  });

  // ---- speaker activity (experimental) -----------------------------------
  volyxLens.on('speech:diarizer-progress', (event) => {
    if (!activeDiarizerDownload) return;
    const progress = Math.max(0, Math.min(1, Number(event && event.progress) || 0));
    const percent = Math.round(progress * 100);
    const now = Date.now();
    // A several-hundred-MB download emits a notification per chunk. Update the
    // progressbar often enough to look live, but keep the polite live region
    // to roughly one announcement per second.
    if (percent === diarizerProgressValue) return;
    if (percent < 100 && now - diarizerProgressAt < 1000) return;
    diarizerProgressValue = percent;
    diarizerProgressAt = now;
    const bar = $('#speech-diarizer-progress');
    const fill = $('#speech-diarizer-progress-fill');
    if (bar) {
      bar.classList.remove('hidden');
      bar.setAttribute('aria-valuenow', String(percent));
    }
    if (fill) fill.style.width = `${percent}%`;
    $('#speech-diarizer-status').textContent = `Downloading ${(diarizerModel().name) || 'speaker model'} · ${percent}%.`;
  });

  $('#speech-diarizer-download').addEventListener('click', async () => {
    const info = diarizerModel();
    if (activeDiarizerDownload || info.installed === true) return;
    const wasInstalled = info.installed === true;
    activeDiarizerDownload = true;
    diarizerProgressValue = -1;
    diarizerProgressAt = 0;
    const bar = $('#speech-diarizer-progress');
    if (bar) {
      bar.classList.remove('hidden');
      bar.setAttribute('aria-valuenow', '0');
    }
    const fill = $('#speech-diarizer-progress-fill');
    if (fill) fill.style.width = '0%';
    renderDiarizerControls();
    $('#speech-diarizer-status').textContent = 'Starting speaker model download…';
    let outcomeMessage = '';
    try {
      // Persist any enabled/bound edits before the main process starts work.
      await saveSettings();
      $('#speech-diarizer-status').textContent = 'Starting speaker model download…';
      const result = await volyxLens.speechDiarizerDownload();
      if (result && result.diarizer) settings.speechDiarizer = result.diarizer;
      const name = diarizerModel().name || 'Speaker model';
      outcomeMessage = wasInstalled
        ? `${name} is already installed and passed its SHA-256 check.`
        : `${name} downloaded and SHA-256 verified. You can enable speaker activity now.`;
      if (speechIssue && (speechIssue.kind === 'diarizer-missing' || speechIssue.kind === 'diarizer-integrity')) clearSpeechIssue();
    } catch (error) {
      outcomeMessage = error && error.message ? error.message : 'The speaker model download failed.';
    } finally {
      activeDiarizerDownload = false;
      if (bar) bar.classList.add('hidden');
      renderDiarizerControls();
      if (outcomeMessage) $('#speech-diarizer-status').textContent = outcomeMessage;
    }
  });

  $('#speech-diarizer-cancel').addEventListener('click', async () => {
    if (!activeDiarizerDownload) return;
    try {
      await volyxLens.speechDiarizerCancelDownload();
      $('#speech-diarizer-status').textContent = 'Cancelling speaker model download…';
    } catch (error) {
      $('#speech-diarizer-status').textContent = error && error.message ? error.message : 'The speaker model download could not be cancelled.';
    }
  });

  $('#speech-diarizer-remove').addEventListener('click', async () => {
    const info = diarizerModel();
    if (activeDiarizerDownload || info.installed !== true) return;
    if (!window.confirm('Remove the Sortformer speaker model from this device? Speaker activity will stay off until you download it again.')) return;
    try {
      const result = await volyxLens.speechDiarizerRemove();
      if (result && result.diarizer) settings.speechDiarizer = result.diarizer;
      const toggle = $('#stt-diarization-enabled');
      if (toggle) toggle.checked = false;
      renderDiarizerControls();
      $('#speech-diarizer-status').textContent = result && result.removed
        ? 'Speaker model removed from this device. Speaker activity is now off.'
        : 'The speaker model was not removed.';
      // Persist the forced-off switch: leaving it enabled would schedule runs
      // that can only fail with diarizer_not_installed.
      await saveSettings();
      $('#speech-diarizer-status').textContent = result && result.removed
        ? 'Speaker model removed from this device. Speaker activity is now off.'
        : 'The speaker model was not removed.';
    } catch (error) {
      $('#speech-diarizer-status').textContent = error && error.message ? error.message : 'The speaker model could not be removed.';
    }
  });

  $('#stt-diarization-enabled').addEventListener('change', () => {
    if ($('#stt-diarization-enabled').checked && diarizerModel().installed !== true) {
      $('#stt-diarization-enabled').checked = false;
      showStatus('Download the speaker model before turning on speaker activity.');
      renderDiarizerControls();
    }
  });

  $('#speech-failure-settings').addEventListener('click', async () => {
    try {
      await openSettings();
      selectSettingsSection('listening', { focus: true });
    } catch (error) {
      showStatus('Open Settings to fix speech input.');
    }
  });
  $('#speech-failure-dismiss').addEventListener('click', () => {
    if (speechIssue) speechIssueDismissedCode = speechIssue.code;
    renderSpeechIssue();
  });

  $('#provider-test-btn').addEventListener('click', async () => {
    const button = $('#provider-test-btn');
    const resultEl = $('#provider-test-result');
    const testedProvider = providerView;
    const testedTier = $('#provider-test-tier').value === 'smart' ? 'smart' : 'fast';
    const controls = [...document.querySelectorAll('#provider-seg button, #provider-default-btn, #provider-fallback, #model-fast, #model-smart, #endpoint-azure, #provider-test-tier, #s-close')];
    const disabledBefore = new Map(controls.map((control) => [control, control.disabled]));
    providerTestActive = true;
    controls.forEach((control) => { control.disabled = true; });
    button.disabled = true;
    button.textContent = 'Testing…';
    resultEl.className = 'provider-test-result';
    resultEl.textContent = 'Saving settings, then sending one short text-only request…';
    try {
      await saveSettings();
      const result = await volyxLens.testResponseProvider(testedProvider, testedTier);
      if (providerView !== testedProvider) return;
      resultEl.className = `provider-test-result ${result.ok ? 'ok' : 'error'}`;
      const tierLabel = result.tier === 'smart' ? 'Smart' : 'Fast';
      const route = providerRouteLabel(result.route);
      const details = [result.label, `${tierLabel}: ${result.model || 'not configured'}`, route, result.supportsVision ? 'vision capable' : 'text only', result.latencyMs ? `${result.latencyMs} ms` : ''].filter(Boolean).join(' · ');
      resultEl.textContent = `${result.ok ? 'Passed' : 'Failed'} · ${details}. ${result.message}`;
    } catch (error) {
      resultEl.className = 'provider-test-result error';
      resultEl.textContent = `Failed · diagnostic unavailable. ${error && error.message ? error.message : 'The provider test could not run.'}`;
    } finally {
      providerTestActive = false;
      disabledBefore.forEach((disabled, control) => { control.disabled = disabled; });
      button.disabled = false;
      button.textContent = 'Test connection';
      renderProviderConfig();
    }
  });

  $('#test-realtime-btn').addEventListener('click', async () => {
    const button = $('#test-realtime-btn');
    const resultEl = $('#realtime-test-result');
    button.disabled = true;
    button.textContent = 'Testing…';
    resultEl.className = 's-diag-result running';
    resultEl.textContent = 'Opening one short no-audio Realtime session…';
    try {
      await saveSettings();
      const result = await volyxLens.testRealtime();
      resultEl.className = `s-diag-result ${result.ok ? 'success' : 'error'}`;
      if (result.ok) {
        resultEl.textContent = `Passed in ${result.elapsedMs} ms. Endpoint, authentication, deployment, and session settings were accepted.`;
      } else {
        const status = result.status ? ` · HTTP ${result.status}` : '';
        resultEl.textContent = `${result.stage}${status} · ${result.code}: ${result.message}`;
      }
    } catch (error) {
      resultEl.className = 's-diag-result error';
      resultEl.textContent = `diagnostic · ipc_error: ${error && error.message ? error.message : 'The diagnostic could not run.'}`;
    } finally {
      button.disabled = false;
      button.textContent = 'Test Connection';
    }
  });

  $('#test-live-transcription-btn').addEventListener('click', async () => {
    const button = $('#test-live-transcription-btn');
    const connectionButton = $('#test-realtime-btn');
    const listenButton = $('#stop-btn');
    const resultEl = $('#realtime-test-result');
    let capture = null;
    let stream = null;
    let diagnosticStarted = false;
    button.disabled = true;
    connectionButton.disabled = true;
    listenButton.disabled = true;
    button.textContent = 'Connecting…';
    resultEl.className = 's-diag-result running';
    resultEl.textContent = 'Checking microphone permission…';
    try {
      await saveSettings();
      const permission = await volyxLens.requestPermission('microphone');
      if (!permission || permission.granted !== true) {
        resultEl.className = 's-diag-result error';
        resultEl.textContent = permission && volyxLens.platform === 'darwin' && permission.developmentClient
          ? `microphone · permission_client_mismatch: ${permission.message || 'This npm start session uses a separate macOS permission client. Quit it and open the packaged Volyx Lens app.'}`
          : volyxLens.platform !== 'darwin' && permission && permission.status === 'not-determined'
            ? 'microphone · ask_on_use: Allow microphone access in your browser or operating system prompt when you start Listening, then run Test Live Mic again.'
            : `microphone · permission_denied: ${microphonePermissionDeniedMessage()}`;
        return;
      }
      resultEl.textContent = 'Opening a one-channel Realtime session…';
      const started = await volyxLens.startLiveTranscriptionTest();
      if (!started.ok) {
        resultEl.className = 's-diag-result error';
        resultEl.textContent = `${started.stage} · ${started.code}: ${started.message}`;
        return;
      }
      diagnosticStarted = true;
      const deviceId = settings.audio && settings.audio.inputDeviceId;
      stream = await navigator.mediaDevices.getUserMedia({ audio: {
        echoCancellation: true,
        noiseSuppression: true,
        channelCount: 1,
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      } });
      capture = await createAudioCapture(stream, 'you', (buffer, metadata) => volyxLens.liveTranscriptionPcm(buffer, metadata));
      stream = null;
      for (let remaining = 5; remaining > 0; remaining -= 1) {
        button.textContent = `Speak · ${remaining}s`;
        resultEl.textContent = `Speak normally into the selected microphone for ${remaining} more second${remaining === 1 ? '' : 's'}…`;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      await closeAudioCapture(capture);
      capture = null;
      button.textContent = 'Transcribing…';
      resultEl.textContent = 'Waiting for a final transcript and sanitized telemetry…';
      const result = await volyxLens.finishLiveTranscriptionTest();
      diagnosticStarted = false;
      const sourceKhz = Math.round((result.sourceSampleRate || AUDIO_SAMPLE_RATE) / 100) / 10;
      const targetKhz = Math.round((result.targetSampleRate || AUDIO_SAMPLE_RATE) / 100) / 10;
      const telemetry = `${sourceKhz}→${targetKhz} kHz · ${result.durationMs || 0} ms · ${result.bytesSent || 0} bytes · ${result.commitCount || 0} commits · ${result.endpointHost || result.provider || 'provider'} · ${result.deployment || 'deployment'}`;
      resultEl.className = `s-diag-result ${result.ok ? 'success' : 'error'}`;
      resultEl.textContent = result.ok
        ? `Passed: “${result.transcript}” · ${telemetry}`
        : `${result.stage} · ${result.code}: ${result.message} · ${telemetry}`;
    } catch (error) {
      resultEl.className = 's-diag-result error';
      const permissionDenied = error && (error.name === 'NotAllowedError' || /permission denied/i.test(error.message || ''));
      resultEl.textContent = permissionDenied
        ? `microphone · permission_denied: ${microphonePermissionDeniedMessage()}`
        : 'live diagnostic · ipc_error: The live microphone test could not run.';
    } finally {
      if (capture) await closeAudioCapture(capture);
      if (stream) stream.getTracks().forEach((track) => track.stop());
      if (diagnosticStarted) {
        try { await volyxLens.finishLiveTranscriptionTest(); } catch {}
      }
      button.disabled = false;
      connectionButton.disabled = false;
      listenButton.disabled = false;
      button.textContent = 'Test Live Mic';
    }
  });

  // Prevent dropped files or links from navigating the privileged renderer.
  for (const eventName of ['dragover', 'drop']) {
    document.addEventListener(eventName, (event) => event.preventDefault());
  }

  // ---- global keys -------------------------------------------------------
  document.addEventListener('keydown', (e) => {
    if (!obScrim.classList.contains('hidden')) {
      handleOnboardKeydown(e);
      return;
    }
    if (!scrim.classList.contains('hidden')) { handleSettingsKeydown(e); return; }
    if ((volyxLens.platform === 'darwin' ? e.metaKey : e.ctrlKey) && e.key === ',') { e.preventDefault(); openSettings(); }
  });

  // ---- click-through: only the UI blocks the mouse; empty gaps pass to your screen ----
  let ignoring = null;
  function setIgnore(v) { if (v !== ignoring) { ignoring = v; volyxLens.setIgnoreMouse(v); } }
  document.addEventListener('mousemove', (e) => {
    const activeSurface = !scrim.classList.contains('hidden')
      ? $('#settings')
      : (!obScrim.classList.contains('hidden') ? $('#onboard') : null);
    if (activeSurface) {
      // A modal owns the whole window while it is open. Letting the gutter
      // pass through would click whatever is underneath (and, before this,
      // whatever app is behind the transparent scrim).
      setIgnore(false);
      return;
    }
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const overUI = !!(el && el.closest && el.closest('#toolbar, #panel-wrap'));
    setIgnore(!overUI);
  });
  setIgnore(true); // start fully click-through; hovering the panel re-enables it

  // ---- onboarding / first-run tutorial -----------------------------------
  const obScrim = $('#onboard-scrim');
  const obPermissionStatus = $('#ob-permission-status');
  const browserManagedPermissions = volyxLens.platform !== 'darwin';
  const permissionStates = {
    microphone: { text: browserManagedPermissions ? 'Ask on use' : 'Not requested', className: '' },
    screen: { text: browserManagedPermissions ? 'Ask on use' : 'Not requested', className: '' }
  };
  let obPreviousFocus = null;
  let obResumeAfterSettings = false;
  function setPermissionState(kind, text, className = '') {
    permissionStates[kind] = { text, className };
    const state = document.querySelector(`[data-permission-kind="${kind}"] .ob-permission-state`);
    if (state) {
      state.textContent = text;
      state.className = `ob-permission-state ${className}`.trim();
    }
  }
  function showDevelopmentPermissionMismatch(kind) {
    const label = kind === 'microphone' ? 'Microphone' : 'Screen Recording';
    setPermissionState(kind, 'Use packaged app', 'denied');
    obPermissionStatus.textContent = `${label} for this npm start session is separate from Volyx Lens.app in macOS System Settings. Quit npm start and open the packaged Volyx Lens app; reload and Restart cannot transfer a grant between those macOS permission clients.`;
    obPermissionStatus.className = 'ob-permission-status denied';
  }
  async function requestPermission(kind) {
    const label = kind === 'microphone' ? 'Microphone' : 'Screen Recording';
    setPermissionState(kind, 'Requesting…', 'pending');
    obPermissionStatus.textContent = 'Requesting ' + label + ' access…';
    obPermissionStatus.className = 'ob-permission-status pending';
    try {
      const result = await volyxLens.requestPermission(kind);
      if (result.granted) {
        setPermissionState(kind, 'Granted', 'granted');
        if (kind === 'screen' && volyxLens.platform === 'darwin') {
          const applied = document.createElement('span');
          applied.textContent = 'Screen Recording is allowed now. macOS applies it after the app restarts.';
          const restart = document.createElement('button');
          restart.type = 'button';
          restart.className = 'ob-restart';
          restart.textContent = 'Restart Volyx Lens';
          restart.addEventListener('click', () => volyxLens.relaunch());
          obPermissionStatus.replaceChildren(applied, restart);
          obPermissionStatus.className = 'ob-permission-status granted has-action';
        } else {
          obPermissionStatus.textContent = label + ' access granted.';
          obPermissionStatus.className = 'ob-permission-status granted';
        }
      } else if (volyxLens.platform === 'darwin' && result.developmentClient) {
        showDevelopmentPermissionMismatch(kind);
      } else if (volyxLens.platform !== 'darwin' && result.status === 'not-determined') {
        setPermissionState(kind, 'Ask on use', '');
        obPermissionStatus.textContent = result.message || (label + ' access will be requested when you start using Volyx Lens.');
        obPermissionStatus.className = 'ob-permission-status';
      } else if (volyxLens.platform !== 'darwin' && ['denied', 'restricted'].includes(result.status)) {
        setPermissionState(kind, 'Access blocked', 'denied');
        obPermissionStatus.textContent = `${label} access was denied. Allow it in your browser or operating system prompt, then try again.`;
        obPermissionStatus.className = 'ob-permission-status denied';
      } else if (volyxLens.platform === 'darwin' && result.requiresSettings) {
        setPermissionState(kind, 'Needs settings', 'denied');
        const message = document.createElement('span');
        message.textContent = label + ' is off in macOS. Open the pane, switch Volyx Lens on, and this screen updates when you come back.';
        const openSettings = document.createElement('button');
        openSettings.type = 'button';
        openSettings.className = 'ob-restart';
        openSettings.textContent = 'Open Settings';
        openSettings.addEventListener('click', async () => {
          openSettings.disabled = true;
          try {
            const opened = await volyxLens.openPermissionSettings(kind);
            if (opened && opened.ok === false) throw new Error('unsupported');
          } catch {
            const hint = document.createElement('span');
            const pane = kind === 'microphone' ? 'Microphone' : 'Screen & System Audio Recording';
            hint.textContent = label + ' pane could not be opened. Go to System Settings → Privacy & Security → ' + pane + ' and switch Volyx Lens on.';
            obPermissionStatus.replaceChildren(hint, openSettings);
            obPermissionStatus.className = 'ob-permission-status denied has-action';
          } finally {
            openSettings.disabled = false;
          }
        });
        obPermissionStatus.replaceChildren(message, openSettings);
        obPermissionStatus.className = 'ob-permission-status denied has-action';
      } else {
        setPermissionState(kind, 'Unavailable', 'denied');
        obPermissionStatus.textContent = result.message || (label + ' access is unavailable.');
        obPermissionStatus.className = 'ob-permission-status denied';
      }
    } catch (error) {
      setPermissionState(kind, 'Request failed', 'denied');
      obPermissionStatus.textContent = 'Could not request ' + label + ' access: ' + ((error && error.message) || 'unknown error');
      obPermissionStatus.className = 'ob-permission-status denied';
    }
  }
  async function refreshPermissionStates({ rerender = true } = {}) {
    const previousStates = { ...permissionStates };
    const results = await Promise.all(['microphone', 'screen'].map(async (kind) => {
      try { return await volyxLens.permissionStatus(kind); }
      catch { return { kind, status: 'unknown', granted: false }; }
    }));
    for (const result of results) {
      if (result.granted) setPermissionState(result.kind, 'Granted', 'granted');
      else if (volyxLens.platform === 'darwin' && result.developmentClient && ['denied', 'restricted'].includes(result.status)) setPermissionState(result.kind, 'Use packaged app', 'denied');
      else if (volyxLens.platform !== 'darwin' && result.status === 'not-determined') setPermissionState(result.kind, 'Ask on use', '');
      else if (volyxLens.platform !== 'darwin' && ['denied', 'restricted'].includes(result.status)) setPermissionState(result.kind, 'Access blocked', 'denied');
      else if (['denied', 'restricted'].includes(result.status)) setPermissionState(result.kind, 'Needs settings', 'denied');
      else if (result.status === 'unsupported') setPermissionState(result.kind, 'Unavailable', 'denied');
      else setPermissionState(result.kind, 'Not requested', '');
    }
    if (rerender && obIndex === 1) {
      renderOnboard();
      const mismatch = results.find((result) => volyxLens.platform === 'darwin'
        && result.developmentClient && ['denied', 'restricted'].includes(result.status));
      if (mismatch) showDevelopmentPermissionMismatch(mismatch.kind);
    }
    const newlyGranted = results.filter((result) => result.granted
      && previousStates[result.kind]
      && previousStates[result.kind].className === 'denied');
    if (newlyGranted.length && obScrim && !obScrim.classList.contains('hidden')) {
      const label = newlyGranted[0].kind === 'microphone' ? 'Microphone' : 'Screen Recording';
      if (volyxLens.platform === 'darwin') {
        const applied = document.createElement('span');
        applied.textContent = label + ' is allowed now. macOS applies it after the app restarts.';
        const restart = document.createElement('button');
        restart.type = 'button';
        restart.className = 'ob-restart';
        restart.textContent = 'Restart Volyx Lens';
        restart.addEventListener('click', () => volyxLens.relaunch());
        obPermissionStatus.replaceChildren(applied, restart);
        obPermissionStatus.className = 'ob-permission-status granted has-action';
      } else {
        obPermissionStatus.textContent = label + ' is allowed now.';
        obPermissionStatus.className = 'ob-permission-status granted';
      }
      obPermissionStatus.classList.remove('hidden');
    }
  }
  // ---- onboarding: local speech on this device ---------------------------
  // The recommendation depends on installed memory, nothing else. The bands are
  // deliberately coarse because the catalog's memory figures are rough
  // estimates; a finer split would claim precision the app does not have.
  const OB_SPEECH_BANDS = Object.freeze([
    { minTotalMemMb: 16384, modelId: 'parakeet-unified-en' },
    { minTotalMemMb: 8192, modelId: 'qwen3-asr-0.6b' },
    { minTotalMemMb: 0, modelId: 'parakeet-unified-en' },
  ]);
  const OB_SPEECH_ESTIMATE_MBPS = 20;
  const OB_SPEECH_MULTILINGUAL_ALTERNATIVE = 'sensevoice-small';
  const OB_SPEECH_LOW_MEMORY_NOTE = 'about 1.2 GB free while it runs';

  let obSpeechData = {
    models: Array.isArray(settings && settings.speechModels) ? settings.speechModels : [],
    runtime: (settings && settings.localSpeech) || null,
    totalMemMb: null,
    platform: '',
    loading: null,
  };
  let obSpeechPhase = 'idle';
  // The card cannot be acted on until memory is known, or a click can download
  // the wrong model just before the recommendation changes.
  let obSpeechMemoryResolved = false;
  let obSpeechMessage = '';
  let obSpeechError = false;
  let obSpeechPercent = 0;
  let obSpeechSpeedMbps = null;
  let obSpeechResumed = null;
  let obSpeechDownloadId = '';
  let obSpeechProgressAt = 0;
  let obSpeechLastPercent = -1;

  function onboardSpeechBand(totalMemMb) {
    const total = Number(totalMemMb);
    const known = Number.isFinite(total) && total > 0;
    return {
      known,
      totalMemMb: known ? total : 0,
      modelId: (OB_SPEECH_BANDS.find((band) => known && total >= band.minTotalMemMb) || OB_SPEECH_BANDS[OB_SPEECH_BANDS.length - 1]).modelId,
    };
  }

  function onboardSpeechModels() {
    return Array.isArray(obSpeechData.models) ? obSpeechData.models : [];
  }

  function currentOnboardSpeechModel() {
    const band = onboardSpeechBand(obSpeechData.totalMemMb);
    const models = onboardSpeechModels();
    return models.find((model) => model.id === band.modelId)
      || models.find((model) => model.runtime === 'transcribe-cpp')
      || null;
  }

  function onboardSpeechSize(model) {
    const bytes = Number(model && model.artifact && model.artifact.bytes);
    if (Number.isFinite(bytes) && bytes > 0) return `${Math.round(bytes / 1048576)} MB`;
    const estimated = Number(model && model.artifact && model.artifact.estimatedSizeMb);
    return Number.isFinite(estimated) && estimated > 0 ? `${Math.round(estimated)} MB` : '';
  }

  // 20 Mbps is 2.5 MB/s; the label says "approximate" because throughput on a
  // real connection is not the nominal link rate.
  function onboardSpeechEstimate(model) {
    const bytes = Number(model && model.artifact && model.artifact.bytes);
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    const seconds = (bytes * 8) / (OB_SPEECH_ESTIMATE_MBPS * 1000 * 1000);
    if (seconds < 60) return `about ${Math.max(1, Math.round(seconds))} sec at 20 Mbps`;
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 60) return `about ${minutes} min at 20 Mbps`;
    return `about ${Math.round((minutes / 60) * 10) / 10} hr at 20 Mbps`;
  }

  function onboardSpeechUnavailableReason(model) {
    if (!model) return 'No on-device GGUF model is included in this build.';
    if (model.runtimeAvailable === true) return '';
    const localSpeech = obSpeechData.runtime || (settings && settings.localSpeech);
    const reported = localSpeech && localSpeech.gguf && localSpeech.gguf.reason;
    const reason = reported ? String(reported).replace(/[.\s]+$/, '') : '';
    return `Local transcription is not available on this platform${reason ? `: ${reason}` : ''}.`;
  }

  function onboardSpeechGuidance(band) {
    if (!band.known) {
      return 'Memory could not be detected. Parakeet Unified English is the smallest streaming option.';
    }
    if (band.totalMemMb >= 16384) {
      return '16 GB or more of memory detected. Parakeet Unified English streams English as you speak.';
    }
    if (band.totalMemMb >= 8192) {
      const smaller = onboardSpeechModels().find((model) => model.id === OB_SPEECH_MULTILINGUAL_ALTERNATIVE);
      const smallerSize = smaller ? onboardSpeechSize(smaller) : '';
      return `8–15 GB of memory detected. Qwen3-ASR 0.6B transcribes 30 languages${smallerSize ? `; SenseVoiceSmall (${smallerSize}) is a smaller alternative` : ''}.`;
    }
    return `Less than 8 GB of memory detected. Parakeet Unified English needs ${OB_SPEECH_LOW_MEMORY_NOTE}.`;
  }

  function setObButtonCopy(button, label, detail) {
    if (!button) return;
    const strong = button.querySelector('.ob-button-copy strong');
    const small = button.querySelector('.ob-button-copy small');
    if (strong) strong.textContent = label;
    if (small) small.textContent = detail;
  }

  function onboardSpeechStatusLine({ model, unavailable, installed, busy }) {
    if (unavailable) return `${unavailable} You can keep your current transcription setup.`;
    if (obSpeechPhase === 'downloading') {
      const parts = [`Downloading ${model ? model.name : 'local model'} · ${Math.round(obSpeechPercent)}%`];
      if (Number.isFinite(obSpeechSpeedMbps) && obSpeechSpeedMbps > 0) parts.push(`${obSpeechSpeedMbps.toFixed(1)} MB/s`);
      if (obSpeechResumed === true) parts.push('resumed');
      else if (obSpeechResumed === false) parts.push('started fresh');
      return parts.join(' · ');
    }
    if (obSpeechPhase === 'checking') return 'Checking the existing download…';
    if (obSpeechMessage) return obSpeechMessage;
    if (installed) return 'Installed on this device. Use local speech for Listening below.';
    return busy ? 'Working…' : 'Not downloaded yet.';
  }

  function updateOnboardSpeech() {
    const card = $('#ob-speech-card');
    if (!card) return;
    const model = currentOnboardSpeechModel();
    const band = onboardSpeechBand(obSpeechData.totalMemMb);
    const unavailable = onboardSpeechUnavailableReason(model);
    const installed = Boolean(model && model.installed === true);
    const downloading = obSpeechPhase === 'downloading';
    const checking = obSpeechPhase === 'checking';
    const busy = downloading || checking;
    card.dataset.model = model ? model.id : '';
    card.dataset.installed = installed ? 'true' : 'false';
    card.dataset.phase = obSpeechPhase;
    $('#ob-speech-model').textContent = model ? model.name : 'No local model';
    const badge = $('#ob-speech-badge');
    badge.textContent = unavailable ? 'Unavailable' : installed ? 'Installed' : downloading ? 'Downloading' : 'Recommended';
    badge.className = `ob-speech-badge${unavailable ? ' off' : installed ? ' installed' : ''}`;
    const meta = [];
    if (model) {
      const size = onboardSpeechSize(model);
      if (size) meta.push(size);
      const estimate = onboardSpeechEstimate(model);
      if (estimate) meta.push(estimate);
      meta.push('approximate');
    }
    $('#ob-speech-meta').textContent = meta.join(' · ');
    $('#ob-speech-why').textContent = onboardSpeechGuidance(band);
    const progress = $('#ob-speech-progress');
    progress.classList.toggle('hidden', !busy);
    if (busy) {
      const percent = Math.max(0, Math.min(100, Math.round(obSpeechPercent)));
      progress.setAttribute('aria-valuenow', String(percent));
      progress.setAttribute('aria-valuetext', `${percent}%`);
      $('#ob-speech-progress-fill').style.width = `${percent}%`;
    }
    const status = $('#ob-speech-status');
    status.className = `ob-speech-status${obSpeechError ? ' error' : ''}`;
    status.textContent = onboardSpeechStatusLine({ model, unavailable, installed, busy });
    const onForListening = Boolean(model && settings && settings.transcription
      && settings.transcription.offlineEnabled === true
      && String(settings.transcription.localModelId || '') === model.id);
    const download = $('#ob-speech-download');
    const cancel = $('#ob-speech-cancel');
    const use = $('#ob-speech-use');
    if (!download || !cancel || !use) return;
    const size = onboardSpeechSize(model);
    download.classList.toggle('hidden', busy);
    cancel.classList.toggle('hidden', !downloading);
    download.disabled = Boolean(unavailable) || installed || busy || !obSpeechMemoryResolved;
    setObButtonCopy(download,
      installed ? 'Downloaded' : 'Download model',
      installed ? `${size} on this device; integrity checked` : `Download ${size || 'this model'} to this computer`);
    use.disabled = Boolean(unavailable) || !installed || busy || onForListening;
    setObButtonCopy(use,
      onForListening ? 'Local speech is on' : 'Use local speech for Listening',
      onForListening ? 'Applies the next time you start Listening'
        : installed ? 'Keeps audio on this machine while Listening' : 'Download the model first');
  }

  async function refreshOnboardSpeechData() {
    if (obSpeechData.loading) return obSpeechData.loading;
    obSpeechData.loading = (async () => {
      try {
        const [models, info, current] = await Promise.all([
          volyxLens.speechModelsGet().catch(() => null),
          volyxLens.systemInfo().catch(() => null),
          volyxLens.settingsGet().catch(() => null),
        ]);
        if (Array.isArray(models)) {
          obSpeechData.models = models;
          settings.speechModels = models;
        }
        if (current && current.localSpeech) {
          // The runtime reason is part of the settings snapshot; refresh it so
          // an unavailable runtime explains itself instead of only disabling.
          obSpeechData.runtime = current.localSpeech;
          settings.localSpeech = current.localSpeech;
        }
        if (current && current.transcription) settings.transcription = { ...settings.transcription, ...current.transcription };
        if (info && Number.isFinite(Number(info.totalMemMb))) {
          obSpeechData.totalMemMb = Number(info.totalMemMb);
          obSpeechData.platform = String(info.platform || '');
        }
      } finally {
        obSpeechData.loading = null;
        obSpeechMemoryResolved = true;
      }
      if (obSteps[obIndex] && obSteps[obIndex].kind === 'speech') updateOnboardSpeech();
    })();
    return obSpeechData.loading;
  }

  async function downloadOnboardSpeechModel() {
    const model = currentOnboardSpeechModel();
    if (!model || onboardSpeechUnavailableReason(model)) return;
    const wasInstalled = model.installed === true;
    obSpeechDownloadId = model.id;
    obSpeechPhase = wasInstalled ? 'checking' : 'downloading';
    obSpeechPercent = 0;
    obSpeechSpeedMbps = null;
    obSpeechResumed = null;
    obSpeechError = false;
    obSpeechMessage = '';
    obSpeechProgressAt = 0;
    obSpeechLastPercent = -1;
    updateOnboardSpeech();
    try {
      const result = await volyxLens.speechModelDownload(model.id);
      const models = result && Array.isArray(result.models)
        ? result.models
        : await volyxLens.speechModelsGet().catch(() => null);
      if (Array.isArray(models)) {
        obSpeechData.models = models;
        settings.speechModels = models;
      }
      const after = currentOnboardSpeechModel();
      if (after && after.installed === true) {
        obSpeechPhase = 'installed';
        obSpeechPercent = 100;
        obSpeechMessage = `${after.name} is installed and verified. Use local speech for Listening below.`;
      } else {
        // Never call a download successful on the promise alone: the installed
        // flag comes from the verified artifact, and the UI must match it.
        obSpeechPhase = 'idle';
        obSpeechError = true;
        obSpeechMessage = 'The download finished, but the model is not marked as installed. Check Listening settings.';
      }
    } catch (error) {
      const message = error && error.message ? error.message : 'The model download failed.';
      const canceled = /cancel|abort/i.test(message);
      obSpeechPhase = 'idle';
      obSpeechError = !canceled;
      obSpeechMessage = canceled
        ? 'Download cancelled. Your current transcription setup is unchanged.'
        : message;
    } finally {
      if (obSpeechDownloadId === model.id) obSpeechDownloadId = '';
      updateOnboardSpeech();
    }
  }

  async function cancelOnboardSpeechDownload() {
    if (!obSpeechDownloadId) return;
    try {
      await volyxLens.speechModelCancelDownload(obSpeechDownloadId);
      const status = $('#ob-speech-status');
      if (status) status.textContent = 'Cancelling the download…';
    } catch (error) {
      const status = $('#ob-speech-status');
      if (status) status.textContent = error && error.message ? error.message : 'The download could not be cancelled.';
    }
  }

  async function activateOnboardLocalSpeech() {
    const model = currentOnboardSpeechModel();
    if (!model || model.installed !== true) return;
    const use = $('#ob-speech-use');
    if (use) use.disabled = true;
    try {
      let updated = await volyxLens.settingsSet({ transcription: { offlineEnabled: true, localModelId: model.id, offlineCloudFallback: false } });
      if (!updated || !updated.transcription) updated = await volyxLens.settingsGet().catch(() => null);
      if (updated && updated.transcription) settings = { ...settings, ...updated };
      const applied = Boolean(settings && settings.transcription
        && settings.transcription.offlineEnabled === true
        && String(settings.transcription.localModelId || '') === model.id);
      obSpeechError = !applied;
      obSpeechMessage = applied
        ? `Local speech is on for Listening: ${model.name}. Cloud fallback is off, so audio stays on this machine.`
        : 'This build could not turn on local speech. Check Listening settings.';
    } catch (error) {
      obSpeechError = true;
      obSpeechMessage = error && error.message ? error.message : 'Local speech could not be enabled.';
    } finally {
      updateOnboardSpeech();
    }
  }

  // Progress payloads are a fraction today. A payload may also carry a
  // throughput figure and how many bytes a resumed transfer started from.
  // Flatten a nested progress object so both `{ progress, bytesPerSecond }`
  // and `{ progress: { percent, bytesPerSecond } }` read the same way, and
  // never invent values the source did not send.
  function readOnboardSpeechProgress(payload) {
    if (typeof payload === 'number') {
      const fraction = Math.max(0, Math.min(1, payload));
      return { percent: fraction * 100, speedMbps: null, resumed: null };
    }
    const envelope = payload && typeof payload === 'object' ? payload : {};
    const source = envelope.progress && typeof envelope.progress === 'object'
      ? { ...envelope, ...envelope.progress }
      : envelope;
    let percent = null;
    const fraction = Number(source.progress);
    if (Number.isFinite(fraction)) percent = Math.max(0, Math.min(1, fraction)) * 100;
    else if (Number.isFinite(Number(source.percent))) percent = Math.max(0, Math.min(100, Number(source.percent)));
    let speed = null;
    for (const key of ['mbPerSecond', 'megabytesPerSecond', 'mbPerSec', 'speedMbps', 'mbps']) {
      const value = Number(source[key]);
      if (Number.isFinite(value) && value > 0) { speed = value; break; }
    }
    if (speed === null && Number.isFinite(Number(source.bytesPerSecond)) && Number(source.bytesPerSecond) > 0) {
      speed = Number(source.bytesPerSecond) / (1024 * 1024);
    }
    const resumedFrom = Number(source.resumedFrom);
    const resumed = source.resumed === true || source.resumedFromPartial === true
      || Number(source.resumedBytes) > 0 || (Number.isFinite(resumedFrom) && resumedFrom > 0)
      ? true
      : source.resumed === false || source.resumedFromPartial === false || resumedFrom === 0
        ? false
        : null;
    return { percent, speedMbps: speed, resumed };
  }

  function handleOnboardSpeechProgress(event) {
    if (!obSpeechDownloadId || !event || event.id !== obSpeechDownloadId) return;
    const parsed = readOnboardSpeechProgress(event);
    if (parsed.percent !== null) obSpeechPercent = parsed.percent;
    if (parsed.speedMbps !== null) obSpeechSpeedMbps = parsed.speedMbps;
    if (parsed.resumed !== null) obSpeechResumed = parsed.resumed;
    // One event per network chunk is far more than the status line needs.
    // Announcement-worthy changes are a new whole percent or new detail
    // (speed, resume); the rest only cost a repaint.
    const percent = Math.round(obSpeechPercent);
    const changed = percent !== obSpeechLastPercent;
    const detail = parsed.speedMbps !== null || parsed.resumed !== null;
    obSpeechLastPercent = percent;
    if (!changed && !detail) return;
    const now = Date.now();
    if (percent < 100 && now - obSpeechProgressAt < 100) return;
    obSpeechProgressAt = now;
    updateOnboardSpeech();
  }
  volyxLens.on('speech:model-progress', handleOnboardSpeechProgress);

  function renderOnboardSpeech() {
    // Entering the step starts a fresh view of the recommendation. An in-flight
    // download keeps its phase so Cancel stays reachable if the user navigates
    // back and forth while bytes are still arriving.
    if (obSpeechPhase !== 'downloading' && obSpeechPhase !== 'checking') {
      obSpeechPhase = 'idle';
      obSpeechMessage = '';
      obSpeechError = false;
    }
    const body = $('#ob-body');
    if (!document.getElementById('ob-speech-card')) {
      const card = document.createElement('div');
      card.id = 'ob-speech-card';
      card.className = 'ob-speech-card';
      card.innerHTML = '<div class="ob-speech-head"><strong id="ob-speech-model"></strong><span id="ob-speech-badge" class="ob-speech-badge">Recommended</span></div>'
        + '<div class="ob-speech-meta" id="ob-speech-meta"></div>'
        + '<div class="ob-speech-why" id="ob-speech-why"></div>'
        + '<div class="ob-speech-progress hidden" id="ob-speech-progress" role="progressbar" aria-label="Model download progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="ob-speech-progress-fill" id="ob-speech-progress-fill"></div></div>'
        + '<div class="ob-speech-status" id="ob-speech-status" role="status" aria-live="polite"></div>';
      body.appendChild(card);
      const note = document.createElement('div');
      note.className = 'ob-note';
      note.textContent = 'Estimates are approximate; Continue keeps your current transcription setup.';
      body.appendChild(note);
    }
    const btns = $('#ob-buttons');
    btns.replaceChildren(
      obActionButton({ id: 'ob-speech-download', icon: 'chevron-down', label: 'Download model', detail: 'Download to this computer', action: downloadOnboardSpeechModel }),
      obActionButton({ id: 'ob-speech-cancel', icon: 'power', label: 'Cancel download', detail: 'Stop the download; the partial stays and resumes next time', action: cancelOnboardSpeechDownload }),
      obActionButton({ id: 'ob-speech-use', icon: 'zap', label: 'Use local speech for Listening', detail: 'Download the model first', action: activateOnboardLocalSpeech })
    );
    updateOnboardSpeech();
    void refreshOnboardSpeechData();
  }

  const OB_STEPS = [
    {
      stepLabel: 'Welcome',
      icon: 'logo',
      kicker: 'Context, your way',
      note: 'A quiet assistant that stays available without taking over your workspace.',
      title: 'Meet Volyx Lens.',
      body: '<p>A private, context-aware assistant for the work already happening on your computer.</p><div class="ob-feature-grid"><div class="ob-feature"><strong>See</strong><span>Use the screen only when you ask.</span></div><div class="ob-feature"><strong>Hear</strong><span>Keep both sides of a conversation clear.</span></div><div class="ob-feature"><strong>Assist</strong><span>Get focused help without changing apps.</span></div></div><div class="ob-note">Capture exclusion is best-effort and never guaranteed.</div>'
    },
    {
      stepLabel: 'Permissions',
      icon: 'mic',
      kicker: 'You stay in control',
      note: browserManagedPermissions
        ? 'Microphone and screen access use browser or operating-system prompts on first use.'
        : 'macOS permission prompts come from the system. Volyx Lens cannot bypass them.',
      title: 'Choose access.',
      body: `<p>Grant only the inputs you want to use. Each permission is optional, and you can continue without granting either one.</p><div class="ob-note">Camera access is never requested. ${browserManagedPermissions ? 'Change access later in your browser or operating system settings.' : 'Change access later in System Settings.'}</div>`,
      buttons: [
        { kind: 'microphone', icon: 'mic', label: 'Microphone', detail: 'Your voice while listening is on', action: () => requestPermission('microphone') },
        { kind: 'screen', icon: 'camera', label: 'Screen Recording', detail: 'Screen context and meeting-audio loopback', action: () => requestPermission('screen') }
      ]
    },
    {
      stepLabel: 'AI provider',
      icon: 'settings',
      kicker: 'Bring your own model',
      note: 'Keys stay in the main process and use macOS Keychain-backed safeStorage when available.',
      title: 'Connect your AI provider.',
      body: '<p>Choose OpenAI, Anthropic, Gemini, <span class="hl">Azure Foundry</span>, DeepSeek, Groq, OpenRouter, <span class="hl">NVIDIA</span>, <span class="hl">Opencode</span>, <span class="hl">Opencode Go</span>, <span class="hl">Custom</span>, or a local <span class="hl">Ollama</span> server. Your response provider receives selected context when an answer is generated, including Auto-assist if enabled. Transcription providers receive audio and recognition terms while Listening is on.</p><div class="ob-note">Response and transcription providers are configured separately.</div>',
      buttons: [{ icon: 'settings', label: 'Open provider settings', detail: 'Add a key, endpoint, and model names', action: async () => {
        obResumeAfterSettings = true;
        obScrim.classList.add('hidden');
        await openSettings();
      } }]
    },
    {
      stepLabel: 'Speech on this device',
      icon: 'mic',
      kind: 'speech',
      kicker: 'Audio stays here',
      note: 'Local transcription runs on this machine; your audio is not uploaded.',
      title: 'Speech on this device.',
      body: '<p>Local transcription keeps your audio on this machine.</p>'
    },
    {
      stepLabel: 'Screen sharing',
      icon: 'camera',
      kicker: 'Best-effort privacy',
      note: 'Content protection reduces accidental exposure; it is not invisibility.',
      title: 'Know what others can see.',
      body: '<p>Volyx Lens asks the operating system to exclude its window from many captures. Modern capture tools may still ignore that request.</p><div class="permission-card"><span class="permission-mark">Z</span><div><strong>Zoom</strong><span>Choose “Advanced capture with window filtering” in Share Screen settings.</span></div></div><div class="ob-note">Never rely on capture exclusion for proctored, restricted, or consent-sensitive sessions.</div>'
    },
    {
      stepLabel: 'Channels',
      icon: 'mic',
      kicker: 'Both sides of the call',
      note: 'The audio-health panel shows each channel while listening.',
      firstRun: false,
      title: 'You and Them.',
      body: '<p><span class="hl">You · Mic</span> captures your voice. <span class="hl">Them · System</span> captures the other participant through system audio loopback. Each channel is processed independently, so one side can stay clear even when the other is noisy.</p><div class="ob-note">System audio uses an internal loopback.</div>'
    },
    {
      stepLabel: 'Task context',
      icon: 'camera',
      kicker: 'The work in front of you',
      note: 'Context persists across a session; clear it with New Session.',
      firstRun: false,
      title: 'Keep the screen in context.',
      body: '<p><span class="hl">Add context</span> (<kbd class="kbd">⌘⇧C</kbd>) pins the current screen so answers have the work in front of you. Pinned screens stay relevant, recent screens are kept in order, and duplicate captures are folded together.</p><div class="ob-note">Task Context is separate from your transcript and Personal Context documents.</div>'
    },
    {
      stepLabel: 'Auto-assist',
      icon: 'sparkles',
      kicker: 'Answers without asking',
      note: 'Runs after a short, detectable pause in conversation.',
      firstRun: false,
      title: 'Auto-assist.',
      body: '<p>Turn on <span class="hl">Auto-assist</span> in Settings to have Volyx Lens draft an answer automatically after a natural pause — no ⌘↵ needed. It uses the same providers and context as manual Assist, and you can disable it any time.</p><div class="ob-note">Auto-assist only triggers when listening is active and a pause is detected.</div>'
    },
    {
      stepLabel: 'Smart toggle',
      icon: 'zap',
      kicker: 'Speed vs. reasoning',
      note: 'The Smart toggle is the lightning bolt in the toolbar.',
      firstRun: false,
      title: 'Fast or Smart.',
      body: '<p>The toolbar <span class="hl">Smart toggle</span> switches between your <span class="hl">fast</span> model (quick, everyday answers) and your <span class="hl">smart</span> model (deeper reasoning). Hover the toggle to see the exact model IDs for each tier, including on custom OpenAI-compatible endpoints like Ollama. Configure which model each mode uses per provider in Settings.</p><div class="ob-note">Smart mode may take noticeably longer to respond.</div>'
    },
    {
      stepLabel: 'Local or cloud speech',
      icon: 'message-circle',
      kicker: 'Speech that stays yours',
      note: 'Choose Local GGUF or Cloud STT in Settings → Listening.',
      firstRun: false,
      title: 'Local or cloud speech.',
      body: '<p><span class="hl">Local GGUF speech</span> works on macOS, Windows, and Linux after a model download in Settings → Listening. No API key.</p>'
    },
    {
      stepLabel: 'Ready',
      icon: 'zap',
      kicker: 'Ready when you are',
      note: 'Reopen this guide anytime by selecting the Volyx Lens logo in the toolbar.',
      title: 'Your workspace, now context-aware.',
      body: '<p>Start with these four controls. Everything else can wait until you need it.</p><div class="ob-shortcuts"><div class="ob-shortcut"><span class="kbd">⌘↵</span><span>Run Assist</span></div><div class="ob-shortcut"><span class="kbd">⌘H</span><span>Solve screen</span></div><div class="ob-shortcut"><span class="kbd">⌘⇧C</span><span>Add context</span></div><div class="ob-shortcut"><span class="kbd">⌘⇧X</span><span>Stop and quit</span></div></div>'
    }
  ];
  let obIndex = 0;
  let obFromSettings = false;
  let obReplay = false;
  let obFull = false;
  let obSteps = OB_STEPS;
  $('#ob-brand-mark').innerHTML = brandLogo('onboarding-brand-logo');
  function obActionButton(definition) {
    const button = document.createElement('button');
    button.type = 'button';
    if (definition.id) button.id = definition.id;
    if (definition.kind) button.dataset.permissionKind = definition.kind;
    const buttonIcon = document.createElement('span');
    buttonIcon.className = 'ob-button-icon';
    buttonIcon.innerHTML = icon(definition.icon, { size: 16, stroke: 1.8 });
    const copy = document.createElement('span');
    copy.className = 'ob-button-copy';
    const label = document.createElement('strong');
    label.textContent = definition.label;
    const detail = document.createElement('small');
    detail.textContent = definition.detail;
    copy.append(label, detail);
    const trailing = document.createElement('span');
    if (definition.kind) {
      const state = permissionStates[definition.kind];
      trailing.className = `ob-permission-state ${state.className}`.trim();
      trailing.textContent = state.text;
    } else {
      trailing.className = 'ob-button-arrow';
      trailing.textContent = '›';
    }
    button.append(buttonIcon, copy, trailing);
    button.addEventListener('click', definition.action);
    if (definition.disabled === true) button.disabled = true;
    return button;
  }
  function renderOnboard() {
    const step = obSteps[obIndex];
    const onboardingIcon = $('#ob-icon');
    const isBrandLogo = step.icon === 'logo';
    onboardingIcon.classList.toggle('brand-logo', isBrandLogo);
    onboardingIcon.innerHTML = isBrandLogo
      ? brandLogo('onboarding-hero-logo')
      : icon(step.icon, { size: 30, stroke: 1.7 });
    $('#ob-step-label').textContent = step.stepLabel;
    $('#ob-step-count').textContent = `${obIndex + 1} of ${obSteps.length}`;
    $('#ob-stage-kicker').textContent = step.kicker;
    $('#ob-stage-note').textContent = step.note;
    $('#ob-title').textContent = step.title;
    $('#ob-body').innerHTML = localizeShortcutText(step.body);
    const btns = $('#ob-buttons'); btns.replaceChildren();
    btns.classList.toggle('ob-buttons-compact', step.kind === 'speech');
    obPermissionStatus.textContent = '';
    obPermissionStatus.className = 'ob-permission-status hidden';
    (step.buttons || []).forEach((definition) => {
      btns.appendChild(obActionButton(definition));
    });
    if (step.kind === 'speech') renderOnboardSpeech();
    const dots = $('#ob-dots'); dots.replaceChildren();
    obSteps.forEach((item, index) => {
      const dot = document.createElement('span');
      if (index === obIndex) {
        dot.className = 'on';
        dot.setAttribute('aria-current', 'step');
      }
      dot.setAttribute('aria-label', `${item.stepLabel}: step ${index + 1}`);
      dots.appendChild(dot);
    });
    const provider = (settings && settings.provider) || 'openai';
    const credentialPresent = (settings && settings.credentialStatus && settings.credentialStatus.present) || {};
    const tier = (settings && settings.endpointByTier && settings.endpointByTier[provider]) || {};
    const customEndpoint = provider === 'custom' && Boolean(tier.fast || tier.smart);
    const keyless = provider === 'ollama' || provider === 'opencode' || customEndpoint;
    const tierKey = Boolean(credentialPresent[`${provider}.fast`] || credentialPresent[`${provider}.smart`]);
    const providerReady = keyless || Boolean(credentialPresent[provider]) || tierKey;
    const finalStep = obIndex === obSteps.length - 1;
    if (finalStep && !providerReady) {
      $('#ob-title').textContent = 'Almost ready.';
      $('#ob-body').insertAdjacentHTML('beforeend', '<div class="ob-note ob-warning">No AI provider is configured yet. Add an API key in Settings → Providers, or finish and reopen the guide from the Volyx Lens logo.</div>');
    }
    $('#ob-back').style.visibility = obIndex === 0 ? 'hidden' : 'visible';
    $('#ob-next').textContent = finalStep ? (obFromSettings || obReplay ? 'Done' : (providerReady ? 'Start using Lens' : 'Finish setup')) : 'Continue';
    $('#ob-skip').textContent = obFromSettings || obReplay ? 'Close guide' : 'Skip setup';
    $('#ob-skip').style.visibility = finalStep ? 'hidden' : 'visible';
  }
  function onboardFocusable() {
    return [...$('#onboard').querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((element) => element.offsetParent !== null && element.style.visibility !== 'hidden');
  }
  // Re-check quietly on focus: a full re-render here can steal focus from the
  // heading while the dialog is opening, which the UI harness catches.
  window.addEventListener('focus', () => {
    if (obScrim && !obScrim.classList.contains('hidden')) void refreshPermissionStates({ rerender: false });
  });

  function handleOnboardKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      finishOnboard({ keepModalState: obFromSettings });
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = onboardFocusable();
    if (!focusable.length) { event.preventDefault(); return; }
    const current = focusable.indexOf(document.activeElement);
    if (current === -1) {
      event.preventDefault();
      focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
    } else if (!event.shiftKey && current === focusable.length - 1) {
      event.preventDefault();
      focusable[0].focus();
    } else if (event.shiftKey && current === 0) {
      event.preventDefault();
      focusable[focusable.length - 1].focus();
    }
  }
  function showOnboard({ full = false, resumeIndex = 0, preservePreviousFocus = false } = {}) {
    if (!preservePreviousFocus) {
      obPreviousFocus = document.activeElement instanceof HTMLElement && document.activeElement !== document.body && document.activeElement.offsetParent !== null
        ? document.activeElement
        : $('#logo-btn');
    }
    obSteps = full ? OB_STEPS : OB_STEPS.filter((step) => step.firstRun !== false);
    obFull = full;
    obIndex = Math.max(0, Math.min(resumeIndex, obSteps.length - 1));
    renderOnboard();
    obScrim.classList.remove('hidden');
    volyxLens.setModalState(true);
    setIgnore(false);
    requestAnimationFrame(() => {
      const title = $('#ob-title');
      // Focus the heading so a keyboard or screen-reader user starts inside the
      // dialog. A cold first paint can swallow the call, and a window that is
      // not yet key clears activeElement again, so retry on later frames until
      // it holds. The loop stops as soon as anything else has focus, so it can
      // never fight the user for the keyboard, and it is bounded so it cannot
      // spin if the window is never focused.
      let focusAttempts = 0;
      const focusTitle = () => {
        if (obScrim.classList.contains('hidden')) return;
        if (document.activeElement === title) return;
        const current = document.activeElement;
        if (current && current !== document.body && current !== obScrim) return;
        title.focus();
        if (document.activeElement === title) return;
        focusAttempts += 1;
        if (focusAttempts < 30) setTimeout(focusTitle, 50);
      };
      requestAnimationFrame(focusTitle);
    });
    void refreshPermissionStates();
  }
  async function finishOnboard({ restoreFocus = true, keepModalState = false } = {}) {
    if (settings && !settings.onboarded) {
      try {
        await volyxLens.settingsSet({ onboarded: true });
        settings.onboarded = true;
      } catch {
        $('#ob-permission-status').textContent = 'Setup could not be saved. Review your local storage permissions and try again.';
        $('#ob-permission-status').classList.remove('hidden');
        $('#ob-permission-status').focus?.();
        volyxLens.setModalState(true);
        return false;
      }
    }
    obScrim.classList.add('hidden');
    if (!keepModalState) volyxLens.setModalState(false);
    obFromSettings = false;
    obReplay = false;
    obResumeAfterSettings = false;
    if (restoreFocus) requestAnimationFrame(() => {
      const target = obPreviousFocus && obPreviousFocus.isConnected && obPreviousFocus.offsetParent !== null ? obPreviousFocus : $('#logo-btn');
      target.focus();
    });
    return true;
  }
  $('#ob-next').addEventListener('click', () => { if (obIndex === obSteps.length - 1) finishOnboard({ keepModalState: obFromSettings }); else { obIndex++; renderOnboard(); $('#ob-title').focus(); } });
  $('#ob-back').addEventListener('click', () => { if (obIndex > 0) { obIndex--; renderOnboard(); $('#ob-title').focus(); } });
  $('#ob-skip').addEventListener('click', () => finishOnboard({ keepModalState: obFromSettings }));
  $('#logo-btn').addEventListener('click', () => { obReplay = true; showOnboard({ full: true }); });

  // Reopen the interactive guide from Settings → Help.
  $('#help-open-guide').addEventListener('click', () => {
    obPreviousFocus = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : $('#logo-btn');
    obFromSettings = true;
    obReplay = true;
    showOnboard({ full: true });
  });

  // ---- boot --------------------------------------------------------------
  (async function boot() {
    let existingTranscript;
    let recovery;
    let existingSuppressed;
    [settings, personalContext, existingTranscript, taskContext, recovery, existingSuppressed] = await Promise.all([
      volyxLens.settingsGet(),
      volyxLens.personalContextGet(),
      volyxLens.transcriptGet(),
      volyxLens.taskContextGet(),
      getRecoverySummary(),
      volyxLens.transcriptSuppressedList(),
    ]);
    suppressedTranscript = normalizeSuppressedTranscriptEntries(existingSuppressed);
    transcriptTurns = (Array.isArray(existingTranscript) ? existingTranscript : []).map((turn) => normalizeTranscriptTurn(turn)).filter(Boolean);
    renderTaskContext(taskContext);
    loadMeetingHistory({ quiet: true });
    smartBtn.classList.toggle('on', !!settings.smart);
    updateSmartToggleModelIds();
    $('#assist-context').value = settings.assistContext || 'both';
    clearMessages();
    syncPlaceholder();
    const st = await volyxLens.captureState();
    listeningActive = !!st.active;
    renderTranscriptWorkspace();
    $('#live-dot').classList.toggle('off', !st.active);
    updateListeningButton(st.active);
    persistedTheme = normaliseAccentTheme(settings.appearance && settings.appearance.theme);
    applyAccentTheme(settings.appearance && settings.appearance.theme, { persistHint: true });
    if (!settings.onboarded) showOnboard();
    else volyxLens.setModalState(false);
    if (recovery && !recovery.unavailable) {
      const started = Number.isFinite(recovery.startedAt) ? new Date(recovery.startedAt).toLocaleString() : 'an unknown time';
      const totalTurns = Number.isFinite(recovery.totalTurns) ? recovery.totalTurns : recovery.turnCount;
      const truncated = Number.isFinite(recovery.truncated) ? recovery.truncated : Math.max(0, totalTurns - recovery.turnCount);
      const turnLabel = recovery.turnCount === 1 ? 'turn' : 'turns';
      const clipped = Number.isFinite(recovery.clippedTurns) ? recovery.clippedTurns : 0;
      const truncationNote = truncated > 0
        ? ` The earliest ${truncated} ${truncated === 1 ? 'turn was' : 'turns were'} not saved because only the most recent turns are kept.`
        : '';
      const clippedNote = clipped > 0
        ? ` ${clipped} long ${clipped === 1 ? 'turn was' : 'turns were'} shortened to the most recent text.`
        : '';
      $('#meeting-recovery-summary').textContent = `${recovery.turnCount} transcript ${turnLabel} from ${started} can be recovered.${truncationNote}${clippedNote}`;
      volyxLens.setModalState(true);
      meetingRecoveryDialog.showModal();
    }
    localizeKeyLabels();
    volyxLens.rendererReady();
  })();
})();
