// Whole-page thumbnail geometry. Pure math shared by the viewer
// (renderer/app.js) and the Node selftest, so the fit rules are tested across
// page sizes, rotations and display scales without a browser.

// CSS px. The sidebar is a fixed 168 px column; 146 px is the widest a
// thumbnail box can be, and these limits keep every page visible inside it.
export const THUMB_BOX_WIDTH = 146;
export const THUMB_MAX_HEIGHT = 200;
// Ultra-wide pages (for example a 20:1 banner) still get a visible box.
export const THUMB_MIN_HEIGHT = 28;
export const THUMB_MAX_PIXEL_RATIO = 2;

// Display scaling: 1x, 1.25x, 1.5x, 2x. Never below 1 so small boxes keep
// enough pixels, never above 2 so a 4K screen cannot make huge bitmaps.
export function thumbPixelRatio(devicePixelRatio) {
  const value = Number(devicePixelRatio);
  return Math.min(
    THUMB_MAX_PIXEL_RATIO,
    Math.max(1, Number.isFinite(value) && value > 0 ? value : 1)
  );
}

// Rotated display size of a page whose width/height are already in display
// units. /Rotate 90 and 270 swap the axes, exactly as PDF.js does.
export function rotatedPageSize(width, height, rotation) {
  const angle = (((Math.round(Number(rotation) || 0) % 360) + 360) % 360);
  return angle === 90 || angle === 270
    ? { width: height, height: width }
    : { width, height };
}

// Rotated display size of a MediaBox/CropBox rectangle ([x0, y0, x1, y1]),
// including /UserUnit. Negative or reversed corners are normalized.
export function rotatedBoxDimensions(box, rotation = 0, userUnit = 1) {
  const values = Array.isArray(box) && box.length === 4 ? box.map(Number) : [];
  const valid = values.length === 4 && values.every(Number.isFinite);
  const x0 = valid ? Math.min(values[0], values[2]) : 0;
  const y0 = valid ? Math.min(values[1], values[3]) : 0;
  const x1 = valid ? Math.max(values[0], values[2]) : 612;
  const y1 = valid ? Math.max(values[1], values[3]) : 792;
  const unit = Number.isFinite(Number(userUnit)) && Number(userUnit) > 0 ? Number(userUnit) : 1;
  const width = Math.max(1e-6, Math.min(1e12, (x1 - x0) * unit));
  const height = Math.max(1e-6, Math.min(1e12, (y1 - y0) * unit));
  return rotatedPageSize(width, height, rotation);
}

// Size a thumbnail for one page.
//
// pageWidth/pageHeight are the page's real rotated display size at scale 1
// (MediaBox, not CropBox, and not the main view zoom). The result gives:
// - boxHeight: the CSS box height for a 146 px wide box, clamped so tiny
//   shapes stay usable and very tall pages stay inside the strip;
// - bitmapWidth/bitmapHeight: integer bitmap pixels inside the same limits
//   and at the requested display scale, with the page ratio kept as close as
//   whole pixels allow;
// - scale: a single uniform scale for the PDF.js viewport so the rendered
//   page is never larger than the bitmap. viewportWidth/Height are the exact
//   rendered page size; both are <= the bitmap, so nothing is clipped.
export function planThumbFit(pageWidth, pageHeight, pixelRatio = 1, limits = {}) {
  const w = Number.isFinite(Number(pageWidth)) && Number(pageWidth) > 0 ? Number(pageWidth) : 612;
  const h = Number.isFinite(Number(pageHeight)) && Number(pageHeight) > 0 ? Number(pageHeight) : 792;
  const width = Math.min(1e12, Math.max(1e-6, w));
  const height = Math.min(1e12, Math.max(1e-6, h));
  const ratio = thumbPixelRatio(pixelRatio);
  const boxWidth = Number.isFinite(Number(limits.width)) && Number(limits.width) > 0
    ? Number(limits.width)
    : THUMB_BOX_WIDTH;
  const maxBoxHeight = Number.isFinite(Number(limits.maxHeight)) && Number(limits.maxHeight) > 0
    ? Number(limits.maxHeight)
    : THUMB_MAX_HEIGHT;
  const minBoxHeight = Number.isFinite(Number(limits.minHeight)) && Number(limits.minHeight) > 0
    ? Math.min(Number(limits.minHeight), maxBoxHeight)
    : THUMB_MIN_HEIGHT;
  const aspect = width / height;

  const naturalBoxHeight = boxWidth / aspect;
  const boxHeight = Math.min(maxBoxHeight, Math.max(minBoxHeight, naturalBoxHeight));
  const heightClamped = Math.abs(boxHeight - naturalBoxHeight) > 1e-9;

  const maxW = Math.max(1, Math.floor(boxWidth * ratio));
  const maxH = Math.max(1, Math.floor(maxBoxHeight * ratio));
  let bitmapWidth;
  let bitmapHeight;
  if (aspect >= 1) {
    bitmapHeight = Math.max(1, Math.min(maxH, Math.round(maxW / aspect)));
    bitmapWidth = Math.max(1, Math.min(maxW, Math.round(bitmapHeight * aspect)));
  } else {
    bitmapWidth = Math.max(1, Math.min(maxW, Math.round(maxH * aspect)));
    bitmapHeight = Math.max(1, Math.min(maxH, Math.round(bitmapWidth / aspect)));
  }

  // One uniform scale for both axes: the page's rendered rectangle fits inside
  // the bitmap, with no cropping to the crop box and no zoom from the viewer.
  const scale = Math.min(bitmapWidth / width, bitmapHeight / height);
  return {
    pageWidth: width,
    pageHeight: height,
    aspect,
    pixelRatio: ratio,
    boxWidth,
    minBoxHeight,
    maxBoxHeight,
    naturalBoxHeight,
    boxHeight,
    heightClamped,
    bitmapWidth,
    bitmapHeight,
    scale,
    viewportWidth: width * scale,
    viewportHeight: height * scale,
  };
}

// Where a bitmap lands inside a box with `object-fit: contain`, with the
// bitmap centered. fits must always be true: that is the whole-page guard.
export function containRect(bitmapWidth, bitmapHeight, boxWidth, boxHeight) {
  const bw = Math.max(1e-9, Number(bitmapWidth) || 0);
  const bh = Math.max(1e-9, Number(bitmapHeight) || 0);
  const w = Math.max(0, Number(boxWidth) || 0);
  const h = Math.max(0, Number(boxHeight) || 0);
  const scale = Math.min(w / bw, h / bh);
  const width = bw * scale;
  const height = bh * scale;
  return {
    x: (w - width) / 2,
    y: (h - height) / 2,
    width,
    height,
    scale,
    fits: width <= w + 1e-6 && height <= h + 1e-6 && width > 0 && height > 0,
  };
}
