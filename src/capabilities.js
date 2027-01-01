function planScreenInput({ mode, needsScreen, supportsVision, providerLabel = 'This provider', hasConversation = true }) {
  if (!needsScreen) return { capture: false, error: null, notice: null };
  if (supportsVision) return { capture: true, error: null, notice: null };

  if (mode === 'leetcode' || mode === 'ask' || mode === 'assist-screen') {
    return {
      capture: false,
      error: `${providerLabel} is text-only. Choose a vision-capable provider to use screen context for this request.`,
      notice: null,
    };
  }

  if (!hasConversation) {
    return {
      capture: false,
      error: `${providerLabel} is text-only and there is no conversation yet. Pick a vision-capable provider for screen context, or start Listening and ask again.`,
      notice: null,
    };
  }

  return {
    capture: false,
    error: null,
    notice: `${providerLabel} is text-only, so Volyx Lens will continue without a screenshot.`,
  };
}

module.exports = { planScreenInput };
