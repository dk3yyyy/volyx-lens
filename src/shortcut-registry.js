const { validateRemap, normalizeAccelerator, canonicalAcceleratorFor } = require('./shortcut-validator');

const MAC_MODIFIER_LABELS = Object.freeze({
  CommandOrControl: '⌘', Command: '⌘', Cmd: '⌘', Meta: '⌘', Control: '⌃', Alt: '⌥', Option: '⌥', Shift: '⇧', Super: '⌘',
});
const MAC_KEY_LABELS = Object.freeze({
  Return: '↵', Enter: '↵', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  Backspace: '⌫', Delete: '⌦', Escape: '⎋', Tab: '⇥',
});
const OTHER_MODIFIER_LABELS = Object.freeze({
  CommandOrControl: 'Ctrl', Control: 'Ctrl', Command: 'Meta', Cmd: 'Meta', Meta: 'Meta', Alt: 'Alt', Option: 'Alt', Shift: 'Shift', Super: 'Super',
});
const OTHER_KEY_LABELS = Object.freeze({ Return: 'Enter' });

function formatDisplayAccelerator(accelerator, platform) {
  const parts = String(accelerator || '').split('+').filter(Boolean);
  if (!parts.length) return '';
  const key = parts.pop();
  if (platform === 'darwin') {
    return parts.map((mod) => MAC_MODIFIER_LABELS[mod] || mod).join('') + (MAC_KEY_LABELS[key] || key);
  }
  return [...parts.map((mod) => OTHER_MODIFIER_LABELS[mod] || mod), OTHER_KEY_LABELS[key] || key].join('+');
}

