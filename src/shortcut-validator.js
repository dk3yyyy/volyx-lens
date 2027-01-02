// Validates keyboard shortcut accelerators, normalizes keyboard events into
// accelerator strings, and detects conflicts between shortcuts or with
// reserved system shortcuts.
const SYSTEM_RESERVED = Object.freeze({
  darwin: Object.freeze([
    'CommandOrControl+Space',
    'CommandOrControl+Tab',
    'CommandOrControl+Shift+Tab',
    'CommandOrControl+`',
    'CommandOrControl+W',
    'CommandOrControl+Q',
    'CommandOrControl+M',
    'CommandOrControl+H',
    'CommandOrControl+Option+H',
  ]),
  linux: Object.freeze([
    'CommandOrControl+Alt+L',
    'CommandOrControl+Alt+Delete',
    'CommandOrControl+Shift+Escape',
  ]),
  win32: Object.freeze([
    'CommandOrControl+Alt+Delete',
    'CommandOrControl+Shift+Escape',
    'Alt+F4',
    'CommandOrControl+Escape',
  ]),
});

const MODIFIER_ORDER = Object.freeze(['CommandOrControl', 'Alt', 'Control', 'Meta', 'Shift', 'Super']);

const VALID_KEY_PATTERN = /^[A-Z0-9]$|^(F[1-9]|F1[0-2])$|^(Enter|Return|Tab|Space|Backspace|Delete|Escape|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Insert|Pause|CapsLock|NumLock|ScrollLock|PrintScreen)$|^([.,;/\\=`\[\]'-])$/;

function isModifier(key) {
  return ['Control', 'Ctrl', 'Alt', 'Shift', 'Meta', 'Super', 'Command', 'Cmd'].includes(key);
}

function normalizeAccelerator(accelerator) {
  if (typeof accelerator !== 'string') return null;
  const parts = accelerator.split('+').map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  const modifiers = new Set();
  let key = null;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'commandorcontrol' || lower === 'cmdorctrl') modifiers.add('CommandOrControl');
    else if (lower === 'control' || lower === 'ctrl') modifiers.add('Control');
    else if (lower === 'alt' || lower === 'option') modifiers.add('Alt');
    else if (lower === 'shift') modifiers.add('Shift');
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command') modifiers.add('Meta');
    else if (lower === 'super') modifiers.add('Super');
    else if (part.length === 1) key = part.toUpperCase();
    else if (part.length > 1) key = part.charAt(0).toUpperCase() + part.slice(1);
  }
  if (!key) return null;
  if (key.length === 1 && key.match(/[a-z]/i)) key = key.toUpperCase();

  const ordered = [];
  for (const mod of MODIFIER_ORDER) {
    if (modifiers.has(mod)) ordered.push(mod);
  }
  if (ordered.length === 0) return null;
  return [...ordered, key].join('+');
}

function eventToAccelerator(event) {
  const modifiers = [];
  if (event.ctrlKey) modifiers.push('Control');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (event.metaKey) modifiers.push('Meta');
  if (modifiers.length === 0) return null;

  let key = event.key;
  if (key === ' ') key = 'Space';
  else if (key === 'Enter') key = 'Enter';
  else if (key.length === 1) key = key.toUpperCase();
  if (!key) return null;

  const raw = [...modifiers, key].join('+');
  return normalizeAccelerator(raw);
}

function isValidAccelerator(accelerator) {
  const normalized = normalizeAccelerator(accelerator);
  if (!normalized) return false;
  const parts = normalized.split('+');
  const key = parts[parts.length - 1];
  return VALID_KEY_PATTERN.test(key);
}

function canonicalizeAccelerator(accelerator) {
  return normalizeAccelerator(accelerator);
}

// CommandOrControl is the OS primary modifier: Control on Windows/Linux, Command
// (Meta) on macOS. Two accelerators that differ only by that spelling are the
// same physical key and must compare equal for conflicts and reservations.
function canonicalAcceleratorFor(accelerator, platform = 'darwin') {
  const normalized = normalizeAccelerator(accelerator);
  if (!normalized) return null;
  const primary = platform === 'darwin' ? 'Meta' : 'Control';
  const parts = normalized.split('+');
  const key = parts.pop();
  const modifiers = [...new Set(parts.map((mod) => (mod === 'CommandOrControl' ? primary : mod)))];
  const ordered = MODIFIER_ORDER.filter((mod) => modifiers.includes(mod));
  return [...ordered, key].join('+');
}

function isReservedAccelerator(accelerator, platform = 'darwin') {
  const normalized = canonicalAcceleratorFor(accelerator, platform);
  if (!normalized) return true;
  const reserved = SYSTEM_RESERVED[platform] || [];
  return reserved.some((entry) => canonicalAcceleratorFor(entry, platform) === normalized);
}

// Detects conflicts among a set of shortcut definitions. Returns a map of
// accelerator -> array of ids that share it. Only conflicts (len > 1) are
// included. System-reserved accelerators are also flagged.
function findConflicts(definitions, platform = 'darwin') {
  const byAccelerator = new Map();
  for (const def of definitions) {
    const normalized = canonicalAcceleratorFor(def.accelerator, platform);
    if (!normalized) continue;
    if (!byAccelerator.has(normalized)) byAccelerator.set(normalized, []);
    byAccelerator.get(normalized).push(def.id);
  }
  const conflicts = [];
  for (const [accelerator, ids] of byAccelerator) {
    if (ids.length > 1) {
      conflicts.push({ accelerator, ids, kind: 'duplicate' });
    }
    if (isReservedAccelerator(accelerator, platform)) {
      conflicts.push({ accelerator, ids, kind: 'system' });
    }
  }
  return conflicts;
}

// Validates a proposed remapping. Returns { ok, accelerator, conflicts, error }.
function validateRemap({ id, accelerator, definitions, platform = 'darwin' }) {
  if (!definitions.some(d => d.id === id)) return {ok: false, error: 'Unknown shortcut.'};
  const normalized = normalizeAccelerator(accelerator);
  if (!normalized) return { ok: false, error: 'Not a valid key combination.' };
  if (!isValidAccelerator(normalized)) return { ok: false, error: 'That key is not allowed as a shortcut.' };
  if (isReservedAccelerator(normalized, platform)) {
    return { ok: false, accelerator: normalized, error: 'That shortcut is reserved by the operating system.' };
  }

  const simulated = definitions.map((def) => {
    if (def.id === id) return { ...def, accelerator: normalized };
    return def;
  });

  const conflicts = findConflicts(simulated, platform)
    .filter((conflict) => conflict.ids.includes(id));

  if (conflicts.length > 0) {
    return { ok: false, accelerator: normalized, conflicts, error: conflicts[0].kind === 'duplicate' ? 'That shortcut is already in use.' : 'That shortcut is reserved by the operating system.' };
  }

  return { ok: true, accelerator: normalized, conflicts: [] };
}

// Sanitizes a shortcuts patch. Returns { valid: {id: accelerator}, invalid: [{id, error}] }.
//
// The proposed set is validated as a whole. Checking one entry against the others'
// defaults rejected a straight swap, because each new key still collided with the
// value the other shortcut was about to give up (VR-17).
function sanitizeShortcutsPatch({ patch = {}, defaultDefinitions = [], platform = 'darwin', preferOverrides = false }) {
  const invalid = [];
  const active = {};
  // Defaults that yield to an explicit saved override when a new release
  // introduces an accelerator the user already chose for another action.
  const suppressedDefaults = new Set();

  for (const [id, rawAccelerator] of Object.entries(patch)) {
    if (!defaultDefinitions.some((def) => def.id === id)) {
      invalid.push({ id, error: `Unknown shortcut "${id}".` });
      continue;
    }
    const normalized = normalizeAccelerator(rawAccelerator);
    if (!normalized) {
      invalid.push({ id, error: 'Not a valid key combination.' });
      continue;
    }
    if (!isValidAccelerator(normalized)) {
      invalid.push({ id, error: 'That key is not allowed as a shortcut.' });
      continue;
    }
    if (isReservedAccelerator(normalized, platform)) {
      invalid.push({ id, error: 'That shortcut is reserved by the operating system.' });
      continue;
    }
    active[id] = normalized;
  }

  // Re-check after every rejection: dropping one override puts its default back,
  // which can clear or create a conflict for another entry. Bounded by the number
  // of entries, so this always settles.
  for (let pass = 0; pass <= Object.keys(active).length + defaultDefinitions.length; pass += 1) {
    const simulated = applyShortcuts({ defaultDefinitions, overrides: active })
      .filter((def) => !suppressedDefaults.has(def.id));
    const offenders = new Map();
    for (const conflict of findConflicts(simulated, platform)) {
      // On load, a saved override is a choice the user already made. When it
      // collides with another shortcut's *default*, keep the override and
      // suppress that default instead of silently reassigning the user's key.
      if (preferOverrides && conflict.kind === 'duplicate') {
        const activeIds = conflict.ids.filter((id) => Object.hasOwn(active, id));
        const defaultIds = conflict.ids.filter((id) => defaultDefinitions.some((def) => def.id === id) && !Object.hasOwn(active, id));
        if (activeIds.length === 1 && defaultIds.length > 0) {
          for (const id of defaultIds) suppressedDefaults.add(id);
          continue;
        }
      }
      for (const id of conflict.ids) {
        if (Object.hasOwn(active, id) && !offenders.has(id)) offenders.set(id, conflict.kind);
      }
    }
    if (offenders.size === 0) break;
    for (const [id, kind] of offenders) {
      invalid.push({
        id,
        error: kind === 'duplicate' ? 'That shortcut is already in use.' : 'That shortcut is reserved by the operating system.',
      });
      delete active[id];
    }
  }

  return { valid: active, invalid, suppressedDefaults: [...suppressedDefaults] };
}

// Merges custom shortcut overrides onto default definitions.
function applyShortcuts({ defaultDefinitions = [], overrides = {} }) {
  return defaultDefinitions.map((def) => {
    const override = overrides[def.id];
    if (override) return { ...def, accelerator: override };
    return def;
  });
}

module.exports = {
  normalizeAccelerator,
  canonicalAcceleratorFor,
  eventToAccelerator,
  isValidAccelerator,
  isReservedAccelerator,
  findConflicts,
  validateRemap,
  sanitizeShortcutsPatch,
  applyShortcuts,
  SYSTEM_RESERVED,
};
