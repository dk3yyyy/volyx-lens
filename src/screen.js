// Full-resolution screenshot via desktopCapturer (main process).
// First call triggers the macOS Screen-Recording permission prompt for the app.
const { desktopCapturer, screen } = require('electron');

// Vision providers downscale anything past roughly 1568 px on the long edge, and
// a Retina PNG of a busy screen is several megabytes, so request captures are
// encoded at this cap. Task Context previews pass their own smaller size.
const MAX_LONG_EDGE_PX = 1568;
const REQUEST_JPEG_QUALITY = 70;

function capValue(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

// One scale for both caps. Applying the long-edge scale on top of maxWidth
// shrank a 3840x2160 capture to 522px wide instead of 1280px when both were
// supplied, so request and encode share this single calculation.
function captureScale(width, height, { maxWidth = 0, maxLongEdge = 0 } = {}) {
  const safeWidth = Math.max(1, Number(width) || 0);
  const safeHeight = Math.max(1, Number(height) || 0);
  let scale = 1;
  const widthCap = capValue(maxWidth);
  const longEdgeCap = capValue(maxLongEdge);
  if (widthCap) scale = Math.min(scale, widthCap / safeWidth);
  if (longEdgeCap) scale = Math.min(scale, longEdgeCap / Math.max(safeWidth, safeHeight));
  return Math.max(0, Math.min(1, scale));
}

function scaledSize(width, height, caps = {}) {
  const safeWidth = Math.max(1, Number(width) || 0);
  const safeHeight = Math.max(1, Number(height) || 0);
  const scale = captureScale(safeWidth, safeHeight, caps);
  return {
    scale,
    width: Math.max(1, Math.floor(safeWidth * scale)),
    height: Math.max(1, Math.floor(safeHeight * scale)),
  };
}

/**
 * Downscale a NativeImage to the long-edge cap (never upscale) and encode it.
 * Duck-typed on getSize / resize / toJPEG / toDataURL so it is unit-testable
 * without a display.
 */
function encodeCapture(img, { maxWidth = 0, maxLongEdge = MAX_LONG_EDGE_PX, format = 'png', quality = 80 } = {}) {
  const { width, height } = img.getSize();
  const target = scaledSize(width, height, { maxWidth, maxLongEdge });
  let out = img;
  if (target.scale < 1) {
    // Resize on the long edge only so the image keeps its aspect ratio exactly;
    // the other dimension follows from the same scale.
    out = width >= height
      ? img.resize({ width: target.width, quality: 'best' })
      : img.resize({ height: target.height, quality: 'best' });
  }
  if (format === 'jpeg') {
    const jpeg = out.toJPEG(Math.max(1, Math.min(100, Math.floor(quality))));
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  }
  return out.toDataURL(); // data:image/png;base64,...
}

async function captureScreenshot({ maxWidth = null, maxLongEdge = null, format = 'png', quality = 80, displayId = null } = {}) {
  const displays = screen.getAllDisplays();
  const selected = displayId == null
    ? screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    : displays.find((display) => String(display.id) === String(displayId));
  if (!selected) throw new Error('The intended display is unavailable; capture was canceled.');
  const { width, height } = selected.size;
  const scale = selected.scaleFactor || 1;
  const nativeWidth = Math.max(1, Math.floor(width * scale));
  const nativeHeight = Math.max(1, Math.floor(height * scale));
  // Size the capture up front so a 5K display is never encoded at native size.
  const widthCap = capValue(maxWidth);
  const longEdgeCap = capValue(maxLongEdge);
  const requested = scaledSize(nativeWidth, nativeHeight, { maxWidth: widthCap, maxLongEdge: longEdgeCap });
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: requested.width, height: requested.height },
  });
  if (!sources.length) return null;
  const source = sources.find((item) => String(item.display_id) === String(selected.id));
  if (!source) throw new Error('The intended display is unavailable; capture was canceled.');
  const img = source.thumbnail;
  if (!img || img.isEmpty()) return null;
  return encodeCapture(img, { maxWidth: widthCap, maxLongEdge: longEdgeCap, format, quality });
}

module.exports = { captureScreenshot, encodeCapture, captureScale, scaledSize, MAX_LONG_EDGE_PX, REQUEST_JPEG_QUALITY };
