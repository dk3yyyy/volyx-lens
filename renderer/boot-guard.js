// Startup sequencing and failure presentation for the renderer.
//
// Loaded as a plain script by the renderer and required directly by tests, the
// same way renderer/relative-time.js is. The renderer's boot IIFE calls runBoot
// so a rejected startup request always reaches the person and rendererReady is
// signalled once, even when the error itself cannot be presented.
(function exposeBootGuard(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.volyxLensBootGuard = api;
})(typeof window !== 'undefined' ? window : null, () => {
  function startupErrorMessage(error) {
    const detail = error && error.message ? String(error.message) : '';
    return detail ? `Volyx Lens could not finish starting: ${detail}` : 'Volyx Lens could not finish starting.';
  }

  // All startup requests run together as before; one rejection rejects startup.
  function loadStartupData(services = {}) {
    const call = (name) => Promise.resolve().then(() => {
      if (typeof services[name] !== 'function') throw new Error(`Startup request ${name} is unavailable.`);
      return services[name]();
    });
    return Promise.all([
      call('settingsGet'),
      call('personalContextGet'),
      call('transcriptGet'),
      call('taskContextGet'),
      call('recoverySummary'),
      call('transcriptSuppressedList'),
    ]);
  }

  async function runBoot({ start, presentError, ready } = {}) {
    try {
      return await Promise.resolve().then(start);
    } catch (error) {
      try {
        if (typeof presentError === 'function') presentError(startupErrorMessage(error));
      } catch {}
      return undefined;
    } finally {
      try {
        if (typeof ready === 'function') ready();
      } catch {}
    }
  }

  // A boot failure must be visible even when the window was left collapsed.
  // Expand the panel again and keep a dismissible error until the person closes
  // it; the 11-second toast timer is deliberately not used here.
  function revealStartupError({ doc, bridge, message, onDismiss } = {}) {
    const get = (id) => (doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null);
    const panel = get('panel');
    if (panel && panel.classList && panel.classList.contains('collapsed')) {
      panel.classList.remove('collapsed');
      const hide = get('hide-btn');
      if (hide && hide.classList) hide.classList.remove('collapsed');
      if (hide && typeof hide.setAttribute === 'function') hide.setAttribute('aria-expanded', 'true');
      const dot = get('live-dot');
      if (dot && dot.style) dot.style.display = '';
      if (bridge && typeof bridge.setWindowCollapsed === 'function') bridge.setWindowCollapsed(false);
    }
    const el = get('volyx-lens-status');
    if (!el || !doc || typeof doc.createElement !== 'function') return;
    if (typeof el.replaceChildren === 'function') el.replaceChildren();
    else el.textContent = '';
    const text = doc.createElement('span');
    text.textContent = message;
    const dismiss = doc.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'status-dismiss';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => {
      if (el.classList) el.classList.remove('show', 'startup-error');
      if (typeof el.replaceChildren === 'function') el.replaceChildren();
      else el.textContent = '';
      if (typeof onDismiss === 'function') onDismiss();
    });
    if (typeof el.append === 'function') el.append(text, dismiss);
    else el.textContent = message;
    if (el.classList) el.classList.add('show', 'startup-error');
  }

  return { startupErrorMessage, loadStartupData, runBoot, revealStartupError };
});