function createShortcutRegistry({ globalShortcut, platform, definitions, onRegister, onUnregister }) {
  if (!globalShortcut || typeof globalShortcut.register !== 'function' || typeof globalShortcut.isRegistered !== 'function') {
    throw new Error('A globalShortcut adapter is required.');
  }
  const baseDefinitions = Array.isArray(definitions) ? definitions.slice() : [];
  const entries = baseDefinitions.map((def) => ({ ...def }));
  const attempts = new Map();
  const overrides = new Map();

  function currentAccelerator(entry) {
    if (overrides.has(entry.id)) return overrides.get(entry.id);
    // A default suppressed at startup lost its key to a saved binding for
    // another action; it stays unbound until that key is free again.
    return entry.suppressed ? null : entry.accelerator;
  }

  function isRegistered(entry) {
    const accel = currentAccelerator(entry);
    if (!accel) return false;
    if (attempts.get(entry.id) !== true) return false;
    try { return globalShortcut.isRegistered(accel) === true; }
    catch { return false; }
  }

  function status() {
    return entries.map((entry) => {
      const accelerator = currentAccelerator(entry);
      if (!accelerator) {
        const target = canonicalAcceleratorFor(entry.accelerator, platform);
        const owner = entries.find((other) => other.id !== entry.id
          && canonicalAcceleratorFor(currentAccelerator(other), platform) === target);
        return {
          id: entry.id,
          accelerator: null,
          displayAccelerator: '—',
          feature: entry.feature,
          fallback: entry.fallback,
          registered: false,
          message: `Unavailable — its default key is in use by ${owner ? owner.feature : 'another shortcut'}.`,
          isCustom: false,
          suppressedDefault: true,
        };
      }
      const registered = isRegistered(entry);
      return {
        id: entry.id,
        accelerator,
        displayAccelerator: overrides.has(entry.id)
          ? formatDisplayAccelerator(accelerator, platform)
          : (platform === 'darwin' ? entry.mac : entry.other),
        feature: entry.feature,
        fallback: entry.fallback,
        registered,
        message: registered ? 'Registered' : 'Unavailable — the operating system or another application may own this shortcut.',
        isCustom: overrides.has(entry.id),
        suppressedDefault: false,
      };
    });
  }

  function register() {
    for (const entry of entries) {
      // A saved binding may have moved away from a key it used to hold. Once
      // nothing owns it, a suppressed default can come back on retry/restart.
      if (entry.suppressed && !overrides.has(entry.id)) {
        const target = canonicalAcceleratorFor(entry.accelerator, platform);
        const blocked = entries.some((other) => other.id !== entry.id
          && canonicalAcceleratorFor(currentAccelerator(other), platform) === target);
        if (!blocked) entry.suppressed = false;
      }
      const accelerator = currentAccelerator(entry);
      if (!accelerator) {
        attempts.set(entry.id, false);
        if (typeof onUnregister === 'function') onUnregister(entry);
        continue;
      }
      if (isRegistered(entry)) continue;
      if (attempts.get(entry.id) === true) {
        try { globalShortcut.unregister(accelerator); } catch {}
        attempts.set(entry.id, false);
      }
      let registered = false;
      try { registered = globalShortcut.register(accelerator, entry.handler) === true; }
      catch { registered = false; }
      attempts.set(entry.id, registered);
      if (registered && typeof onRegister === 'function') onRegister(entry);
      if (!registered && typeof onUnregister === 'function') onUnregister(entry);
    }
    return status();
  }

  function remap(id, newAccelerator) {
    const entry = entries.find((e) => e.id === id);
    if (!entry) return { ok: false, error: `Unknown shortcut "${id}".` };
    const prevAccel = currentAccelerator(entry);
    const hadOverride = overrides.has(id);
    const previousOverride = overrides.get(id);
    const wasRegistered = attempts.get(entry.id) === true;
    if (newAccelerator === null) {
      // Restoring the default must not steal a key another shortcut now uses:
      // an override may have taken this default after it was freed. Refuse the
      // restore instead of silently clobbering the other binding.
      const target = canonicalAcceleratorFor(entry.accelerator, platform);
      const owner = entries.find((other) => other.id !== id
        && canonicalAcceleratorFor(currentAccelerator(other), platform) === target);
      if (owner) {
        return {
          ok: false,
          error: `That shortcut is already in use by ${owner.feature}.`,
          accelerator: entry.accelerator,
          conflicts: [{ accelerator: target, ids: [owner.id, id], kind: 'duplicate' }],
          registered: isRegistered(entry),
        };
      }
      // The default's key is free again, so the shortcut can restore it.
      entry.suppressed = false;
      // Release the accelerator that was actually bound. Forgetting to
      // unregister it left a ghost global hotkey after "restore default".
      if (wasRegistered) {
        try { globalShortcut.unregister(prevAccel); } catch {}
      }
      overrides.delete(id);
      attempts.set(entry.id, false);
      let registered = false;
      try { registered = globalShortcut.register(entry.accelerator, entry.handler) === true; } catch { registered = false; }
      attempts.set(entry.id, registered);
      if (registered && typeof onRegister === 'function') onRegister(entry);
      if (!registered && typeof onUnregister === 'function') onUnregister(entry);
      return { ok: true, accelerator: entry.accelerator, registered };
    }
    const result = validateRemap({ id, accelerator: newAccelerator, definitions: entries.map((e) => ({ ...e, accelerator: currentAccelerator(e) })), platform });
    if (!result.ok) return result;
    overrides.set(id, result.accelerator);
    if (wasRegistered) {
      try { globalShortcut.unregister(prevAccel); } catch {}
    }
    attempts.set(entry.id, false);
    let registered = false;
    try { registered = globalShortcut.register(result.accelerator, entry.handler) === true; }
    catch { registered = false; }
    attempts.set(entry.id, registered);
    if (!registered) {
      // The OS refused the new binding. Restore the previous one instead of
      // leaving the shortcut dead and persisting a broken override.
      if (hadOverride) overrides.set(id, previousOverride);
      else overrides.delete(id);
      let restored = false;
      if (wasRegistered) {
        try { restored = globalShortcut.register(prevAccel, entry.handler) === true; } catch { restored = false; }
      }
      attempts.set(entry.id, restored);
      if (restored && typeof onRegister === 'function') onRegister(entry);
      return { ok: false, error: 'That shortcut is unavailable on this system.', accelerator: result.accelerator, conflicts: [], registered: false };
    }
    if (typeof onRegister === 'function') onRegister(entry);
    // Rebinding the shortcut that owned a suppressed default frees that key;
    // registering the rest lets the default come back without a restart.
    register();
    return { ok: true, accelerator: result.accelerator, registered };
  }

  function reset() {
    for (const entry of entries) {
      if (attempts.get(entry.id) === true) {
        try { globalShortcut.unregister(currentAccelerator(entry)); } catch {}
      }
      overrides.delete(entry.id);
      entry.suppressed = false;
      attempts.set(entry.id, false);
    }
    return register();
  }

  function getOverrides() {
    return Object.fromEntries(overrides);
  }

  // Load persisted user overrides without registering or rolling them back.
  // Startup uses this before register(): a custom key temporarily owned by
  // another application stays the user's saved binding and retries keep trying
  // it, instead of silently reverting to the default.
  function loadOverrides(patch = {}, { suppressedDefaults = [] } = {}) {
    const suppressed = new Set(suppressedDefaults);
    for (const entry of entries) {
      entry.suppressed = suppressed.has(entry.id);
      const accelerator = patch[entry.id];
      if (typeof accelerator === 'string' && accelerator.trim()) overrides.set(entry.id, accelerator);
      else overrides.delete(entry.id);
    }
    return getOverrides();
  }

  // Current bindings (overrides applied), for conflict validation of a remap.
  function currentDefinitions() {
    return entries.map((entry) => ({ ...entry, accelerator: currentAccelerator(entry) }));
  }

  return Object.freeze({ register, status, remap, reset, getOverrides, loadOverrides, currentDefinitions });
}

module.exports = { createShortcutRegistry };
