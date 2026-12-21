'use strict';

// Read the physical page boxes from a PDF so the thumbnail strip can show the
// whole MediaBox. PDF.js exposes only `view` (CropBox clipped to MediaBox), so
// a page with a small CropBox would otherwise be drawn cropped in the strip.
// pdf-lib resolves inherited page-tree entries; failures are reported to the
// caller so the viewer can fall back to PDF.js's view.

const { PDFDocument } = require('pdf-lib');

const LOAD_OPTS = {
  updateMetadata: false,
  throwOnInvalidObject: false,
  ignoreEncryption: true,
};

function normalizeBox(rect) {
  if (!rect) return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  const x0 = Math.min(x, x + width);
  const y0 = Math.min(y, y + height);
  const x1 = Math.max(x, x + width);
  const y1 = Math.max(y, y + height);
  if (!(x1 > x0) || !(y1 > y0)) return null;
  return [x0, y0, x1, y1];
}

async function readPageBoxes(bytes) {
  if (!bytes || typeof bytes.length !== 'number' || bytes.length === 0) {
    throw new Error('Missing PDF bytes');
  }
  const doc = await PDFDocument.load(bytes, LOAD_OPTS);
  return doc.getPages().map((page) => {
    let mediaBox = null;
    let cropBox = null;
    try {
      mediaBox = normalizeBox(page.getMediaBox());
    } catch {
      /* an unreadable MediaBox falls back to PDF.js in the viewer */
    }
    try {
      cropBox = normalizeBox(page.getCropBox());
    } catch {
      /* optional: only used by the smoke test to prove CropBox is ignored */
    }
    return { mediaBox, cropBox };
  });
}

module.exports = { readPageBoxes, normalizeBox };
