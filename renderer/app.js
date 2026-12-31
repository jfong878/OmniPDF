import * as pdfjsLib from '/vendor/build/pdf.mjs';
import {
  THUMB_BOX_WIDTH,
  THUMB_MAX_HEIGHT,
  THUMB_MIN_HEIGHT,
  thumbPixelRatio,
  rotatedBoxDimensions,
  planThumbFit,
  containRect,
} from './thumb-fit.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/build/pdf.worker.mjs';

const CMAP_URL = '/vendor/cmaps/';
const STANDARD_FONTS = '/vendor/standard_fonts/';
const WASM_URL = '/vendor/wasm/';
const ICC_URL = '/vendor/iccs/';
const MIN_SCALE = 0.25;
const MAX_SCALE = 5;
const DEFAULT_SCALE = 1.15;
const DPR = Math.min(window.devicePixelRatio || 1, 2);
const MAX_CANVAS_PIXELS = 8_000_000;
const MAX_CANVAS_SIDE = 8192;
const MAX_PRINT_PIXELS = 12_000_000;
const PRINT_DPI = 150;
const EAGER_RENDER_LIMIT = 4;
// Pages within this distance of the viewport stay rendered: the
// IntersectionObserver pre-renders them, and it only fires again when a page
// crosses this margin.
const RENDER_MARGIN = 700;
const HISTORY_LIMIT = 40;
const BUILD_TAG = 'build-14';


const IDS = [
  'btn-open', 'btn-save', 'btn-saveas', 'btn-print', 'btn-undo', 'btn-redo', 'btn-prev', 'btn-next',
  'page-input', 'page-total',
  'btn-zoom-out', 'btn-zoom-in', 'btn-fit', 'btn-fit-page', 'btn-actual', 'zoom-label',
  'btn-fullscreen',
  'pages', 'viewer', 'sidebar', 'thumbs', 'search', 'search-count', 'btn-find-prev', 'btn-find-next',
  'status-file', 'status-msg', 'btn-rotate', 'btn-delete-page', 'btn-extract',
  'btn-ocr', 'btn-sign', 'dlg-sign', 'sign-name', 'sign-reason', 'sign-location',
  'sign-pad', 'sign-pad-hint', 'sign-clear', 'sign-import', 'sign-file', 'sign-save',
  'sign-status', 'sign-saved-list', 'sign-place-hint', 'sign-place-bar', 'sign-place-confirm',
  'sign-place-cancel',
  'dlg-ocr',
  'ocr-scope', 'ocr-lang', 'dlg-text', 'text-value', 'dlg-cert', 'cert-body',
  'dlg-props', 'props-body', 'props-path', 'props-reveal',
  'tabs', 'btn-new-tab', 'dlg-confirm', 'confirm-text', 'dlg-signedit',
  'update-banner', 'update-text', 'update-action', 'update-dismiss', 'btn-update',
  'dlg-update', 'update-confirm-text', 'recent-files', 'recent-list', 'recent-clear',
  'print-root',
  'draw-options', 'ink-colors', 'ink-widths', 'ink-preview', 'ink-color-custom',
  'text-options', 'text-colors', 'text-fonts', 'text-sizes', 'text-preview', 'text-color-custom',
];

const el = {};
for (const id of IDS) el[id] = document.getElementById(id);

/* ------------------------------------------------------------------- tabs */

// One tab per open document. Only the active tab owns elements in the shared
// viewer/sidebar; switching tears the page DOM down and rebuilds it from that
// tab's own state so render callbacks always work against live elements.
let tabs = [];
let state = null; // active tab, or null when no document is open
let tool = 'select';

const INK_COLORS = [
  { value: '#111827', name: 'Black' },
  { value: '#e0453e', name: 'Red' },
  { value: '#f59e0b', name: 'Orange' },
  { value: '#10b981', name: 'Green' },
  { value: '#3b82f6', name: 'Blue' },
  { value: '#8b5cf6', name: 'Purple' },
  { value: '#ec4899', name: 'Pink' },
];
const INK_WIDTHS = [
  { value: 1.5, name: 'Fine' },
  { value: 2.5, name: 'Medium' },
  { value: 4, name: 'Bold' },
  { value: 7, name: 'Heavy' },
];
const INK_COLOR_KEY = 'omnipdf.ink.color';
const INK_WIDTH_KEY = 'omnipdf.ink.width';
const ink = { color: '#e0453e', width: 2.5, open: false };
// Preview fonts stay metric-compatible with the PDF fonts used in
// src/core/edit.js so notes keep the same size and width after saving.
const TEXT_FONTS = {
  sans: { label: 'Sans', css: 'Arial, Helvetica, sans-serif', weight: 400 },
  bold: { label: 'Bold', css: 'Arial, Helvetica, sans-serif', weight: 700 },
  serif: { label: 'Serif', css: '"Times New Roman", Times, serif', weight: 400 },
  mono: { label: 'Mono', css: '"Courier New", Courier, monospace', weight: 400 },
};
const TEXT_COLOR_KEY = 'omnipdf.text.color';
const TEXT_FONT_KEY = 'omnipdf.text.font';
const TEXT_SIZE_KEY = 'omnipdf.text.size';
const textStyle = { color: '#111827', font: 'sans', size: 12, open: false };
let tabSeq = 0;
let allowUnload = false;
let scaleRenderTimer = null;
let pinch = null;
let wheelZoom = null;
// Page renders in flight. Thumbnail decoding yields to them: a page the reader
// is looking at must not wait behind the strip.
let pageRenders = 0;
let printBusy = false;
let printUrls = [];

const SIGN_PAD_W = 700;
const SIGN_PAD_H = 200;
const SIGNATURE_MAX_BYTES = 5 * 1024 * 1024;
const sigPad = {
  ctx: null,
  dpr: 1,
  drawing: false,
  selectedId: null,
  saved: [],
};

function createTab() {
  tabSeq += 1;
  return {
    id: `tab-${tabSeq}`,
    bytes: null,
    filePath: null,
    fileName: null,
    pdf: null,
    pageOrder: [],
    originalCount: 0,
    rotations: {},
    annotations: [],
    selected: null,
    formValues: {},
    pageEls: new Map(),
    thumbEls: new Map(),
    // PDF boxes from the main process (MediaBox/CropBox) and the last rotated
    // page size used for each thumbnail box. thumbBases is keyed by page idx.
    pageBoxes: null,
    thumbBases: new Map(),
    textItems: new Map(),
    searchHits: [],
    searchActive: 0,
    searchQuery: '',
    searchToken: 0,
    searchTimer: null,
    pageWidth: null,
    scale: DEFAULT_SCALE,
    layoutScale: DEFAULT_SCALE,
    current: 0,
    dirty: false,
    nextId: 1,
    signMode: false,
    signPlacement: null,
    signDraft: null,
    history: { entries: [], index: -1, busy: false },
    drag: null,
    io: null,
    scrollTop: 0,
    positionTimer: null,
    trackPosition: false,
    pendingPosition: null,
    closed: false,
    ui: null,
  };
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const hasDoc = (s) => Boolean(s && s.pdf);

// Browser windows that are occluded or minimised can pause
// requestAnimationFrame. Layout only needs one frame to settle, so fall back to
// a timer instead of leaving zoom (and the smoke run) waiting forever.
function nextFrame(timeout = 200) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      resolve();
    };
    const frame = window.requestAnimationFrame(finish);
    const timer = window.setTimeout(finish, timeout);
  });
}

function pdfLoadOptions(bytes) {
  return {
    data: bytes.slice(),
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: STANDARD_FONTS,
    wasmUrl: WASM_URL,
    iccUrl: ICC_URL,
    isEvalSupported: false,
    useSystemFonts: true,
  };
}

function setMsg(message) {
  el['status-msg'].textContent = message || '';
}

function setMsgFor(s, message) {
  if (s === state) setMsg(message);
}

function updateTitle() {
  if (!state) {
    document.title = 'OmniPDF';
    el['status-file'].textContent = 'No document';
    return;
  }
  const name = state.fileName || 'Untitled';
  document.title = `${state.dirty ? '• ' : ''}${name} — OmniPDF`;
  el['status-file'].textContent = state.filePath || (hasDoc(state) ? name : 'No document');
}

function setDirty(s, value) {
  s.dirty = value;
  updateTabLabel(s);
  if (s === state) updateTitle();
}

/* --------------------------------------------------------------- history */

// A snapshot holds the document state, but not copies of the PDF bytes: byte
// arrays are immutable here and snapshots reuse the same reference. Signed and
// OCR states therefore restore the exact bytes from that point in history.
function snapshotTab(s) {
  return {
    bytes: s.bytes,
    pageOrder: s.pageOrder.slice(),
    originalCount: s.originalCount,
    rotations: { ...s.rotations },
    annotations: structuredClone(s.annotations),
    formValues: { ...s.formValues },
    nextId: s.nextId,
    current: s.current,
    dirty: s.dirty,
    signDraft: s.signDraft ? structuredClone(s.signDraft) : null,
  };
}

function historyStateMatches(a, b) {
  return (
    a.bytes === b.bytes &&
    a.originalCount === b.originalCount &&
    a.nextId === b.nextId &&
    JSON.stringify({
      pageOrder: a.pageOrder,
      rotations: a.rotations,
      annotations: a.annotations,
      formValues: a.formValues,
      signDraft: a.signDraft,
    }) ===
      JSON.stringify({
        pageOrder: b.pageOrder,
        rotations: b.rotations,
        annotations: b.annotations,
        formValues: b.formValues,
        signDraft: b.signDraft,
      })
  );
}

function updateHistoryButtons(s) {
  const undo = el['btn-undo'];
  const redo = el['btn-redo'];
  if (!undo || !redo) return;
  const h = s && s.history;
  const idle = Boolean(s && s === state && h && !h.busy);
  const canUndo = Boolean(idle && h.index > 0);
  const canRedo = Boolean(idle && h.index >= 0 && h.index < h.entries.length - 1);
  undo.disabled = !canUndo;
  redo.disabled = !canRedo;
  undo.title = canUndo
    ? `Back — undo ${h.entries[h.index].label || 'edit'}`
    : 'Back — no earlier PDF state';
  redo.title = canRedo
    ? `Forward — redo ${h.entries[h.index + 1].label || 'edit'}`
    : 'Forward — no later PDF state';
}

function resetHistory(s) {
  if (!s) return;
  s.history = hasDoc(s)
    ? { entries: [snapshotTab(s)], index: 0, busy: false }
    : { entries: [], index: -1, busy: false };
  updateHistoryButtons(s);
}

function syncHistoryCurrent(s) {
  const h = s && s.history;
  if (!h || !hasDoc(s)) {
    resetHistory(s);
    return;
  }
  if (h.index < 0 || !h.entries[h.index]) {
    resetHistory(s);
    return;
  }
  const snap = snapshotTab(s);
  const previous = h.entries[h.index];
  snap.label = previous.label || 'Edit';
  snap.coalesceKey = previous.coalesceKey || null;
  snap.droppedPlacement = previous.droppedPlacement || null;
  snap.time = Date.now();
  h.entries[h.index] = snap;
  updateHistoryButtons(s);
}

function pushHistory(s, options = {}) {
  const h = s && s.history;
  if (!h || !hasDoc(s) || s.closed || h.busy) return;

  const snap = snapshotTab(s);
  snap.label = options.label || 'Edit';
  snap.coalesceKey = options.coalesceKey || null;
  snap.time = Date.now();

  const current = h.index >= 0 ? h.entries[h.index] : null;
  if (current && historyStateMatches(current, snap)) {
    current.dirty = snap.dirty;
    current.current = snap.current;
    updateHistoryButtons(s);
    return;
  }

  // A new edit after going back invalidates the forward branch.
  if (h.index < h.entries.length - 1) h.entries.splice(h.index + 1);

  const last = h.index >= 0 ? h.entries[h.index] : null;
  if (
    options.coalesceKey &&
    last &&
    last.coalesceKey === options.coalesceKey &&
    snap.time - last.time < 900
  ) {
    snap.label = options.label || last.label || 'Edit';
    h.entries[h.index] = snap;
  } else {
    h.entries.push(snap);
    h.index = h.entries.length - 1;
    if (h.entries.length > HISTORY_LIMIT) {
      h.entries.splice(0, h.entries.length - HISTORY_LIMIT);
      h.index = h.entries.length - 1;
    }
  }
  updateHistoryButtons(s);
}

function updateTabLabel(tab) {
  if (!tab || !tab.ui) return;
  tab.ui.label.textContent = tab.fileName || 'Untitled';
  tab.ui.dot.hidden = !tab.dirty;
  tab.ui.root.title = tab.filePath || tab.fileName || 'Untitled';
  tab.ui.root.classList.toggle('is-active', tab === state);
}

function makeTabUi(tab) {
  const root = document.createElement('div');
  root.className = 'tab';
  root.setAttribute('role', 'tab');
  root.tabIndex = 0;

  const label = document.createElement('span');
  label.className = 'tab-label';

  const dot = document.createElement('span');
  dot.className = 'tab-dot';
  dot.textContent = '\u2022';
  dot.hidden = true;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'tab-close';
  close.textContent = '\u00d7';
  close.title = 'Close tab (Ctrl+W)';

  root.append(label, dot, close);
  root.addEventListener('mousedown', (ev) => {
    if (ev.button === 1) {
      ev.preventDefault();
      closeTab(tab);
    } else if (ev.button === 0) {
      activateTab(tab);
    }
  });
  root.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      activateTab(tab);
    }
  });
  close.addEventListener('mousedown', (ev) => ev.stopPropagation());
  close.addEventListener('click', (ev) => {
    ev.stopPropagation();
    closeTab(tab);
  });

  el.tabs.appendChild(root);
  tab.ui = { root, label, dot, close };
  updateTabLabel(tab);
}

function newTab() {
  const tab = createTab();
  tabs.push(tab);
  makeTabUi(tab);
  activateTab(tab);
  return tab;
}

function activateTab(tab) {
  if (!tab || tab.closed) return Promise.resolve();
  if (tab === state) {
    syncChrome(tab);
    return Promise.resolve();
  }

  const prev = state;
  cancelWheelZoom();
  if (prev) {
    flushReadingPosition(prev);
    prev.scrollTop = el.viewer.scrollTop;
    if (prev.io) {
      prev.io.disconnect();
      prev.io = null;
    }
    if (prev.signPlacement) clearSignPlacement(prev);
    for (const entry of prev.pageEls.values()) releasePageData(entry.page);
    prev.pageEls.clear();
    prev.thumbEls.clear();
    prev.drag = null;
    prev.signMode = false;
  }
  document.body.classList.remove('sign-mode');
  el['btn-sign'].classList.remove('is-active');

  state = tab;
  for (const t of tabs) {
    if (t.ui) t.ui.root.classList.toggle('is-active', t === tab);
  }

  el.pages.innerHTML = '';
  el.thumbs.innerHTML = '';
  el.viewer.scrollTop = 0;
  syncChrome(tab);
  syncSignBars(tab);

  if (tab.pdf) {
    return buildPages(tab)
      .then(async () => {
        if (state !== tab) return;
        // A load that finished in the background skipped the viewer build, so
        // its saved place is still pending; apply it now, once.
        if (!applyPendingPosition(tab)) {
          el.viewer.scrollTop = tab.scrollTop || 0;
          updateCurrentPage(tab);
        }
        revealThumb(tab);
        await fitActivePageToFullscreen(tab);
        tab.trackPosition = Boolean(tab.filePath);
        const count = tab.pageOrder.length;
        setMsg(`${count} page${count === 1 ? '' : 's'}`);
      })
      .catch(() => {});
  }
  setMsg('');
  return Promise.resolve();
}

function confirmDiscard(name) {
  el['confirm-text'].textContent =
    `Close “${name || 'Untitled'}” without saving? Changes that were not saved will be lost.`;
  return openDialog(el['dlg-confirm']);
}

async function closeTab(tab) {
  const target = tab || state;
  if (!target || target.closed) return;

  if (target.dirty) {
    const ok = await confirmDiscard(target.fileName);
    if (!ok) return;
  }

  const pos = tabs.indexOf(target);
  if (pos < 0) return;
  const wasActive = target === state;

  flushReadingPosition(target);
  target.closed = true;
  if (target.signPlacement) clearSignPlacement(target);
  tabs.splice(pos, 1);
  if (target.ui) {
    target.ui.root.remove();
    target.ui = null;
  }
  if (target.io) {
    target.io.disconnect();
    target.io = null;
  }
  try {
    if (target.pdf) await target.pdf.destroy();
  } catch {
    /* ignore */
  }

  if (!wasActive) return;

  state = null;
  target.pageEls.clear();
  target.thumbEls.clear();
  el.pages.innerHTML = '';
  el.thumbs.innerHTML = '';
  document.body.classList.remove('sign-mode');
  el['btn-sign'].classList.remove('is-active');
  syncSignBars(state);

  const next = tabs[Math.min(pos, tabs.length - 1)] || null;
  cancelWheelZoom();
  if (next) {
    activateTab(next);
  } else {
    syncChrome(null);
    setMsg('');
    refreshRecentFiles();
  }
}

function cycleTabs(delta) {
  if (tabs.length < 2) return;
  const pos = tabs.indexOf(state);
  if (pos < 0) return;
  activateTab(tabs[(pos + delta + tabs.length) % tabs.length]);
}

function setZoomLabel(scale) {
  el['zoom-label'].value = `${Math.round(scale * 100)}%`;
}

function syncChrome(s) {
  document.body.classList.toggle('has-document', hasDoc(s));
  if (!s) {
    el['page-total'].textContent = '/ 0';
    el['page-input'].max = '1';
    el['page-input'].value = '1';
    setZoomLabel(1);
    el['search-count'].textContent = '';
    el.search.value = '';
    syncFindButtons(null);
    updateHistoryButtons(null);
    updateTitle();
    return;
  }
  el['page-total'].textContent = `/ ${s.pageOrder.length}`;
  el['page-input'].max = String(Math.max(1, s.pageOrder.length));
  el['page-input'].value = String(Math.min(s.current + 1, Math.max(1, s.pageOrder.length)));
  setZoomLabel(wheelZoom && wheelZoom.s === s ? wheelZoom.target : s.scale);
  el['search-count'].textContent = s.searchQuery
    ? s.searchHits.length
      ? `${Math.min(s.searchActive + 1, s.searchHits.length)}/${s.searchHits.length}`
      : '0'
    : '';
  el.search.value = s.searchQuery || '';
  syncFindButtons(s);
  updateHistoryButtons(s);
  updateTitle();
}

/* -------------------------------------------------------------- viewports */

// The page's own /Rotate plus any in-app turns. The page view and the
// thumbnail strip must use this exact value so they agree on orientation.
function pageRotation(s, page, idx) {
  return (((page.rotate + (s.rotations[idx] || 0)) % 360) + 360) % 360;
}

function setThumbAspect(thumb, vp) {
  if (!thumb || !vp) return;
  const width = Math.max(1e-6, Number(vp.width) || 0);
  const height = Math.max(1e-6, Number(vp.height) || 0);
  const ratio = `${width} / ${height}`;
  // The box carries the page's rotated aspect ratio, so its height follows
  // the sidebar width at every window size. The canvas carries the same ratio
  // and shrinks inside the box; min/max height keep tiny, very wide and very
  // tall pages inside the strip. The limits live here and nowhere else.
  thumb.style.aspectRatio = ratio;
  thumb.style.minHeight = `${THUMB_MIN_HEIGHT}px`;
  thumb.style.maxHeight = `${THUMB_MAX_HEIGHT}px`;
  const canvas = thumb.querySelector('canvas');
  if (canvas) canvas.style.aspectRatio = ratio;
}

// Record the page's real rotated display size for a thumbnail and apply it to
// the box and canvas. Called on build, rotate, re-render and window resize.
function applyThumbBase(s, idx, thumb, base) {
  if (!thumb || !base) return;
  if (s && s.thumbBases) s.thumbBases.set(idx, { width: base.width, height: base.height });
  setThumbAspect(thumb, base);
}

// Whole-page thumbnail viewport: the /MediaBox box read by the main process,
// rotated by the page's own /Rotate plus any in-app rotation. The CropBox that
// PDF.js uses for `page.view` is deliberately ignored, so a small CropBox can
// never crop a thumbnail. Falls back to the PDF.js view when boxes are absent
// or unreadable (for example a PDF pdf-lib cannot parse).
function thumbBaseViewport(s, page, idx, rotation) {
  const native = page.getViewport({ scale: 1, rotation });
  const info = s && s.pageBoxes ? s.pageBoxes[idx] : null;
  const box = info && Array.isArray(info.mediaBox) ? info.mediaBox.map(Number) : null;
  if (
    box &&
    box.length === 4 &&
    box.every(Number.isFinite) &&
    box[2] > box[0] &&
    box[3] > box[1]
  ) {
    try {
      const Viewport = native.constructor;
      const userUnit = Number.isFinite(page.userUnit) && page.userUnit > 0 ? page.userUnit : 1;
      const viewport = new Viewport({ viewBox: box, userUnit, scale: 1, rotation });
      if (viewport.width > 0 && viewport.height > 0) return viewport;
    } catch {
      /* fall back to the PDF.js view */
    }
  }
  return native;
}

function scaleThumbViewport(base, scale) {
  try {
    if (typeof base.clone === 'function') return base.clone({ scale });
  } catch {
    /* rebuild below */
  }
  const Viewport = base.constructor;
  return new Viewport({
    viewBox: base.viewBox,
    userUnit: base.userUnit || 1,
    scale,
    rotation: base.rotation,
  });
}

async function getThumbBaseViewport(s, idx) {
  const page = await s.pdf.getPage(idx + 1);
  const rotation = pageRotation(s, page, idx);
  return { page, rotation, base: thumbBaseViewport(s, page, idx, rotation) };
}

async function getViewport(s, idx, scale = s.scale) {
  const page = await s.pdf.getPage(idx + 1);
  const rotation = pageRotation(s, page, idx);
  // Each page uses its own width factor so mixed Letter/A4/scan pages all
  // occupy the same on-screen width at every document zoom level.
  const native = page.getViewport({ scale: 1, rotation });
  const widthScale = s.pageWidth ? s.pageWidth / Math.max(1, native.width) : 1;
  return page.getViewport({ scale: scale * widthScale, rotation });
}

/* ------------------------------------------------------------ open/reload */

// Horizontal room for a page: the viewer width minus the pages' 20px side
// padding and the scrollbar gutter.
function availablePageWidth() {
  return Math.max(0, el.viewer.clientWidth - 56);
}

async function openBytes(s, bytes, name, filePath, options = {}) {
  if (!s || s.closed) return;
  const {
    history = 'reset',
    dirty = false,
    build = true,
    position = null,
    keepSignDraft = false,
  } = options;
  // A rebuild keeps page indices in their display positions, so a pending
  // signature has to travel with its page instead of its old index.
  const draftPos =
    keepSignDraft && s.signDraft ? s.pageOrder.indexOf(s.signDraft.page) : -1;
  if (position) {
    // Defer the restore until this tab owns the viewer again. Switching tabs
    // mid-load skips the build here, so the place must travel with the tab.
    s.pendingPosition = position;
    s.trackPosition = false;
  }
  setMsgFor(s, 'Loading…');

  // Read the page boxes in the main process while PDF.js parses the file. A
  // failure returns null and thumbnails fall back to the PDF.js view.
  const boxesPromise =
    window.omnipdf && typeof window.omnipdf.pageBoxes === 'function'
      ? window.omnipdf.pageBoxes({ bytes }).catch(() => null)
      : Promise.resolve(null);
  const doc = await pdfjsLib.getDocument(pdfLoadOptions(bytes)).promise;

  // Give every newly opened document the same on-screen page width, whether
  // its pages are Letter, A4, a wide printout or a scanned book. Reloads after
  // signing or OCR keep the zoom the user was already working at.
  if (build && s === state && s.pageWidth == null) {
    try {
      const page = await doc.getPage(1);
      // A tab switch during the await must not apply this fit to another tab.
      if (s === state && !s.closed) {
        const width = page.getViewport({ scale: 1 }).width;
        // Every page is laid out at this first-page width. The opening scale
        // then fits that common width to the viewer, so pages with different
        // native sizes no longer open at different widths.
        s.pageWidth = Math.max(1, width);
        if (!s.pdf && availablePageWidth() > 0) {
          s.scale = clamp(availablePageWidth() / s.pageWidth, MIN_SCALE, MAX_SCALE);
        }
      }
    } catch {
      /* a later render will surface any real PDF error */
    }
  }

  const pageBoxes = await boxesPromise;
  if (s.closed) {
    try {
      await doc.destroy();
    } catch {
      /* ignore */
    }
    return;
  }

  if (s.pdf) {
    try {
      await s.pdf.destroy();
    } catch {
      /* ignore */
    }
  }

  s.pdf = doc;
  s.bytes = bytes;
  s.fileName = name;
  s.filePath = filePath || null;
  s.pageOrder = Array.from({ length: doc.numPages }, (_, i) => i);
  s.pageBoxes = Array.isArray(pageBoxes) && pageBoxes.length === doc.numPages ? pageBoxes : null;
  s.thumbBases = new Map();
  if (s.signDraft) {
    if (keepSignDraft && draftPos >= 0 && draftPos < doc.numPages) {
      s.signDraft.page = draftPos;
    } else {
      s.signDraft = null;
    }
  }
  s.originalCount = doc.numPages;
  s.rotations = {};
  s.annotations = [];
  s.selected = null;
  s.formValues = {};
  s.searchHits = [];
  s.searchActive = 0;
  s.searchQuery = '';
  s.searchToken += 1;
  s.current = 0;
  s.nextId = 1;
  s.signMode = false;
  s.signPlacement = null;
  s.drag = null;
  s.scrollTop = 0;
  s.pageEls.clear();
  s.thumbEls.clear();
  s.textItems.clear();
  updateTabLabel(s);

  if (s === state) {
    document.body.classList.remove('sign-mode', 'placing-signature');
    el['btn-sign'].classList.remove('is-active');
    syncChrome(s);
    syncSignBars(s);
    if (build) {
      await buildPages(s);
      if (s === state) {
        applyPendingPosition(s);
        await fitActivePageToFullscreen(s);
        setMsg(`${doc.numPages} page${doc.numPages === 1 ? '' : 's'}`);
      }
    }
  }
  // Position tracking belongs to the loaded document, not to whichever tab is
  // active right now. A background load is tracked once it is shown again.
  s.trackPosition = Boolean(s.filePath);
  setDirty(s, dirty);
  updateTitle();
  if (history === 'reset') resetHistory(s);
  else if (history === 'sync') syncHistoryCurrent(s);
}

async function restoreHistory(s, targetIndex, options = {}) {
  const h = s && s.history;
  const snap = h && h.entries[targetIndex];
  if (!s || s.closed || !h || h.busy || !snap) return false;

  h.busy = true;
  updateHistoryButtons(s);
  try {
    s.signMode = false;
    clearSignPlacement(s);

    // Only signed, OCR'd, saved or otherwise rewritten documents need a new
    // pdf.js parse. Ordinary edits share the original byte array reference.
    if (s.bytes !== snap.bytes) {
      await openBytes(s, snap.bytes, s.fileName, s.filePath, {
        history: 'none',
        dirty: snap.dirty,
        build: false,
      });
      if (s.closed) return false;
    }

    s.pageOrder = snap.pageOrder.slice();
    s.originalCount = snap.originalCount;
    s.rotations = { ...snap.rotations };
    s.annotations = structuredClone(snap.annotations);
    s.selected = null;
    s.formValues = { ...snap.formValues };
    s.nextId = snap.nextId;
    s.signDraft = snap.signDraft ? structuredClone(snap.signDraft) : null;
    // Undoing a page delete that dropped a pending box brings the box back with
    // the page; without one the box must not survive the restore.
    if (!s.signDraft && options.placement && s.pageOrder.includes(options.placement.page)) {
      s.signPlacement = structuredClone(options.placement);
    }
    s.current = clamp(Number(snap.current) || 0, 0, Math.max(0, s.pageOrder.length - 1));
    s.drag = null;
    s.searchHits = [];
    s.searchActive = 0;
    s.searchQuery = '';
    s.searchToken += 1;
    setDirty(s, snap.dirty);
    h.index = targetIndex;

    await buildPages(s);
    if (s.closed) return false;
    if (s.signPlacement) await layoutPage(s, s.signPlacement.page);
    if (s === state) {
      if (s.signPlacement) el['btn-sign'].classList.add('is-active');
      syncChrome(s);
      syncSignBars(s);
      scrollToPage(s, s.current);
    }
    return true;
  } finally {
    h.busy = false;
    updateHistoryButtons(s);
  }
}

async function undoDocument(s) {
  const h = s && s.history;
  if (!s || s !== state || !h || h.busy || h.index <= 0) return;
  const entry = h.entries[h.index];
  try {
    if (await restoreHistory(s, h.index - 1, { placement: entry.droppedPlacement })) {
      setMsg(`Back: undid ${entry.label || 'edit'}`);
    }
  } catch (err) {
    setMsg(`Could not undo: ${err.message || err}`);
  }
}

async function redoDocument(s) {
  const h = s && s.history;
  if (!s || s !== state || !h || h.busy || h.index >= h.entries.length - 1) return;
  const entry = h.entries[h.index + 1];
  try {
    if (await restoreHistory(s, h.index + 1)) {
      setMsg(`Forward: redid ${entry.label || 'edit'}`);
    }
  } catch (err) {
    setMsg(`Could not redo: ${err.message || err}`);
  }
}

async function buildPages(s) {
  if (s !== state) return;
  el.pages.innerHTML = '';
  el.thumbs.innerHTML = '';
  s.pageEls.clear();
  s.thumbEls.clear();
  s.thumbMarked = null;
  if (s.io) s.io.disconnect();
  s.io = new IntersectionObserver(
    (entries) => {
      if (s !== state) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const idx = Number(entry.target.dataset.idx);
        if (!s.pageEls.has(idx)) continue;
        renderPage(s, idx).catch(() => {});
      }
    },
    { root: el.viewer, rootMargin: `${RENDER_MARGIN}px 0px` }
  );

  for (let pos = 0; pos < s.pageOrder.length; pos += 1) {
    const idx = s.pageOrder[pos];
    const vp = await getViewport(s, idx);
    if (s !== state) return;
    const thumbBase = await getThumbBaseViewport(s, idx);
    if (s !== state) return;

    const baseW = s.pageWidth || vp.width / s.scale;
    const baseH = vp.height / s.scale;
    const div = document.createElement('div');
    div.className = 'page';
    div.dataset.idx = String(idx);
    div.style.width = `${Math.max(1, Math.floor(baseW * s.scale))}px`;
    div.style.height = `${Math.max(1, Math.floor(baseH * s.scale))}px`;
    div.innerHTML =
      '<canvas class="page-canvas"></canvas><div class="text-layer"></div>' +
      '<div class="search-layer"></div><canvas class="anno-layer"></canvas><div class="form-layer"></div>' +
      '<div class="sign-layer"></div><div class="page-error" role="status" hidden></div>';

    // The annotation overlay is only grown to full page resolution for pages
    // near the viewport; far pages keep a 1x1 overlay to save GPU memory.
    const annoPlaceholder = div.querySelector('.anno-layer');
    annoPlaceholder.width = 1;
    annoPlaceholder.height = 1;

    const overlay = div.querySelector('.anno-layer');
    overlay.addEventListener('pointerdown', (ev) => onOverlayDown(s, ev, idx));
    div.addEventListener('pointerdown', (ev) => onPagePointerDown(s, ev, idx), true);

    el.pages.appendChild(div);
    s.pageEls.set(idx, {
      div,
      vp,
      baseW,
      baseH,
      rendered: '',
      renderSeq: 0,
      widgets: [],
      hasBitmap: false,
    });
    s.io.observe(div);

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    thumb.innerHTML = `<canvas></canvas><span class="thumb-label">${pos + 1}</span>`;
    // Reserve the page's real rotated MediaBox aspect ratio before its bitmap
    // exists. Otherwise every thumbnail starts at the canvas default ratio
    // and grows when it renders, reflowing the strip and pushing the active
    // page out of view.
    applyThumbBase(s, idx, thumb, thumbBase.base);
    thumb.addEventListener('click', () => scrollToPage(s, pos));
    el.thumbs.appendChild(thumb);
    s.thumbEls.set(idx, thumb);
  }

  s.layoutScale = s.scale;

  // Don't wait for the IntersectionObserver to make short documents visible.
  // It can be delayed while a window is opening or occluded, leaving newly
  // opened pages looking blank until the user scrolls or resizes. Longer
  // documents still render lazily to avoid holding every page in memory.
  const eagerCount = Math.min(s.pageOrder.length, EAGER_RENDER_LIMIT);
  for (let pos = 0; pos < eagerCount; pos += 1) {
    renderPage(s, s.pageOrder[pos]).catch(() => {});
  }

  // Thumbnails render after the first pages so opening feels immediate.
  window.setTimeout(() => {
    if (s === state) renderThumbs(s).catch(() => {});
  }, 60);
}

const THUMB_WINDOW = 12;
let thumbStripTimer = 0;

// The strip follows the page being read. Refilling is debounced so a scroll
// through a long book refreshes the strip once it stops, not per page.
function scheduleThumbStrip(s) {
  window.clearTimeout(thumbStripTimer);
  thumbStripTimer = window.setTimeout(() => {
    thumbStripTimer = 0;
    if (s === state && hasDoc(s)) renderThumbs(s).catch(() => {});
  }, 200);
}

let thumbRefitTimer = 0;

// Window resize and display-scale changes (moving the window to a screen with
// another scale factor) re-assert every thumbnail box from its page's real
// rotated size. A new pixel ratio also redraws the bitmaps at the new scale.
function scheduleThumbRefit() {
  window.clearTimeout(thumbRefitTimer);
  thumbRefitTimer = window.setTimeout(() => {
    thumbRefitTimer = 0;
    const s = state;
    if (!s || s.closed || !hasDoc(s)) return;
    for (const idx of s.pageOrder) {
      const thumb = s.thumbEls.get(idx);
      const base = s.thumbBases.get(idx);
      if (thumb && base) setThumbAspect(thumb, base);
    }
    // Each thumbnail records the display scale of its bitmap. A new scale
    // redraws the finished ones at device resolution; pages outside the
    // current window redraw at the new scale as they scroll into view.
    const ratio = thumbPixelRatio(window.devicePixelRatio);
    const needsRedraw = [...s.thumbEls.values()].some(
      (thumb) => thumb.dataset.done === '1' && thumb.dataset.dpr !== String(ratio)
    );
    if (needsRedraw) renderThumbs(s).catch(() => {});
    revealThumb(s);
  }, 150);
}

async function renderThumbs(s) {
  if (s !== state || s.closed) return;
  // Bitmaps are drawn at the current display scale (1x to 2x). A finished
  // thumbnail drawn at another scale (the window moved to a screen with a
  // different scale factor) is redrawn; the old bitmap stays until its
  // replacement is ready so nothing flashes blank.
  const pixelRatio = thumbPixelRatio(window.devicePixelRatio);
  // Render the strip around the page being read, outward from it. Queuing
  // every thumbnail of a 1,024-page book put up to two hundred page parses
  // ahead of the page the reader was waiting for, which left that page blank
  // for tens of seconds after a zoom step. Scrolling the strip or jumping to
  // another page fills the window around the new page instead.
  const run = (s.thumbRun = (s.thumbRun || 0) + 1);
  const center = s.current;
  const span = s.pageOrder.length > 200 ? THUMB_WINDOW : s.pageOrder.length;
  // Move the strip to the new page before refilling: a scroll that keeps
  // moving starts a new run and returns from this one early, so waiting for the
  // refill to finish left the strip on the old page for the whole scroll.
  revealThumb(s);
  const order = [];
  for (let offset = 0; offset < span && order.length < span; offset += 1) {
    const forward = center + offset;
    const backward = center - offset;
    if (forward < s.pageOrder.length && !order.includes(forward)) order.push(forward);
    if (backward >= 0 && !order.includes(backward)) order.push(backward);
  }
  for (const pos of order) {
    if (s !== state || s.closed || run !== s.thumbRun) return;
    const idx = s.pageOrder[pos];
    // Let page renders preempt the strip. A thumbnail can wait, a page on
    // screen cannot; only the page being read comes first, because its
    // thumbnail is what the reader is waiting for. The deadline keeps one
    // stuck render from stopping the strip forever.
    if (Math.abs(pos - center) > 1) {
      const deadline = Date.now() + 2000;
      while (pageRenders > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (s !== state || s.closed || run !== s.thumbRun) return;
      }
    }
    const thumb = s.thumbEls.get(idx);
    if (!thumb || (thumb.dataset.done === '1' && thumb.dataset.dpr === String(pixelRatio))) continue;
    try {
      const page = await s.pdf.getPage(idx + 1);
      if (s !== state || s.closed || run !== s.thumbRun) return;
      if (s.thumbEls.get(idx) !== thumb) continue;
      const rotation = pageRotation(s, page, idx);
      // Always derive the fit from the page's real rotated MediaBox. Nothing
      // from the main view scale or a previous box size is reused.
      const base = thumbBaseViewport(s, page, idx, rotation);
      const plan = planThumbFit(base.width, base.height, pixelRatio);
      let vp = scaleThumbViewport(base, plan.scale);
      // Guard: the viewport must never be larger than the bitmap. If the
      // plan ever produced that, shrink the uniform scale and size the bitmap
      // to the exact rendered size instead of clipping the page.
      if (
        !(vp.width > 0) ||
        !(vp.height > 0) ||
        vp.width > plan.bitmapWidth + 0.05 ||
        vp.height > plan.bitmapHeight + 0.05
      ) {
        const safeScale =
          Math.min(
            plan.bitmapWidth / Math.max(base.width, 1e-6),
            plan.bitmapHeight / Math.max(base.height, 1e-6)
          ) * 0.98;
        vp = scaleThumbViewport(base, safeScale > 0 ? safeScale : plan.scale);
      }
      const bitmapWidth = Math.max(plan.bitmapWidth, Math.ceil(vp.width - 0.05));
      const bitmapHeight = Math.max(plan.bitmapHeight, Math.ceil(vp.height - 0.05));
      // Decode into a detached canvas. A rotation or a newer strip run can
      // land while this thumbnail decodes; the stale bitmap must never reach
      // the strip or mark the thumbnail done.
      const offscreen = document.createElement('canvas');
      offscreen.width = Math.max(1, bitmapWidth);
      offscreen.height = Math.max(1, bitmapHeight);
      try {
        await page.render({ canvasContext: offscreen.getContext('2d'), canvas: offscreen, viewport: vp }).promise;
        if (s !== state || s.closed || run !== s.thumbRun) return;
        if (s.thumbEls.get(idx) !== thumb || pageRotation(s, page, idx) !== rotation) continue;
        // Final guard: the rendered page fits inside the bitmap. The CSS
        // (canvas aspect ratio + object-fit: contain) shows the whole bitmap
        // inside the box even when a box is clamped at its min/max height.
        if (!(vp.width <= offscreen.width + 0.01 && vp.height <= offscreen.height + 0.01)) continue;
        const canvas = thumb.querySelector('canvas');
        canvas.width = offscreen.width;
        canvas.height = offscreen.height;
        canvas.getContext('2d').drawImage(offscreen, 0, 0);
        applyThumbBase(s, idx, thumb, base);
        thumb.dataset.dpr = String(pixelRatio);
        thumb.dataset.done = '1';
      } finally {
        offscreen.width = 1;
        offscreen.height = 1;
        releasePageData(page);
      }
      if (s === state && pos === s.current) {
        revealThumb(s);
        // Paint the finished thumbnail onto a page still waiting for its full
        // bitmap, so a high-zoom first render lands as a real page at once
        // instead of a blank one.
        paintPagePreview(s, idx);
      }
    } catch {
      /* non-fatal */
    }
  }
  if (s === state) revealThumb(s);
}

/* ----------------------------------------------------------------- render */

// PDF.js keeps every decoded page image in the page object it returns, and it
// keeps that object for the whole life of the document. A 5104x6592 scanned
// page decodes to about 134 MB, so those caches fill renderer and GPU memory
// while a long scan is read. cleanup() clears the decoded data; the page and
// the document stay usable and reload it on the next render.
function releasePageData(page) {
  if (!page) return;
  try {
    if (typeof page.cleanup === 'function') page.cleanup();
  } catch {
    /* Releasing cached page data is best effort. */
  }
}

// Renders are serialised per page. pdf.js cancels an in-flight render when a
// second one starts on the same canvas, which previously let a caller await a
// render that returned early without building the text/widget layers.
function renderPage(s, idx) {
  const entry = s.pageEls.get(idx);
  if (!entry || !s.pdf) return Promise.resolve();
  paintPagePreview(s, idx);
  pageRenders += 1;
  entry.chain = (entry.chain || Promise.resolve())
    .then(() => doRenderPage(s, idx))
    .catch(() => {})
    .then(() => {
      pageRenders -= 1;
    });
  return entry.chain;
}

function blankCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return;
  // A resized alpha:false canvas is opaque black. Paint it white before the
  // replacement render arrives so a slow high-zoom render never looks like a
  // black page.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 1, 1);
}

// Paint the page's thumbnail into its empty canvas the moment a render is
// asked for. A page the release blanked is a white 1x1 canvas until its
// render lands, so a reader who scrolls or jumps to it would see a blank page
// for as long as the render takes. The thumbnail is already in memory, so this
// is one draw; the full render below replaces it.
function paintPagePreview(s, idx) {
  const entry = s.pageEls.get(idx);
  if (!entry) return;
  const canvas = entry.div.querySelector('.page-canvas');
  if (!canvas || entry.hasBitmap) return;
  const thumb = s.thumbEls.get(idx);
  const source = thumb && thumb.querySelector('canvas');
  // An unrendered thumbnail keeps the canvas default size, not 1x1, so check
  // the thumbnail's own done flag: painting its blank canvas over the page
  // made the page white until the real render landed.
  if (!source || thumb.dataset.done !== '1') return;
  // A thumbnail shows the whole MediaBox; the main page may show a smaller
  // CropBox. Never stretch the whole-page preview into a differently shaped
  // page box: the reader waits for the real render instead.
  const entryAspect = entry.baseW / Math.max(1e-6, entry.baseH);
  const sourceAspect = source.width / Math.max(1, source.height);
  if (!(entryAspect > 0) || Math.abs(sourceAspect - entryAspect) > entryAspect * 0.03) return;
  try {
    swapPageCanvas(canvas, source);
  } catch {
    /* the full render below still runs */
  }
}

function showPageError(entry, pageNumber, error) {
  const box = entry && entry.div.querySelector('.page-error');
  if (!box) return;
  const title = document.createElement('strong');
  title.textContent = `Page ${pageNumber} could not be rendered`;
  const detail = document.createElement('span');
  const message = String((error && error.message) || error || '')
    .replace(/\s+/g, ' ')
    .slice(0, 180);
  detail.textContent =
    `The rest of the document is still available. Try Fit width, a lower zoom, or reopen the file.` +
    (message ? ` (${message})` : '');
  box.replaceChildren(title, detail);
  box.hidden = false;
}

function clearPageError(entry) {
  const box = entry && entry.div.querySelector('.page-error');
  if (!box) return;
  box.hidden = true;
  box.replaceChildren();
}

function swapPageCanvas(target, source) {
  target.width = source.width;
  target.height = source.height;
  const context = target.getContext('2d', { alpha: false });
  if (!context) throw new Error('Canvas is unavailable');
  context.drawImage(source, 0, 0);
}

async function paintPage(page, canvas, viewport, entry, current) {
  // Paint into a detached canvas so the visible page keeps its previous
  // bitmap for the whole render. Resizing the visible canvas up front cleared
  // it, which made the delayed high-resolution rerender flash white.
  const offscreen = document.createElement('canvas');
  offscreen.width = Math.max(1, Math.floor(viewport.width));
  offscreen.height = Math.max(1, Math.floor(viewport.height));
  try {
    const context = offscreen.getContext('2d', { alpha: false });
    if (!context) throw new Error('Canvas is unavailable');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, offscreen.width, offscreen.height);
    const task = page.render({ canvasContext: context, canvas: offscreen, viewport });
    entry.renderTask = task;
    try {
      await task.promise;
    } finally {
      entry.renderTask = null;
    }
    // A cancelled render can still settle after the cancel. Never blit a
    // stale scale over the newest bitmap.
    if (!current()) return false;
    // Resize and blit in the same task so the old bitmap is replaced without
    // an intermediate white frame.
    swapPageCanvas(canvas, offscreen);
    return true;
  } finally {
    // Release the canvas on failure too, not only after a successful blit.
    offscreen.width = 1;
    offscreen.height = 1;
  }
}

async function doRenderPage(s, idx) {
  const entry = s.pageEls.get(idx);
  if (!entry || !s.pdf || s !== state) return;

  let page;
  try {
    page = await s.pdf.getPage(idx + 1);
  } catch (error) {
    if (s === state) {
      entry.rendered = 'error';
      showPageError(entry, idx + 1, error);
    }
    return;
  }
  entry.page = page;

  let handedOff = false;
  try {
    // The tab, page or document can change while this page renders.
    if (s !== state || s.pageEls.get(idx) !== entry) return;

    const rotation = pageRotation(s, page, idx);
    const native = page.getViewport({ scale: 1, rotation });
    const widthScale = s.pageWidth ? s.pageWidth / Math.max(1, native.width) : 1;
    const effectiveScale = s.scale * widthScale;
    const vp = page.getViewport({ scale: effectiveScale, rotation });
    const key = `${s.scale}|${rotation}`;

    // A blank `rendered` marks the page stale; the key check skips redundant work.
    if (entry.rendered === key) {
      await layoutPage(s, idx);
      return;
    }

    entry.renderSeq += 1;
    const seq = entry.renderSeq;

    const canvas = entry.div.querySelector('.page-canvas');
    const scaled = page.getViewport({ scale: effectiveScale * DPR, rotation });
    const pixelBudget = Math.min(1, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, scaled.width * scaled.height)));
    const sideBudget = Math.min(1, MAX_CANVAS_SIDE / Math.max(1, scaled.width, scaled.height));
    const budget = Math.min(pixelBudget, sideBudget);

    // A large or very complex page can fail at full resolution. Try progressively
    // smaller backing stores while keeping the same CSS page size, so the page
    // remains visible (slightly softer) instead of becoming permanently blank.
    const current = () => s === state && s.pageEls.get(idx) === entry && seq === entry.renderSeq;
    let failure = null;
    for (const factor of [1, 0.7, 0.5]) {
      if (!current()) return;
      const renderViewport = page.getViewport({
        scale: effectiveScale * DPR * budget * factor,
        rotation,
      });
      try {
        // A cancelled render must stop the retry ladder; trying the same stale
        // scale again at a lower resolution would race the newest render.
        const painted = await paintPage(page, canvas, renderViewport, entry, current);
        if (!painted) return;
        failure = null;
        break;
      } catch (error) {
        if (!current()) return;
        failure = error;
      }
    }

    if (failure) {
      entry.rendered = key;
      entry.vp = vp;
      showPageError(entry, idx + 1, failure);
      setMsgFor(s, `Page ${idx + 1} could not be rendered`);
      return;
    }

    // The page now holds a real bitmap, so the thumbnail preview below must
    // never replace it.
    entry.hasBitmap = true;

    const baseW = entry.baseW || s.pageWidth || vp.width / s.scale;
    const baseH = entry.baseH || vp.height / s.scale;
    entry.baseW = baseW;
    entry.baseH = baseH;
    entry.div.style.width = `${Math.max(1, Math.floor(baseW * s.scale))}px`;
    entry.div.style.height = `${Math.max(1, Math.floor(baseH * s.scale))}px`;
    entry.rendered = key;
    entry.vp = vp;
    clearPageError(entry);

    // The page proxy stays in use until the text and widgets are built; its
    // decoded image is released right after that.
    handedOff = true;
    Promise.resolve()
      .then(() => buildTextLayer(s, idx, page, vp, seq))
      .then(() => buildWidgets(s, idx, page, vp))
      .then(() => layoutPage(s, idx))
      .catch(() => {})
      .then(() => {
        if (entry.page === page) entry.page = null;
        releasePageData(page);
      });
  } finally {
    if (!handedOff) releasePageData(page);
  }
}

async function buildTextLayer(s, idx, page, vp, seq) {
  const entry = s.pageEls.get(idx);
  if (!entry) return;

  let content;
  try {
    content = await page.getTextContent();
  } catch {
    return;
  }
  // A zoom or rebuild can land while the text is loading; never write
  // old-scale spans into a page that is no longer the live one.
  if (s !== state || seq !== entry.renderSeq || !entry.div.isConnected) return;

  s.textItems.set(idx, content.items.filter((i) => i.str && i.str.trim()));

  const layer = entry.div.querySelector('.text-layer');
  layer.innerHTML = '';
  const spans = [];

  for (const item of content.items) {
    if (!item.str) continue;
    const tx = multiply(vp.transform, item.transform);
    const height = Math.hypot(tx[2], tx[3]);
    if (!(height > 0)) continue;

    const span = document.createElement('span');
    span.textContent = item.str;
    span.style.left = `${tx[4]}px`;
    span.style.top = `${tx[5] - height}px`;
    span.style.fontSize = `${height}px`;
    const angle = Math.atan2(tx[1], tx[0]);
    if (Math.abs(angle) > 0.01) span.style.transform = `rotate(${angle}rad)`;
    layer.appendChild(span);
    spans.push({ span, item, angle });
  }

  // Horizontal scale correction makes selection track the glyphs. Measure
  // every span first and write the transforms after: reading and writing
  // layout per span forced one layout per glyph run, which took tens of
  // seconds on a dense page at high zoom before the text layer appeared.
  const fixes = [];
  for (const { span, item, angle } of spans) {
    if (Math.abs(angle) > 0.01) continue;
    const measured = span.getBoundingClientRect().width;
    const target = item.width * vp.scale;
    if (measured > 1 && target > 1) {
      const sx = target / measured;
      if (sx > 0.15 && sx < 8 && Math.abs(sx - 1) > 0.02) {
        fixes.push({ span, sx });
      }
    }
  }
  for (const { span, sx } of fixes) {
    span.style.transform = `scaleX(${sx})`;
  }
}

async function buildWidgets(s, idx, page, vp) {
  const entry = s.pageEls.get(idx);
  if (!entry || entry.widgetsBuilt) return;
  const layer = entry.div.querySelector('.form-layer');
  layer.innerHTML = '';
  entry.widgets = [];

  let annotations;
  try {
    annotations = await page.getAnnotations({ intent: 'display' });
  } catch (err) {
    entry.widgetError = String((err && err.message) || err);
    return;
  }

  entry.widgetDiag = annotations.map((a) => ({
    subtype: a.subtype,
    fieldType: a.fieldType || null,
    fieldName: a.fieldName || null,
    rectLen: a.rect ? a.rect.length : 0,
  }));

  for (const ann of annotations) {
    if (ann.subtype !== 'Widget' || !ann.fieldName) continue;
    // pdf.js does not always populate fieldType; fall back to structural hints.
    const fieldType =
      ann.fieldType ||
      (ann.checkBox || ann.radioButton ? 'Btn' : Array.isArray(ann.options) ? 'Ch' : 'Tx');
    let input = null;

    if (fieldType === 'Tx') {
      input = document.createElement(ann.multiLine ? 'textarea' : 'input');
      if (!ann.multiLine) input.type = 'text';
      input.value = typeof ann.fieldValue === 'string' ? ann.fieldValue : '';
    } else if (fieldType === 'Btn' && ann.checkBox) {
      input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = Boolean(ann.fieldValue) && ann.fieldValue !== 'Off';
    } else if (fieldType === 'Btn' && ann.radioButton) {
      input = document.createElement('input');
      input.type = 'radio';
      input.name = `rg-${ann.fieldName}`;
      input.value = ann.buttonValue || 'On';
      input.checked = ann.fieldValue === input.value;
    } else if (fieldType === 'Ch') {
      input = document.createElement('select');
      const options = Array.isArray(ann.options) ? ann.options : [];
      for (const opt of options) {
        const o = document.createElement('option');
        const value = opt.exportValue ?? opt.displayValue ?? String(opt);
        o.value = value;
        o.textContent = opt.displayValue ?? value;
        input.appendChild(o);
      }
      if (typeof ann.fieldValue === 'string') input.value = ann.fieldValue;
    } else if (fieldType === 'Sig') {
      input = document.createElement('button');
      input.type = 'button';
      input.textContent = 'Sign here';
      input.className = 'form-widget';
    }

    if (!input) continue;
    input.classList.add('form-widget');
    if (ann.readOnly) {
      input.disabled = true;
      input.title = 'Read-only field';
    }

    const name = ann.fieldName;
    // Values typed before a tab switch live in the tab state, not the PDF, so
    // rebuilding the form layer has to put them back on top of the defaults.
    if (Object.prototype.hasOwnProperty.call(s.formValues, name)) {
      const stored = s.formValues[name];
      if (input.type === 'checkbox') input.checked = stored === 'true';
      else if (input.type === 'radio') input.checked = input.value === stored;
      else if (input.tagName !== 'BUTTON') input.value = stored;
    }

    const commit = () => {
      // Undo/redo rebuilds the page and detaches old widgets. A late change
      // event from one of those inputs must not overwrite the restored state or
      // truncate the redo branch.
      if (!input.isConnected) return;
      if (input.type === 'checkbox') s.formValues[name] = input.checked ? 'true' : 'false';
      else if (input.type === 'radio') {
        if (input.checked) s.formValues[name] = input.value;
      } else s.formValues[name] = input.value;
      setDirty(s, true);
      pushHistory(s, {
        label: 'Edit form field',
        coalesceKey: input.type === 'text' || input.tagName === 'TEXTAREA' ? `field:${name}` : null,
      });
    };
    input.addEventListener('input', commit);
    input.addEventListener('change', commit);
    if (fieldType === 'Sig') {
      input.addEventListener('click', () => beginSign(s));
    }

    layer.appendChild(input);
    entry.widgets.push({ ann, input });
  }
  // Widgets are created once and repositioned on layout, so a concurrent or
  // repeated render cannot wipe an already-populated form layer.
  entry.widgetsBuilt = true;
}

/* ----------------------------------------------------------------- layout */

// PageViewport lost its conversion helpers in pdf.js v6, so the affine
// transform is applied directly: [a,b,c,d,e,f] maps user space to CSS pixels.
function multiply(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function toViewport(vp, x, y) {
  const m = vp.transform;
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function toUser(vp, px, py) {
  const m = vp.transform;
  const det = m[0] * m[3] - m[1] * m[2] || 1;
  const dx = px - m[4];
  const dy = py - m[5];
  return [(m[3] * dx - m[2] * dy) / det, (-m[1] * dx + m[0] * dy) / det];
}

function viewportRect(vp, rect) {
  const [x1, y1] = toViewport(vp, rect.x, rect.y);
  const [x2, y2] = toViewport(vp, rect.x + rect.w, rect.y + rect.h);
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    w: Math.abs(x2 - x1),
    h: Math.abs(y2 - y1),
  };
}

// A page close enough to the viewport that its annotation overlay should hold
// a full-size bitmap. Far pages keep a 1x1 overlay: sizing one full-page canvas
// per visited page (or per page on a rotate/undo pass over the document) held
// about 17 MB of GPU memory per page and could crash the GPU process.
function pageNearViewport(s, entry, margin = RENDER_MARGIN) {
  if (!entry || s !== state) return true;
  const top = el.viewer.scrollTop - margin;
  const bottom = el.viewer.scrollTop + el.viewer.clientHeight + margin;
  const start = entry.div.offsetTop;
  return start + entry.div.offsetHeight > top && start < bottom;
}

async function layoutPage(s, idx) {
  const entry = s.pageEls.get(idx);
  if (!entry) return;

  if (!entry.vp) entry.vp = await getViewport(s, idx);
  const vp = entry.vp;
  const width = parseFloat(entry.div.style.width) || vp.width;
  const height = parseFloat(entry.div.style.height) || vp.height;

  const overlay = entry.div.querySelector('.anno-layer');
  const overlayScale = Math.min(DPR, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, width * height)));
  entry.overlayScale = overlayScale;
  const nearViewport = pageNearViewport(s, entry);
  const overlayWidth = nearViewport ? Math.max(1, Math.floor(width * overlayScale)) : 1;
  const overlayHeight = nearViewport ? Math.max(1, Math.floor(height * overlayScale)) : 1;
  if (overlay.width !== overlayWidth) overlay.width = overlayWidth;
  if (overlay.height !== overlayHeight) overlay.height = overlayHeight;
  overlay.style.width = `${width}px`;
  overlay.style.height = `${height}px`;
  overlay.classList.toggle('is-active', tool !== 'select' || s.signMode);

  for (const { ann, input } of entry.widgets) {
    if (!ann.rect || !ann.rect.length) continue;
    const r = viewportRect(vp, {
      x: ann.rect[0],
      y: ann.rect[1],
      w: ann.rect[2] - ann.rect[0],
      h: ann.rect[3] - ann.rect[1],
    });
    input.style.left = `${r.x}px`;
    input.style.top = `${r.y}px`;
    input.style.width = `${Math.max(r.w, 8)}px`;
    input.style.height = `${Math.max(r.h, 8)}px`;
  }

  paintAnnotations(s, idx);
  paintSearch(s, idx);
  renderSignLayer(s, idx);
}

function drawInkStroke(ctx, vp, ann) {
  const pts = ann.points || [];
  if (!pts.length) return;
  const color = ann.color || '#e0453e';
  // ann.width is in PDF points; vp.scale converts to the CSS pixels the
  // overlay is painted in, so a bold line stays equally bold at every zoom.
  const width = Math.max(0.5, Number(ann.width) || 2) * (vp.scale || 1);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const first = toViewport(vp, pts[0][0], pts[0][1]);
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(first[0], first[1], width / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(first[0], first[1]);
  if (pts.length === 2) {
    const last = toViewport(vp, pts[1][0], pts[1][1]);
    ctx.lineTo(last[0], last[1]);
  } else {
    // Quadratic midpoint smoothing removes the polygonal look of raw pointer
    // samples without moving the stroke away from the cursor.
    for (let i = 1; i < pts.length - 1; i += 1) {
      const p = toViewport(vp, pts[i][0], pts[i][1]);
      const n = toViewport(vp, pts[i + 1][0], pts[i + 1][1]);
      ctx.quadraticCurveTo(p[0], p[1], (p[0] + n[0]) / 2, (p[1] + n[1]) / 2);
    }
    const last = toViewport(vp, pts[pts.length - 1][0], pts[pts.length - 1][1]);
    ctx.lineTo(last[0], last[1]);
  }
  ctx.stroke();
}

function paintAnnotations(s, idx) {
  const entry = s.pageEls.get(idx);
  if (!entry) return;
  const canvas = entry.div.querySelector('.anno-layer');
  const ctx = canvas.getContext('2d');
  const width = parseFloat(entry.div.style.width) || 0;
  const height = parseFloat(entry.div.style.height) || 0;
  const overlayScale = entry.overlayScale || DPR;
  ctx.setTransform(overlayScale, 0, 0, overlayScale, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const vp = entry.vp;
  if (!vp) return;

  const items = s.annotations.filter((a) => a.page === idx);
  if (s.drag && s.drag.page === idx) items.push(s.drag.preview);

  for (const ann of items) {
    if (ann.type === 'ink') {
      drawInkStroke(ctx, vp, ann);
      continue;
    }

    const r = viewportRect(vp, ann.rect);
    if (ann.type === 'highlight') {
      ctx.fillStyle = hexToRgba(ann.color || '#ffd400', ann.opacity ?? 0.35);
      ctx.fillRect(r.x, r.y, r.w, r.h);
    } else if (ann.type === 'box') {
      ctx.strokeStyle = ann.color || '#4d8dff';
      ctx.lineWidth = ann.width || 1.5;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
    } else if (ann.type === 'text') {
      const font = TEXT_FONTS[ann.font] || TEXT_FONTS.sans;
      // Annotation text is stored in PDF points; this canvas is in CSS pixels,
      // so scale the font with the page zoom to match the saved PDF.
      const size = (ann.fontSize || 12) * vp.scale;
      ctx.fillStyle = 'rgba(255,255,255,0.94)';
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.strokeStyle = 'rgba(120,128,140,0.6)';
      ctx.lineWidth = 1;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      ctx.save();
      ctx.beginPath();
      ctx.rect(r.x + 1, r.y + 1, Math.max(1, r.w - 2), Math.max(1, r.h - 2));
      ctx.clip();
      ctx.fillStyle = ann.textColor || '#101319';
      ctx.font = `${font.weight} ${size}px ${font.css}`;
      ctx.fillText(ann.text || '', r.x + 4, r.y + size + 2);
      ctx.restore();
    }
  }

  const selected =
    s.selected != null ? s.annotations.find((a) => a.id === s.selected && a.page === idx) : null;
  if (selected && tool !== 'erase' && !s.signMode && !s.signPlacement) {
    paintSelection(ctx, vp, selected);
  }
}

function paintSearch(s, idx) {
  if (s !== state) return;
  const entry = s.pageEls.get(idx);
  if (!entry || !entry.vp) return;
  const layer = entry.div.querySelector('.search-layer');
  layer.innerHTML = '';
  if (!s.searchHits.length) return;
  const vp = entry.vp;
  for (const hit of s.searchHits.filter((h) => h.page === idx)) {
    const tx = multiply(vp.transform, hit.item.transform);
    const height = Math.hypot(tx[2], tx[3]) || 10;
    const div = document.createElement('div');
    const active = s.searchHits[s.searchActive] === hit;
    div.className = active ? 'search-hit is-active' : 'search-hit';
    div.style.left = `${tx[4]}px`;
    div.style.top = `${tx[5] - height}px`;
    div.style.width = `${hit.item.width * vp.scale}px`;
    div.style.height = `${height * 1.18}px`;
    layer.appendChild(div);
  }
}

function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return `rgba(255,212,0,${alpha})`;
  const int = parseInt(m[1], 16);
  return `rgba(${(int >> 16) & 255},${(int >> 8) & 255},${int & 255},${alpha})`;
}

/* -------------------------------------------------------------- pointer io */

function localPoint(ev, div) {
  const box = div.querySelector('.anno-layer').getBoundingClientRect();
  return [ev.clientX - box.left, ev.clientY - box.top];
}

function pointerToUser(s, ev, idx) {
  const entry = s.pageEls.get(idx);
  if (!entry || !entry.vp) return null;
  const [px, py] = localPoint(ev, entry.div);
  const [ux, uy] = toUser(entry.vp, px, py);
  return { px, py, ux, uy, vp: entry.vp };
}

function pointSegmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (!lenSq) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function hitInk(ann, vp, px, py, pad = 0) {
  const pts = ann.points || [];
  if (!pts.length) return false;
  const radius = Math.max(6, ((Number(ann.width) || 2) * (vp.scale || 1)) / 2 + 4 + pad);
  if (pts.length === 1) {
    const p = toViewport(vp, pts[0][0], pts[0][1]);
    return Math.hypot(px - p[0], py - p[1]) <= radius;
  }
  for (let i = 1; i < pts.length; i += 1) {
    const a = toViewport(vp, pts[i - 1][0], pts[i - 1][1]);
    const b = toViewport(vp, pts[i][0], pts[i][1]);
    if (pointSegmentDistance(px, py, a[0], a[1], b[0], b[1]) <= radius) return true;
  }
  return false;
}

function annotationBounds(ann) {
  if (ann.type === 'ink') {
    const pts = ann.points || [];
    if (!pts.length) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of pts) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    const pad = Math.max(0.5, (Number(ann.width) || 2) / 2);
    return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
  }
  return ann.rect ? { ...ann.rect } : null;
}

function selectionHandles(ann, vp) {
  const bounds = annotationBounds(ann);
  if (!bounds) return [];
  const r = viewportRect(vp, bounds);
  return [
    { mode: 'nw', x: r.x, y: r.y },
    { mode: 'ne', x: r.x + r.w, y: r.y },
    { mode: 'sw', x: r.x, y: r.y + r.h },
    { mode: 'se', x: r.x + r.w, y: r.y + r.h },
  ];
}

function handleAt(ann, vp, px, py) {
  for (const handle of selectionHandles(ann, vp)) {
    if (Math.hypot(px - handle.x, py - handle.y) <= 10) return handle.mode;
  }
  return null;
}

function hitAnnotationAt(s, idx, px, py) {
  const entry = s.pageEls.get(idx);
  if (!entry || !entry.vp) return null;
  const vp = entry.vp;
  const candidates = s.annotations.filter((a) => a.page === idx);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const ann = candidates[i];
    if (ann.type === 'ink') {
      if (hitInk(ann, vp, px, py)) return ann;
      continue;
    }
    if (!ann.rect) continue;
    const r = viewportRect(vp, ann.rect);
    if (px >= r.x - 2 && px <= r.x + r.w + 2 && py >= r.y - 2 && py <= r.y + r.h + 2) return ann;
  }
  return null;
}

function moveAnnotation(ann, startAnn, dx, dy) {
  if (ann.type === 'ink') {
    ann.points = (startAnn.points || []).map(([x, y]) => [x + dx, y + dy]);
    return;
  }
  if (!startAnn.rect) return;
  ann.rect = {
    x: startAnn.rect.x + dx,
    y: startAnn.rect.y + dy,
    w: startAnn.rect.w,
    h: startAnn.rect.h,
  };
}

function resizeAnnotation(s, ann, startAnn, mode, ux, uy) {
  const entry = s.pageEls.get(ann.page);
  const startBounds = annotationBounds(startAnn);
  if (!entry || !entry.vp || !startBounds) return;
  const vp = entry.vp;
  const startRect = viewportRect(vp, startBounds);
  const [px, py] = toViewport(vp, ux, uy);
  const min = 12;
  let x1 = startRect.x;
  let y1 = startRect.y;
  let x2 = startRect.x + startRect.w;
  let y2 = startRect.y + startRect.h;
  if (mode.includes('w')) x1 = Math.min(px, x2 - min);
  if (mode.includes('e')) x2 = Math.max(px, x1 + min);
  if (mode.includes('n')) y1 = Math.min(py, y2 - min);
  if (mode.includes('s')) y2 = Math.max(py, y1 + min);
  const width = x2 - x1;
  const height = y2 - y1;

  if (ann.type === 'ink') {
    const sx = width / Math.max(1, startRect.w);
    const sy = height / Math.max(1, startRect.h);
    ann.points = (startAnn.points || []).map(([x, y]) => {
      const p = toViewport(vp, x, y);
      return toUser(vp, x1 + (p[0] - startRect.x) * sx, y1 + (p[1] - startRect.y) * sy);
    });
    return;
  }

  const [ux1, uy1] = toUser(vp, x1, y1);
  const [ux2, uy2] = toUser(vp, x2, y2);
  ann.rect = {
    x: Math.min(ux1, ux2),
    y: Math.min(uy1, uy2),
    w: Math.abs(ux2 - ux1),
    h: Math.abs(uy2 - uy1),
  };
  if (ann.type === 'text') {
    ann.fontSize = clamp((Number(startAnn.fontSize) || 12) * (height / Math.max(1, startRect.h)), 6, 120);
  }
}

function beginAnnotationDrag(s, idx, ev, ann, mode) {
  const entry = s.pageEls.get(idx);
  const start = pointerToUser(s, ev, idx);
  if (!entry || !start) return;
  const startAnn = structuredClone(ann);
  let changed = false;
  try {
    entry.div.setPointerCapture(ev.pointerId);
  } catch {
    /* synthetic events have no capturable pointer */
  }

  const move = (e) => {
    const p = pointerToUser(s, e, idx);
    if (!p) return;
    if (mode === 'move') moveAnnotation(ann, startAnn, p.ux - start.ux, p.uy - start.uy);
    else resizeAnnotation(s, ann, startAnn, mode, p.ux, p.uy);
    changed = true;
    paintAnnotations(s, idx);
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    try {
      entry.div.releasePointerCapture(ev.pointerId);
    } catch {
      /* ignore */
    }
    if (!changed) return;
    setDirty(s, true);
    pushHistory(s, { label: mode === 'move' ? 'Move annotation' : 'Resize annotation' });
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up, { once: true });
}

function onPagePointerDown(s, ev, idx) {
  if (!hasDoc(s) || s !== state || s.signMode || s.signPlacement || ev.button !== 0) return;
  if (ev.target.closest && ev.target.closest('.form-widget, .sign-target, .sign-draft')) return;
  // Erase is handled by the overlay so a click there cannot move the object
  // it is meant to remove.
  if (tool === 'erase') return;
  const entry = s.pageEls.get(idx);
  if (!entry || !entry.vp) return;
  const [px, py] = localPoint(ev, entry.div);

  const selected = s.annotations.find((a) => a.id === s.selected && a.page === idx);
  if (selected) {
    const mode = handleAt(selected, entry.vp, px, py);
    if (mode) {
      ev.preventDefault();
      ev.stopPropagation();
      beginAnnotationDrag(s, idx, ev, selected, mode);
      return;
    }
  }

  const hit = hitAnnotationAt(s, idx, px, py);
  if (!hit) {
    if (tool === 'select' && s.selected != null) {
      s.selected = null;
      paintAnnotations(s, idx);
    }
    return;
  }
  // Any insert tool can grab an existing object: pressing it moves the object
  // instead of starting another note, box or stroke on top.
  s.selected = hit.id;
  paintAnnotations(s, idx);
  beginAnnotationDrag(s, idx, ev, hit, 'move');
  ev.preventDefault();
  ev.stopPropagation();
}

function paintSelection(ctx, vp, ann) {
  const bounds = annotationBounds(ann);
  if (!bounds) return;
  const r = viewportRect(vp, bounds);
  ctx.save();
  ctx.strokeStyle = '#4d8dff';
  ctx.lineWidth = 1.4;
  ctx.setLineDash([5, 4]);
  ctx.strokeRect(r.x - 2, r.y - 2, r.w + 4, r.h + 4);
  ctx.setLineDash([]);
  for (const handle of selectionHandles(ann, vp)) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(handle.x - 4, handle.y - 4, 8, 8);
    ctx.strokeStyle = '#4d8dff';
    ctx.strokeRect(handle.x - 4, handle.y - 4, 8, 8);
  }
  ctx.restore();
}

function onOverlayDown(s, ev, idx) {
  if (!hasDoc(s) || s !== state || ev.button !== 0) return;
  const point = pointerToUser(s, ev, idx);
  if (!point) return;

  if (s.signMode) {
    placeSignature(s, ev, idx).catch((err) => setMsg(String(err.message || err)));
    return;
  }
  if (tool === 'select') return;

  ev.preventDefault();
  try {
    ev.target.setPointerCapture(ev.pointerId);
  } catch {
    /* synthetic events and already-released pointers have nothing to capture */
  }

  if (tool === 'erase') {
    eraseAt(s, idx, point.px, point.py);
    return;
  }

  if (tool === 'text') showTextOptions(false);
  if (tool === 'ink') {
    showDrawOptions(false);
    s.drag = {
      page: idx,
      points: [[point.ux, point.uy]],
      preview: {
        page: idx,
        type: 'ink',
        color: ink.color,
        width: ink.width,
        points: [[point.ux, point.uy]],
      },
    };
  } else {
    s.drag = {
      page: idx,
      start: [point.ux, point.uy],
      preview: {
        page: idx,
        type: tool === 'box' ? 'box' : 'highlight',
        color: tool === 'box' ? '#4d8dff' : '#ffd400',
        width: 1.5,
        opacity: 0.35,
        rect: { x: point.ux, y: point.uy, w: 0, h: 0 },
      },
    };
  }

  const move = (e) => onOverlayMove(s, e, idx);
  const up = (e) => {
    ev.target.removeEventListener('pointermove', move);
    ev.target.removeEventListener('pointerup', up);
    onOverlayUp(s, e, idx);
  };
  ev.target.addEventListener('pointermove', move);
  ev.target.addEventListener('pointerup', up);
}

function onOverlayMove(s, ev, idx) {
  if (!s.drag) return;
  const point = pointerToUser(s, ev, idx);
  if (!point) return;

  if (s.drag.preview.type === 'ink') {
    const coalesced = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [];
    const samples = coalesced.length ? coalesced : [ev];
    const points = s.drag.preview.points;
    for (const sample of samples) {
      const p = pointerToUser(s, sample, idx);
      if (!p) continue;
      const last = points[points.length - 1];
      if (!last || Math.hypot(p.ux - last[0], p.uy - last[1]) >= 0.35) {
        points.push([p.ux, p.uy]);
      }
    }
  } else {
    const [sx, sy] = s.drag.start;
    s.drag.preview.rect = {
      x: Math.min(sx, point.ux),
      y: Math.min(sy, point.uy),
      w: Math.abs(point.ux - sx),
      h: Math.abs(point.uy - sy),
    };
  }
  paintAnnotations(s, idx);
}

async function onOverlayUp(s, ev, idx) {
  const drag = s.drag;
  s.drag = null;
  if (!drag) return;

  if (drag.preview.type === 'ink') {
    // The final pointerup position is often the clean end of a quick stroke;
    // pointermove may not have delivered it yet.
    const p = pointerToUser(s, ev, idx);
    if (p) {
      const points = drag.preview.points;
      const last = points[points.length - 1];
      if (!last || Math.hypot(p.ux - last[0], p.uy - last[1]) >= 0.35) {
        points.push([p.ux, p.uy]);
      }
    }
    if (drag.preview.points.length >= 2) {
      addAnnotation(s, { ...drag.preview, id: s.nextId++, page: idx });
    }
    paintAnnotations(s, idx);
    return;
  }

  const rect = drag.preview.rect;
  if (rect.w < 3 || rect.h < 3) {
    setMsg('Drag a larger area');
    paintAnnotations(s, idx);
    return;
  }

  if (tool === 'text') {
    const text = await askText('');
    if (text) {
      addAnnotation(s, {
        id: s.nextId++,
        page: idx,
        type: 'text',
        textColor: textStyle.color,
        font: textStyle.font,
        rect,
        text,
        fontSize: textStyle.size,
      });
    }
  } else {
    addAnnotation(s, {
      id: s.nextId++,
      page: idx,
      type: drag.preview.type,
      color: drag.preview.color,
      opacity: drag.preview.opacity,
      width: drag.preview.width,
      rect,
    });
  }
  paintAnnotations(s, idx);
}

function addAnnotation(s, ann) {
  s.annotations.push(ann);
  s.selected = ann.id;
  setDirty(s, true);
  pushHistory(s, { label: 'Add annotation' });
}

function eraseAt(s, idx, px, py) {
  const entry = s.pageEls.get(idx);
  if (!entry || !entry.vp) return;
  const vp = entry.vp;
  const candidates = s.annotations.filter((a) => a.page === idx);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const ann = candidates[i];
    if (ann.type === 'ink') {
      if (hitInk(ann, vp, px, py, 1)) {
        removeAnnotation(s, ann.id);
        return;
      }
      continue;
    }
    const r = viewportRect(vp, ann.rect);
    if (px >= r.x - 3 && px <= r.x + r.w + 3 && py >= r.y - 3 && py <= r.y + r.h + 3) {
      removeAnnotation(s, ann.id);
      return;
    }
  }
  setMsg('Nothing to erase there');
}

function removeAnnotation(s, id) {
  s.annotations = s.annotations.filter((a) => a.id !== id);
  if (s.selected === id) s.selected = null;
  setDirty(s, true);
  pushHistory(s, { label: 'Erase annotation' });
  for (const idx of s.pageOrder) paintAnnotations(s, idx);
}

/* ---------------------------------------------------------------- dialogs */

function openDialog(dialog) {
  return new Promise((resolve) => {
    const form = dialog.querySelector('form');
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('close', onClose);
      dialog.removeEventListener('cancel', onCancel);
      if (form) form.removeEventListener('submit', onSubmit);
      resolve(value);
    };
    const onClose = () => finish(dialog.returnValue === 'ok');
    const onCancel = () => finish(false);
    const onSubmit = (event) => {
      // Electron's dialog implementation does not deliver close events here,
      // so settle from the form submission and let the default close finish.
      const value = event.submitter ? event.submitter.value : 'cancel';
      setTimeout(() => finish(value === 'ok'), 0);
    };

    dialog.addEventListener('close', onClose);
    dialog.addEventListener('cancel', onCancel);
    if (form) form.addEventListener('submit', onSubmit);
    dialog.returnValue = 'cancel';
    dialog.showModal();
  });
}

async function askText(initial) {
  el['text-value'].value = initial || '';
  const ok = await openDialog(el['dlg-text']);
  return ok ? el['text-value'].value.trim() : '';
}

function setSignStatus(message) {
  el['sign-status'].textContent = message || '';
}

function clearSignaturePad(clearSelection = true) {
  const canvas = el['sign-pad'];
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.restore();
  sigPad.drawing = false;
  if (clearSelection) {
    sigPad.selectedId = null;
  }
  el['sign-pad-hint'].hidden = false;
}

function setupSignaturePad() {
  const canvas = el['sign-pad'];
  const ctx = canvas.getContext('2d');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = SIGN_PAD_W * dpr;
  canvas.height = SIGN_PAD_H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#10151f';
  ctx.lineWidth = 2.4;
  sigPad.ctx = ctx;
  sigPad.dpr = dpr;

  const pointFor = (ev) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: clamp((ev.clientX - rect.left) * (SIGN_PAD_W / rect.width), 0, SIGN_PAD_W),
      y: clamp((ev.clientY - rect.top) * (SIGN_PAD_H / rect.height), 0, SIGN_PAD_H),
    };
  };

  canvas.addEventListener('pointerdown', (ev) => {
    if (!ev.isPrimary || (ev.pointerType === 'mouse' && ev.button !== 0)) return;
    ev.preventDefault();
    try {
      canvas.setPointerCapture(ev.pointerId);
    } catch {
      /* ignore */
    }
    sigPad.drawing = true;
    sigPad.selectedId = null;
    el['sign-pad-hint'].hidden = true;
    setSignStatus('');
    renderSavedSignatures();
    const p = pointFor(ev);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x + 0.01, p.y);
    ctx.stroke();
  });

  canvas.addEventListener('pointermove', (ev) => {
    if (!sigPad.drawing) return;
    ev.preventDefault();
    const coalesced = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [];
    const events = coalesced.length ? coalesced : [ev];
    for (const item of events) {
      const p = pointFor(item);
      ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
  });

  const endStroke = (ev) => {
    if (!sigPad.drawing) return;
    sigPad.drawing = false;
    try {
      canvas.releasePointerCapture(ev.pointerId);
    } catch {
      /* ignore */
    }
  };
  canvas.addEventListener('pointerup', endStroke);
  canvas.addEventListener('pointercancel', endStroke);

  el['sign-clear'].addEventListener('click', () => {
    clearSignaturePad();
    setSignStatus('');
    renderSavedSignatures();
  });

  el['sign-import'].addEventListener('click', () => el['sign-file'].click());

  el['sign-save'].addEventListener('click', () => {
    saveCurrentSignature(el['sign-name'].value.trim() || 'Signature');
  });

  el['sign-file'].addEventListener('change', async () => {
    const file = el['sign-file'].files && el['sign-file'].files[0];
    el['sign-file'].value = '';
    if (!file) return;
    if (file.size > SIGNATURE_MAX_BYTES) {
      setSignStatus('Signature image must be under 5 MB');
      return;
    }
    if (!/^image\/(png|jpeg)$/i.test(file.type) && !/\.(png|jpe?g)$/i.test(file.name)) {
      setSignStatus('Choose a PNG or JPEG signature image');
      return;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      await loadImageToPad(dataUrl);
      if (!signatureDataUrl()) {
        setSignStatus('That image appears blank');
        return;
      }
      const name = file.name.replace(/\.[^.]+$/, '').trim().slice(0, 60) || 'Imported signature';
      const saved = await saveCurrentSignature(name);
      if (saved) setSignStatus(`Imported and saved “${saved.name}”`);
    } catch (err) {
      setSignStatus(String(err.message || err));
    }
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read the signature image'));
    reader.readAsDataURL(file);
  });
}

function loadImageToPad(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      if (!image.width || !image.height) {
        reject(new Error('Signature image is empty'));
        return;
      }
      clearSignaturePad(false);
      const boxW = SIGN_PAD_W - 32;
      const boxH = SIGN_PAD_H - 24;
      const scale = Math.min(boxW / image.width, boxH / image.height);
      const w = image.width * scale;
      const h = image.height * scale;
      sigPad.ctx.drawImage(image, (SIGN_PAD_W - w) / 2, (SIGN_PAD_H - h) / 2, w, h);
      el['sign-pad-hint'].hidden = true;
      resolve();
    };
    image.onerror = () => reject(new Error('Could not read the signature image'));
    image.src = dataUrl;
  });
}

function signatureDataUrl() {
  const canvas = el['sign-pad'];
  const ctx = sigPad.ctx || canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  const pixels = ctx.getImageData(0, 0, width, height).data;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      if (pixels[i + 3] < 16) continue;
      if (pixels[i] > 248 && pixels[i + 1] > 248 && pixels[i + 2] > 248) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX) return null;

  const margin = Math.round(12 * sigPad.dpr);
  const sx = Math.max(0, minX - margin);
  const sy = Math.max(0, minY - margin);
  const sw = Math.min(width - sx, maxX - minX + 1 + margin * 2);
  const sh = Math.min(height - sy, maxY - minY + 1 + margin * 2);
  const out = document.createElement('canvas');
  out.width = sw;
  out.height = sh;
  out.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
  return out.toDataURL('image/png');
}

function signatureBase64() {
  const dataUrl = signatureDataUrl();
  return dataUrl ? dataUrl.split(',')[1] : '';
}

function renderSavedSignatures() {
  const list = el['sign-saved-list'];
  list.innerHTML = '';
  if (!sigPad.saved.length) {
    const empty = document.createElement('span');
    empty.className = 'sig-saved-empty';
    empty.textContent = 'No saved signatures yet';
    list.appendChild(empty);
    return;
  }

  for (const saved of sigPad.saved) {
    const wrap = document.createElement('div');
    wrap.className = 'sig-saved-wrap';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = `sig-saved-item${saved.id === sigPad.selectedId ? ' is-selected' : ''}`;
    button.title = saved.name;
    button.setAttribute('aria-label', `Use saved signature ${saved.name}`);

    const image = document.createElement('img');
    image.src = saved.dataUrl;
    image.alt = '';
    button.appendChild(image);
    button.addEventListener('click', () => {
      useSavedSignature(saved);
    });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'sig-saved-delete';
    remove.textContent = '×';
    remove.title = `Delete ${saved.name}`;
    remove.setAttribute('aria-label', `Delete saved signature ${saved.name}`);
    remove.addEventListener('click', (ev) => {
      ev.stopPropagation();
      deleteSavedSignature(saved);
    });

    wrap.append(button, remove);
    list.appendChild(wrap);
  }
}

async function refreshSavedSignatures() {
  try {
    const items = await window.omnipdf.listSignatures();
    sigPad.saved = Array.isArray(items) ? items : [];
  } catch (err) {
    sigPad.saved = [];
    setSignStatus(String(err.message || err));
  }
  if (sigPad.selectedId && !sigPad.saved.some((saved) => saved.id === sigPad.selectedId)) {
    sigPad.selectedId = null;
  }
  renderSavedSignatures();
}

async function useSavedSignature(saved) {
  try {
    await loadImageToPad(saved.dataUrl);
    sigPad.selectedId = saved.id;
    renderSavedSignatures();
    setSignStatus(`Using “${saved.name}”`);
  } catch (err) {
    setSignStatus(String(err.message || err));
  }
}

async function saveCurrentSignature(name) {
  setSignStatus('Saving…');
  try {
    const dataUrl = signatureDataUrl();
    if (!dataUrl) {
      setSignStatus('Draw or import a signature first');
      return null;
    }
    const saved = await window.omnipdf.saveSignature({ name, dataUrl });
    sigPad.selectedId = saved.id;
    await refreshSavedSignatures();
    setSignStatus(`Saved “${saved.name}”`);
    return saved;
  } catch (err) {
    setSignStatus(String(err.message || err));
    return null;
  }
}

async function deleteSavedSignature(saved) {
  try {
    await window.omnipdf.deleteSignature(saved.id);
    if (sigPad.selectedId === saved.id) {
      sigPad.selectedId = null;
    }
    await refreshSavedSignatures();
    setSignStatus(`Deleted “${saved.name}”`);
  } catch (err) {
    setSignStatus(String(err.message || err));
  }
}

async function prepareSignDialog() {
  clearSignaturePad();
  el['sign-name'].value = el['sign-name'].value || 'OmniPDF User';
  setSignStatus('');
  await refreshSavedSignatures();
}

/* ---------------------------------------------------------------- signing */

function syncSignBars(s) {
  if (s !== state) return;
  const placement = Boolean(s && hasDoc(s) && s.signPlacement);
  const draft = Boolean(s && hasDoc(s) && s.signDraft);
  const visible = placement || draft;
  el['sign-place-bar'].hidden = !visible;
  document.body.classList.toggle('placing-signature', placement);
  if (!visible) return;
  el['sign-place-hint'].textContent = placement
    ? 'Drag the signature box to position it.'
    : 'Drag the signature to its final position.';
  el['sign-place-confirm'].textContent = placement ? 'Add signature…' : 'Sign document';
  el['sign-place-cancel'].textContent = placement ? 'Cancel' : 'Discard';
}

function clearSignPlacement(s) {
  if (!s) return;
  s.signPlacement = null;
  for (const idx of s.pageOrder) renderSignLayer(s, idx);
  if (s === state) {
    el['btn-sign'].classList.remove('is-active');
    syncSignBars(s);
  }
}

function cancelSignPlacement(s) {
  if (!s) return;
  clearSignPlacement(s);
  s.signMode = false;
  if (s === state) {
    document.body.classList.remove('sign-mode');
    el['btn-sign'].classList.remove('is-active');
    for (const idx of s.pageOrder) layoutPage(s, idx);
    setMsg('');
  }
}

function discardSignDraft(s) {
  const draft = s && s.signDraft;
  if (!draft) return;
  s.signDraft = null;
  s.signMode = false;
  s.signPlacement = null;
  if (s === state) {
    document.body.classList.remove('sign-mode', 'placing-signature');
    el['btn-sign'].classList.remove('is-active');
  }
  for (const idx of s.pageOrder) layoutPage(s, idx);
  syncSignBars(s);

  // If the signature was the only unsaved change, discarding it returns the
  // tab to its pre-placement state instead of leaving it looking edited.
  const h = s.history;
  let before = null;
  for (let i = (h ? h.index : -1) - 1; i >= 0; i -= 1) {
    if (!h.entries[i].signDraft) {
      before = h.entries[i];
      break;
    }
  }
  const untouched = before && before.bytes === s.bytes && !hasPendingEdits(s);
  setDirty(s, untouched ? before.dirty : true);
  pushHistory(s, { label: 'Discard signature' });
  setMsgFor(s, 'Placed signature discarded');
}

function renderSignLayer(s, idx) {
  const entry = s.pageEls.get(idx);
  if (!entry) return;
  const layer = entry.div.querySelector('.sign-layer');
  if (!layer) return;
  if (!entry.vp) {
    layer.replaceChildren();
    return;
  }

  const placement = s.signPlacement;
  if (placement && placement.page === idx) {
    let target = layer.querySelector('.sign-target');
    if (!target) {
      target = document.createElement('div');
      target.className = 'sign-target';
      target.setAttribute('role', 'group');
      target.setAttribute('aria-label', 'Signature placement. Drag to move.');
      target.innerHTML =
        '<span class="sign-target-label">Signature</span>' +
        '<span class="sign-target-hint">Drag to move</span>';
      target.addEventListener('pointerdown', (ev) => onSignTargetDown(s, ev, idx));
    }
    layer.replaceChildren(target);
    const r = viewportRect(entry.vp, placement.rect);
    target.style.left = `${r.x}px`;
    target.style.top = `${r.y}px`;
    target.style.width = `${r.w}px`;
    target.style.height = `${r.h}px`;
    return;
  }

  const draft = s.signDraft;
  if (!draft || draft.page !== idx || s.signMode) {
    layer.replaceChildren();
    return;
  }

  let target = layer.querySelector('.sign-draft');
  const key = `${draft.signedAt}|${draft.name}|${draft.signatureImage ? 'image' : 'text'}`;
  if (!target || target.dataset.key !== key) {
    target = document.createElement('div');
    target.className = 'sign-draft';
    target.dataset.key = key;
    target.setAttribute('role', 'group');
    target.setAttribute('aria-label', 'Placed signature. Drag to move; choose Sign document to apply it.');
    if (draft.signatureImage) {
      const image = document.createElement('img');
      image.className = 'sign-draft-image';
      image.alt = 'Placed signature';
      image.src = `data:image/png;base64,${draft.signatureImage}`;
      target.appendChild(image);
    } else {
      const label = document.createElement('span');
      label.className = 'sign-draft-name';
      label.textContent = `Signed by ${draft.name || 'OmniPDF User'}`;
      target.appendChild(label);
    }
    const caption = document.createElement('span');
    caption.className = 'sign-draft-caption';
    caption.textContent = 'Drag to move · Sign document';
    target.appendChild(caption);
    const discard = document.createElement('button');
    discard.type = 'button';
    discard.className = 'sign-draft-discard';
    discard.title = 'Discard this signature';
    discard.setAttribute('aria-label', 'Discard this signature');
    discard.textContent = '×';
    discard.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    discard.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      discardSignDraft(s);
    });
    target.appendChild(discard);
    target.addEventListener('pointerdown', (ev) => onSignDraftDown(s, ev, idx));
  }
  layer.replaceChildren(target);
  const r = viewportRect(entry.vp, draft.rect);
  target.style.left = `${r.x}px`;
  target.style.top = `${r.y}px`;
  target.style.width = `${r.w}px`;
  target.style.height = `${r.h}px`;
}

function onSignDraftDown(s, ev, idx) {
  const draft = s.signDraft;
  const entry = s.pageEls.get(idx);
  if (!draft || draft.page !== idx || !entry || !entry.vp || ev.button !== 0) return;
  const start = pointerToUser(s, ev, idx);
  if (!start) return;

  ev.preventDefault();
  ev.stopPropagation();
  const target = ev.currentTarget;
  const startRect = { ...draft.rect };
  const pageW = entry.vp.width / entry.vp.scale;
  const pageH = entry.vp.height / entry.vp.scale;
  let moved = false;
  target.classList.add('is-dragging');

  const move = (event) => {
    if (s.signDraft !== draft) return;
    const point = pointerToUser(s, event, idx);
    if (!point) return;
    draft.rect.x = clamp(
      startRect.x + point.ux - start.ux,
      4,
      Math.max(4, pageW - draft.rect.w - 4)
    );
    draft.rect.y = clamp(
      startRect.y + point.uy - start.uy,
      4,
      Math.max(4, pageH - draft.rect.h - 4)
    );
    moved = true;
    renderSignLayer(s, idx);
  };

  const finish = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    target.classList.remove('is-dragging');
    if (!moved || s !== state || s.signDraft !== draft) return;
    setDirty(s, true);
    pushHistory(s, { label: 'Move signature' });
    setMsg('Signature moved — choose Sign document to apply it');
  };

  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
}

function onSignTargetDown(s, ev, idx) {
  const placement = s.signPlacement;
  const entry = s.pageEls.get(idx);
  if (!placement || placement.page !== idx || !entry || !entry.vp || ev.button !== 0) return;
  const start = pointerToUser(s, ev, idx);
  if (!start) return;

  ev.preventDefault();
  ev.stopPropagation();
  const target = ev.currentTarget;
  const startRect = { ...placement.rect };
  const pageW = entry.vp.width / entry.vp.scale;
  const pageH = entry.vp.height / entry.vp.scale;
  target.classList.add('is-dragging');

  const move = (event) => {
    if (s.signPlacement !== placement) return;
    const point = pointerToUser(s, event, idx);
    if (!point) return;
    placement.rect.x = clamp(
      startRect.x + point.ux - start.ux,
      4,
      Math.max(4, pageW - placement.rect.w - 4)
    );
    placement.rect.y = clamp(
      startRect.y + point.uy - start.uy,
      4,
      Math.max(4, pageH - placement.rect.h - 4)
    );
    renderSignLayer(s, idx);
  };

  const finish = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    target.classList.remove('is-dragging');
    if (s === state && s.signPlacement === placement) {
      setMsg('Position set — choose Add signature to draw or import one');
    }
  };

  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
}

async function beginSign(s) {
  if (!hasDoc(s) || s !== state) return;
  clearSignPlacement(s);
  await flushEdits(s);
  if (s !== state || s.closed) return;
  s.signMode = true;
  el['btn-sign'].classList.add('is-active');
  document.body.classList.add('sign-mode');
  for (const idx of s.pageOrder) layoutPage(s, idx);
  setMsg('Click where the signature block should go');
}

async function placeSignature(s, ev, idx) {
  const entry = s.pageEls.get(idx);
  if (!entry || !entry.vp) return;
  const point = pointerToUser(s, ev, idx);
  if (!point) return;
  const base = await getViewport(s, idx, 1);
  if (s !== state || s.closed) return;

  const w = Math.min(250, base.width * 0.64);
  const h = Math.min(86, base.height * 0.22);
  const x = clamp(point.ux, 4, Math.max(4, base.width - w - 4));
  const y = clamp(point.uy - h, 4, Math.max(4, base.height - h - 4));

  s.signMode = false;
  s.signPlacement = { page: idx, rect: { x, y, w, h } };
  document.body.classList.remove('sign-mode');
  el['btn-sign'].classList.add('is-active');
  for (const i of s.pageOrder) layoutPage(s, i);
  syncSignBars(s);
  setMsg('Drag the signature box to move it, then choose Add signature');
}

function startOrConfirmSign(s) {
  if (!hasDoc(s) || s !== state) return;
  if (s.signDraft) {
    setMsgFor(s, 'A signature is already placed — choose Sign document or Discard first');
    return;
  }
  if (s.signPlacement) {
    confirmSignature(s).catch((err) => setMsgFor(s, `Signing failed: ${err.message || err}`));
    return;
  }
  beginSign(s).catch((err) => setMsgFor(s, String(err.message || err)));
}

async function confirmSignature(s) {
  const placement = s.signPlacement;
  if (!hasDoc(s) || s !== state || !placement) return;
  const { page: idx, rect } = placement;

  el['sign-place-bar'].hidden = true;
  el['sign-name'].value = el['sign-name'].value || 'OmniPDF User';
  await prepareSignDialog();
  const ok = await openDialog(el['dlg-sign']);
  if (!ok) {
    if (s.closed) return;
    syncSignBars(s);
    setMsgFor(s, 'Signature cancelled — drag the box to adjust it, or add one when ready');
    return;
  }

  if (s.closed) return;
  // Place a movable preview. The digital signature is applied only when the
  // user chooses Sign document, so the mark can still be adjusted first.
  s.signDraft = {
    page: idx,
    rect: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
    name: el['sign-name'].value.trim() || 'OmniPDF User',
    reason: el['sign-reason'].value.trim(),
    location: el['sign-location'].value.trim(),
    signatureImage: signatureBase64(),
    signedAt: new Date().toISOString(),
  };
  s.signPlacement = null;
  s.signMode = false;
  document.body.classList.remove('sign-mode');
  el['btn-sign'].classList.remove('is-active');
  syncSignBars(s);
  for (const pageIdx of s.pageOrder) layoutPage(s, pageIdx);
  setDirty(s, true);
  pushHistory(s, { label: 'Place signature' });
  setMsgFor(s, 'Signature placed — drag it, then choose Sign document');
}

/** Confirm replacing an existing signature before the document is rewritten. */
async function confirmReplaceSignature() {
  const dialog = el['dlg-signedit'];
  const body = dialog.querySelector('p');
  const confirm = dialog.querySelector('button[value="ok"]');
  const bodyText = body.textContent;
  const confirmText = confirm.textContent;
  body.textContent =
    'This PDF already has a digital signature. Applying this signature rewrites ' +
    'the document and replaces it. Continue?';
  confirm.textContent = 'Sign and replace';
  try {
    return await openDialog(dialog);
  } finally {
    body.textContent = bodyText;
    confirm.textContent = confirmText;
  }
}

/** Apply the placed preview now; Save only writes the resulting bytes. */
async function commitSignature(s) {
  const draft = s && s.signDraft;
  if (!hasDoc(s) || s !== state || !draft || s.signing) return;
  // Pending page deletions are applied while flattening, so the signature
  // must target its position in the kept page order.
  const signPage = s.pageOrder.indexOf(draft.page);
  if (signPage < 0) {
    setMsgFor(s, 'Cannot sign: the placed signature was on a deleted page');
    return;
  }
  if (pdfHasSignature(s.bytes)) {
    const ok = await confirmReplaceSignature();
    if (!ok) {
      if (!s.closed) setMsgFor(s, 'Signing cancelled');
      return;
    }
    if (s.closed) return;
  }

  s.signing = true;
  setMsgFor(s, 'Signing…');
  try {
    const base = await buildEditedBytes(s);
    if (s.closed) return;
    const bytes = await signDraftBytes(base, draft, signPage);
    if (s.closed) return;
    s.signDraft = null;
    await openBytes(s, bytes, s.fileName, s.filePath, { history: 'none', dirty: true });
    if (s.closed) return;
    pushHistory(s, { label: 'Sign document' });
    syncSignBars(s);
    setMsgFor(s, 'Signed — Save to write the signed file');
  } catch (err) {
    setMsgFor(s, `Signing failed: ${err.message || err}`);
  } finally {
    s.signing = false;
  }
}

/* ------------------------------------------------------------------- edit */

function editPayload(s) {
  const kept = new Set(s.pageOrder);
  const deletes = [];
  for (let i = 0; i < s.originalCount; i += 1) {
    if (!kept.has(i)) deletes.push(i);
  }
  return {
    bytes: s.bytes,
    formValues: s.formValues,
    annotations: s.annotations,
    pageOps: { rotations: s.rotations, deletes },
  };
}

async function buildEditedBytes(s) {
  const result = await window.omnipdf.edit(editPayload(s));
  if (result.errors && result.errors.length) {
    setMsg(`Completed with warnings: ${result.errors.slice(0, 2).join('; ')}`);
  }
  return result.bytes;
}

/** Bake pending edits into memory so index-based actions (OCR, sign) stay valid. */
async function flushEdits(s) {
  if (!hasDoc(s) || s.closed) return;
  if (
    !s.annotations.length &&
    !Object.keys(s.formValues).length &&
    !Object.keys(s.rotations).length &&
    s.pageOrder.length === s.originalCount
  ) {
    return;
  }
  const bytes = await buildEditedBytes(s);
  if (s.closed) return;
  await openBytes(s, bytes, s.fileName, s.filePath, {
    history: 'none',
    dirty: true,
    keepSignDraft: true,
  });
  if (!s.closed) syncHistoryCurrent(s);
}

function pdfHasSignature(bytes) {
  try {
    return new TextDecoder('latin1').decode(bytes).includes('/ByteRange');
  } catch {
    return false;
  }
}

function hasPendingEdits(s) {
  return Boolean(
    s.annotations.length ||
      Object.keys(s.formValues).length ||
      Object.keys(s.rotations).length ||
      s.pageOrder.length !== s.originalCount
  );
}

/** Apply a placed signature to a copy of `bytes`; the draft stays in the
    open document so it can still be moved or discarded. */
async function signDraftBytes(bytes, draft, pageIndex) {
  const result = await window.omnipdf.sign({
    bytes,
    pageIndex,
    rect: { x: draft.rect.x, y: draft.rect.y, w: draft.rect.w, h: draft.rect.h },
    name: draft.name,
    reason: draft.reason,
    location: draft.location,
    signatureImage: draft.signatureImage || undefined,
    formValues: {},
    annotations: [],
    pageOps: { rotations: {} },
  });
  return result.bytes;
}

async function save(s, asNew) {
  if (!hasDoc(s) || s.closed) return;
  if (s.signDraft) {
    setMsgFor(s, 'The placed signature is not applied yet — choose Sign document or Discard');
    return;
  }
  const signed = pdfHasSignature(s.bytes);
  const pending = hasPendingEdits(s);

  if (signed && pending) {
    const ok = await openDialog(el['dlg-signedit']);
    if (!ok) {
      setMsgFor(s, 'Save cancelled');
      return;
    }
  }

  setMsgFor(s, 'Saving…');
  // A signed PDF must be written byte-for-byte. Running it through the edit
  // pipeline would rewrite the document and strip its signature dictionary.
  let bytes = signed && !pending ? s.bytes : await buildEditedBytes(s);

  let target = s.filePath;
  if (asNew || !target) {
    const out = await window.omnipdf.saveAs({
      bytes,
      suggestedName: s.fileName || 'document.pdf',
    });
    if (!out) {
      setMsgFor(s, 'Save cancelled');
      return;
    }
    target = out.path;
    s.fileName = out.name;
    s.filePath = out.path;
  } else {
    await window.omnipdf.save({ path: target, bytes });
  }

  if (s.closed) return;
  await openBytes(s, bytes, s.fileName, target, { history: 'none', dirty: false });
  setDirty(s, false);
  syncHistoryCurrent(s);
  refreshRecentFiles();
  setMsgFor(
    s,
    signed && pending
      ? 'Saved a modified copy; the previous signature was removed'
      : 'Saved'
  );
}

async function extractCurrent(s) {
  if (!hasDoc(s) || s !== state) return;
  const bytes = await buildEditedBytes(s);
  const pageIndex = s.current;
  const out = await window.omnipdf.extract({ bytes, indices: [pageIndex] });
  if (!out) return;
  const saved = await window.omnipdf.saveAs({
    bytes: out.bytes,
    suggestedName: `page-${pageIndex + 1}.pdf`,
  });
  if (saved) setMsg(`Extracted to ${saved.name}`);
}

/* -------------------------------------------------------------------- OCR */

async function rasterize(s, idx, scale, lang) {
  const page = await s.pdf.getPage(idx + 1);
  const rotation = pageRotation(s, page, idx);
  const vp = page.getViewport({ scale, rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(vp.width));
  canvas.height = Math.max(1, Math.floor(vp.height));
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
  releasePageData(page);

  const base = page.getViewport({ scale: 1, rotation });
  return {
    index: idx,
    pngBase64: canvas.toDataURL('image/png').split(',')[1],
    dispWidth: base.width,
    dispHeight: base.height,
    pxPerPt: scale,
    lang,
  };
}

async function runOcr(s) {
  if (!hasDoc(s) || s !== state) return;
  const ok = await openDialog(el['dlg-ocr']);
  if (!ok || s !== state) return;

  const scope = el['ocr-scope'].value;
  const lang = el['ocr-lang'].value;

  await flushEdits(s);
  if (s !== state || s.closed) return;

  const targets = scope === 'current' ? [s.pageOrder[s.current]] : s.pageOrder.slice();
  const pages = [];
  for (const idx of targets) {
    setMsg(`Rasterising page ${pages.length + 1} of ${targets.length}…`);
    pages.push(await rasterize(s, idx, 200 / 72, lang));
  }

  setMsg(`Running OCR on ${pages.length} page${pages.length === 1 ? '' : 's'} — this may take a while…`);
  try {
    const result = await window.omnipdf.ocr({
      bytes: s.bytes,
      pages,
      formValues: {},
      annotations: [],
      pageOps: { rotations: {} },
    });
    if (s.closed) return;
    await openBytes(s, result.bytes, s.fileName, s.filePath, {
      history: 'none',
      dirty: true,
      keepSignDraft: true,
    });
    setDirty(s, true);
    pushHistory(s, { label: 'Run OCR' });
    const words = result.results.reduce((sum, r) => sum + r.wordCount, 0);
    const conf = result.results.length
      ? Math.round(result.results.reduce((sum, r) => sum + r.confidence, 0) / result.results.length)
      : 0;
    setMsgFor(s, `OCR complete: ${words} words, mean confidence ${conf}% — save to keep the text layer`);
  } catch (err) {
    setMsgFor(s, `OCR failed: ${err.message || err}`);
  }
}

/* ----------------------------------------------------------------- search */

async function getTextItems(s, idx) {
  if (s.textItems.has(idx)) return s.textItems.get(idx);
  const page = await s.pdf.getPage(idx + 1);
  const content = await page.getTextContent();
  const items = content.items.filter((i) => i.str && i.str.trim());
  s.textItems.set(idx, items);
  return items;
}

async function runSearch(s, query) {
  if (!s || s.closed) return;
  const token = (s.searchToken += 1);
  s.searchHits = [];
  s.searchActive = 0;
  s.searchQuery = String(query || '');

  const needle = s.searchQuery.trim().toLowerCase();
  if (!needle || !hasDoc(s)) {
    if (s === state) {
      el['search-count'].textContent = '';
      syncFindButtons(s);
      for (const idx of s.pageOrder) paintSearch(s, idx);
    }
    return;
  }

  for (const idx of s.pageOrder) {
    const items = await getTextItems(s, idx);
    if (s.closed || token !== s.searchToken) return;
    for (const item of items) {
      if (item.str.toLowerCase().includes(needle)) s.searchHits.push({ page: idx, item });
    }
  }

  if (s !== state) return;
  el['search-count'].textContent = String(s.searchHits.length);
  syncFindButtons(s);
  for (const idx of s.pageOrder) paintSearch(s, idx);
  if (s.searchHits.length) gotoHit(s, 0);
  else {
    setMsg('No matches');
    syncFindButtons(s);
  }
}

function syncFindButtons(s) {
  const found = Boolean(s && s.searchHits.length);
  el['btn-find-prev'].disabled = !found;
  el['btn-find-next'].disabled = !found;
}

function focusSearch() {
  if (!hasDoc(state)) {
    setMsg('Open a PDF to search');
    return;
  }
  el.search.focus();
  el.search.select();
}

function clearSearch(s) {
  if (!hasDoc(s)) return;
  window.clearTimeout(s.searchTimer);
  el.search.value = '';
  s.searchQuery = '';
  runSearch(s, '').catch(() => {});
}

function isEditingTarget(target) {
  return Boolean(
    target instanceof HTMLElement &&
      (target.matches('input, textarea, select') || target.isContentEditable)
  );
}

function stepFind(delta) {
  const s = state;
  if (!hasDoc(s)) return;
  if (!s.searchHits.length) {
    if (!s.searchQuery.trim()) {
      focusSearch();
      return;
    }
    runSearch(s, s.searchQuery)
      .then(() => {
        if (delta < 0 && s === state && s.searchHits.length) {
          gotoHit(s, s.searchHits.length - 1);
        }
      })
      .catch(() => {});
    return;
  }
  gotoHit(s, s.searchActive + delta);
}

function gotoHit(s, i) {
  if (!s || s !== state || !s.searchHits.length) return;
  s.searchActive = (i + s.searchHits.length) % s.searchHits.length;
  const hit = s.searchHits[s.searchActive];
  const pos = s.pageOrder.indexOf(hit.page);
  if (pos >= 0) scrollToPage(s, pos);
  for (const idx of s.pageOrder) paintSearch(s, idx);
  el['search-count'].textContent = `${s.searchActive + 1}/${s.searchHits.length}`;
  syncFindButtons(s);
}

/* ------------------------------------------------------------- navigation */

// Reading position: the page index plus how far into that page the viewer is.
// The fraction survives zoom and window-size changes, unlike a scroll offset.
function readingPosition(s) {
  if (!s || !hasDoc(s) || s.closed) return null;
  const page = clamp(Math.floor(Number(s.current) || 0), 0, Math.max(0, s.pageOrder.length - 1));
  // Inactive tabs have no page DOM; their page number is enough.
  if (s !== state) return { page, offset: 0 };
  const pageEl = el.pages.children[page];
  if (!pageEl) return { page, offset: 0 };
  const viewerTop = el.viewer.getBoundingClientRect().top;
  const box = pageEl.getBoundingClientRect();
  return {
    page,
    offset: Math.round(clamp((viewerTop - box.top) / Math.max(1, box.height), 0, 1) * 1000) / 1000,
  };
}

function flushReadingPosition(s) {
  if (!s || !s.trackPosition || !s.filePath || s.pendingPosition) return;
  // Pick up a scroll that has not reached the debounced page tracker yet.
  if (s === state) updateCurrentPage(s);
  const position = readingPosition(s);
  if (!position) return;
  window.clearTimeout(s.positionTimer);
  s.positionTimer = null;
  window.omnipdf
    .savePosition({ path: s.filePath, page: position.page, offset: position.offset })
    .catch(() => {});
}

function queueReadingPosition(s) {
  if (!s || !s.trackPosition || !s.filePath || s.pendingPosition) return;
  window.clearTimeout(s.positionTimer);
  s.positionTimer = window.setTimeout(() => {
    s.positionTimer = null;
    flushReadingPosition(s);
  }, 500);
}

function restoreReadingPosition(s, position) {
  if (!s || s !== state || !hasDoc(s) || !position) return;
  const page = clamp(Math.floor(Number(position.page) || 0), 0, Math.max(0, s.pageOrder.length - 1));
  const fraction = clamp(Number(position.offset) || 0, 0, 1);
  scrollToPage(s, page);
  const pageEl = el.pages.children[page];
  if (pageEl) {
    const viewerTop = el.viewer.getBoundingClientRect().top;
    const box = pageEl.getBoundingClientRect();
    el.viewer.scrollTop += box.top - viewerTop + box.height * fraction;
  }
  updateCurrentPage(s);
  revealThumb(s);
}

function applyPendingPosition(s) {
  if (!s || s !== state || !hasDoc(s) || !s.pendingPosition) return false;
  const position = s.pendingPosition;
  s.pendingPosition = null;
  restoreReadingPosition(s, position);
  return true;
}

function scrollToPage(s, pos) {
  if (s !== state || !hasDoc(s)) return;
  const safe = clamp(Number(pos) || 0, 0, Math.max(0, s.pageOrder.length - 1));
  s.current = safe;
  el['page-input'].value = String(safe + 1);
  markCurrentThumb(s, s.pageOrder[safe]);
  // A click on a thumbnail, or a jump from the page box, is an explicit move:
  // bring that thumbnail into view even if the strip was scrolled by hand a
  // moment ago.
  stripHoldUntil = 0;
  const target = el.pages.children[safe];
  if (target) target.scrollIntoView({ block: 'start', behavior: 'auto' });
  revealThumb(s);
  queueReadingPosition(s);
}

// Keep the left page navigator on the page being read. Centring a thumbnail is
// arithmetic on the sidebar's own scroll box: scrollIntoView() also scrolls
// every ancestor, and it could move the page view the reader was scrolling.
// Every thumbnail exists with its aspect ratio reserved, so the centre is
// accurate even before that thumbnail is painted.
let stripHoldUntil = 0;

function revealThumb(s) {
  if (!s || s !== state || !hasDoc(s)) return;
  if (Date.now() < stripHoldUntil) return;
  const thumb = s.thumbEls.get(s.pageOrder[s.current]);
  const sidebar = el.sidebar;
  if (!thumb || !sidebar) return;
  const max = sidebar.scrollHeight - sidebar.clientHeight;
  if (max <= 1) return;
  const box = thumb.getBoundingClientRect();
  const view = sidebar.getBoundingClientRect();
  const target = clamp(
    sidebar.scrollTop + (box.top - view.top) - (sidebar.clientHeight - box.height) / 2,
    0,
    max
  );
  if (Math.abs(sidebar.scrollTop - target) > 1) sidebar.scrollTop = target;
}

function focusPageInput() {
  if (!hasDoc(state)) {
    setMsg('Open a PDF first');
    return;
  }
  el['page-input'].focus();
  el['page-input'].select();
}

// Mark one thumbnail as current. Writing the class on every thumbnail on each
// page change was one style write per page of the book.
function markCurrentThumb(s, idx) {
  if (!s || s.thumbMarked === idx) return;
  const prev = s.thumbEls.get(s.thumbMarked);
  if (prev) prev.classList.remove('is-current');
  const next = s.thumbEls.get(idx);
  if (next) next.classList.add('is-current');
  s.thumbMarked = idx;
}

function updateCurrentPage(s) {
  if (!s || s !== state || !hasDoc(s)) return;
  // Offsets, not one rectangle per page: this runs while the reader scrolls,
  // and 1,024 rectangle reads per call forced a layout every time. #viewer is
  // the offset parent of a page, so offsetTop is in scroll coordinates.
  const scrollTop = el.viewer.scrollTop;
  const line = scrollTop + 12;
  const children = el.pages.children;
  let best = 0;
  let bestDist = Infinity;
  for (let pos = 0; pos < children.length; pos += 1) {
    const div = children[pos];
    const start = div.offsetTop;
    if (start + div.offsetHeight <= scrollTop) continue;
    const dist = Math.abs(start - line);
    if (dist < bestDist) {
      bestDist = dist;
      best = pos;
    }
  }
  s.current = best;
  el['page-input'].value = String(best + 1);
  markCurrentThumb(s, s.pageOrder[best]);
  if (best !== s.thumbCenter) {
    s.thumbCenter = best;
    // Scroll the strip now, not after the refill below. The refill can take a
    // second per thumbnail, and a scroll that keeps moving restarts it.
    revealThumb(s);
    scheduleThumbStrip(s);
  }
}

// Pages whose box is within `margin` of the visible area. Every box is read in
// a single pass with no style write in between, so a long document costs one
// layout instead of one layout per page.
function pagesNearViewport(s, margin) {
  const near = new Set();
  const viewer = el.viewer;
  const top = viewer.scrollTop - margin;
  const bottom = viewer.scrollTop + viewer.clientHeight + margin;
  // offsetTop and offsetHeight are arithmetic reads once layout is clean,
  // unlike one getBoundingClientRect() per page: at 1,024 pages that forced
  // two synchronous layout passes on every settled zoom.
  for (const idx of s.pageOrder) {
    const entry = s.pageEls.get(idx);
    if (!entry) continue;
    const start = entry.div.offsetTop;
    if (start + entry.div.offsetHeight > top && start < bottom) near.add(idx);
  }
  return near;
}

async function applyScale(s, focal = null) {
  if (!hasDoc(s) || s !== state || !s.pageEls.size) return;
  const oldScale = s.layoutScale || s.scale;
  const nextScale = s.scale;
  if (Math.abs(nextScale - oldScale) < 0.0001) return;

  const anchorPos = s.current;
  const anchorEl = el.pages.children[anchorPos] || null;
  const anchorOffset = anchorEl ? el.viewer.scrollTop - anchorEl.offsetTop : 0;

  // Resize the existing page boxes instead of rebuilding all 460 pages. The
  // visible pages are rerendered at the new scale; offscreen pages render when
  // they next intersect the viewport.
  for (const idx of s.pageOrder) {
    const entry = s.pageEls.get(idx);
    if (!entry) continue;
    const baseW = entry.baseW || (entry.vp ? entry.vp.width / oldScale : 0);
    const baseH = entry.baseH || (entry.vp ? entry.vp.height / oldScale : 0);
    const width = Math.max(1, Math.floor(baseW * nextScale));
    const height = Math.max(1, Math.floor(baseH * nextScale));
    entry.rendered = '';
    entry.vp = null;
    entry.renderSeq += 1;
    if (entry.renderTask) {
      try {
        entry.renderTask.cancel();
      } catch {
        /* render already settled */
      }
      entry.renderTask = null;
    }
    // Leave `entry.chain` alone: it serialises renders for this page. The
    // cancel above rejects the in-flight render promptly, and `paintPage`
    // re-checks `renderSeq` before it blits, so the queued render for this
    // scale can never overlap or be overwritten by the cancelled one.
    entry.div.style.width = `${width}px`;
    entry.div.style.height = `${height}px`;
    // Pages that still hold a bitmap keep it: stretching the old one briefly
    // is much better than flashing white, and it is released once the zoom
    // settles. Pages that have none are already blank, so re-blanking them
    // here only cost a canvas reset per page per zoom step.
    clearPageError(entry);
    const textLayer = entry.div.querySelector('.text-layer');
    if (textLayer && textLayer.firstChild) textLayer.innerHTML = '';
    const searchLayer = entry.div.querySelector('.search-layer');
    if (searchLayer && searchLayer.firstChild) searchLayer.innerHTML = '';
  }

  s.layoutScale = nextScale;
  await nextFrame();
  if (s !== state) return;
  if (!scrollFocalIntoView(focal) && anchorEl) {
    // Without a page under the fingers, retain the previous page-top anchor.
    el.viewer.scrollTop = Math.max(0, anchorEl.offsetTop + anchorOffset * (nextScale / oldScale));
  }

  // Keep the old bitmap while the user is still zooming. Rerendering every
  // wheel step at 8 MP is what made high zoom feel slow; the page boxes resize
  // immediately and the visible pages are refreshed once zooming settles.
  window.clearTimeout(scaleRenderTimer);
  scaleRenderTimer = window.setTimeout(() => {
    scaleRenderTimer = null;
    if (s !== state || s.closed) return;
    releaseFarBitmaps(s);
    updateCurrentPage(s);
  }, 160);

  updateCurrentPage(s);
}

// Release the bitmaps of the pages far from the viewport. A page that is on
// screen is never blanked, and neither is a page the observer keeps
// pre-rendered: blanking one of those would leave a page the reader is looking
// at, or is about to scroll to, blank until it crosses the observer's margin
// again, which it does not do while it stays inside it. `refresh` re-renders
// the kept pages at the current scale (zoom needs that); a scroll does not,
// because those pages already hold their bitmap at the current scale.
function releaseFarBitmaps(s, { refresh = true } = {}) {
  if (s !== state || !hasDoc(s)) return;
  const keep = pagesNearViewport(s, RENDER_MARGIN);
  // Refresh the pages near the viewport at the settled scale first, so bailing
  // out of the release below can never leave one of them stretched.
  if (refresh) {
    const view = el.viewer.getBoundingClientRect();
    const rank = (idx) => {
      const entry = s.pageEls.get(idx);
      const box = entry ? entry.div.getBoundingClientRect() : null;
      if (!box) return Infinity;
      if (box.bottom > view.top && box.top < view.bottom) return -1;
      return box.bottom <= view.top ? view.top - box.bottom : box.top - view.bottom;
    };
    // Visible pages first, then each page after its neighbour outward, so a page
    // that still has to parse for the first time is never queued behind pages
    // that are off screen.
    for (const idx of [...keep].sort((a, b) => rank(a) - rank(b))) {
      if (s !== state) return;
      if (s.pageEls.has(idx)) renderPage(s, idx).catch(() => {});
    }
  }
  const scrollTop = el.viewer.scrollTop;
  const viewWidth = el.viewer.clientWidth;
  const viewHeight = el.viewer.clientHeight;
  for (const idx of s.pageOrder) {
    if (s !== state) return;
    if (keep.has(idx)) continue;
    const entry = s.pageEls.get(idx);
    if (!entry) continue;
    if (entry.hasBitmap) {
      const canvas = entry.div.querySelector('.page-canvas');
      // A page that has never painted holds no bitmap to free: its canvas is
      // the 300x150 default (or a thumbnail preview). Resetting one thousand of
      // those allocated and blanked a canvas each, which blocked the first zoom
      // after opening a long book for tens of seconds.
      if (canvas && canvas.width > 1) {
        // The reader moved while this pass was running. The kept set was measured
        // at the old position, so stop instead of blanking a page under the new
        // one; the next settle releases the rest.
        if (
          el.viewer.scrollTop !== scrollTop ||
          el.viewer.clientWidth !== viewWidth ||
          el.viewer.clientHeight !== viewHeight
        ) {
          return;
        }
        entry.hasBitmap = false;
        // The page must render from scratch when it comes back, not be treated
        // as already drawn at this scale.
        entry.rendered = '';
        blankCanvas(canvas);
      }
    }
    // Shrink the annotation overlay too; its full-page bitmap is another ~17 MB
    // per page and is repainted by layoutPage() when the page comes back.
    const overlay = entry.div.querySelector('.anno-layer');
    if (overlay && (overlay.width > 1 || overlay.height > 1)) {
      if (
        el.viewer.scrollTop !== scrollTop ||
        el.viewer.clientWidth !== viewWidth ||
        el.viewer.clientHeight !== viewHeight
      ) {
        return;
      }
      overlay.width = 1;
      overlay.height = 1;
    }
    // Drop the decoded page image too, not only the drawn canvas.
    if (entry.page) {
      const page = entry.page;
      entry.page = null;
      releasePageData(page);
    }
  }
}

// A dead GPU process takes the pixels of every canvas with it. Chromium starts
// a new GPU process, but each canvas keeps its size and the app's flags still
// say "rendered", so pages and thumbnails stay blank or black. Drop those
// flags and draw what is on screen again.
function recoverFromGpuLoss() {
  const s = state;
  if (!s || s.closed || !hasDoc(s)) return;
  // Abort any strip run that is still drawing from the lost canvases.
  s.thumbRun = (s.thumbRun || 0) + 1;
  for (const idx of s.pageOrder) {
    const entry = s.pageEls.get(idx);
    if (entry) {
      entry.renderSeq += 1;
      entry.rendered = '';
      entry.hasBitmap = false;
      entry.vp = null;
      if (entry.renderTask) {
        try {
          entry.renderTask.cancel();
        } catch {
          /* render already settled */
        }
        entry.renderTask = null;
      }
      // A new canvas element gets a fresh drawing context on the restarted
      // GPU process. Reusing the old element after a crash could leave its
      // context broken, which paints black pages.
      const canvas = entry.div.querySelector('.page-canvas');
      if (canvas) {
        const fresh = document.createElement('canvas');
        fresh.className = 'page-canvas';
        fresh.width = 1;
        fresh.height = 1;
        canvas.replaceWith(fresh);
      }
      // The annotation overlay has the same problem, and it also needs a fresh
      // element so layoutPage() resizes and repaints the annotations from the
      // saved vector data instead of drawing on a dead context.
      const overlay = entry.div.querySelector('.anno-layer');
      if (overlay) {
        const freshOverlay = document.createElement('canvas');
        freshOverlay.className = 'anno-layer';
        freshOverlay.width = 1;
        freshOverlay.height = 1;
        freshOverlay.addEventListener('pointerdown', (ev) => onOverlayDown(s, ev, idx));
        overlay.replaceWith(freshOverlay);
      }
    }
    const thumb = s.thumbEls.get(idx);
    if (thumb) {
      // A done thumbnail is skipped by the strip render, so clear the flag and
      // give the box a fresh canvas for the redraw.
      delete thumb.dataset.done;
      delete thumb.dataset.dpr;
      const canvas = thumb.querySelector('canvas');
      if (canvas) {
        const fresh = document.createElement('canvas');
        fresh.width = 1;
        fresh.height = 1;
        if (canvas.style.aspectRatio) fresh.style.aspectRatio = canvas.style.aspectRatio;
        canvas.replaceWith(fresh);
      }
    }
  }
  // Redraw the pages around the viewport first, then the strip around the
  // current page.
  releaseFarBitmaps(s);
  scheduleThumbStrip(s);
}

async function setScale(s, next, focal = null) {
  cancelWheelZoom();
  if (!hasDoc(s) || s !== state) return;
  const target = clamp(next, MIN_SCALE, MAX_SCALE);
  if (Math.abs(target - s.scale) < 0.0001) return;
  s.scale = target;
  syncChrome(s);
  await applyScale(s, focal);
}

function commitZoomInput() {
  const s = state;
  if (!hasDoc(s)) {
    setZoomLabel(1);
    return;
  }
  const raw = el['zoom-label'].value.trim().replace(/%$/, '').replace(',', '.');
  const pct = Number.parseFloat(raw);
  if (!Number.isFinite(pct) || pct <= 0) {
    setZoomLabel(wheelZoom && wheelZoom.s === s ? wheelZoom.target : s.scale);
    return;
  }
  const target = clamp(pct / 100, MIN_SCALE, MAX_SCALE);
  setZoomLabel(target);
  setScale(s, target).catch(() => {});
}

function resetZoomPreview() {
  el.pages.style.transform = '';
  el.pages.style.transformOrigin = '';
  el.pages.classList.remove('is-pinching');
}

function cancelWheelZoom() {
  if (!wheelZoom) return false;
  const current = wheelZoom;
  wheelZoom = null;
  window.clearTimeout(current.timer);
  if (current.frame) window.cancelAnimationFrame(current.frame);
  resetZoomPreview();
  setZoomLabel(current.s.scale);
  return true;
}

function commitWheelZoom() {
  if (!wheelZoom) return;
  const current = wheelZoom;
  wheelZoom = null;
  window.clearTimeout(current.timer);
  if (current.frame) window.cancelAnimationFrame(current.frame);
  resetZoomPreview();

  const s = current.s;
  if (s !== state || !hasDoc(s)) return;
  const target = clamp(current.target, MIN_SCALE, MAX_SCALE);
  if (Math.abs(target - s.scale) < 0.0001) {
    setZoomLabel(s.scale);
    return;
  }
  const focal = current.focal ? { ...current.focal, x: current.x, y: current.y } : null;
  setScale(s, target, focal).catch(() => {});
}

// Touchpad and Ctrl/Cmd-wheel zoom previews with a compositor transform, like
// the touch pinch. Resizing every page box on each wheel tick made trackpad
// zooming choppy, so the real layout change waits until the wheel goes idle.
function onZoomWheel(ev) {
  if (!hasDoc(state) || !(ev.ctrlKey || ev.metaKey) || pinch) return;
  const delta = Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) ? ev.deltaY : ev.deltaX;
  if (!delta) return;
  ev.preventDefault();

  const s = state;
  if (!wheelZoom || wheelZoom.s !== s) {
    cancelWheelZoom();
    const pagesBox = el.pages.getBoundingClientRect();
    wheelZoom = {
      s,
      startScale: s.scale,
      target: s.scale,
      focal: pageFocalAt(ev.clientX, ev.clientY),
      x: ev.clientX,
      y: ev.clientY,
      timer: 0,
      frame: 0,
    };
    el.pages.style.transformOrigin = `${ev.clientX - pagesBox.left}px ${ev.clientY - pagesBox.top}px`;
    el.pages.style.transform = 'scale(1)';
    el.pages.classList.add('is-pinching');
  }

  const current = wheelZoom;
  current.target = clamp(
    current.target * Math.exp(-delta * 0.0015),
    MIN_SCALE,
    MAX_SCALE
  );
  current.x = ev.clientX;
  current.y = ev.clientY;

  if (!current.frame) {
    current.frame = window.requestAnimationFrame(() => {
      if (!wheelZoom) return;
      wheelZoom.frame = 0;
      el.pages.style.transform = `scale(${wheelZoom.target / wheelZoom.startScale})`;
      setZoomLabel(wheelZoom.target);
    });
  }

  window.clearTimeout(current.timer);
  current.timer = window.setTimeout(commitWheelZoom, 140);
}

function touchMetrics(touches) {
  const first = touches[0];
  const second = touches[1];
  const dx = second.clientX - first.clientX;
  const dy = second.clientY - first.clientY;
  return {
    distance: Math.hypot(dx, dy),
    x: (first.clientX + second.clientX) / 2,
    y: (first.clientY + second.clientY) / 2,
  };
}

function findTouch(touches, identifier) {
  for (const item of touches) {
    if (item.identifier === identifier) return item;
  }
  return null;
}

function scrollFocalIntoView(focal) {
  if (!focal || !focal.element || !focal.element.isConnected) return false;
  const box = focal.element.getBoundingClientRect();
  if (box.width < 1 || box.height < 1) return false;
  const targetX = box.left + focal.fx * box.width;
  const targetY = box.top + focal.fy * box.height;
  el.viewer.scrollLeft += targetX - focal.x;
  el.viewer.scrollTop += targetY - focal.y;
  return true;
}

function pageFocalAt(x, y) {
  const node = document.elementFromPoint(x, y);
  const page = node && node.closest ? node.closest('.page') : null;
  if (!page || !el.pages.contains(page)) return null;
  const box = page.getBoundingClientRect();
  if (box.width < 1 || box.height < 1) return null;
  return {
    element: page,
    fx: clamp((x - box.left) / box.width, 0, 1),
    fy: clamp((y - box.top) / box.height, 0, 1),
  };
}

function startPinch(ev) {
  if (pinch || ev.touches.length !== 2) return;
  const s = state;
  if (!hasDoc(s) || !s.pageEls.size || s.signMode || s.signPlacement) return;
  const metrics = touchMetrics(ev.touches);
  if (metrics.distance < 12) return;
  cancelWheelZoom();

  const pagesBox = el.pages.getBoundingClientRect();
  pinch = {
    s,
    touchA: ev.touches[0].identifier,
    touchB: ev.touches[1].identifier,
    startScale: s.scale,
    target: s.scale,
    startDistance: metrics.distance,
    startX: metrics.x,
    startY: metrics.y,
    x: metrics.x,
    y: metrics.y,
    focal: pageFocalAt(metrics.x, metrics.y),
  };

  // The transform previews the zoom at 60fps. The page canvases are untouched
  // until the gesture ends, when setScale performs the single real resize.
  el.pages.style.transformOrigin = `${metrics.x - pagesBox.left}px ${metrics.y - pagesBox.top}px`;
  el.pages.style.transform = 'scale(1)';
  el.pages.classList.add('is-pinching');
  setZoomLabel(s.scale);

  // A second finger must not leave a half-finished annotation behind.
  if (s.drag) {
    s.drag = null;
    for (const idx of s.pageOrder) paintAnnotations(s, idx);
  }
  ev.preventDefault();
}

function movePinch(ev) {
  if (!pinch) return;
  const first = findTouch(ev.touches, pinch.touchA);
  const second = findTouch(ev.touches, pinch.touchB);
  if (!first || !second) {
    finishPinch(ev);
    return;
  }
  const metrics = touchMetrics([first, second]);
  if (metrics.distance < 1) return;
  ev.preventDefault();

  const target = clamp(
    pinch.startScale * (metrics.distance / pinch.startDistance),
    MIN_SCALE,
    MAX_SCALE
  );
  const factor = target / pinch.startScale;
  const dx = metrics.x - pinch.startX;
  const dy = metrics.y - pinch.startY;
  pinch.target = target;
  pinch.x = metrics.x;
  pinch.y = metrics.y;
  el.pages.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${factor})`;
  setZoomLabel(target);
}

function finishPinch(ev, cancelled = false) {
  if (!pinch) return;
  const current = pinch;
  pinch = null;
  el.pages.style.transform = '';
  el.pages.style.transformOrigin = '';
  el.pages.classList.remove('is-pinching');
  if (ev && ev.cancelable) ev.preventDefault();

  const s = current.s;
  if (s !== state || !hasDoc(s)) return;
  if (cancelled) {
    setZoomLabel(s.scale);
    return;
  }

  const target = clamp(current.target, MIN_SCALE, MAX_SCALE);
  const focal = current.focal
    ? { ...current.focal, x: current.x, y: current.y }
    : null;
  if (Math.abs(target - s.scale) < 0.0001) {
    // Fingers may have translated without changing the distance. Keep the PDF
    // point under them instead of snapping the content back.
    scrollFocalIntoView(focal);
    updateCurrentPage(s);
    setZoomLabel(s.scale);
    return;
  }
  setScale(s, target, focal).catch(() => {});
}

function onTouchStart(ev) {
  if (ev.touches.length === 2) startPinch(ev);
}

function onTouchMove(ev) {
  if (!pinch) return;
  movePinch(ev);
}

function onTouchEnd(ev) {
  if (pinch && ev.touches.length < 2) finishPinch(ev);
}

function onTouchCancel(ev) {
  if (pinch) finishPinch(ev, true);
}

async function fitWidth(s) {
  if (!hasDoc(s) || s !== state) return;
  const vp = await getViewport(s, s.pageOrder[s.current], 1);
  await setScale(s, availablePageWidth() / Math.max(vp.width, 1));
}

async function fitPage(s) {
  if (!hasDoc(s) || s !== state) return;
  const vp = await getViewport(s, s.pageOrder[s.current], 1);
  const availableH = Math.max(0, el.viewer.clientHeight - 40);
  await setScale(
    s,
    Math.min(availablePageWidth() / Math.max(vp.width, 1), availableH / Math.max(vp.height, 1))
  );
}

async function actualSize(s) {
  if (!hasDoc(s) || s !== state) return;
  await setScale(s, 1);
}

// Fullscreen reading mode keeps the active page fitted when the tab or
// document changes. Callers restore the reading position first, so the zoom
// change preserves that anchor instead of jumping back to the top.
async function fitActivePageToFullscreen(s = state) {
  if (!document.body.classList.contains('is-fullscreen')) return;
  if (!s || s !== state || !hasDoc(s)) return;
  await fitPage(s);
}

/* --------------------------------------------------------------- commands */

function inkColorName(value) {
  const hit = INK_COLORS.find((c) => c.value.toLowerCase() === String(value).toLowerCase());
  return hit ? hit.name : 'Custom';
}

function inkWidthName(value) {
  const hit = INK_WIDTHS.find((w) => Math.abs(w.value - value) < 0.01);
  return hit ? hit.name : `${value} pt`;
}

function loadInkSettings() {
  try {
    const color = localStorage.getItem(INK_COLOR_KEY);
    if (/^#[0-9a-f]{6}$/i.test(color || '')) ink.color = color.toLowerCase();
    const width = Number(localStorage.getItem(INK_WIDTH_KEY));
    if (Number.isFinite(width) && width >= 0.75 && width <= 12) ink.width = width;
  } catch {
    /* preferences are optional */
  }
}

function saveInkSettings() {
  try {
    localStorage.setItem(INK_COLOR_KEY, ink.color);
    localStorage.setItem(INK_WIDTH_KEY, String(ink.width));
  } catch {
    /* ignore */
  }
}

function paintInkPreview() {
  const canvas = el['ink-preview'];
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = 290;
  const h = 36;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = ink.color;
  ctx.lineWidth = Math.max(1, ink.width * 1.7);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(12, h * 0.68);
  ctx.bezierCurveTo(w * 0.24, h * 0.02, w * 0.36, h * 1.02, w * 0.5, h * 0.5);
  ctx.bezierCurveTo(w * 0.64, h * 0.02, w * 0.78, h * 0.9, w - 12, h * 0.32);
  ctx.stroke();
}

function syncInkControls() {
  const drawButton = document.querySelector('#tool-group [data-tool="ink"]');
  if (drawButton) drawButton.style.setProperty('--ink-color', ink.color);
  if (el['draw-options']) el['draw-options'].style.setProperty('--ink-color', ink.color);

  const colorRoot = el['ink-colors'];
  if (colorRoot) {
    for (const button of colorRoot.querySelectorAll('[data-color]')) {
      const active = String(button.dataset.color).toLowerCase() === ink.color.toLowerCase();
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  }
  if (el['ink-color-custom']) el['ink-color-custom'].value = ink.color;

  const widthRoot = el['ink-widths'];
  if (widthRoot) {
    for (const button of widthRoot.querySelectorAll('[data-width]')) {
      const active = Math.abs(Number(button.dataset.width) - ink.width) < 0.01;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  }
  paintInkPreview();
}

function setInkColor(value, announce = false) {
  if (!/^#[0-9a-f]{6}$/i.test(String(value || ''))) return;
  ink.color = String(value).toLowerCase();
  saveInkSettings();
  syncInkControls();
  if (announce) setMsg(`Draw color: ${inkColorName(ink.color)}`);
}

function setInkWidth(value, announce = false) {
  const width = clamp(Number(value) || ink.width, 0.75, 12);
  ink.width = Math.round(width * 100) / 100;
  saveInkSettings();
  syncInkControls();
  if (announce) setMsg(`Draw boldness: ${inkWidthName(ink.width)} (${ink.width} pt)`);
}

function stepInkWidth(delta) {
  const index = INK_WIDTHS.findIndex((w) => Math.abs(w.value - ink.width) < 0.01);
  const next = index < 0 ? (delta > 0 ? 0 : INK_WIDTHS.length - 1) : clamp(index + delta, 0, INK_WIDTHS.length - 1);
  setInkWidth(INK_WIDTHS[next].value, true);
}

function positionToolOptions(options, button) {
  if (!options || !button) return;
  const bar = document.querySelector('#toolbar').getBoundingClientRect();
  const btn = button.getBoundingClientRect();
  const width = options.offsetWidth || 318;
  const height = options.offsetHeight || 240;
  let left = btn.left - 8;
  if (left + width > window.innerWidth - 8) left = btn.right - width + 8;
  left = clamp(left, 8, Math.max(8, window.innerWidth - width - 8));
  let top = bar.bottom + 8;
  if (top + height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - height - 8);
  options.style.left = `${Math.round(left)}px`;
  options.style.top = `${Math.round(top)}px`;
  options.style.right = 'auto';
}

function showDrawOptions(show) {
  if (!el['draw-options']) return;
  ink.open = Boolean(show);
  el['draw-options'].hidden = !ink.open;
  const drawButton = document.querySelector('#tool-group [data-tool="ink"]');
  if (drawButton) drawButton.setAttribute('aria-expanded', String(ink.open));
  if (ink.open) {
    positionToolOptions(el['draw-options'], drawButton);
    requestAnimationFrame(paintInkPreview);
  }
}

function setupInkControls() {
  loadInkSettings();
  const drawButton = document.querySelector('#tool-group [data-tool="ink"]');
  if (drawButton) drawButton.setAttribute('aria-expanded', 'false');
  if (!el['draw-options']) return;

  el['ink-colors'].addEventListener('click', (ev) => {
    const button = ev.target.closest('[data-color]');
    if (button) setInkColor(button.dataset.color, true);
  });
  el['ink-color-custom'].addEventListener('input', () => setInkColor(el['ink-color-custom'].value));
  el['ink-color-custom'].addEventListener('change', () => setMsg(`Draw color: ${inkColorName(ink.color)}`));
  el['ink-widths'].addEventListener('click', (ev) => {
    const button = ev.target.closest('[data-width]');
    if (button) setInkWidth(Number(button.dataset.width), true);
  });
  syncInkControls();
}

function textFontName(value) {
  return (TEXT_FONTS[value] || TEXT_FONTS.sans).label;
}

function loadTextStyle() {
  try {
    const color = localStorage.getItem(TEXT_COLOR_KEY);
    if (/^#[0-9a-f]{6}$/i.test(color || '')) textStyle.color = color.toLowerCase();
    const font = localStorage.getItem(TEXT_FONT_KEY);
    if (font && TEXT_FONTS[font]) textStyle.font = font;
    const size = Number(localStorage.getItem(TEXT_SIZE_KEY));
    if (Number.isFinite(size) && size >= 8 && size <= 72) textStyle.size = size;
  } catch {
    /* preferences are optional */
  }
}

function saveTextStyle() {
  try {
    localStorage.setItem(TEXT_COLOR_KEY, textStyle.color);
    localStorage.setItem(TEXT_FONT_KEY, textStyle.font);
    localStorage.setItem(TEXT_SIZE_KEY, String(textStyle.size));
  } catch {
    /* ignore */
  }
}

function paintTextPreview() {
  const canvas = el['text-preview'];
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = 290;
  const h = 36;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  const font = TEXT_FONTS[textStyle.font] || TEXT_FONTS.sans;
  const size = Math.min(24, textStyle.size);
  ctx.fillStyle = textStyle.color;
  ctx.font = `${font.weight} ${size}px ${font.css}`;
  ctx.textBaseline = 'middle';
  ctx.fillText('The quick brown fox', 12, h / 2 + 1);
}

function syncTextControls() {
  const button = document.querySelector('#tool-group [data-tool="text"]');
  if (button) button.style.setProperty('--text-color', textStyle.color);
  if (el['text-options']) el['text-options'].style.setProperty('--ink-color', textStyle.color);

  const colorRoot = el['text-colors'];
  if (colorRoot) {
    for (const swatch of colorRoot.querySelectorAll('[data-text-color]')) {
      const active = String(swatch.dataset.textColor).toLowerCase() === textStyle.color.toLowerCase();
      swatch.classList.toggle('is-active', active);
      swatch.setAttribute('aria-pressed', String(active));
    }
  }
  if (el['text-color-custom']) el['text-color-custom'].value = textStyle.color;

  const fontRoot = el['text-fonts'];
  if (fontRoot) {
    for (const option of fontRoot.querySelectorAll('[data-font]')) {
      const active = option.dataset.font === textStyle.font;
      option.classList.toggle('is-active', active);
      option.setAttribute('aria-pressed', String(active));
    }
  }
  const sizeRoot = el['text-sizes'];
  if (sizeRoot) {
    for (const option of sizeRoot.querySelectorAll('[data-size]')) {
      const active = Math.abs(Number(option.dataset.size) - textStyle.size) < 0.01;
      option.classList.toggle('is-active', active);
      option.setAttribute('aria-pressed', String(active));
    }
  }
  paintTextPreview();
}

function setTextColor(value, announce = false) {
  if (!/^#[0-9a-f]{6}$/i.test(String(value || ''))) return;
  textStyle.color = String(value).toLowerCase();
  saveTextStyle();
  syncTextControls();
  if (announce) setMsg(`Text color: ${inkColorName(textStyle.color)}`);
}

function setTextFont(value, announce = false) {
  if (!TEXT_FONTS[value]) return;
  textStyle.font = value;
  saveTextStyle();
  syncTextControls();
  if (announce) setMsg(`Text font: ${textFontName(value)}`);
}

function setTextSize(value, announce = false) {
  textStyle.size = Math.round(clamp(Number(value) || 12, 8, 72) * 10) / 10;
  saveTextStyle();
  syncTextControls();
  if (announce) setMsg(`Text size: ${textStyle.size} pt`);
}

function showTextOptions(show) {
  if (!el['text-options']) return;
  textStyle.open = Boolean(show);
  el['text-options'].hidden = !textStyle.open;
  const button = document.querySelector('#tool-group [data-tool="text"]');
  if (button) button.setAttribute('aria-expanded', String(textStyle.open));
  if (textStyle.open) {
    positionToolOptions(el['text-options'], button);
    requestAnimationFrame(paintTextPreview);
  }
}

function setupTextControls() {
  loadTextStyle();
  const button = document.querySelector('#tool-group [data-tool="text"]');
  if (button) button.setAttribute('aria-expanded', 'false');
  if (!el['text-options']) return;

  el['text-colors'].addEventListener('click', (ev) => {
    const swatch = ev.target.closest('[data-text-color]');
    if (swatch) setTextColor(swatch.dataset.textColor, true);
  });
  el['text-color-custom'].addEventListener('input', () => setTextColor(el['text-color-custom'].value));
  el['text-color-custom'].addEventListener('change', () => setMsg(`Text color: ${inkColorName(textStyle.color)}`));
  el['text-fonts'].addEventListener('click', (ev) => {
    const option = ev.target.closest('[data-font]');
    if (option) setTextFont(option.dataset.font, true);
  });
  el['text-sizes'].addEventListener('click', (ev) => {
    const option = ev.target.closest('[data-size]');
    if (option) setTextSize(Number(option.dataset.size), true);
  });
  syncTextControls();
}

function setTool(next, options = {}) {
  const reopening = tool === next;
  tool = next;
  for (const button of document.querySelectorAll('#tool-group .tool')) {
    button.classList.toggle('is-active', button.dataset.tool === next);
  }
  if (next !== 'select' && state) state.selected = null;
  if (next === 'ink') {
    const toggle = Boolean(options.toggle && reopening);
    showTextOptions(false);
    showDrawOptions(toggle ? !ink.open : true);
  } else if (next === 'text') {
    const toggle = Boolean(options.toggle && reopening);
    showDrawOptions(false);
    showTextOptions(toggle ? !textStyle.open : true);
  } else {
    showDrawOptions(false);
    showTextOptions(false);
  }
  if (hasDoc(state)) {
    for (const idx of state.pageOrder) layoutPage(state, idx);
  }
  setMsg(
    next === 'select'
      ? 'Select — click an annotation to move it, or drag a corner handle to resize'
      : next === 'ink'
        ? `Draw — ${inkWidthName(ink.width).toLowerCase()} ${inkColorName(ink.color).toLowerCase()} stroke`
        : next === 'text'
          ? `Text — ${textStyle.size} pt ${textFontName(textStyle.font).toLowerCase()}, ${inkColorName(textStyle.color).toLowerCase()}`
          : `${next} tool — drag on a page`
  );
}

async function rotateCurrent(s) {
  if (!hasDoc(s) || s !== state) return;
  const idx = s.pageOrder[s.current];
  s.rotations[idx] = ((s.rotations[idx] || 0) + 90) % 360;
  const entry = s.pageEls.get(idx);
  if (entry) entry.rendered = '';
  const thumb = s.thumbEls.get(idx);
  if (thumb) {
    thumb.dataset.done = '0';
    // Drop the old orientation at once: the box takes the new aspect ratio
    // below, and the redraw lands from renderThumbs() with the same rotation
    // as the main view. The old bitmap must never show in the new box.
    blankCanvas(thumb.querySelector('canvas'));
  }
  const vp = await getViewport(s, idx);
  const thumbBase = await getThumbBaseViewport(s, idx);
  if (s !== state) return;
  if (thumb) {
    applyThumbBase(s, idx, thumb, thumbBase.base);
    // Redraw the thumbnail now so it matches the rotated page view without
    // waiting for a scroll or a later strip refresh.
    renderThumbs(s).catch(() => {});
  }
  if (entry) {
    entry.baseW = s.pageWidth || vp.width / s.scale;
    entry.baseH = vp.height / s.scale;
    entry.div.style.width = `${Math.max(1, Math.floor(entry.baseW * s.scale))}px`;
    entry.div.style.height = `${Math.max(1, Math.floor(entry.baseH * s.scale))}px`;
    entry.vp = vp;
    await renderPage(s, idx);
  }
  setDirty(s, true);
  pushHistory(s, { label: 'Rotate page' });
  setMsg('Page rotated — save to apply');
}

async function deleteCurrent(s) {
  if (!hasDoc(s) || s !== state) return;
  if (s.pageOrder.length <= 1) {
    setMsg('Cannot delete the only page');
    return;
  }
  const pos = s.current;
  const idx = s.pageOrder[pos];
  const droppedDraft = Boolean(s.signDraft && s.signDraft.page === idx);
  // A positioned but unconfirmed box lives on a page index too, and would
  // otherwise keep pointing at the page that is going away.
  const droppedPlacement =
    s.signPlacement && s.signPlacement.page === idx ? structuredClone(s.signPlacement) : null;
  const entry = s.pageEls.get(idx);
  if (entry && s.io) s.io.unobserve(entry.div);
  s.pageOrder.splice(pos, 1);
  s.pageEls.delete(idx);
  s.selected = null;
  if (droppedDraft) s.signDraft = null;
  if (droppedPlacement) {
    s.signPlacement = null;
    el['btn-sign'].classList.remove('is-active');
  }
  const thumb = s.thumbEls.get(idx);
  if (thumb) thumb.remove();
  s.thumbEls.delete(idx);
  await buildPages(s);
  if (s !== state) return;
  syncSignBars(s);
  s.current = Math.min(pos, s.pageOrder.length - 1);
  el['page-total'].textContent = `/ ${s.pageOrder.length}`;
  el['page-input'].max = String(s.pageOrder.length);
  scrollToPage(s, s.current);
  setDirty(s, true);
  const droppedSignature = droppedDraft || Boolean(droppedPlacement);
  pushHistory(s, { label: droppedSignature ? 'Delete page and signature' : 'Delete page' });
  // History snapshots carry a placed signature but not a pending box, so the
  // entry the delete created keeps the box for the Back that restores the page.
  if (droppedPlacement) {
    const h = s.history;
    const deleted = h && h.index >= 0 ? h.entries[h.index] : null;
    if (deleted) deleted.droppedPlacement = droppedPlacement;
  }
  setMsg(
    droppedDraft
      ? 'Page deleted — placed signature discarded'
      : droppedPlacement
        ? 'Page deleted — signature box discarded'
        : 'Page deleted — save to apply'
  );
}

/* -------------------------------------------------------------------- open */

function existingTabFor(filePath) {
  if (!filePath) return null;
  const key = filePath.toLowerCase();
  return tabs.find((t) => t.filePath && t.filePath.toLowerCase() === key) || null;
}

async function openInNewTab(doc) {
  const existing = existingTabFor(doc.path);
  if (existing) {
    activateTab(existing);
    setMsg('Already open');
    refreshRecentFiles();
    return existing;
  }
  const tab = newTab();
  await openBytes(tab, doc.bytes, doc.name, doc.path, doc.position ? { position: doc.position } : {});
  if (doc.path) refreshRecentFiles();
  return tab;
}

async function openPathInNewTab(filePath) {
  if (!filePath) return;
  try {
    const doc = await window.omnipdf.openPath(filePath);
    if (doc) await openInNewTab(doc);
    else refreshRecentFiles();
  } catch (err) {
    setMsg(`Could not open recent file: ${err.message || err}`);
    refreshRecentFiles();
  }
}

async function openFile() {
  const doc = await window.omnipdf.openFile();
  if (!doc) return;
  await openInNewTab(doc);
}

async function openDropped(file) {
  const path = window.omnipdf.pathForFile(file);
  if (path) {
    const doc = await window.omnipdf.openPath(path);
    if (doc) {
      await openInNewTab(doc);
      return;
    }
  }
  const buffer = new Uint8Array(await file.arrayBuffer());
  await openInNewTab({ path: null, name: file.name, bytes: buffer });
}

function renderRecentFiles(items) {
  const list = el['recent-list'];
  list.replaceChildren();
  const valid = Array.isArray(items) ? items : [];
  el['recent-files'].hidden = !valid.length;
  for (const item of valid) {
    const row = document.createElement('div');
    row.className = 'recent-row';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'recent-item';
    button.title = item.path;

    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = item.name;
    const folder = document.createElement('span');
    folder.className = 'recent-folder';
    folder.textContent = item.folder;
    button.append(name, folder);
    button.addEventListener('click', () => openPathInNewTab(item.path));

    // Removing a file here also drops it from the taskbar Jump List and
    // deletes its saved reading position.
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'recent-remove';
    remove.title = `Remove “${item.name}” from recent files`;
    remove.setAttribute('aria-label', `Remove ${item.name} from recent files`);
    remove.textContent = '\u00d7';
    remove.addEventListener('click', async (event) => {
      event.stopPropagation();
      try {
        renderRecentFiles(await window.omnipdf.removeRecent(item.path));
      } catch {
        refreshRecentFiles();
      }
    });

    row.append(button, remove);
    list.appendChild(row);
  }
}

async function refreshRecentFiles() {
  try {
    renderRecentFiles(await window.omnipdf.listRecent());
  } catch {
    renderRecentFiles([]);
  }
}

/* --------------------------------------------------------------- properties */

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatPdfDate(value) {
  if (!value) return '—';
  const m = /^D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/.exec(String(value));
  if (!m) return String(value);
  const date = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] || 0),
    Number(m[5] || 0),
    Number(m[6] || 0)
  );
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

async function collectDocumentProperties(s) {
  if (!hasDoc(s)) return null;
  let info = {};
  try {
    const meta = await s.pdf.getMetadata();
    info = (meta && meta.info) || {};
  } catch {
    info = {};
  }

  let pageSize = '—';
  try {
    const idx = s.pageOrder[s.current] ?? s.pageOrder[0];
    const page = await s.pdf.getPage(idx + 1);
    const rotation = pageRotation(s, page, idx);
    const vp = page.getViewport({ scale: 1, rotation });
    pageSize = `${Math.round(vp.width)} × ${Math.round(vp.height)} pt`;
  } catch {
    /* keep the placeholder */
  }

  return {
    fileName: s.fileName || 'Untitled',
    title: info.Title || '',
    author: info.Author || '',
    subject: info.Subject || '',
    keywords: info.Keywords || '',
    creator: info.Creator || '',
    producer: info.Producer || '',
    created: formatPdfDate(info.CreationDate),
    modified: formatPdfDate(info.ModDate),
    version: info.PDFFormatVersion || '—',
    pages: s.pageOrder.length,
    pageSize,
    fileSize: formatBytes(s.bytes ? s.bytes.length : 0),
    path: s.filePath || '',
  };
}

async function showProperties() {
  const s = state;
  if (!hasDoc(s)) {
    setMsg('Open a PDF to view its properties');
    return;
  }
  let props;
  try {
    props = await collectDocumentProperties(s);
  } catch (err) {
    setMsg(`Could not read document properties: ${err.message || err}`);
    return;
  }
  if (!props || s.closed) return;

  const rows = [
    ['File name', props.fileName],
    ['Title', props.title || '—'],
    ['Author', props.author || '—'],
    ['Subject', props.subject || '—'],
    ['Keywords', props.keywords || '—'],
    ['Creator', props.creator || '—'],
    ['Producer', props.producer || '—'],
    ['Created', props.created],
    ['Modified', props.modified],
    ['PDF version', props.version],
    ['Pages', String(props.pages)],
    ['Current page size', props.pageSize],
    ['File size', props.fileSize],
  ];
  el['props-body'].replaceChildren();
  for (const [label, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value || '—';
    el['props-body'].append(dt, dd);
  }
  el['props-path'].textContent = props.path || 'This PDF has not been saved yet.';
  el['props-reveal'].disabled = !props.path;
  el['props-reveal'].dataset.path = props.path;
  await openDialog(el['dlg-props']);
}

/* ------------------------------------------------------------------ print */

function clearPrintImages() {
  for (const url of printUrls) URL.revokeObjectURL(url);
  printUrls = [];
  el['print-root'].replaceChildren();
}

async function preparePrintImages(s) {
  if (!hasDoc(s)) return 0;
  clearPrintImages();
  let bytes = hasPendingEdits(s) ? await buildEditedBytes(s) : s.bytes;
  const doc = await pdfjsLib.getDocument(pdfLoadOptions(bytes)).promise;
  const count = doc.numPages;
  try {
    for (let pageNumber = 1; pageNumber <= count; pageNumber += 1) {
      if (s.closed) return 0;
      setMsgFor(s, `Preparing page ${pageNumber} of ${count} for print…`);
      const page = await doc.getPage(pageNumber);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(
        PRINT_DPI / 72,
        Math.sqrt(MAX_PRINT_PIXELS / Math.max(1, base.width * base.height))
      );
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error(`Could not prepare page ${pageNumber}`);
      const url = URL.createObjectURL(blob);
      printUrls.push(url);

      const image = new Image();
      image.alt = `Page ${pageNumber}`;
      image.src = url;
      await image.decode();
      releasePageData(page);
      const wrapper = document.createElement('div');
      wrapper.className = 'print-page';
      wrapper.appendChild(image);
      el['print-root'].appendChild(wrapper);
    }
  } finally {
    try {
      await doc.destroy();
    } catch {
      /* ignore */
    }
  }
  return count;
}

async function printCurrent(s) {
  if (printBusy) return;
  if (!hasDoc(s) || s !== state) {
    setMsg('Open a PDF to print');
    return;
  }

  printBusy = true;
  el['btn-print'].disabled = true;
  try {
    const count = await preparePrintImages(s);
    if (!count || s.closed) return;
    setMsgFor(s, `Opening the print dialog for ${count} page${count === 1 ? '' : 's'}…`);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const result = await window.omnipdf.printDocument();
    if (s.closed) return;
    if (result && result.success) {
      setMsgFor(s, `Print job sent — ${count} page${count === 1 ? '' : 's'}`);
    } else if (result && result.failureReason && !/cancel/i.test(result.failureReason)) {
      setMsgFor(s, `Printing failed: ${result.failureReason}`);
    } else {
      setMsgFor(s, 'Print cancelled');
    }
  } catch (err) {
    setMsgFor(s, `Printing failed: ${err.message || err}`);
  } finally {
    clearPrintImages();
    printBusy = false;
    el['btn-print'].disabled = false;
  }
}

/* ---------------------------------------------------------------- updates */

let updateStatus = null;

function updateUpdateButton(status) {
  const button = el['btn-update'];
  if (!button) return;
  const state = status && status.state;
  button.classList.toggle('has-update', state === 'downloaded');
  button.classList.toggle('is-busy', state === 'checking' || state === 'downloading');

  if (state === 'downloaded') {
    button.textContent = 'Restart to update';
    button.title = 'An update is ready; restart to install it';
  } else if (state === 'downloading') {
    button.textContent = `Downloading… ${status.percent ?? 0}%`;
    button.title = 'An update is downloading in the background';
  } else if (state === 'checking') {
    button.textContent = 'Checking…';
    button.title = 'Checking for updates';
  } else {
    button.textContent = 'Updates';
    button.title = 'Check for updates';
  }
}

function hideUpdateBannerSoon(message) {
  window.setTimeout(() => {
    if (el['update-text'].textContent === message && el['update-action'].hidden) {
      el['update-banner'].hidden = true;
    }
  }, 4000);
}

function showUpdateBanner(message, actionLabel, actionKind) {
  el['update-text'].textContent = message;
  el['update-action'].hidden = !actionLabel;
  el['update-action'].textContent = actionLabel || '';
  el['update-action'].dataset.kind = actionKind || '';
  el['update-banner'].hidden = false;
}

function renderUpdate(status) {
  if (!status || !status.state) return;
  updateStatus = status;
  updateUpdateButton(status);
  const interactive = status.interactive === true;

  switch (status.state) {
    case 'checking':
      if (interactive) showUpdateBanner('Checking for updates…');
      break;
    case 'downloading': {
      const percent = status.percent ?? 0;
      const label = status.version ? `OmniPDF ${status.version}` : 'an update';
      showUpdateBanner(`Downloading ${label}… ${percent}%`);
      break;
    }
    case 'downloaded':
      showUpdateBanner(
        `OmniPDF ${status.version || ''} is ready. It installs when you quit.`,
        'Restart now',
        'install'
      );
      break;
    case 'none': {
      if (!interactive) break;
      const message = `OmniPDF ${status.version || ''} is up to date.`;
      showUpdateBanner(message);
      hideUpdateBannerSoon(message);
      break;
    }
    case 'error': {
      if (!interactive) break;
      const message = `Update failed: ${status.message || 'unknown error'}`;
      showUpdateBanner(message);
      hideUpdateBannerSoon(message);
      break;
    }
    case 'unsupported':
    case 'unconfigured': {
      const message = status.message || 'Updates are not configured.';
      showUpdateBanner(message);
      hideUpdateBannerSoon(message);
      break;
    }
    default:
      break;
  }
}

async function restartForUpdate() {
  const dirty = tabs.filter((tab) => tab.dirty).map((tab) => tab.fileName || 'Untitled');
  if (dirty.length) {
    el['update-confirm-text'].textContent =
      `These documents have unsaved changes: ${dirty.join(', ')}. ` +
      'Restarting now discards them and installs the update.';
    const ok = await openDialog(el['dlg-update']);
    if (!ok) return;
  }

  allowUnload = true;
  const result = await window.omnipdf.installUpdate();
  if (!result || !result.installing) {
    allowUnload = false;
    renderUpdate(result);
  }
}

function bindUpdates() {
  window.omnipdf.onUpdate(renderUpdate);
  window.omnipdf
    .updateState()
    .then((status) => {
      updateStatus = status || null;
      if (status && status.state && status.state !== 'idle') renderUpdate(status);
      else updateUpdateButton(status);
    })
    .catch(() => {});

  el['btn-update'].addEventListener('click', async () => {
    const state = updateStatus && updateStatus.state;
    if (state === 'downloaded') {
      restartForUpdate();
      return;
    }
    if (state === 'checking' || state === 'downloading') {
      renderUpdate(updateStatus);
      return;
    }
    try {
      const status = await window.omnipdf.checkForUpdates();
      if (status) renderUpdate(status);
    } catch (err) {
      showUpdateBanner(`Update check failed: ${err.message || err}`);
    }
  });

  el['update-action'].addEventListener('click', () => {
    if (el['update-action'].dataset.kind === 'install') restartForUpdate();
  });
  el['update-dismiss'].addEventListener('click', () => {
    el['update-banner'].hidden = true;
  });
}

/* -------------------------------------------------------------------- init */

function bind() {
  setupSignaturePad();
  setupInkControls();
  setupTextControls();

  // Persist the active reading position before the window goes away.
  // Background tabs were already flushed when they were switched away from.
  window.addEventListener('beforeunload', () => {
    if (state) flushReadingPosition(state);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state) flushReadingPosition(state);
  });

  window.addEventListener('beforeunload', (ev) => {
    if (allowUnload) return;
    if (tabs.some((tab) => tab.dirty)) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });

  el['btn-open'].addEventListener('click', () => openFile());
  el['btn-new-tab'].addEventListener('click', () => openFile());
  el['btn-save'].addEventListener('click', () => save(state, false));
  el['btn-saveas'].addEventListener('click', () => save(state, true));
  el['btn-print'].addEventListener('click', () => printCurrent(state));
  el['recent-clear'].addEventListener('click', async () => {
    try {
      await window.omnipdf.clearRecent();
    } finally {
      refreshRecentFiles();
    }
  });
  el['props-reveal'].addEventListener('click', () => {
    const filePath = el['props-reveal'].dataset.path;
    if (filePath) window.omnipdf.reveal(filePath);
  });
  el['btn-undo'].addEventListener('click', () => undoDocument(state));
  el['btn-redo'].addEventListener('click', () => redoDocument(state));
  el['btn-ocr'].addEventListener('click', () => runOcr(state));
  el['btn-sign'].addEventListener('click', () => startOrConfirmSign(state));
  el['sign-place-confirm'].addEventListener('click', () => {
    const s = state;
    if (!s) return;
    const run = s.signDraft ? commitSignature(s) : confirmSignature(s);
    run.catch((err) => setMsgFor(s, `Signing failed: ${err.message || err}`));
  });
  el['sign-place-cancel'].addEventListener('click', () => {
    const s = state;
    if (!s) return;
    if (s.signDraft) discardSignDraft(s);
    else cancelSignPlacement(s);
  });
  el['btn-rotate'].addEventListener('click', () => rotateCurrent(state));
  el['btn-delete-page'].addEventListener('click', () => deleteCurrent(state));
  el['btn-extract'].addEventListener('click', () => extractCurrent(state));

  el['btn-prev'].addEventListener('click', () => {
    if (state) scrollToPage(state, Math.max(0, state.current - 1));
  });
  el['btn-next'].addEventListener('click', () => {
    if (state) scrollToPage(state, Math.min(state.pageOrder.length - 1, state.current + 1));
  });
  el['page-input'].addEventListener('change', () => {
    const s = state;
    if (!s) return;
    const value = clamp(Number(el['page-input'].value) || 1, 1, s.pageOrder.length || 1);
    scrollToPage(s, value - 1);
  });

  el['btn-zoom-in'].addEventListener('click', () => {
    if (state) setScale(state, state.scale * 1.2);
  });
  el['btn-zoom-out'].addEventListener('click', () => {
    if (state) setScale(state, state.scale / 1.2);
  });
  el['btn-fit'].addEventListener('click', () => {
    if (state) fitWidth(state);
  });
  el['btn-fit-page'].addEventListener('click', () => {
    if (state) fitPage(state);
  });
  el['btn-actual'].addEventListener('click', () => {
    if (state) actualSize(state);
  });
  // Fullscreen is a reading mode: hide the app chrome and fit the current
  // page to the window, then put both back when the user leaves. The native
  // window state stays authoritative, so F11 and the View menu go through the
  // same onFullscreen event as the toolbar button.
  let fullscreenRestore = null;
  let fullscreenFitTimer = 0;
  const fitFullscreenAfterEnter = async () => {
    // Let the chrome collapse and the native resize land before measuring.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await fitActivePageToFullscreen();
  };
  const restoreFullscreenZoom = async () => {
    const restore = fullscreenRestore;
    fullscreenRestore = null;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const s = state;
    if (!restore || restore.tab !== s || !s || !hasDoc(s)) return;
    await setScale(s, restore.scale);
  };
  const syncFullscreenButton = (isFullscreen) => {
    const active = Boolean(isFullscreen);
    el['btn-fullscreen'].classList.toggle('is-active', active);
    el['btn-fullscreen'].setAttribute('aria-pressed', String(active));
    el['btn-fullscreen'].title = active
      ? 'Exit full screen (F11)'
      : 'Enter full screen (F11)';
    const wasFullscreen = document.body.classList.contains('is-fullscreen');
    document.body.classList.toggle('is-fullscreen', active);
    if (active && !wasFullscreen) {
      fullscreenRestore = state && hasDoc(state) ? { tab: state, scale: state.scale } : null;
      fitFullscreenAfterEnter().catch(() => {});
    } else if (!active && wasFullscreen) {
      restoreFullscreenZoom().catch(() => {});
    }
  };
  // The native transition can finish its resize after the first fit attempt.
  window.addEventListener('resize', scheduleThumbRefit);
  window.addEventListener('resize', () => {
    if (!document.body.classList.contains('is-fullscreen')) return;
    window.clearTimeout(fullscreenFitTimer);
    fullscreenFitTimer = window.setTimeout(() => {
      fullscreenFitTimer = 0;
      const s = state;
      if (s && hasDoc(s)) fitActivePageToFullscreen(s).catch(() => {});
    }, 120);
  });
  el['btn-fullscreen'].addEventListener('click', () => {
    window.omnipdf
      .toggleFullscreen()
      .then((isFullscreen) => syncFullscreenButton(Boolean(isFullscreen)))
      .catch(() => {});
  });
  window.omnipdf.onFullscreen(syncFullscreenButton);
  let gpuLossTimer = 0;
  window.omnipdf.onGpuLost(() => {
    // Chromium can report several exits in a row while it restarts the GPU
    // process; one redraw after the burst is enough.
    window.clearTimeout(gpuLossTimer);
    gpuLossTimer = window.setTimeout(() => {
      gpuLossTimer = 0;
      recoverFromGpuLoss();
    }, 300);
  });
  // A dialog closed by Escape can leave focus on one of its controls. Clear
  // that stale focus so the next Escape belongs to the page, not a hidden
  // textarea (which would block the fullscreen exit fallback).
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', () => {
      // Focus restoration happens after the close event, so clear it next tick.
      setTimeout(() => {
        if (document.activeElement && dialog.contains(document.activeElement)) {
          document.activeElement.blur();
        }
      }, 0);
    });
  }
  el['zoom-label'].addEventListener('focus', () => el['zoom-label'].select());
  el['zoom-label'].addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      ev.stopPropagation();
      el['zoom-label'].blur();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      setZoomLabel(state && hasDoc(state) ? state.scale : 1);
      el['zoom-label'].blur();
    }
  });
  el['zoom-label'].addEventListener('blur', commitZoomInput);
  el['btn-find-prev'].addEventListener('click', () => stepFind(-1));
  el['btn-find-next'].addEventListener('click', () => stepFind(1));

  for (const button of document.querySelectorAll('#tool-group .tool')) {
    button.addEventListener('click', () => setTool(button.dataset.tool, { toggle: true }));
  }

  el.search.addEventListener('input', () => {
    const s = state;
    if (!s) return;
    s.searchQuery = el.search.value;
    window.clearTimeout(s.searchTimer);
    s.searchTimer = window.setTimeout(() => {
      if (s === state) runSearch(s, el.search.value);
    }, 220);
  });
  el.search.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && state) {
      ev.preventDefault();
      gotoHit(state, state.searchActive + (ev.shiftKey ? -1 : 1));
    } else if (ev.key === 'Escape' && state) {
      ev.preventDefault();
      clearSearch(state);
      el.search.blur();
    }
  });

  // Track the page during a scroll, not only after it stops: a long scroll
  // kept resetting a trailing timer, so the page number and the strip stayed
  // on the old page until the reader paused. The leading call runs at most
  // every 140 ms, and the trailing one settles the final page and saves the
  // reading position.
  let scrollTimer = null;
  let scrollTrackedAt = 0;
  el.viewer.addEventListener('scroll', () => {
    const now = Date.now();
    if (now - scrollTrackedAt > 140) {
      scrollTrackedAt = now;
      updateCurrentPage(state);
    }
    window.clearTimeout(scrollTimer);
    scrollTimer = window.setTimeout(() => {
      updateCurrentPage(state);
      queueReadingPosition(state);
      // Free pages left far behind while scrolling, not only after a zoom.
      if (state) releaseFarBitmaps(state, { refresh: false });
    }, 90);
  });
  // A reader who scrolls the strip keeps it under their control for a moment,
  // so a page change does not pull the strip away from where they sent it.
  for (const type of ['wheel', 'pointerdown', 'touchstart']) {
    el.sidebar.addEventListener(
      type,
      () => {
        stripHoldUntil = Date.now() + 1200;
      },
      { passive: true }
    );
  }
  el.viewer.addEventListener('wheel', onZoomWheel, { passive: false });
  el.viewer.addEventListener('touchstart', onTouchStart, { passive: false, capture: true });
  el.viewer.addEventListener('touchmove', onTouchMove, { passive: false });
  el.viewer.addEventListener('touchend', onTouchEnd, { passive: false });
  el.viewer.addEventListener('touchcancel', onTouchCancel, { passive: false });

  document.addEventListener('keydown', (ev) => {
    if (ev.ctrlKey && !ev.altKey && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      save(state, ev.shiftKey);
      return;
    }
    if (ev.ctrlKey && !ev.altKey && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      focusSearch();
      return;
    }
    if (ev.ctrlKey && !ev.altKey && ev.key.toLowerCase() === 'g') {
      ev.preventDefault();
      focusPageInput();
      return;
    }
    if (ev.ctrlKey && !ev.altKey && ev.key === 'Tab') {
      ev.preventDefault();
      cycleTabs(ev.shiftKey ? -1 : 1);
      return;
    }
    if (ev.key === 'F3') {
      ev.preventDefault();
      stepFind(ev.shiftKey ? -1 : 1);
      return;
    }
    if (!isEditingTarget(ev.target) && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      if (ev.key.toLowerCase() === 'p') {
        ev.preventDefault();
        setTool('ink', { toggle: true });
        return;
      }
      if (ev.key === '[' || ev.key === ']') {
        ev.preventDefault();
        stepInkWidth(ev.key === ']' ? 1 : -1);
        return;
      }
    }
    if (!isEditingTarget(ev.target) && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      if (ev.key === 'PageDown' || ev.key === 'PageUp') {
        if (!hasDoc(state)) return;
        ev.preventDefault();
        scrollToPage(state, state.current + (ev.key === 'PageDown' ? 1 : -1));
        return;
      }
    }
    if (!isEditingTarget(ev.target) && ev.ctrlKey && !ev.altKey && (ev.key === 'Home' || ev.key === 'End')) {
      if (!hasDoc(state)) return;
      ev.preventDefault();
      scrollToPage(state, ev.key === 'Home' ? 0 : state.pageOrder.length - 1);
      return;
    }
    if (ev.key === 'Escape') {
      if (document.activeElement === el.search) {
        ev.preventDefault();
        clearSearch(state);
        el.search.blur();
        return;
      }
      if (ink.open) {
        ev.preventDefault();
        showDrawOptions(false);
        return;
      }
      if (textStyle.open) {
        ev.preventDefault();
        showTextOptions(false);
        return;
      }
      if (state && state.signPlacement) {
        cancelSignPlacement(state);
        return;
      }
      if (state && state.signMode) {
        state.signMode = false;
        document.body.classList.remove('sign-mode');
        el['btn-sign'].classList.remove('is-active');
        for (const idx of state.pageOrder) layoutPage(state, idx);
        setMsg('');
        return;
      }
      // Escape is the second way out of the chrome-less fullscreen reading
      // mode. Only take it when no dialog, popover, editor or tool owns the
      // key, so existing Escape behavior keeps priority.
      const staleDialogFocus =
        ev.target instanceof Element &&
        Boolean(ev.target.closest('dialog')) &&
        !ev.target.closest('dialog[open]');
      if (
        !ev.defaultPrevented &&
        !document.querySelector('dialog[open]') &&
        (!isEditingTarget(ev.target) || staleDialogFocus) &&
        document.body.classList.contains('is-fullscreen')
      ) {
        ev.preventDefault();
        window.omnipdf
          .toggleFullscreen()
          .then((isFullscreen) => syncFullscreenButton(Boolean(isFullscreen)))
          .catch(() => {});
      }
    }
  });

  window.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    document.body.classList.add('is-dragging');
  });
  window.addEventListener('dragleave', () => document.body.classList.remove('is-dragging'));
  window.addEventListener('drop', (ev) => {
    ev.preventDefault();
    document.body.classList.remove('is-dragging');
    const files = Array.from(ev.dataTransfer?.files || []).filter(
      (file) => /\.pdf$/i.test(file.name) || file.type === 'application/pdf'
    );
    if (!files.length) {
      setMsg('Only PDF files can be opened');
      return;
    }
    (async () => {
      for (const file of files) {
        try {
          await openDropped(file);
        } catch (err) {
          setMsg(String(err.message || err));
        }
      }
    })();
  });

  window.omnipdf.onMenu((payload) => {
    const action = typeof payload === 'string' ? payload : payload && payload.action;
    const filePath = payload && typeof payload === 'object' ? payload.path : '';
    if (action === 'open' || action === 'newTab') openFile();
    else if (action === 'openRecent') openPathInNewTab(filePath);
    else if (action === 'recentCleared' || action === 'recentChanged') refreshRecentFiles();
    else if (action === 'closeTab') closeTab(state);
    else if (action === 'nextTab') cycleTabs(1);
    else if (action === 'prevTab') cycleTabs(-1);
    else if (action === 'save') save(state, false);
    else if (action === 'saveAs') save(state, true);
    else if (action === 'print') printCurrent(state);
    else if (action === 'properties') showProperties();
    else if (action === 'extract') extractCurrent(state);
    else if (action === 'ocr') runOcr(state);
    else if (action === 'sign') startOrConfirmSign(state);
    else if (action === 'rotate') rotateCurrent(state);
    else if (action === 'zoomIn') {
      if (state) setScale(state, state.scale * 1.2);
    } else if (action === 'zoomOut') {
      if (state) setScale(state, state.scale / 1.2);
    } else if (action === 'fit') {
      if (state) fitWidth(state);
    } else if (action === 'fitPage') {
      if (state) fitPage(state);
    } else if (action === 'actualSize') {
      if (state) actualSize(state);
    } else if (action === 'gotoPage') focusPageInput();
    else if (action === 'focusSearch') focusSearch();
    else if (action === 'cert') showCert();
  });

  // Windows hands us the file on the command line (Open with / double-click).
  window.omnipdf.onOpenPaths(async (paths) => {
    for (const filePath of paths) {
      try {
        const doc = await window.omnipdf.openPath(filePath);
        if (doc) await openInNewTab(doc);
      } catch (err) {
        setMsg(String(err.message || err));
      }
    }
  });

  refreshRecentFiles();
  bindUpdates();
}

async function showCert() {
  const info = await window.omnipdf.certInfo();
  el['cert-body'].innerHTML = '';
  const rows = [
    ['Subject', info.subject],
    ['Issued', info.issuedAt ? new Date(info.issuedAt).toLocaleString() : '—'],
    ['Valid until', info.notAfter ? new Date(info.notAfter).toLocaleDateString() : '—'],
    ['Key store', info.path],
  ];
  for (const [label, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value || '—';
    el['cert-body'].append(dt, dd);
  }
  await openDialog(el['dlg-cert']);
}

/* Focused layout regression: a first page's size must not change the width
   at which it opens, and rebuilding bytes after signing must not refit. */
async function smokeLayoutCheck(baseBytes, variantBytes) {
  const openLayoutDoc = async (bytes, name) => {
    const tab = newTab();
    // Measure before the new pages add a scrollbar; openBytes uses this width.
    const available = availablePageWidth();
    await openBytes(tab, bytes, name, null);
    const entry = tab.pageEls.get(tab.pageOrder[0]);
    const widths = tab.pageOrder.map((idx) => {
      const pageEntry = tab.pageEls.get(idx);
      return pageEntry ? pageEntry.div.getBoundingClientRect().width : 0;
    });
    return {
      tab,
      entry,
      widths,
      allFit: widths.length > 0 && widths.every((w) => Math.abs(w - available) <= 1),
      width: entry ? entry.div.getBoundingClientRect().width : 0,
      scale: tab.scale,
      available,
    };
  };

  const base = await openLayoutDoc(baseBytes, 'layout-base.pdf');
  const variant = await openLayoutDoc(variantBytes, 'layout-variant.pdf');
  const fitCheck =
    base.width > 0 &&
    variant.width > 0 &&
    base.allFit &&
    variant.allFit &&
    Math.abs(base.width - base.available) <= 1 &&
    Math.abs(variant.width - variant.available) <= 1 &&
    Math.abs(base.width - variant.width) <= 1 &&
    Math.abs(base.scale - variant.scale) > 0.1;

  const targetScale = clamp(variant.scale * 0.8, MIN_SCALE, MAX_SCALE);
  await setScale(variant.tab, targetScale);
  const beforeScale = variant.tab.scale;
  const beforeLayoutScale = variant.tab.layoutScale;
  const beforeWidth = variant.entry.div.getBoundingClientRect().width;

  let rebuildError = '';
  let signed = null;
  try {
    signed = await window.omnipdf.sign({
      bytes: variant.tab.bytes,
      pageIndex: 0,
      rect: { x: 32, y: 32, w: 160, h: 52 },
      name: 'Layout Regression',
      reason: 'Keep the current zoom after a rebuild',
      location: '',
      formValues: {},
      annotations: [],
      pageOps: { rotations: {} },
    });
  } catch (err) {
    rebuildError = String((err && err.message) || err);
  }
  if (signed) {
    await openBytes(variant.tab, signed.bytes, variant.tab.fileName, variant.tab.filePath, {
      history: 'none',
      dirty: false,
    });
  }

  const rebuiltEntry = variant.tab.pageEls.get(variant.tab.pageOrder[0]);
  const afterScale = variant.tab.scale;
  const afterLayoutScale = variant.tab.layoutScale;
  const afterWidth = rebuiltEntry ? rebuiltEntry.div.getBoundingClientRect().width : 0;
  const rebuildCheck =
    !rebuildError &&
    Boolean(rebuiltEntry) &&
    Math.abs(afterScale - beforeScale) < 0.0001 &&
    Math.abs(afterLayoutScale - beforeLayoutScale) < 0.0001 &&
    Math.abs(afterWidth - beforeWidth) <= 1 &&
    Math.abs(afterWidth - variant.width) > 2;

  // Typing a percentage into the zoom readout must apply that exact zoom.
  el['zoom-label'].value = '150%';
  el['zoom-label'].dispatchEvent(new Event('blur'));
  let zoomInputWidth = 0;
  for (let i = 0; i < 40; i += 1) {
    if (Math.abs(variant.tab.layoutScale - 1.5) < 0.0001) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  zoomInputWidth = rebuiltEntry ? rebuiltEntry.div.getBoundingClientRect().width : 0;
  // Read before the tabs close and the shared label switches to another tab.
  const zoomInputLabel = el['zoom-label'].value;
  const zoomInputCheck =
    Math.abs(variant.tab.scale - 1.5) < 0.0001 &&
    Math.abs(variant.tab.layoutScale - 1.5) < 0.0001 &&
    zoomInputLabel === '150%' &&
    Math.abs(zoomInputWidth - Math.floor(variant.tab.pageWidth * 1.5)) <= 1;

  variant.tab.dirty = false;
  base.tab.dirty = false;
  await closeTab(variant.tab);
  await closeTab(base.tab);

  return {
    ok: fitCheck && rebuildCheck && zoomInputCheck,
    zoomInput: {
      scale: variant.tab.scale,
      layoutScale: variant.tab.layoutScale,
      label: zoomInputLabel,
      width: zoomInputWidth,
      check: zoomInputCheck,
    },
    fit: {
      baseWidth: base.width,
      variantWidth: variant.width,
      baseWidths: base.widths,
      variantWidths: variant.widths,
      baseScale: base.scale,
      variantScale: variant.scale,
      baseAvailable: base.available,
      variantAvailable: variant.available,
      fitCheck,
    },
    rebuild: {
      beforeScale,
      afterScale,
      beforeLayoutScale,
      afterLayoutScale,
      beforeWidth,
      afterWidth,
      fitWidth: variant.width,
      error: rebuildError,
      rebuildCheck,
    },
  };
}

/* Fullscreen regression: entering fullscreen must hide the app chrome and fit
   the current page inside the viewer; leaving must restore both the chrome and
   the exact zoom the user had. Clicking twice also proves the first click
   reached the real BrowserWindow: if the window had not entered fullscreen,
   the second toggle would report true instead of false. */
async function smokeFullscreenCheck(tab) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (predicate, timeout = 5000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await wait(50);
    }
    return Boolean(predicate());
  };
  const button = el['btn-fullscreen'];
  const chrome = ['toolbar', 'tabbar', 'sidebar', 'statusbar'].map((id) =>
    document.getElementById(id)
  );
  const chromeVisible = () =>
    chrome.every(
      (node) =>
        node && getComputedStyle(node).display !== 'none' && node.getClientRects().length > 0
    );
  const result = {
    exists: Boolean(button && button.isConnected),
    entered: false,
    chromeHidden: false,
    pageFitted: false,
    enteredLabel: '',
    enteredLabelMatches: false,
    tabSwitchCheck: false,
    escapePopoverCheck: false,
    escapeDialogCheck: false,
    escapeExitCheck: false,
    exited: false,
    chromeRestored: false,
    exitedLabel: '',
    check: false,
  };
  if (!result.exists) return result;

  const pressed = () => button.getAttribute('aria-pressed') === 'true';
  const inFullscreen = () => document.body.classList.contains('is-fullscreen');
  const withTimeout = async (label, promise, ms = 10000) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`fullscreen step timed out: ${label}`)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  // Set a non-default zoom with an exact label to preserve.
  el['zoom-label'].value = '150%';
  el['zoom-label'].dispatchEvent(new Event('blur'));
  await waitFor(() => Math.abs(tab.scale - 1.5) < 0.0001);
  const startLabel = el['zoom-label'].value;
  const startScale = tab.scale;

  button.click();
  result.entered =
    (await waitFor(() => pressed() && inFullscreen())) && pressed() && inFullscreen();
  result.chromeHidden = !chromeVisible();

  // The native fullscreen resize can land after the first fit attempt. Wait
  // for the viewer height to stop changing, then let the resize debounce refit.
  let lastViewerHeight = -1;
  for (let i = 0; i < 30; i += 1) {
    await wait(120);
    const height = el.viewer.clientHeight;
    if (height === lastViewerHeight) break;
    lastViewerHeight = height;
  }
  await wait(180);

  const pageFits = (s = tab) => {
    const entry = s.pageEls.get(s.pageOrder[s.current]);
    if (!entry || !entry.div) return false;
    const viewerBox = el.viewer.getBoundingClientRect();
    const pageBox = entry.div.getBoundingClientRect();
    return (
      viewerBox.width > 0 &&
      viewerBox.height > 0 &&
      pageBox.width > 0 &&
      pageBox.height > 0 &&
      pageBox.width <= viewerBox.width + 0.5 &&
      pageBox.height <= viewerBox.height + 0.5 &&
      pageBox.top >= viewerBox.top - 0.5 &&
      pageBox.bottom <= viewerBox.bottom + 0.5 &&
      pageBox.left >= viewerBox.left - 0.5 &&
      pageBox.right <= viewerBox.right + 0.5 &&
      pageBox.height >= viewerBox.height * 0.5
    );
  };
  result.pageFitted = await waitFor(() => pageFits(tab));
  const fittedScale = tab.scale;
  result.enteredLabel = el['zoom-label'].value;
  result.enteredLabelMatches =
    Math.abs(fittedScale - startScale) > 0.001 &&
    result.enteredLabel === `${Math.round(fittedScale * 100)}%`;

  // Switching tabs or opening a document in fullscreen must refit the newly
  // active page, even when that tab was left at an overflowing zoom.
  await withTimeout('reset zoom', setScale(tab, 1.5));
  await waitFor(() => Math.abs(tab.scale - 1.5) < 0.0001);
  const staleFitted = pageFits(tab);
  const second = newTab();
  await withTimeout(
    'open second document',
    openBytes(second, tab.bytes.slice(), 'fullscreen-second.pdf', null)
  );
  const secondScale = second.scale;
  const secondFitted = pageFits(second);
  await withTimeout('switch back', activateTab(tab));
  const backScale = tab.scale;
  const backFitted = pageFits(tab);
  result.tabSwitch = {
    staleScale: 1.5,
    staleFitted,
    secondScale,
    secondFitted,
    backScale,
    backFitted,
    tabs: tabs.length,
  };
  // The viewer size can change during the switch (a scrollbar appears when
  // the second document opens, and a fullscreen resize can settle late), so
  // the refit must match the fit for the viewer's current size, computed the
  // same way fitPage does, not a scale measured earlier.
  const backBase = await getViewport(tab, tab.pageOrder[tab.current], 1);
  const backAvailableH = Math.max(0, el.viewer.clientHeight - 40);
  const refitScale = clamp(
    Math.min(
      availablePageWidth() / Math.max(backBase.width, 1),
      backAvailableH / Math.max(backBase.height, 1)
    ),
    MIN_SCALE,
    MAX_SCALE
  );
  result.tabSwitchCheck =
    state === tab &&
    tabs.length === 2 &&
    secondFitted &&
    Math.abs(backScale - refitScale) < 0.01 &&
    backFitted;
  await withTimeout('close second tab', closeTab(second));

  // Escape must close an open tool popover first, leaving fullscreen alone,
  // and only the next press may exit reading mode.
  const drawOptions = el['draw-options'];
  document.querySelector('#tool-group [data-tool="ink"]').click();
  await wait(60);
  const popoverOpened = !drawOptions.hidden;
  const popoverKeySent = await window.omnipdf.smokeKey('Escape');
  const popoverClosed = await waitFor(() => drawOptions.hidden, 2000);
  result.escapePopover = { popoverOpened, popoverKeySent, popoverClosed };
  result.escapePopoverCheck =
    popoverOpened && popoverKeySent && popoverClosed && pressed() && inFullscreen();

  // An open dialog also owns Escape. Send a real key through Electron's input
  // pipeline so the native dialog close is exercised, not just our handler.
  if (!el['dlg-text'].open) el['dlg-text'].showModal();
  await wait(60);
  const dialogOpened = el['dlg-text'].open;
  const hasSmokeKey = typeof window.omnipdf.smokeKey === 'function';
  const keySent = hasSmokeKey ? await window.omnipdf.smokeKey('Escape') : false;
  const dialogClosed = await waitFor(() => !el['dlg-text'].open, 3000);
  result.escapeDialog = {
    dialogOpened,
    hasSmokeKey,
    keySent,
    dialogClosed,
    stillFullscreen: pressed() && inFullscreen(),
  };
  result.escapeDialogCheck = Boolean(
    dialogOpened && keySent && dialogClosed && pressed() && inFullscreen()
  );
  if (el['dlg-text'].open) el['dlg-text'].close();

  const activeBefore = document.activeElement
    ? `${document.activeElement.tagName}${document.activeElement.id ? `#${document.activeElement.id}` : ''}`
    : '';
  let escapeEvents = 0;
  const trackEscape = (event) => {
    if (event.key === 'Escape') escapeEvents += 1;
  };
  document.addEventListener('keydown', trackEscape, true);
  const exitKeySent = await window.omnipdf.smokeKey('Escape');
  const exitedByKey = await waitFor(() => !pressed() && !inFullscreen());
  document.removeEventListener('keydown', trackEscape, true);
  result.escapeExit = { keySent: exitKeySent, escapeEvents, activeBefore, exitedByKey };
  result.escapeExitCheck = exitKeySent && exitedByKey;
  if (!result.escapeExitCheck) button.click();
  result.exited =
    (await waitFor(() => !pressed() && !inFullscreen())) && !pressed() && !inFullscreen();
  setTool('select');
  await waitFor(() => Math.abs(tab.scale - startScale) < 0.0001);
  result.exitedLabel = el['zoom-label'].value;
  result.chromeRestored = chromeVisible();
  result.check =
    result.entered &&
    result.chromeHidden &&
    result.pageFitted &&
    result.enteredLabelMatches &&
    result.tabSwitchCheck &&
    result.escapePopoverCheck &&
    result.escapeDialogCheck &&
    result.escapeExitCheck &&
    result.exited &&
    result.chromeRestored &&
    result.exitedLabel === startLabel &&
    Math.abs(tab.scale - startScale) < 0.0001;
  result.startLabel = startLabel;
  result.startScale = startScale;
  result.enteredScale = fittedScale;
  result.finalScale = tab.scale;
  return result;
}

/* Reading-position regression: save a place in a long document, close it, and
   reopen it through the same file/recent path the UI uses. The viewer and the
   left thumbnail navigator must both return to the saved page. */
async function smokeReadingPositionCheck(positionPath) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (predicate, timeout = 10000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await wait(50);
    }
    return Boolean(predicate());
  };
  const result = { ok: false };
  if (!positionPath) return { ...result, error: 'missing reading-position path' };
  const targetPage = 45;
  const targetOffset = 0.4;
  let tab = null;
  try {
    await openPathInNewTab(positionPath);
    tab = state;
    result.opened = Boolean(
      tab &&
        tab.filePath &&
        tab.filePath.toLowerCase() === positionPath.toLowerCase() &&
        tab.pageOrder.length >= 16
    );
    if (!result.opened) throw new Error('long document did not open from disk');

    scrollToPage(tab, targetPage);
    await wait(150);
    const pageEl = tab.pageEls.get(tab.pageOrder[targetPage]);
    if (!pageEl) throw new Error('saved target page is missing');
    const viewerTop = el.viewer.getBoundingClientRect().top;
    const pageBox = pageEl.div.getBoundingClientRect();
    el.viewer.scrollTop += pageBox.top - viewerTop + pageBox.height * targetOffset;
    updateCurrentPage(tab);
    // Let the 500 ms debounced reading-position save reach the main process.
    await wait(900);
    result.saved = readingPosition(tab);
    result.savedPage = tab.current;
    const storedDoc = await window.omnipdf.openPath(positionPath);
    result.stored = storedDoc && storedDoc.position ? storedDoc.position : null;

    await closeTab(tab);
    tab = null;
    await wait(250);

    await openPathInNewTab(positionPath);
    tab = state;
    result.reopened = Boolean(
      tab && tab.filePath && tab.filePath.toLowerCase() === positionPath.toLowerCase()
    );
    const earlyThumb = tab.thumbEls.get(tab.pageOrder[targetPage]);
    const earlySidebar = document.getElementById('sidebar');
    const earlySidebarBox = earlySidebar.getBoundingClientRect();
    const earlyThumbBox = earlyThumb ? earlyThumb.getBoundingClientRect() : null;
    result.early = {
      done: Boolean(earlyThumb && earlyThumb.dataset.done === '1'),
      active: Boolean(earlyThumb && earlyThumb.classList.contains('is-current')),
      visible: Boolean(
        earlyThumbBox &&
          earlyThumbBox.top >= earlySidebarBox.top - 1.5 &&
          earlyThumbBox.bottom <= earlySidebarBox.bottom + 1.5
      ),
      scrollTop: Math.round(earlySidebar.scrollTop),
    };
    // Checking only the finished strip cannot see the reflow: the final
    // recenter hides the fact that the active page slid out of view while
    // thumbnails grew. Sample throughout rendering so a thumbnail that
    // reserves the wrong height fails the check.
    const strip = document.getElementById('sidebar');
    const midRender = {
      samples: 0,
      deepSamples: 0,
      invisible: 0,
      visibleThroughout: true,
      pendingAtStart: 0,
      pendingAtEnd: 0,
    };
    const pendingThumbs = () =>
      [...tab.thumbEls.values()].filter((thumb) => thumb.dataset.done !== '1').length;
    midRender.pendingAtStart = pendingThumbs();
    const midDeadline = Date.now() + 15000;
    while (Date.now() < midDeadline) {
      const pending = pendingThumbs();
      midRender.pendingAtEnd = pending;
      if (pending === 0) break;
      const stripBox = strip.getBoundingClientRect();
      const active = tab.thumbEls.get(tab.pageOrder[targetPage]);
      const activeBox = active ? active.getBoundingClientRect() : null;
      const visible = Boolean(
        activeBox &&
          activeBox.top >= stripBox.top - 1.5 &&
          activeBox.bottom <= stripBox.bottom + 1.5
      );
      midRender.samples += 1;
      if (pending >= 10) midRender.deepSamples += 1;
      if (!visible) midRender.invisible += 1;
      midRender.visibleThroughout = midRender.visibleThroughout && visible;
      await wait(20);
    }
    midRender.ok =
      midRender.pendingAtStart >= 10 &&
      midRender.samples > 0 &&
      midRender.deepSamples > 0 &&
      midRender.visibleThroughout;
    result.midRender = midRender;

    result.thumbsRendered = await waitFor(() =>
      [...tab.thumbEls.values()].every((thumb) => thumb.dataset.done === '1')
    );

    const reopenedEntry = tab.pageEls.get(tab.pageOrder[targetPage]);
    const reopenedViewerTop = el.viewer.getBoundingClientRect().top;
    const reopenedBox = reopenedEntry ? reopenedEntry.div.getBoundingClientRect() : null;
    const restoredOffset = reopenedBox
      ? (reopenedViewerTop - reopenedBox.top) / Math.max(1, reopenedBox.height)
      : -1;
    const thumb = tab.thumbEls.get(tab.pageOrder[targetPage]);
    const sidebar = document.getElementById('sidebar');
    const sidebarBox = sidebar.getBoundingClientRect();
    const thumbBox = thumb ? thumb.getBoundingClientRect() : null;
    const thumbVisible = Boolean(
      thumbBox && thumbBox.top >= sidebarBox.top - 1.5 && thumbBox.bottom <= sidebarBox.bottom + 1.5
    );
    // The navigator scrolls the active page to the middle of the strip; a
    // couple of pixels covers border rounding and fractional layout.
    const CENTER_TOLERANCE = 1.5;
    const thumbCenter = thumbBox ? thumbBox.top + thumbBox.height / 2 : null;
    const sidebarCenter = sidebarBox.top + sidebarBox.height / 2;
    const centerDelta = thumbCenter == null ? null : thumbCenter - sidebarCenter;
    const thumbBadge = thumb ? thumb.querySelector('.thumb-label') : null;
    result.page = tab.current;
    result.label = el['page-input'].value;
    result.offset = Number(restoredOffset.toFixed(3));
    result.activeThumb = Boolean(thumb && thumb.classList.contains('is-current'));
    result.thumbVisible = thumbVisible;
    result.sidebarScrollTop = Math.round(sidebar.scrollTop);
    result.thumbLabel = thumbBadge ? thumbBadge.textContent.trim() : '';
    result.centerDelta = centerDelta == null ? null : Number(centerDelta.toFixed(2));
    result.thumbCentered = centerDelta != null && Math.abs(centerDelta) <= CENTER_TOLERANCE;
    result.badgeMatches =
      Boolean(result.thumbLabel) && result.thumbLabel === result.label;
    result.ok =
      result.opened &&
      result.savedPage === targetPage &&
      Boolean(result.stored && result.stored.page === targetPage) &&
      Math.abs((result.stored ? result.stored.offset : -1) - targetOffset) <= 0.06 &&
      result.reopened &&
      result.early.active &&
      result.early.visible &&
      result.midRender.ok &&
      result.page === targetPage &&
      result.label === String(targetPage + 1) &&
      result.thumbsRendered &&
      result.activeThumb &&
      result.thumbVisible &&
      result.thumbCentered &&
      result.badgeMatches &&
      result.sidebarScrollTop > 0 &&
      Math.abs(restoredOffset - targetOffset) <= 0.06;
    return result;
  } finally {
    if (tab && !tab.closed) await closeTab(tab);
    try {
      await window.omnipdf.removeRecent(positionPath);
    } catch {
      /* recents are a convenience */
    }
  }
}

/* Annotation editor regression: the Draw and Text popovers must expose and
   persist their style choices, and the Select tool must move and resize both
   ink and text annotations through the real pointer handlers. */
async function smokeAnnotationCheck(tab, savePath) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const inkBefore = { color: ink.color, width: ink.width };
  const textBefore = { color: textStyle.color, font: textStyle.font, size: textStyle.size };
  const storedBefore = {
    inkColor: localStorage.getItem(INK_COLOR_KEY),
    inkWidth: localStorage.getItem(INK_WIDTH_KEY),
    textColor: localStorage.getItem(TEXT_COLOR_KEY),
    textFont: localStorage.getItem(TEXT_FONT_KEY),
    textSize: localStorage.getItem(TEXT_SIZE_KEY),
  };
  const created = [];
  let verdict = { ok: false };

  try {
    setTool('select');
    scrollToPage(tab, 0);
    await wait(250);

    // Pin a non-100% zoom before the annotation checks: the text preview must
    // scale its font to match the PDF at any zoom, so the regression is only
    // meaningful away from 1:1.
    await setScale(tab, 1.5);
    let entry = tab.pageEls.get(tab.pageOrder[0]);
    for (let i = 0; i < 100; i += 1) {
      if (entry && entry.vp) break;
      await wait(50);
      entry = tab.pageEls.get(tab.pageOrder[0]);
    }
    if (!entry || !entry.vp) throw new Error('annotation page not ready');
    let pageRect = entry.div.getBoundingClientRect();
    const viewerRect = el.viewer.getBoundingClientRect();
    const layer = entry.div.querySelector('.anno-layer');
    const fire = (type, x, y, buttons, target) =>
      (target || layer).dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons,
          clientX: x,
          clientY: y,
        })
      );
    const gesture = (x1, y1, x2, y2, target, steps = 8) => {
      fire('pointerdown', x1, y1, 1, layer);
      for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        fire('pointermove', Math.round(x1 + (x2 - x1) * t), Math.round(y1 + (y2 - y1) * t), 1, target);
      }
      fire('pointerup', x2, y2, 0, target);
    };
    const tap = (x, y) => {
      fire('pointerdown', x, y, 1, layer);
      fire('pointerup', x, y, 0, window);
    };
    const abs = (x, y) => ({ x: pageRect.left + x, y: pageRect.top + y });

    // 1. Draw popover: visible, below the toolbar, and its choices stick.
    const toolbarRect = document.querySelector('#toolbar').getBoundingClientRect();
    const inkButton = document.querySelector('#tool-group [data-tool="ink"]');
    const textButton = document.querySelector('#tool-group [data-tool="text"]');
    inkButton.click();
    await wait(60);
    const drawOptions = el['draw-options'];
    const drawRect = drawOptions.getBoundingClientRect();
    const drawPopoverCheck =
      !drawOptions.hidden &&
      inkButton.getAttribute('aria-expanded') === 'true' &&
      drawRect.top >= toolbarRect.bottom - 0.5 &&
      drawRect.left >= -0.5 &&
      drawRect.right <= window.innerWidth + 0.5 &&
      drawRect.bottom <= window.innerHeight + 0.5;
    el['ink-colors'].querySelector('[data-color="#10b981"]').click();
    el['ink-widths'].querySelector('[data-width="7"]').click();
    const inkStyleCheck =
      ink.color === '#10b981' &&
      ink.width === 7 &&
      localStorage.getItem(INK_COLOR_KEY) === '#10b981' &&
      localStorage.getItem(INK_WIDTH_KEY) === '7' &&
      Boolean(el['ink-colors'].querySelector('[data-color="#10b981"].is-active')) &&
      Boolean(el['ink-widths'].querySelector('[data-width="7"].is-active'));

    // 2. Text popover: opening it closes Draw, and its choices stick.
    textButton.click();
    await wait(60);
    const textOptions = el['text-options'];
    const textRect = textOptions.getBoundingClientRect();
    const textPopoverCheck =
      drawOptions.hidden &&
      !textOptions.hidden &&
      textButton.getAttribute('aria-expanded') === 'true' &&
      textRect.top >= toolbarRect.bottom - 0.5 &&
      textRect.left >= -0.5 &&
      textRect.right <= window.innerWidth + 0.5 &&
      textRect.bottom <= window.innerHeight + 0.5;
    el['text-colors'].querySelector('[data-text-color="#8b5cf6"]').click();
    el['text-fonts'].querySelector('[data-font="serif"]').click();
    el['text-sizes'].querySelector('[data-size="22"]').click();
    const textStyleCheck =
      textStyle.color === '#8b5cf6' &&
      textStyle.font === 'serif' &&
      textStyle.size === 22 &&
      localStorage.getItem(TEXT_COLOR_KEY) === '#8b5cf6' &&
      localStorage.getItem(TEXT_FONT_KEY) === 'serif' &&
      localStorage.getItem(TEXT_SIZE_KEY) === '22' &&
      Boolean(el['text-colors'].querySelector('[data-text-color="#8b5cf6"].is-active')) &&
      Boolean(el['text-fonts'].querySelector('[data-font="serif"].is-active')) &&
      Boolean(el['text-sizes'].querySelector('[data-size="22"].is-active'));

    document.querySelector('[data-tool="select"]').click();
    await wait(60);
    const popoverCloseCheck =
      drawOptions.hidden &&
      textOptions.hidden &&
      inkButton.getAttribute('aria-expanded') === 'false' &&
      textButton.getAttribute('aria-expanded') === 'false';
    const popoverCheck = drawPopoverCheck && inkStyleCheck && textPopoverCheck && textStyleCheck && popoverCloseCheck;

    // 3. Draw a diagonal ink stroke with the selected style. Toggle the
    // popover shut first so it cannot sit over the test stroke.
    inkButton.click();
    await wait(60);
    inkButton.click();
    await wait(40);
    const popoverToggleCheck =
      drawOptions.hidden && inkButton.getAttribute('aria-expanded') === 'false';
    const localBottom = viewerRect.bottom - pageRect.top;
    // Keep the stroke at a fixed page position below the fixture's form field
    // (CSS y 315..348 at 1.5x). On a short window it used to slide up under
    // the field, whose white widget box hides the baked ink when reopened.
    const inkY = 330;
    const inkStartX = 120;
    const inkEndX = 580;
    gesture(
      pageRect.left + inkStartX,
      pageRect.top + inkY,
      pageRect.left + inkEndX,
      pageRect.top + inkY + 90,
      layer,
      10
    );
    await wait(100);
    const inkAnn = tab.annotations[tab.annotations.length - 1];
    const inkDrawCheck = Boolean(
      inkAnn &&
        inkAnn.type === 'ink' &&
        inkAnn.color === '#10b981' &&
        inkAnn.width === 7 &&
        inkAnn.points.length >= 3
    );
    if (inkAnn) created.push(inkAnn.id);

    // 4. Select, move, and resize the ink stroke through pointer events.
    document.querySelector('[data-tool="select"]').click();
    await wait(100);
    entry = tab.pageEls.get(tab.pageOrder[0]);
    pageRect = entry.div.getBoundingClientRect();
    let inkMoveCheck = false;
    let inkResizeCheck = false;
    if (inkAnn) {
      const mid = inkAnn.points[Math.floor(inkAnn.points.length / 2)];
      const midPx = toViewport(entry.vp, mid[0], mid[1]);
      const midAbs = abs(midPx[0], midPx[1]);
      tap(midAbs.x, midAbs.y);
      await wait(80);
      const selected = tab.selected === inkAnn.id;
      const firstBefore = toViewport(entry.vp, inkAnn.points[0][0], inkAnn.points[0][1]);
      const pointsBefore = inkAnn.points.map((point) => [...point]);
      gesture(midAbs.x, midAbs.y, midAbs.x + 80, midAbs.y + 50, window, 6);
      await wait(100);
      const firstAfter = toViewport(entry.vp, inkAnn.points[0][0], inkAnn.points[0][1]);
      const shifts = inkAnn.points.map((point, i) => [
        point[0] - pointsBefore[i][0],
        point[1] - pointsBefore[i][1],
      ]);
      inkMoveCheck =
        selected &&
        Math.abs(firstAfter[0] - firstBefore[0] - 80) < 1.5 &&
        Math.abs(firstAfter[1] - firstBefore[1] - 50) < 1.5 &&
        shifts.every(
          ([dx, dy]) => Math.abs(dx - shifts[0][0]) < 0.01 && Math.abs(dy - shifts[0][1]) < 0.01
        ) &&
        tab.history.entries[tab.history.index].label === 'Move annotation';

      const boundsBefore = annotationBounds(inkAnn);
      const pxBefore = viewportRect(entry.vp, boundsBefore);
      const se = selectionHandles(inkAnn, entry.vp).find((handle) => handle.mode === 'se');
      const seAbs = abs(se.x, se.y);
      gesture(seAbs.x, seAbs.y, seAbs.x + 120, seAbs.y + 80, window, 6);
      await wait(100);
      const pxAfter = viewportRect(entry.vp, annotationBounds(inkAnn));
      inkResizeCheck =
        pxAfter.w > pxBefore.w + 80 &&
        pxAfter.h > pxBefore.h + 50 &&
        tab.history.entries[tab.history.index].label === 'Resize annotation';
      verdict.inkResized = {
        beforeW: Math.round(pxBefore.w),
        beforeH: Math.round(pxBefore.h),
        afterW: Math.round(pxAfter.w),
        afterH: Math.round(pxAfter.h),
      };
    }

    // 5. Create a text note through the text tool and its dialog.
    document.querySelector('[data-tool="text"]').click();
    await wait(60);
    const textY = Math.min(inkY + 160, localBottom - 80);
    gesture(
      pageRect.left + 120,
      pageRect.top + textY,
      pageRect.left + 500,
      pageRect.top + textY + 55,
      layer,
      8
    );
    let textDialogOpened = false;
    for (let i = 0; i < 40 && !textDialogOpened; i += 1) {
      await wait(25);
      textDialogOpened = el['dlg-text'].open;
    }
    let textAnn = null;
    if (textDialogOpened) {
      el['text-value'].value = 'Violet serif 22';
      el['dlg-text'].querySelector('button[value="ok"]').click();
      for (let i = 0; i < 40; i += 1) {
        await wait(25);
        textAnn = tab.annotations.find((ann) => ann.type === 'text' && !created.includes(ann.id));
        if (textAnn) break;
      }
    }
    if (textAnn) created.push(textAnn.id);
    const textCreateCheck = Boolean(
      textAnn &&
        textAnn.font === 'serif' &&
        textAnn.textColor === '#8b5cf6' &&
        textAnn.fontSize === 22 &&
        textAnn.text === 'Violet serif 22'
    );

    // 5b. The editor preview must match the PDF that save() writes at each
    // zoom. Build the same edited bytes save() uses, reopen them through
    // PDF.js, render at the preview's pixel density, and compare the purple
    // text ink boxes. Two zooms are required so a hard-coded scale factor
    // cannot pass: the preview has to track the page scale at both.
    let textPreviewCheck = false;
    let textPreviewMatches = [];
    if (textAnn) {
      const waitForScale = async (target) => {
        for (let i = 0; i < 120; i += 1) {
          const pageEntry = tab.pageEls.get(tab.pageOrder[0]);
          if (pageEntry && pageEntry.vp && Math.abs(pageEntry.vp.scale - target) < 0.01) {
            const pageWidth = parseFloat(pageEntry.div.style.width);
            const overlay = pageEntry.div.querySelector('.anno-layer');
            const expectedWidth = Math.max(
              1,
              Math.floor(pageWidth * (pageEntry.overlayScale || DPR))
            );
            if (overlay && pageWidth > 0 && overlay.width === expectedWidth) {
              return pageEntry;
            }
          }
          await wait(50);
        }
        throw new Error(`annotation page did not settle at ${target}x`);
      };

      const textInkBox = (canvas, noteBox, overlayScale) => {
        const pad = 8;
        const left = Math.max(0, Math.floor((noteBox.x - pad) * overlayScale));
        const top = Math.max(0, Math.floor((noteBox.y - pad) * overlayScale));
        const right = Math.min(canvas.width, Math.ceil((noteBox.x + noteBox.w + pad) * overlayScale));
        const bottom = Math.min(canvas.height, Math.ceil((noteBox.y + noteBox.h + pad) * overlayScale));
        const w = right - left;
        const h = bottom - top;
        if (w < 4 || h < 4) return null;
        const pixels = canvas.getContext('2d').getImageData(left, top, w, h).data;
        let minX = w;
        let minY = h;
        let maxX = -1;
        let maxY = -1;
        let count = 0;
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const i = (y * w + x) * 4;
            if (
              pixels[i + 3] > 128 &&
              Math.abs(pixels[i] - 139) < 45 &&
              Math.abs(pixels[i + 1] - 92) < 45 &&
              Math.abs(pixels[i + 2] - 246) < 45
            ) {
              count += 1;
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        return count
          ? {
              x: (left + minX) / overlayScale,
              y: (top + minY) / overlayScale,
              w: (maxX - minX + 1) / overlayScale,
              h: (maxY - minY + 1) / overlayScale,
            }
          : null;
      };

      const compareTextPreview = async (pageEntry) => {
        const overlayScale = pageEntry.overlayScale || DPR;
        const noteBox = viewportRect(pageEntry.vp, textAnn.rect);
        const previewInk = textInkBox(
          pageEntry.div.querySelector('.anno-layer'),
          noteBox,
          overlayScale
        );
        const savedBytes = await buildEditedBytes(tab);
        const savedTask = pdfjsLib.getDocument(pdfLoadOptions(savedBytes));
        const savedDoc = await savedTask.promise;
        let savedInk = null;
        try {
          const savedPage = await savedDoc.getPage(1);
          const savedViewport = savedPage.getViewport({
            scale: pageEntry.vp.scale * overlayScale,
            rotation: pageEntry.vp.rotation,
          });
          const savedCanvas = document.createElement('canvas');
          savedCanvas.width = Math.max(1, Math.ceil(savedViewport.width));
          savedCanvas.height = Math.max(1, Math.ceil(savedViewport.height));
          const savedCtx = savedCanvas.getContext('2d', { alpha: false });
          savedCtx.fillStyle = '#ffffff';
          savedCtx.fillRect(0, 0, savedCanvas.width, savedCanvas.height);
          await savedPage.render({
            canvas: savedCanvas,
            canvasContext: savedCtx,
            viewport: savedViewport,
          }).promise;
          savedInk = textInkBox(savedCanvas, noteBox, overlayScale);
        } finally {
          await savedTask.destroy();
        }

        if (!previewInk || !savedInk) return { check: false, match: null };
        const diff = {
          x: Math.abs(previewInk.x - savedInk.x),
          y: Math.abs(previewInk.y - savedInk.y),
          w: Math.abs(previewInk.w - savedInk.w),
          h: Math.abs(previewInk.h - savedInk.h),
        };
        return {
          check:
            previewInk.w > 20 &&
            previewInk.h > 8 &&
            diff.w <= Math.max(6, previewInk.w * 0.08) &&
            diff.h <= Math.max(4, previewInk.h * 0.08) &&
            diff.x <= 6 &&
            diff.y <= 6,
          match: {
            zoom: +pageEntry.vp.scale.toFixed(3),
            previewW: +previewInk.w.toFixed(1),
            previewH: +previewInk.h.toFixed(1),
            savedW: +savedInk.w.toFixed(1),
            savedH: +savedInk.h.toFixed(1),
            diff: {
              x: +diff.x.toFixed(1),
              y: +diff.y.toFixed(1),
              w: +diff.w.toFixed(1),
              h: +diff.h.toFixed(1),
            },
          },
        };
      };

      const previews = [];
      for (const zoom of [1.5, 2]) {
        await setScale(tab, zoom);
        entry = await waitForScale(zoom);
        previews.push(await compareTextPreview(entry));
      }
      // Steps 6 and 7 assume the originally pinned 1.5x zoom; restore it so
      // their pointer geometry and save/reopen scans stay unchanged.
      await setScale(tab, 1.5);
      entry = await waitForScale(1.5);

      const [first, second] = previews;
      const zoomRatio =
        first.match && second.match ? second.match.previewW / first.match.previewW : 0;
      const trackedZoomRatio =
        Boolean(first.match && second.match) &&
        Math.abs(first.match.zoom - 1.5) < 0.01 &&
        Math.abs(second.match.zoom - 2) < 0.01 &&
        zoomRatio > (2 / 1.5) * 0.9 &&
        zoomRatio < (2 / 1.5) * 1.1;
      textPreviewCheck =
        previews.length === 2 && previews.every((preview) => preview.check) && trackedZoomRatio;
      textPreviewMatches = previews.map((preview) => preview.match);
    }

    // 6. The Text tool is still active after insertion: pressing the note
    // must select and move it without switching tools first. The same drag
    // path must also expose its resize handles.
    entry = tab.pageEls.get(tab.pageOrder[0]);
    pageRect = entry.div.getBoundingClientRect();
    let textMoveCheck = false;
    let textResizeCheck = false;
    if (textAnn) {
      const boxBefore = viewportRect(entry.vp, textAnn.rect);
      const center = abs(boxBefore.x + boxBefore.w / 2, boxBefore.y + boxBefore.h / 2);
      tap(center.x, center.y);
      await wait(80);
      const selected = tab.selected === textAnn.id;
      const pxBefore = viewportRect(entry.vp, textAnn.rect);
      gesture(center.x, center.y, center.x + 60, center.y + 35, window, 6);
      await wait(100);
      const pxMoved = viewportRect(entry.vp, textAnn.rect);
      textMoveCheck =
        selected &&
        Math.abs(pxMoved.x - pxBefore.x - 60) < 1.5 &&
        Math.abs(pxMoved.y - pxBefore.y - 35) < 1.5 &&
        tab.history.entries[tab.history.index].label === 'Move annotation';

      const boundsBefore = annotationBounds(textAnn);
      const textPxBefore = viewportRect(entry.vp, boundsBefore);
      const se = selectionHandles(textAnn, entry.vp).find((handle) => handle.mode === 'se');
      const seAbs = abs(se.x, se.y);
      const fontBefore = textAnn.fontSize;
      gesture(seAbs.x, seAbs.y, seAbs.x + 80, seAbs.y + 50, window, 6);
      await wait(100);
      const textPxAfter = viewportRect(entry.vp, annotationBounds(textAnn));
      textResizeCheck =
        textPxAfter.w > textPxBefore.w + 50 &&
        textPxAfter.h > textPxBefore.h + 30 &&
        textAnn.fontSize > fontBefore &&
        tab.history.entries[tab.history.index].label === 'Resize annotation';
      verdict.textResized = {
        beforeW: Math.round(textPxBefore.w),
        beforeH: Math.round(textPxBefore.h),
        afterW: Math.round(textPxAfter.w),
        afterH: Math.round(textPxAfter.h),
        fontSize: textAnn.fontSize,
      };
    }

    // 7. Save through the toolbar, reopen the written file from disk, and
    // verify the baked annotations keep their color, font, and geometry.
    let saveReopenCheck = false;
    let saveReopen = null;
    if (textAnn && inkAnn && savePath) {
      const isInkGreen = (r, g, b, a) => a > 30 && g > 110 && g > r + 40 && g > b + 20;
      const isTextPurple = (r, g, b, a) => a > 25 && b > 170 && b > r + 50 && r > g + 20;
      const scanCanvas = (canvas, box, match, target) => {
        if (!canvas || !box || !canvas.getContext) return null;
        const css = canvas.getBoundingClientRect();
        if (!css.width || !css.height) return null;
        const sx = canvas.width / css.width;
        const sy = canvas.height / css.height;
        const pad = 10;
        const left = Math.max(0, Math.floor((box.x - pad) * sx));
        const top = Math.max(0, Math.floor((box.y - pad) * sy));
        const right = Math.min(canvas.width, Math.ceil((box.x + box.w + pad) * sx));
        const bottom = Math.min(canvas.height, Math.ceil((box.y + box.h + pad) * sy));
        const w = right - left;
        const h = bottom - top;
        if (w < 4 || h < 4) return null;
        const pixels = canvas.getContext('2d').getImageData(left, top, w, h).data;
        let minX = w;
        let minY = h;
        let maxX = -1;
        let maxY = -1;
        let count = 0;
        let exact = 0;
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const i = (y * w + x) * 4;
            const r = pixels[i];
            const g = pixels[i + 1];
            const b = pixels[i + 2];
            if (!match(r, g, b, pixels[i + 3])) continue;
            count += 1;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if (
              Math.abs(r - target[0]) <= 24 &&
              Math.abs(g - target[1]) <= 24 &&
              Math.abs(b - target[2]) <= 24
            ) {
              exact += 1;
            }
          }
        }
        if (!count) return null;
        return {
          x: (left + minX) / sx,
          y: (top + minY) / sy,
          w: (maxX - minX + 1) / sx,
          h: (maxY - minY + 1) / sy,
          count,
          exact,
        };
      };
      const boxDelta = (a, b) => ({
        x: Math.abs(a.x - b.x),
        y: Math.abs(a.y - b.y),
        w: Math.abs(a.w - b.w),
        h: Math.abs(a.h - b.h),
      });
      // The preview overlay and the reopened page can be laid out at
      // different zooms; compare the ink in page units so a legitimate zoom
      // difference is not read as a geometry change.
      const pageBox = (box, pageEntry) => {
        const scale = pageEntry && pageEntry.vp ? pageEntry.vp.scale : 1;
        if (!box || !scale) return box;
        return { x: box.x / scale, y: box.y / scale, w: box.w / scale, h: box.h / scale };
      };

      tab.selected = null;
      paintAnnotations(tab, tab.pageOrder[0]);
      const overlay = entry.div.querySelector('.anno-layer');
      const inkOverlay = scanCanvas(
        overlay,
        viewportRect(entry.vp, annotationBounds(inkAnn)),
        isInkGreen,
        [16, 185, 129]
      );
      const textOverlay = scanCanvas(
        overlay,
        viewportRect(entry.vp, textAnn.rect),
        isTextPurple,
        [139, 92, 246]
      );

      tab.filePath = savePath;
      tab.fileName = 'smoke-save-reopen.pdf';
      el['btn-save'].click();
      let saveMessage = '';
      for (let i = 0; i < 120; i += 1) {
        await wait(100);
        saveMessage = el['status-msg'].textContent;
        if (saveMessage === 'Saved' && !tab.dirty && tab.annotations.length === 0) break;
      }
      const saved = saveMessage === 'Saved' && !tab.dirty && tab.annotations.length === 0;

      const onDisk = await window.omnipdf.openPath(savePath);
      if (onDisk) await openBytes(tab, onDisk.bytes, onDisk.name, onDisk.path);
      await renderPage(tab, tab.pageOrder[0]);
      let reopenedEntry = tab.pageEls.get(tab.pageOrder[0]);
      for (let i = 0; i < 120; i += 1) {
        reopenedEntry = tab.pageEls.get(tab.pageOrder[0]);
        if (reopenedEntry && reopenedEntry.vp && reopenedEntry.rendered) break;
        await wait(100);
      }

      let inkSaved = null;
      let textSaved = null;
      let fontFamily = '';
      let serifFont = false;
      let overlayPixels = -1;
      if (reopenedEntry && reopenedEntry.vp) {
        const pageCanvas = reopenedEntry.div.querySelector('.page-canvas');
        inkSaved = scanCanvas(
          pageCanvas,
          viewportRect(reopenedEntry.vp, annotationBounds(inkAnn)),
          isInkGreen,
          [16, 185, 129]
        );
        textSaved = scanCanvas(
          pageCanvas,
          viewportRect(reopenedEntry.vp, textAnn.rect),
          isTextPurple,
          [139, 92, 246]
        );
        const reopenedOverlay = reopenedEntry.div.querySelector('.anno-layer');
        const overlayData = reopenedOverlay
          .getContext('2d')
          .getImageData(0, 0, reopenedOverlay.width, reopenedOverlay.height).data;
        overlayPixels = 0;
        for (let i = 3; i < overlayData.length; i += 4) {
          if (overlayData[i] > 10) overlayPixels += 1;
        }
        const content = await (await tab.pdf.getPage(1)).getTextContent();
        const item = content.items.find((it) => it.str && it.str.includes('Violet serif 22'));
        const style = item ? content.styles[item.fontName] : null;
        fontFamily = style && style.fontFamily ? String(style.fontFamily) : '';
        serifFont = /serif/i.test(fontFamily) && !/sans/i.test(fontFamily);
      }

      const inkDelta =
        inkOverlay && inkSaved
          ? boxDelta(pageBox(inkOverlay, entry), pageBox(inkSaved, reopenedEntry))
          : null;
      const textDelta =
        textOverlay && textSaved
          ? boxDelta(pageBox(textOverlay, entry), pageBox(textSaved, reopenedEntry))
          : null;
      const colorCheck = Boolean(
        inkSaved && inkSaved.exact > 100 && textSaved && textSaved.exact > 50
      );
      const geometryCheck = Boolean(
        inkDelta &&
          textDelta &&
          inkDelta.x <= 12 &&
          inkDelta.y <= 12 &&
          inkDelta.w <= 12 &&
          inkDelta.h <= 12 &&
          textDelta.x <= 12 &&
          textDelta.y <= 15 &&
          textDelta.w <= 15 &&
          textDelta.h <= 12
      );
      saveReopenCheck = saved && colorCheck && serifFont && geometryCheck && overlayPixels === 0;
      saveReopen = {
        saved,
        saveMessage,
        inkExact: inkSaved ? inkSaved.exact : 0,
        textExact: textSaved ? textSaved.exact : 0,
        fontFamily,
        serifFont,
        overlayPixels,
        inkDelta,
        textDelta,
        preview: inkOverlay && textOverlay ? { ink: inkOverlay, text: textOverlay } : null,
        reopened: inkSaved && textSaved ? { ink: inkSaved, text: textSaved } : null,
      };
      try {
        await window.omnipdf.removeRecent(savePath);
      } catch {
        /* recents are a convenience */
      }
    }

    verdict = {
      ...verdict,
      ok:
        popoverCheck &&
        popoverToggleCheck &&
        inkDrawCheck &&
        inkMoveCheck &&
        inkResizeCheck &&
        textCreateCheck &&
        textMoveCheck &&
        textResizeCheck &&
        textPreviewCheck &&
        saveReopenCheck,
      popoverCheck,
      drawPopoverCheck,
      textPopoverCheck,
      popoverCloseCheck,
      popoverToggleCheck,
      inkStyleCheck,
      textStyleCheck,
      inkDrawCheck,
      inkMoveCheck,
      inkResizeCheck,
      textCreateCheck,
      textMoveCheck,
      textResizeCheck,
      textPreviewCheck,
      textPreviewMatches,
      saveReopenCheck,
      saveReopen,
      inkPoints: inkAnn ? inkAnn.points.length : 0,
      textFont: textAnn ? textAnn.font : '',
      textColor: textAnn ? textAnn.textColor : '',
      textFontSizeAfterResize: textAnn ? textAnn.fontSize : 0,
      textDialogOpened,
    };
  } finally {
    try {
      if (el['dlg-text'] && el['dlg-text'].open) {
        el['dlg-text'].querySelector('button[value="cancel"]').click();
      }
    } catch {
      /* the dialog may already be closed */
    }
    if (tab && !tab.closed) {
      tab.annotations = tab.annotations.filter((ann) => !created.includes(ann.id));
      tab.selected = null;
      setDirty(tab, false);
      resetHistory(tab);
      for (const pageIdx of tab.pageOrder) paintAnnotations(tab, pageIdx);
    }
    ink.color = inkBefore.color;
    ink.width = inkBefore.width;
    textStyle.color = textBefore.color;
    textStyle.font = textBefore.font;
    textStyle.size = textBefore.size;
    syncInkControls();
    syncTextControls();
    const restore = (key, value) => {
      try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      } catch {
        /* preferences are optional */
      }
    };
    restore(INK_COLOR_KEY, storedBefore.inkColor);
    restore(INK_WIDTH_KEY, storedBefore.inkWidth);
    restore(TEXT_COLOR_KEY, storedBefore.textColor);
    restore(TEXT_FONT_KEY, storedBefore.textFont);
    restore(TEXT_SIZE_KEY, storedBefore.textSize);
    showDrawOptions(false);
    showTextOptions(false);
    setTool('select');
  }
  return verdict;
}

/* Shared by both signature placement-delete paths in the smoke test: the
   seeded field and the real sign tool followed by the Delete page button.
   Either way the box must clear with a status line, and one Back must restore
   the page and the box together. */
async function smokePlacementDelete(tab, idx, viaButton) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  scrollToPage(tab, 0);
  const placed = { ...tab.signPlacement.rect };
  const pagesBefore = tab.pageOrder.length;
  if (viaButton) {
    el['btn-delete-page'].click();
    // The page leaves the order synchronously, but the rebuild and the status
    // line land later, so wait for the message before judging the result.
    for (let i = 0; i < 160; i += 1) {
      await wait(25);
      if (el['status-msg'].textContent.includes('Page deleted')) break;
    }
  } else {
    await deleteCurrent(tab);
  }
  const message = el['status-msg'].textContent;
  const cleared =
    !tab.signPlacement &&
    tab.pageOrder.length === pagesBefore - 1 &&
    !tab.pageOrder.includes(idx) &&
    message.includes('signature box discarded');
  const hidden = el['sign-place-bar'].hidden;
  await undoDocument(tab);
  // Undo rebuilds the pages, so lay the sign page out before looking for its
  // box and bar rather than sleeping and hoping it rendered.
  await layoutPage(tab, idx);
  const signPage = tab.pageEls.get(idx);
  const undone =
    Boolean(tab.signPlacement) &&
    tab.signPlacement.page === idx &&
    tab.signPlacement.rect.x === placed.x &&
    tab.signPlacement.rect.y === placed.y &&
    tab.pageOrder.length === pagesBefore &&
    tab.pageOrder.includes(idx) &&
    el['status-msg'].textContent === 'Back: undid Delete page and signature' &&
    Boolean(signPage && signPage.div.querySelector('.sign-target'));
  const bar =
    !el['sign-place-bar'].hidden && el['sign-place-confirm'].textContent === 'Add signature…';
  return { message, cleared, hidden, undone, bar, check: cleared && hidden && undone && bar };
}

/* A placed signature stays draggable as a preview; Sign document applies the
   digital signature at that position, and Save only writes the result. */
async function smokeSignatureDraftCheck(tab, savePath) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let saved = false;
  const verdict = { ok: false };

  try {
    setTool('select');
    const idx = tab.pageOrder[0];
    let entry = tab.pageEls.get(idx);
    for (let i = 0; i < 100; i += 1) {
      if (entry && entry.vp) break;
      await wait(50);
      entry = tab.pageEls.get(idx);
    }
    if (!entry || !entry.vp) throw new Error('signature page not ready');

    tab.signPlacement = { page: idx, rect: { x: 120, y: 500, w: 220, h: 74 } };
    tab.signMode = false;
    await layoutPage(tab, idx);

    // Deleting the page that holds the unconfirmed box must say so, and one
    // Back must restore the page and the box together.
    const seededDelete = await smokePlacementDelete(tab, idx, false);
    const placementDeleteCheck = seededDelete.check;

    // One Back restored the page, so the element captured above is stale.
    entry = tab.pageEls.get(idx);

    const pending = confirmSignature(tab);
    let dialogOpened = false;
    for (let i = 0; i < 100 && !dialogOpened; i += 1) {
      await wait(20);
      dialogOpened = el['dlg-sign'].open;
    }
    if (!dialogOpened) {
      el['dlg-sign'].close('cancel');
      await pending;
      throw new Error('sign dialog did not open');
    }
    el['sign-name'].value = 'Smoke Signer';
    el['sign-reason'].value = 'Drag check';
    el['sign-location'].value = '';
    el['dlg-sign'].querySelector('button[value="ok"]').click();
    await pending;
    await wait(100);

    let target = entry.div.querySelector('.sign-draft');
    for (let i = 0; i < 40 && !target; i += 1) {
      await wait(50);
      target = entry.div.querySelector('.sign-draft');
    }
    const draftPlaced = Boolean(tab.signDraft && target && !tab.signPlacement && tab.dirty);

    let moved = false;
    let movedPx = null;
    if (draftPlaced) {
      const before = viewportRect(entry.vp, tab.signDraft.rect);
      const layerRect = entry.div.querySelector('.anno-layer').getBoundingClientRect();
      const startX = layerRect.left + before.x + before.w / 2;
      const startY = layerRect.top + before.y + before.h / 2;
      const fire = (type, x, y, buttons, targetEl) =>
        targetEl.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 2,
            pointerType: 'mouse',
            isPrimary: true,
            button: 0,
            buttons,
            clientX: x,
            clientY: y,
          })
        );
      fire('pointerdown', startX, startY, 1, target);
      for (let i = 1; i <= 6; i += 1) {
        fire('pointermove', startX + (80 * i) / 6, startY + (40 * i) / 6, 1, window);
      }
      fire('pointerup', startX + 80, startY + 40, 0, window);
      await wait(100);
      const after = viewportRect(entry.vp, tab.signDraft.rect);
      movedPx = { dx: Math.round(after.x - before.x), dy: Math.round(after.y - before.y) };
      moved = Math.abs(after.x - before.x - 80) < 2 && Math.abs(after.y - before.y - 40) < 2;
    }
    const dragCheck = draftPlaced && moved;

    // Deleting the page that holds the preview must say so, and one Back must
    // restore both the page and the movable signature.
    let deleteCleared = false;
    let deleteHidden = false;
    let deleteUndone = false;
    let deleteBar = false;
    let deleteMessage = '';
    if (dragCheck) {
      scrollToPage(tab, 0);
      const pagesBefore = tab.pageOrder.length;
      await deleteCurrent(tab);
      deleteMessage = el['status-msg'].textContent;
      deleteCleared =
        !tab.signDraft &&
        tab.pageOrder.length === pagesBefore - 1 &&
        !tab.pageOrder.includes(idx) &&
        deleteMessage.includes('signature discarded');
      deleteHidden = el['sign-place-bar'].hidden;
      await undoDocument(tab);
      // Undo rebuilds the pages, so lay the signature page out before looking
      // for its overlay rather than sleeping and hoping it rendered.
      await layoutPage(tab, idx);
      deleteUndone =
        Boolean(tab.signDraft) &&
        tab.pageOrder.length === pagesBefore &&
        tab.pageOrder.includes(idx) &&
        el['status-msg'].textContent === 'Back: undid Delete page and signature';
      deleteBar =
        !el['sign-place-bar'].hidden &&
        el['sign-place-confirm'].textContent === 'Sign document';
    }
    const pageDeleteCheck = deleteCleared && deleteHidden && deleteUndone && deleteBar;

    // Save must not apply an uncommitted preview.
    let saveBlocked = false;
    if (dragCheck) {
      await save(tab, false);
      saveBlocked =
        !pdfHasSignature(tab.bytes) &&
        el['status-msg'].textContent.includes('not applied yet');
    }

    // The visible discard button clears the draft, and Undo restores it.
    let discardCleared = false;
    let discardClean = false;
    let discardUndone = false;
    if (dragCheck) {
      const restored = tab.pageEls.get(idx);
      const discard = restored && restored.div.querySelector('.sign-draft-discard');
      if (discard) {
        discard.click();
        await wait(100);
        discardCleared =
          !tab.signDraft && el['status-msg'].textContent === 'Placed signature discarded';
        discardClean = discardCleared && !tab.dirty;
      }
      if (discardCleared) {
        await undoDocument(tab);
        discardUndone = Boolean(tab.signDraft);
      }
    }

    // Sign document applies the restored preview before Save touches the file.
    const barReady =
      !el['sign-place-bar'].hidden &&
      el['sign-place-confirm'].textContent === 'Sign document';
    let committed = false;
    let commitMessage = '';
    if (dragCheck && discardUndone && barReady) {
      const draftBytes = tab.bytes;
      el['sign-place-confirm'].click();
      // openBytes swaps the bytes before it finishes rebuilding the pages and
      // writes its final message, so wait for the whole commit boundary instead
      // of reading a status line from the middle of the load.
      const commitSettled = () =>
        !tab.signing &&
        tab.bytes !== draftBytes &&
        pdfHasSignature(tab.bytes) &&
        !tab.signDraft &&
        tab.pageEls.size === tab.pageOrder.length &&
        [...tab.pageEls.values()].every((entry) => entry.vp) &&
        el['sign-place-bar'].hidden;
      for (let i = 0; i < 120 && !commitSettled(); i += 1) {
        await wait(50);
      }
      committed = commitSettled();
      commitMessage = el['status-msg'].textContent;
    }

    let savedMessage = '';
    let signedBytes = false;
    let draftAfter = true;
    if (committed && savePath) {
      await save(tab, false);
      saved = true;
      savedMessage = el['status-msg'].textContent;
      signedBytes = pdfHasSignature(tab.bytes);
      draftAfter = Boolean(tab.signDraft);
    }

    // Signing a PDF that is already signed must ask before replacing it.
    // Cancel keeps the draft and the bytes; confirming applies the new mark.
    let replaceDialogOpened = false;
    let replacePrompt = '';
    let replaceConfirmLabel = '';
    let replaceCancelKept = false;
    let replaceCancelBytes = false;
    let replaceCancelMessage = '';
    let replaced = false;
    let replaceMessage = '';
    if (saved && signedBytes) {
      const signedBefore = tab.bytes;
      tab.signDraft = {
        page: tab.pageOrder[0],
        rect: { x: 120, y: 500, w: 220, h: 74 },
        name: 'Smoke Signer',
        reason: 'Replace check',
        location: '',
        signatureImage: null,
        signedAt: new Date().toISOString(),
      };
      tab.signPlacement = null;
      tab.signMode = false;
      setDirty(tab, true);
      syncSignBars(tab);
      for (const pageIdx of tab.pageOrder) layoutPage(tab, pageIdx);
      pushHistory(tab, { label: 'Place signature' });

      el['sign-place-confirm'].click();
      const dialog = el['dlg-signedit'];
      for (let i = 0; i < 100 && !dialog.open; i += 1) await wait(20);
      replaceDialogOpened = dialog.open;
      if (replaceDialogOpened) {
        replacePrompt = dialog.querySelector('p').textContent;
        replaceConfirmLabel = dialog.querySelector('button[value="ok"]').textContent;
        dialog.querySelector('button[value="cancel"]').click();
        await wait(150);
        replaceCancelKept = Boolean(tab.signDraft);
        replaceCancelBytes = tab.bytes === signedBefore;
        replaceCancelMessage = el['status-msg'].textContent;

        el['sign-place-confirm'].click();
        for (let i = 0; i < 100 && !dialog.open; i += 1) await wait(20);
        dialog.querySelector('button[value="ok"]').click();
        // openBytes swaps the bytes before its page rebuild finishes; wait for
        // the whole commit so the following fullscreen check cannot race it.
        const settled = () =>
          !tab.signing &&
          tab.bytes !== signedBefore &&
          pdfHasSignature(tab.bytes) &&
          !tab.signDraft &&
          tab.pageEls.size === tab.pageOrder.length &&
          [...tab.pageEls.values()].every((entry) => entry.vp) &&
          el['sign-place-bar'].hidden;
        for (let i = 0; i < 160 && !settled(); i += 1) await wait(50);
        replaced = settled();
        replaceMessage = el['status-msg'].textContent;
      }
    }
    const replaceCheck =
      replaceDialogOpened &&
      replacePrompt.includes('already has a digital signature') &&
      replaceConfirmLabel === 'Sign and replace' &&
      replaceCancelKept &&
      replaceCancelBytes &&
      replaceCancelMessage === 'Signing cancelled' &&
      replaced &&
      replaceMessage.startsWith('Signed');

    // The Delete page button must also drop a box placed with the real sign
    // tool, so drive the tool and the button instead of seeding the field.
    scrollToPage(tab, 0);
    el['btn-sign'].click();
    for (let i = 0; i < 40 && !tab.signMode; i += 1) await wait(25);
    let toolPlaced = false;
    if (tab.signMode) {
      const toolEntry = tab.pageEls.get(idx);
      const overlay = toolEntry.div.querySelector('.anno-layer');
      const layer = overlay.getBoundingClientRect();
      overlay.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerId: 5,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons: 1,
          clientX: layer.left + layer.width / 2,
          clientY: layer.top + Math.min(180, layer.height / 2),
        })
      );
      for (let i = 0; i < 60 && !tab.signPlacement; i += 1) await wait(25);
      toolPlaced = Boolean(tab.signPlacement && tab.signPlacement.page === idx && !tab.signDraft);
    }
    let toolDeleteMessage = '';
    let toolDeleteCleared = false;
    let toolDeleteHidden = false;
    let toolDeleteUndone = false;
    let toolDeleteBar = false;
    let toolDeleted = false;
    if (toolPlaced) {
      const toolDelete = await smokePlacementDelete(tab, idx, true);
      toolDeleteMessage = toolDelete.message;
      toolDeleteCleared = toolDelete.cleared;
      toolDeleteHidden = toolDelete.hidden;
      toolDeleteUndone = toolDelete.undone;
      toolDeleteBar = toolDelete.bar;
      toolDeleted = toolDelete.check;
    }
    const toolPlacementCheck = toolPlaced && toolDeleted;

    verdict.ok =
      dragCheck &&
      pageDeleteCheck &&
      toolPlacementCheck &&
      placementDeleteCheck &&
      saveBlocked &&
      discardCleared &&
      discardClean &&
      discardUndone &&
      barReady &&
      committed &&
      commitMessage.startsWith('Signed') &&
      saved &&
      savedMessage === 'Saved' &&
      signedBytes &&
      !draftAfter &&
      replaceCheck;
    verdict.dialogOpened = dialogOpened;
    verdict.draftPlaced = draftPlaced;
    verdict.moved = moved;
    verdict.movedPx = movedPx;
    verdict.dragCheck = dragCheck;
    verdict.saveBlocked = saveBlocked;
    verdict.barReady = barReady;
    verdict.committed = committed;
    verdict.commitMessage = commitMessage;
    verdict.deleteCleared = deleteCleared;
    verdict.deleteHidden = deleteHidden;
    verdict.deleteUndone = deleteUndone;
    verdict.deleteBar = deleteBar;
    verdict.deleteMessage = deleteMessage;
    verdict.pageDeleteCheck = pageDeleteCheck;
    verdict.placementDeleteCleared = seededDelete.cleared;
    verdict.placementDeleteHidden = seededDelete.hidden;
    verdict.placementDeleteUndone = seededDelete.undone;
    verdict.placementDeleteBar = seededDelete.bar;
    verdict.placementDeleteMessage = seededDelete.message;
    verdict.placementDeleteCheck = placementDeleteCheck;
    verdict.toolPlaced = toolPlaced;
    verdict.toolDeleteMessage = toolDeleteMessage;
    verdict.toolDeleteCleared = toolDeleteCleared;
    verdict.toolDeleteHidden = toolDeleteHidden;
    verdict.toolDeleteUndone = toolDeleteUndone;
    verdict.toolDeleteBar = toolDeleteBar;
    verdict.toolPlacementCheck = toolPlacementCheck;
    verdict.discardCleared = discardCleared;
    verdict.discardClean = discardClean;
    verdict.discardUndone = discardUndone;
    verdict.saved = saved;
    verdict.savedMessage = savedMessage;
    verdict.signedBytes = signedBytes;
    verdict.draftAfter = draftAfter;
    verdict.replaceDialogOpened = replaceDialogOpened;
    verdict.replacePrompt = replacePrompt;
    verdict.replaceConfirmLabel = replaceConfirmLabel;
    verdict.replaceCancelKept = replaceCancelKept;
    verdict.replaceCancelBytes = replaceCancelBytes;
    verdict.replaceCancelMessage = replaceCancelMessage;
    verdict.replaced = replaced;
    verdict.replaceMessage = replaceMessage;
    verdict.replaceCheck = replaceCheck;
    return verdict;
  } finally {
    if (el['dlg-sign'].open) el['dlg-sign'].close('cancel');
    if (!saved) {
      tab.signDraft = null;
      tab.signPlacement = null;
      tab.signMode = false;
      document.body.classList.remove('sign-mode', 'placing-signature');
      el['btn-sign'].classList.remove('is-active');
      syncSignBars(tab);
      setDirty(tab, false);
      resetHistory(tab);
      if (tab === state) {
        for (const pageIdx of tab.pageOrder) layoutPage(tab, pageIdx);
      }
    }
  }
}

/* Thumbnail fit regression: every page of a wide size/shape/rotation grid
   must show its whole MediaBox upright in the left strip, inside its box,
   at the rotation of the main view. Covers tiny/huge/tall/wide pages,
   /Rotate 90/180/270 and inherited /Rotate, a shifted MediaBox, an
   inherited MediaBox, /UserUnit 2, CropBox pages, in-app rotation, main
   view zoom, window resize, display scale plans (1x, 1.25x, 1.5x, 2x) and
   a strip rebuild. Fails loudly with per-page failure details. */
async function smokeThumbnailRotationCheck(gridBytes) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const result = { ok: false, pages: [], failures: [] };
  if (!gridBytes) return { ...result, error: 'missing thumbnail grid fixture' };
  // Corner colours drawn by the smoke fixture (PDF top-left, top-right,
  // bottom-left, bottom-right) and the order seen after a clockwise rotation
  // as returned by pageRotation().
  const ROT_CORNERS = { 0: 'RGBY', 90: 'BRYG', 180: 'YBGR', 270: 'GYRB' };
  const CORNER_NAMES = 'RGBY';
  const CORNER_RGB = [
    [230, 26, 26],
    [26, 179, 51],
    [26, 77, 230],
    [242, 204, 26],
  ];
  const cornerLabel = (canvas) => {
    if (!canvas || canvas.width < 1 || canvas.height < 1) return '----';
    let ctx;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      return '----';
    }
    const probe = (fx, fy) => {
      const size = Math.max(1, Math.min(7, Math.floor(Math.min(canvas.width, canvas.height) * 0.05)));
      // Anchor at the fraction instead of centering the sample so a thumbnail
      // whose short side is only a few pixels (a 20:1 banner at 1x is 7 px
      // tall) samples inside its corner block, not on the block edge.
      const x = Math.min(canvas.width - size, Math.max(0, Math.floor(fx * canvas.width)));
      const y = Math.min(canvas.height - size, Math.max(0, Math.floor(fy * canvas.height)));
      let data;
      try {
        data = ctx.getImageData(x, y, size, size).data;
      } catch {
        return '?';
      }
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let i = 0; i < data.length; i += 4) {
        r += data[i];
        g += data[i + 1];
        b += data[i + 2];
        n += 1;
      }
      r /= n;
      g /= n;
      b /= n;
      let best = -1;
      let bestDist = Infinity;
      for (let i = 0; i < CORNER_RGB.length; i += 1) {
        const c = CORNER_RGB[i];
        const dist = (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2;
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
      return bestDist > 6000 ? 'W' : CORNER_NAMES[best];
    };
    return probe(0.13, 0.12) + probe(0.87, 0.12) + probe(0.13, 0.88) + probe(0.87, 0.88);
  };
  let tab = null;
  try {
    const measure = async (pos, requireMain = false) => {
      const idx = tab.pageOrder[pos];
      const entry = tab.pageEls.get(idx);
      const thumb = tab.thumbEls.get(idx);
      const canvas = thumb ? thumb.querySelector('canvas') : null;
      const thumbBox = thumb ? thumb.getBoundingClientRect() : null;
      const canvasBox = canvas ? canvas.getBoundingClientRect() : null;
      const sidebarBox = el.sidebar.getBoundingClientRect();
      const page = await tab.pdf.getPage(idx + 1);
      const rotation = pageRotation(tab, page, idx);
      const expected = ROT_CORNERS[rotation] || '----';
      const userUnit = Number.isFinite(page.userUnit) && page.userUnit > 0 ? page.userUnit : 1;
      const info = tab.pageBoxes ? tab.pageBoxes[idx] : null;
      const mediaBox = info && Array.isArray(info.mediaBox) ? info.mediaBox : null;
      let dims;
      if (mediaBox) {
        dims = rotatedBoxDimensions(mediaBox, rotation, userUnit);
      } else {
        const native = page.getViewport({ scale: 1, rotation });
        dims = { width: native.width, height: native.height };
      }
      const pageAspect = dims.width / Math.max(1e-6, dims.height);
      const cropDiffers = Boolean(
        info &&
          Array.isArray(info.cropBox) &&
          mediaBox &&
          info.cropBox.some((v, i) => Math.abs(v - mediaBox[i]) > 0.01)
      );
      const bitmapW = canvas ? canvas.width : 0;
      const bitmapH = canvas ? canvas.height : 0;
      const bitmapAspect = bitmapH ? bitmapW / bitmapH : 0;
      const boxAspect = thumbBox && thumbBox.height ? thumbBox.width / thumbBox.height : 0;
      const naturalHeight = thumbBox ? thumbBox.width / pageAspect : 0;
      const minClamped = naturalHeight < THUMB_MIN_HEIGHT - 0.01;
      const maxClamped = naturalHeight > THUMB_MAX_HEIGHT + 0.01;
      const expectedBoxHeight = Math.min(THUMB_MAX_HEIGHT, Math.max(THUMB_MIN_HEIGHT, naturalHeight));
      const boxHeightOk = Boolean(thumbBox && Math.abs(thumbBox.height - expectedBoxHeight) <= 1);
      const shortSide = Math.min(bitmapW, bitmapH);
      const longSide = Math.max(bitmapW, bitmapH);
      const bitmapTol =
        shortSide > 0 ? pageAspect * (0.6 / shortSide + 0.6 / Math.max(1, longSide)) + 0.002 : 1;
      const canvasAspectOk = Boolean(
        canvasBox &&
          canvasBox.height > 0 &&
          Math.abs(canvasBox.width / canvasBox.height - pageAspect) <=
            Math.max(0.012, pageAspect * 0.012)
      );
      const content = containRect(
        bitmapW,
        bitmapH,
        canvasBox ? canvasBox.width : 0,
        canvasBox ? canvasBox.height : 0
      );
      // The fit plan must also hold at every supported display scale.
      const plansOk = [1, 1.25, 1.5, 2].every((dpr) => {
        const plan = planThumbFit(dims.width, dims.height, dpr);
        const viewportOk =
          plan.viewportWidth > 0 &&
          plan.viewportHeight > 0 &&
          plan.viewportWidth <= plan.bitmapWidth + 1e-6 &&
          plan.viewportHeight <= plan.bitmapHeight + 1e-6;
        const limitOk =
          plan.bitmapWidth <= Math.floor(THUMB_BOX_WIDTH * dpr) &&
          plan.bitmapHeight <= Math.floor(THUMB_MAX_HEIGHT * dpr);
        const boxOk =
          plan.boxHeight >= THUMB_MIN_HEIGHT - 1e-6 && plan.boxHeight <= THUMB_MAX_HEIGHT + 1e-6;
        const rect = containRect(plan.bitmapWidth, plan.bitmapHeight, plan.boxWidth, plan.boxHeight);
        return Boolean(viewportOk && limitOk && boxOk && rect.fits);
      });
      const thumbCorners = cornerLabel(canvas);
      const mainCanvas = entry ? entry.div.querySelector('.page-canvas') : null;
      const mainCorners = requireMain ? cornerLabel(mainCanvas) : '----';
      const insideBox = Boolean(
        canvasBox &&
          thumbBox &&
          canvasBox.width > 0.5 &&
          canvasBox.height > 0.5 &&
          canvasBox.left >= thumbBox.left - 0.75 &&
          canvasBox.right <= thumbBox.right + 0.75 &&
          canvasBox.top >= thumbBox.top - 0.75 &&
          canvasBox.bottom <= thumbBox.bottom + 0.75
      );
      const boxInStrip = Boolean(
        thumbBox &&
          thumbBox.width > 10 &&
          thumbBox.left >= sidebarBox.left - 1 &&
          thumbBox.right <= sidebarBox.right + 1 &&
          thumbBox.height >= THUMB_MIN_HEIGHT - 0.75 &&
          thumbBox.height <= THUMB_MAX_HEIGHT + 0.75
      );
      const fit = Boolean(
        thumb &&
          canvas &&
          thumbBox &&
          canvasBox &&
          thumb.dataset.done === '1' &&
          bitmapW >= 1 &&
          bitmapH >= 1 &&
          insideBox &&
          boxInStrip &&
          boxHeightOk &&
          canvasAspectOk &&
          getComputedStyle(canvas).objectFit === 'contain' &&
          getComputedStyle(thumb).overflowY === 'hidden' &&
          Math.abs(bitmapAspect - pageAspect) <= bitmapTol &&
          content.fits &&
          plansOk
      );
      const oriented = thumbCorners === expected;
      const mainOriented = !requireMain || mainCorners === expected;
      return {
        page: pos + 1,
        rotation,
        expected,
        thumbCorners,
        mainCorners,
        pageAspect: Number(pageAspect.toFixed(4)),
        boxAspect: Number(boxAspect.toFixed(4)),
        bitmapAspect: Number(bitmapAspect.toFixed(4)),
        box: thumbBox ? [Math.round(thumbBox.width * 10) / 10, Math.round(thumbBox.height * 10) / 10] : [0, 0],
        bitmap: [bitmapW, bitmapH],
        minClamped,
        maxClamped,
        crop: cropDiffers,
        plansOk,
        content: {
          x: Number(content.x.toFixed(2)),
          y: Number(content.y.toFixed(2)),
          width: Number(content.width.toFixed(2)),
          height: Number(content.height.toFixed(2)),
          fits: content.fits,
        },
        fit,
        oriented,
        mainOriented,
        ok: fit && oriented && mainOriented,
      };
    };
    const waitThumb = async (pos) => {
      for (let i = 0; i < 400; i += 1) {
        const thumb = tab.thumbEls.get(tab.pageOrder[pos]);
        if (thumb && thumb.dataset.done === '1') return true;
        await wait(25);
      }
      return false;
    };
    const waitAllThumbs = async () => {
      for (let i = 0; i < 400; i += 1) {
        const thumbs = [...tab.thumbEls.values()];
        if (thumbs.length === tab.pageOrder.length && thumbs.every((t) => t.dataset.done === '1')) {
          return true;
        }
        await wait(50);
      }
      return false;
    };

    tab = newTab();
    await openBytes(tab, gridBytes, 'thumb-grid.pdf', null);
    const count = tab.pageOrder.length;
    // 10 shapes x 4 rotations + 8 special pages in the smoke fixture.
    const expectedCount = 48;
    result.count = count;
    result.boxes = tab.pageBoxes ? tab.pageBoxes.length : 0;
    const thumbsDone = await waitAllThumbs();

    // Every page of the grid: thumbnail corners, ratio, box, bitmap and fit at
    // 1x/1.25x/1.5x/2x. No main page render is needed for this pass.
    const initial = [];
    for (let pos = 0; pos < count; pos += 1) {
      await waitThumb(pos);
      initial.push(await measure(pos, false));
    }
    const cropPositions = [];
    for (let pos = 0; pos < count; pos += 1) {
      const idx = tab.pageOrder[pos];
      const info = tab.pageBoxes ? tab.pageBoxes[idx] : null;
      if (info && Array.isArray(info.cropBox) && Array.isArray(info.mediaBox) && info.cropBox.some((v, i) => Math.abs(v - info.mediaBox[i]) > 0.01)) {
        cropPositions.push(pos);
      }
    }
    // A CropBox page shows the CropBox in the main view (the fixture's corner
    // blocks sit outside it) while its thumbnail still shows the whole
    // MediaBox with all four corner colours.
    const cropPages = [];
    for (const pos of cropPositions) {
      scrollToPage(tab, pos);
      await renderPage(tab, tab.pageOrder[pos]);
      await wait(40);
      const m = await measure(pos, false);
      const mainCanvas = tab.pageEls.get(tab.pageOrder[pos]).div.querySelector('.page-canvas');
      m.mainCorners = cornerLabel(mainCanvas);
      m.cropShownInMain = m.mainCorners !== m.expected;
      m.ok = m.ok && m.cropShownInMain;
      cropPages.push(m);
    }
    // A plain letter page: main view and thumbnail agree.
    scrollToPage(tab, 0);
    await renderPage(tab, tab.pageOrder[0]);
    await wait(40);
    const mainLetter = await measure(0, true);

    // Rotate the /Rotate 90 page in the app twice. The box must switch
    // orientation each time and the old bitmap must never stay in the new box.
    // The old bitmap must leave the strip at once: rotateCurrent clears the
    // canvas before its first await, so the previous orientation can never sit
    // in the new box while the redraw is pending.
    scrollToPage(tab, 1);
    await renderPage(tab, tab.pageOrder[1]);
    const firstTurn = rotateCurrent(tab);
    const turningThumb = tab.thumbEls.get(tab.pageOrder[1]);
    const turningCanvas = turningThumb.querySelector('canvas');
    const clearedOnTurn =
      turningThumb.dataset.done === '0' && turningCanvas.width === 1 && turningCanvas.height === 1;
    await firstTurn;
    await waitThumb(1);
    const turned90 = await measure(1, true);
    const secondTurn = rotateCurrent(tab);
    const clearedOnSecondTurn =
      turningThumb.dataset.done === '0' && turningCanvas.width === 1 && turningCanvas.height === 1;
    await secondTurn;
    await waitThumb(1);
    const turned180 = await measure(1, true);

    const snapshot = async () => {
      const out = [];
      for (let pos = 0; pos < count; pos += 1) out.push(await measure(pos, false));
      return out;
    };
    const sameBitmapAndBox = (a, b) =>
      a.bitmap[0] === b.bitmap[0] &&
      a.bitmap[1] === b.bitmap[1] &&
      Math.abs(a.box[0] - b.box[0]) < 0.75 &&
      Math.abs(a.box[1] - b.box[1]) < 0.75;

    // Zooming the main view in and out must not change any thumbnail bitmap
    // or box; thumbnails never inherit the main view zoom.
    const beforeZoom = await snapshot();
    const originalScale = tab.scale;
    await setScale(tab, tab.scale * 1.5);
    await wait(300);
    const zoomIn = await snapshot();
    await setScale(tab, tab.scale * 0.4);
    await wait(300);
    const zoomOut = await snapshot();
    await setScale(tab, originalScale);
    await wait(300);
    await renderPage(tab, tab.pageOrder[1]);
    await wait(40);
    const afterZoom = await snapshot();
    const zoomKept = [zoomIn, zoomOut, afterZoom].every((list) =>
      list.every((m, i) => sameBitmapAndBox(m, beforeZoom[i]))
    );

    // Window resize: the strip re-fits every box from the real page size and
    // keeps the bitmap (display scale unchanged).
    const outerSize = { width: window.outerWidth, height: window.outerHeight };
    const innerBefore = { width: window.innerWidth, height: window.innerHeight };
    let resize = { available: false, ok: false };
    if (window.omnipdf && typeof window.omnipdf.smokeResize === 'function') {
      // Pick a real size change that stays within the screen and the window's
      // 960x620 minimum, so a small desktop (such as a 1024x768 CI runner)
      // can still resize the window instead of getting the same size back.
      const screenW = (window.screen && window.screen.availWidth) || outerSize.width;
      const screenH = (window.screen && window.screen.availHeight) || outerSize.height;
      const fitWindow = (w, h) => ({
        width: Math.max(960, Math.min(Math.max(screenW, 960), Math.round(w))),
        height: Math.max(620, Math.min(Math.max(screenH, 620), Math.round(h))),
      });
      let target = fitWindow(outerSize.width - 120, outerSize.height - 100);
      if (
        Math.abs(target.width - outerSize.width) <= 20 &&
        Math.abs(target.height - outerSize.height) <= 20
      ) {
        target = fitWindow(outerSize.width + 120, outerSize.height + 100);
      }
      await window.omnipdf.smokeResize(target.width, target.height);
      await wait(600);
      const innerSmall = { width: window.innerWidth, height: window.innerHeight };
      const small = await snapshot();
      await window.omnipdf.smokeResize(outerSize.width, outerSize.height);
      await wait(600);
      const innerRestored = { width: window.innerWidth, height: window.innerHeight };
      const restored = await snapshot();
      resize = {
        available: true,
        before: innerBefore,
        small: innerSmall,
        restored: innerRestored,
        resized:
          Math.abs(innerSmall.width - innerBefore.width) > 20 ||
          Math.abs(innerSmall.height - innerBefore.height) > 20,
        smallOk: small.every((m) => m.ok),
        restoredOk: restored.every((m) => m.ok),
        kept: small.every(
          (m, i) =>
            m.bitmap[0] === beforeZoom[i].bitmap[0] && m.bitmap[1] === beforeZoom[i].bitmap[1]
        ),
      };
      resize.ok = Boolean(resize.resized && resize.smallOk && resize.restoredOk && resize.kept);
    }

    // Rebuilding the strip (as a tab switch does) must keep the same result,
    // including the in-app rotation of page 2.
    await buildPages(tab);
    const rebuiltDone = await waitAllThumbs();
    const rebuilt = await snapshot();

    const failuresOf = (list) =>
      list
        .filter((m) => !m.ok)
        .map(
          (m) =>
            `${m.page}/r${m.rotation}/${m.bitmap.join('x')}/${m.thumbCorners}${m.fit ? '' : '/fit'}${m.oriented ? '' : '/rot'}`
        );
    result.failures = [
      ...failuresOf(initial).map((s) => `initial:${s}`),
      ...failuresOf(cropPages).map((s) => `crop:${s}`),
      ...(mainLetter.ok ? [] : [`letter:main=${mainLetter.mainCorners}/${mainLetter.thumbCorners}`]),
      ...failuresOf(zoomIn).map((s) => `zoomIn:${s}`),
      ...failuresOf(zoomOut).map((s) => `zoomOut:${s}`),
      ...failuresOf(afterZoom).map((s) => `zoomRestore:${s}`),
      ...failuresOf(rebuilt).map((s) => `rebuilt:${s}`),
    ];
    result.pages = initial;
    result.cropPages = cropPages;
    result.mainLetter = mainLetter;
    result.turned90 = turned90;
    result.turned180 = turned180;
    result.zoomKept = zoomKept;
    result.resize = resize;
    result.thumbsDone = thumbsDone;
    result.rebuiltDone = rebuiltDone;
    result.clearedOnTurn = clearedOnTurn;
    result.clearedOnSecondTurn = clearedOnSecondTurn;
    result.ok = Boolean(
      thumbsDone &&
        count === expectedCount &&
        result.boxes === expectedCount &&
        initial.every((p) => p.ok) &&
        cropPositions.length === 2 &&
        cropPages.length === 2 &&
        cropPages.every((p) => p.ok) &&
        mainLetter.ok &&
        clearedOnTurn &&
        turned90.ok &&
        turned90.rotation === 180 &&
        clearedOnSecondTurn &&
        turned180.ok &&
        turned180.rotation === 270 &&
        zoomKept &&
        zoomIn.every((p) => p.ok) &&
        zoomOut.every((p) => p.ok) &&
        afterZoom.every((p) => p.ok) &&
        resize.ok &&
        rebuiltDone &&
        rebuilt.every((p) => p.ok)
    );
    return result;
  } catch (error) {
    return { ...result, error: String((error && error.stack) || error) };
  } finally {
    if (tab && !tab.closed) {
      if (tab.dirty) {
        setDirty(tab, false);
        resetHistory(tab);
      }
      await closeTab(tab);
    }
  }
}

/* Smoke test hook used by `npm run smoke`. */
window.__smoke = async (base64, variantBase64, savePath, positionPath, gridBase64) => {
  try {
    const decode = (value) => {
      const binary = atob(value);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return bytes;
    };
    const bytes = decode(base64);
    const variantBytes = decode(variantBase64 || base64);

    const first = newTab();
    await openBytes(first, bytes, 'fixture.pdf', null);
    const idx = first.pageOrder[0];
    await renderPage(first, idx);
    const items = await getTextItems(first, idx);
    const entry = first.pageEls.get(idx);
    const page0 = await first.pdf.getPage(1);
    const anns = await page0.getAnnotations({ intent: 'display' });

    // Ease-of-use paths: metadata, find navigation, and print preparation.
    const props = await collectDocumentProperties(first);
    await runSearch(first, 'fixture');
    const findHits = first.searchHits.length;
    const findOnPage = first.searchHits[0] ? first.searchHits[0].page : -1;
    el['btn-find-next'].click();
    const findAfterNext = first.searchActive;
    await runSearch(first, '');

    const printPages = await preparePrintImages(first);
    const printRendered = el['print-root'].querySelectorAll('.print-page img').length;
    const printImageWidth = printRendered
      ? el['print-root'].querySelector('.print-page img').naturalWidth
      : 0;
    clearPrintImages();
    renderRecentFiles([
      { name: 'recent-smoke.pdf', folder: 'C:\\Temp', path: 'C:\\Temp\\recent-smoke.pdf' },
    ]);
    const recentRendered =
      !el['recent-files'].hidden && el['recent-list'].querySelectorAll('.recent-item').length === 1;
    renderRecentFiles([]);
    const featuresCheck =
      Boolean(props) &&
      props.pages === first.pageOrder.length &&
      props.fileSize !== '—' &&
      findHits === 3 &&
      findOnPage === 0 &&
      findAfterNext === 1 &&
      printPages === first.pageOrder.length &&
      printRendered === printPages &&
      printImageWidth > 0 &&
      recentRendered;

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const sampleCanvasInk = (canvas) => {
      if (!canvas || canvas.width < 2 || canvas.height < 2) return { ink: 0, mean: 0 };
      try {
        const sample = document.createElement('canvas');
        sample.width = 80;
        sample.height = 80;
        const ctx = sample.getContext('2d', { alpha: false });
        if (!ctx) return { ink: 0, mean: 0 };
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 80, 80);
        ctx.drawImage(canvas, 0, 0, 80, 80);
        const pixels = ctx.getImageData(0, 0, 80, 80).data;
        let ink = 0;
        let sum = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const lum = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
          sum += lum;
          if (lum < 250) ink += 1;
        }
        return { ink, mean: sum / (80 * 80) };
      } catch {
        return { ink: 0, mean: 0 };
      }
    };

    // Synthetic two-finger gestures: verifies the live transform preview, then
    // a second pinch committed while the first commit's rerender is still in
    // flight. That older render must be cancelled instead of blitting over the
    // newest scale, and only the final scale may publish a rendered key.
    // The find check above leaves the viewer on a later page; return to the
    // first page so the pinch and its canvas check target the visible page.
    scrollToPage(first, 0);
    await wait(100);
    const viewerBox = el.viewer.getBoundingClientRect();
    const pageBox = entry.div.getBoundingClientRect();
    const pinchX = pageBox.left + pageBox.width / 2;
    const pinchY = Math.min(
      Math.max(pageBox.top + 150, viewerBox.top + 80),
      viewerBox.bottom - 80
    );
    const touchAt = (id, x, y) =>
      new Touch({
        identifier: id,
        target: entry.div,
        clientX: x,
        clientY: y,
        pageX: x,
        pageY: y,
        screenX: x,
        screenY: y,
        radiusX: 2,
        radiusY: 2,
        force: 1,
      });
    const touchEvent = (type, touches, changed = touches) =>
      new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        touches,
        targetTouches: touches,
        changedTouches: changed,
      });
    const beforePinchScale = first.layoutScale;
    const beforePinchWidth = pageBox.width;
    // Wheel zoom now previews with a transform and only commits after the
    // wheel goes idle. Page boxes must not resize during the gesture, and a
    // pinch starting here must cancel the preview and use the laid-out scale.
    el.viewer.dispatchEvent(
      new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true })
    );
    const wheelPreviewTransform = el.pages.style.transform;
    const wheelPreviewScale = wheelZoom ? wheelZoom.target : 0;
    const wheelPreviewLayoutScale = first.scale;
    const wheelPreviewWidth = entry.div.getBoundingClientRect().width;
    const pinchA = touchAt(1, pinchX - 60, pinchY);
    const pinchB = touchAt(2, pinchX + 60, pinchY);
    el.viewer.dispatchEvent(touchEvent('touchstart', [pinchA, pinchB]));
    const pinchStartScale = first.scale;
    const pinchStartWidth = entry.div.getBoundingClientRect().width;
    const wheelCancelCheck =
      wheelPreviewTransform.includes('scale(') &&
      wheelPreviewScale > beforePinchScale * 1.05 &&
      Math.abs(wheelPreviewLayoutScale - beforePinchScale) < 0.0001 &&
      Math.abs(wheelPreviewWidth - beforePinchWidth) < 1 &&
      Math.abs(pinchStartScale - beforePinchScale) < 0.0001 &&
      Math.abs(pinchStartWidth - beforePinchWidth) < 1 &&
      wheelZoom === null;
    const pinchMoveA = touchAt(1, pinchX - 140, pinchY);
    const pinchMoveB = touchAt(2, pinchX + 140, pinchY);
    el.viewer.dispatchEvent(touchEvent('touchmove', [pinchMoveA, pinchMoveB]));
    const pinchPreviewTransform = el.pages.style.transform;
    const pinchPreviewLabel = el['zoom-label'].value;
    el.viewer.dispatchEvent(touchEvent('touchend', [], [pinchMoveA, pinchMoveB]));
    const firstPinchScale = first.scale;
    const firstPinchWidth = entry.div.getBoundingClientRect().width;

    // The commit resizes the page boxes at once and queues its rerender 160ms
    // later. Catch that rerender while it is still in flight, then commit a
    // second pinch on top of it: applyScale must cancel the older render, so a
    // stale scale can never become the rendered key that the checks below see.
    // A fast page render can finish on the main thread before a timer poll
    // runs, which previously made the second pinch miss the in-flight task.
    // Hold the next render's promise open, delegating cancel() to the real
    // PDF.js task, so the second pinch always exercises cancellation.
    const realPageRender = page0.render;
    const heldRender = Promise.withResolvers();
    let heldRenderCancelled = false;
    page0.render = (params) => {
      // Intercept one render only; later renders go straight to PDF.js.
      page0.render = realPageRender;
      const task = realPageRender.call(page0, params);
      return {
        promise: heldRender.promise.then(() => task.promise),
        cancel() {
          heldRenderCancelled = true;
          heldRender.resolve();
          task.cancel();
        },
      };
    };

    let firstRenderInFlight = false;
    for (let i = 0; i < 400; i += 1) {
      if (entry.renderTask) {
        firstRenderInFlight = true;
        break;
      }
      await wait(5);
    }
    const renderSeqBeforeSecond = entry.renderSeq;
    const secondX = viewerBox.left + viewerBox.width / 2;
    const secondY = Math.min(
      Math.max(viewerBox.top + viewerBox.height / 2, viewerBox.top + 80),
      viewerBox.bottom - 80
    );
    const secondStartA = touchAt(1, secondX - 100, secondY);
    const secondStartB = touchAt(2, secondX + 100, secondY);
    el.viewer.dispatchEvent(touchEvent('touchstart', [secondStartA, secondStartB]));
    const secondMoveA = touchAt(1, secondX - 50, secondY);
    const secondMoveB = touchAt(2, secondX + 50, secondY);
    el.viewer.dispatchEvent(touchEvent('touchmove', [secondMoveA, secondMoveB]));
    const secondPreviewLabel = el['zoom-label'].value;
    // Read this before touchend: committing the second pinch cancels it.
    const secondPinchCancelledRender = Boolean(entry.renderTask);
    el.viewer.dispatchEvent(touchEvent('touchend', [], [secondMoveA, secondMoveB]));
    // If the commit failed to cancel, release the held render so the page
    // chain cannot hang; heldRenderCancelled still fails the check below.
    page0.render = realPageRender;
    heldRender.resolve();
    const finalPinchScale = first.scale;
    const finalPinchWidth = entry.div.getBoundingClientRect().width;
    const pinchRotation = (((page0.rotate + (first.rotations[idx] || 0)) % 360) + 360) % 360;
    const expectedPinchRenderKey = `${finalPinchScale}|${pinchRotation}`;
    // Only the final scale is awaited. The cancelled intermediate render would
    // publish its own key, which must never satisfy this check.
    for (let i = 0; i < 100 && entry.rendered !== expectedPinchRenderKey; i += 1) await wait(100);
    const renderSeqAfterFinal = entry.renderSeq;
    const pinchCanvas = entry.div.querySelector('.page-canvas');
    const pinchInk = sampleCanvasInk(pinchCanvas);
    const pinchViewerBox = el.viewer.getBoundingClientRect();
    const pinchBox = entry.div.getBoundingClientRect();
    const pinchVisible =
      pinchBox.bottom > pinchViewerBox.top && pinchBox.top < pinchViewerBox.bottom;
    const pinchError = entry.div.querySelector('.page-error');
    const pinchErrorVisible = Boolean(pinchError && !pinchError.hidden);
    const pinchCheck =
      pinchPreviewTransform.includes('scale(') &&
      pinchPreviewLabel !== `${Math.round(beforePinchScale * 100)}%` &&
      firstRenderInFlight &&
      secondPinchCancelledRender &&
      heldRenderCancelled &&
      renderSeqAfterFinal > renderSeqBeforeSecond &&
      Math.abs(finalPinchScale - firstPinchScale) > 0.01 &&
      el.pages.style.transform === '' &&
      entry.rendered === expectedPinchRenderKey &&
      Boolean(entry.vp) &&
      Math.abs(entry.vp.scale - finalPinchScale) < 0.0001 &&
      Boolean(pinchCanvas) &&
      pinchCanvas.width > 1 &&
      pinchCanvas.height > 1 &&
      pinchInk.ink > 20 &&
      pinchInk.mean > 200 &&
      pinchVisible &&
      !pinchErrorVisible &&
      wheelCancelCheck;

    // Text-layer regression: hold page 0's text request open across a page
    // rebuild. It must resolve after the rebuilt page has rendered its own
    // layer, and the stale items must never reach that layer or the cache.
    const realGetTextContent = page0.getTextContent.bind(page0);
    let releaseStaleText;
    const staleTextGate = new Promise((resolve) => {
      releaseStaleText = resolve;
    });
    let textRequests = 0;
    page0.getTextContent = async () => {
      textRequests += 1;
      if (textRequests === 1) {
        await staleTextGate;
        return {
          items: [
            {
              str: 'STALE TEXT LAYER',
              transform: [1, 0, 0, 1, 8, 18],
              width: 60,
              height: 10,
              dir: 'ltr',
              fontName: 'g_d0_f1',
            },
          ],
        };
      }
      return realGetTextContent();
    };
    const staleTextEntry = first.pageEls.get(idx);
    staleTextEntry.rendered = '';
    const staleTextRender = renderPage(first, idx);
    for (let i = 0; i < 400 && textRequests === 0; i += 1) await wait(10);
    const textRequestPending = textRequests > 0;
    await buildPages(first);
    const liveTextEntry = first.pageEls.get(idx);
    await renderPage(first, idx);
    for (
      let i = 0;
      i < 100 &&
      (!first.textItems.has(idx) ||
        !liveTextEntry.div.querySelector('.text-layer').children.length);
      i += 1
    ) {
      await wait(50);
    }
    const liveTextLayer = liveTextEntry.div.querySelector('.text-layer');
    const liveTextHtml = liveTextLayer.innerHTML;
    const liveTextItems = first.textItems.get(idx);
    releaseStaleText();
    await staleTextRender;
    await wait(100);
    page0.getTextContent = realGetTextContent;
    const liveTextLayerIntact = liveTextLayer.innerHTML === liveTextHtml;
    const liveTextCacheIntact = first.textItems.get(idx) === liveTextItems;
    const liveTextLeak =
      liveTextLayer.textContent.includes('STALE TEXT LAYER') ||
      (liveTextItems || []).some((item) => String(item.str).includes('STALE'));
    const staleTextLayerLeak = staleTextEntry.div.textContent.includes('STALE TEXT LAYER');
    const textLayerCheck =
      textRequestPending &&
      Boolean(liveTextItems) &&
      liveTextItems.length > 0 &&
      !staleTextEntry.div.isConnected &&
      liveTextLayerIntact &&
      liveTextCacheIntact &&
      !liveTextLeak &&
      !staleTextLayerLeak;

    // A second document must not disturb the first, and switching back has to
    // rebuild the first tab's pages from that tab's own state.
    const second = newTab();
    await openBytes(second, bytes, 'fixture-second.pdf', null);
    const twoTabsOpen = tabs.length;
    const secondLabel = second.ui ? second.ui.label.textContent : '';

    const press = (key, shift) =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key,
          ctrlKey: true,
          shiftKey: Boolean(shift),
          bubbles: true,
        })
      );

    // Keyboard path: Ctrl+Tab cycles tabs, Ctrl+W closes only the active one.
    press('Tab');
    await wait(250);
    const cycledToFirst = state === first;
    for (let i = 0; i < 40 && first.pageEls.size < first.pageOrder.length; i += 1) await wait(100);
    const restoredPages = first.pageEls.size;

    press('Tab');
    await wait(250);
    const cycledToSecond = state === second;

    await closeTab(second);
    await wait(700);
    const tabsAfterClose = tabs.length;
    const stillFirst = state === first;
    const title = document.title;

    // Restoring a saved position must move the left navigator as well. Force
    // the thumbnail strip to overflow so the active thumb has to be revealed.
    const sidebar = document.getElementById('sidebar');
    const sidebarHeight = sidebar.style.height;
    sidebar.style.height = '220px';
    restoreReadingPosition(first, { page: 2, offset: 0.4 });
    await wait(150);
    const activeThumb = first.thumbEls.get(first.pageOrder[first.current]);
    const sidebarBox = sidebar.getBoundingClientRect();
    const thumbBox = activeThumb ? activeThumb.getBoundingClientRect() : null;
    const thumbVisible = Boolean(
      thumbBox && thumbBox.top >= sidebarBox.top - 1.5 && thumbBox.bottom <= sidebarBox.bottom + 1.5
    );
    const positionCheck =
      first.current === 2 &&
      el['page-input'].value === '3' &&
      Boolean(activeThumb && activeThumb.classList.contains('is-current')) &&
      thumbVisible &&
      sidebar.scrollTop > 0;
    const position = {
      page: first.current,
      label: el['page-input'].value,
      activeThumb: Boolean(activeThumb && activeThumb.classList.contains('is-current')),
      thumbVisible,
      thumbTop: thumbBox ? Math.round(thumbBox.top) : 0,
      thumbBottom: thumbBox ? Math.round(thumbBox.bottom) : 0,
      sidebarTop: Math.round(sidebarBox.top),
      sidebarBottom: Math.round(sidebarBox.bottom),
      sidebarScrollTop: Math.round(sidebar.scrollTop),
      positionCheck,
    };
    sidebar.style.height = sidebarHeight;
    restoreReadingPosition(first, { page: 0, offset: 0 });
    await wait(150);

    const tabCheck =
      twoTabsOpen === 2 &&
      secondLabel === 'fixture-second.pdf' &&
      cycledToFirst &&
      restoredPages === first.pageOrder.length &&
      cycledToSecond &&
      tabsAfterClose === 1 &&
      stillFirst;

    const readingPositionCheck = await smokeReadingPositionCheck(positionPath);
    // Closing the long document activates the first tab; wait for its rebuild
    // before the annotation and fullscreen checks use it.
    for (let i = 0; i < 100; i += 1) {
      if (
        state === first &&
        first.pageEls.size === first.pageOrder.length &&
        [...first.pageEls.values()].every((entry) => entry.vp)
      ) {
        break;
      }
      await wait(50);
    }
    const annotationEditor = await smokeAnnotationCheck(first, savePath);
    const signatureDraft = await smokeSignatureDraftCheck(first, savePath);
    const fullscreen = await smokeFullscreenCheck(first);
    const layout = await smokeLayoutCheck(bytes, variantBytes);
    const thumbnails = await smokeThumbnailRotationCheck(gridBase64 ? decode(gridBase64) : null);

    // GPU-loss recovery: after the GPU process dies every canvas is empty, but
    // the page and thumbnail flags still say "rendered". Run the same recovery
    // handler that the main process's GPU exit event drives, and check that
    // the stale flags are cleared and the visible page and thumbnail draw again.
    for (let i = 0; i < 100; i += 1) {
      if (state === first && first.pageEls.size === first.pageOrder.length) break;
      await wait(50);
    }
    scrollToPage(first, 0);
    await wait(150);
    await renderPage(first, idx);
    const gpuEntry = first.pageEls.get(idx);
    const gpuThumb = first.thumbEls.get(idx);
    const gpuCanvas = gpuEntry ? gpuEntry.div.querySelector('.page-canvas') : null;
    const gpuOverlay = gpuEntry ? gpuEntry.div.querySelector('.anno-layer') : null;
    const gpuThumbCanvas = gpuThumb ? gpuThumb.querySelector('canvas') : null;
    const gpuBeforeInk = sampleCanvasInk(gpuCanvas).ink;
    let gpuReset = false;
    let gpuRedrawn = false;
    let gpuOverlayRestored = false;
    if (gpuEntry && gpuThumb && gpuCanvas) {
      recoverFromGpuLoss();
      const livePageCanvas = gpuEntry.div.querySelector('.page-canvas');
      const liveOverlay = gpuEntry.div.querySelector('.anno-layer');
      const liveThumbCanvas = gpuThumb.querySelector('canvas');
      gpuReset =
        gpuEntry.rendered === '' &&
        gpuEntry.hasBitmap === false &&
        gpuThumb.dataset.done !== '1' &&
        livePageCanvas !== gpuCanvas &&
        liveOverlay !== gpuOverlay &&
        liveThumbCanvas !== gpuThumbCanvas;
      for (let i = 0; i < 100; i += 1) {
        await wait(100);
        // The redraw resizes the fresh page and overlay canvases, so read the
        // current elements rather than the placeholders captured after recovery.
        const currentPageCanvas = gpuEntry.div.querySelector('.page-canvas');
        const currentOverlay = gpuEntry.div.querySelector('.anno-layer');
        if (
          gpuEntry.rendered &&
          gpuEntry.hasBitmap &&
          gpuThumb.dataset.done === '1' &&
          currentOverlay &&
          currentOverlay.width > 1 &&
          sampleCanvasInk(currentPageCanvas).ink > 20
        ) {
          gpuRedrawn = true;
          gpuOverlayRestored = true;
          break;
        }
      }
    }
    const gpuRecovery = {
      beforeInk: gpuBeforeInk,
      reset: gpuReset,
      redrawn: gpuRedrawn,
      overlayRestored: gpuOverlayRestored,
      ok: gpuBeforeInk > 20 && gpuReset && gpuRedrawn && gpuOverlayRestored,
    };

    return {
      build: BUILD_TAG,
      ok:
        items.length > 0 &&
        tabCheck &&
        positionCheck &&
        readingPositionCheck.ok &&
        featuresCheck &&
        pinchCheck &&
        textLayerCheck &&
        annotationEditor.ok &&
        signatureDraft.ok &&
        fullscreen.check &&
        layout.ok &&
        thumbnails.ok &&
        gpuRecovery.ok,
      thumbnails,
      gpuRecovery,
      annotationEditor,
      signatureDraft,
      fullscreen,
      layout,
      pages: first.pdf.numPages,
      textItems: items.length,
      sample: items.map((i) => i.str).join(' ').slice(0, 100),
      widgets: entry ? entry.widgets.length : 0,
      widgetError: entry ? entry.widgetError || null : 'no entry',
      widgetDiag: entry ? entry.widgetDiag : null,
      annotations: anns.map((a) => a.subtype + ':' + (a.fieldName || '-')).slice(0, 6),
      canvasWidth: entry ? entry.div.querySelector('.page-canvas').width : 0,
      features: {
        propsPages: props ? props.pages : 0,
        propsSize: props ? props.fileSize : '',
        findHits,
        findOnPage,
        findAfterNext,
        printPages,
        printRendered,
        printImageWidth,
        recentRendered,
        featuresCheck,
        pinchCheck,
        annotationEditorCheck: annotationEditor.ok,
      },
      pinch: {
        beforeScale: beforePinchScale,
        firstScale: firstPinchScale,
        finalScale: finalPinchScale,
        beforeWidth: beforePinchWidth,
        firstWidth: firstPinchWidth,
        finalWidth: finalPinchWidth,
        previewTransform: pinchPreviewTransform,
        previewLabel: pinchPreviewLabel,
        secondPreviewLabel,
        wheelPreviewScale,
        pinchStartScale,
        wheelCancelCheck,
        firstRenderInFlight,
        heldRenderCancelled,
        secondPinchCancelledRender,
        renderSeqBeforeSecond,
        renderSeqAfterFinal,
        renderedKey: entry.rendered,
        expectedRenderedKey: expectedPinchRenderKey,
        renderedVpScale: entry.vp ? entry.vp.scale : 0,
        renderedKeyMatches: entry.rendered === expectedPinchRenderKey,
        canvasWidth: pinchCanvas ? pinchCanvas.width : 0,
        canvasHeight: pinchCanvas ? pinchCanvas.height : 0,
        canvasInk: pinchInk.ink,
        canvasMean: pinchInk.mean,
        canvasVisible: pinchVisible,
        pageErrorVisible: pinchErrorVisible,
        pinchCheck,
      },
      textLayer: {
        staleRequestPending: textRequestPending,
        staleEntryDetached: !staleTextEntry.div.isConnected,
        liveItems: liveTextItems ? liveTextItems.length : 0,
        liveSpans: liveTextLayer.children.length,
        layerIntact: liveTextLayerIntact,
        cacheIntact: liveTextCacheIntact,
        staleLeak: liveTextLeak || staleTextLayerLeak,
        textLayerCheck,
      },
      position,
      readingPositionCheck,
      tabs: {
        twoTabsOpen,
        secondLabel,
        cycledToFirst,
        restoredPages,
        cycledToSecond,
        tabsAfterClose,
        stillFirst,
        title,
        tabCheck,
      },
    };
  } catch (error) {
    return { ok: false, error: String((error && error.stack) || error) };
  }
};

bind();
syncChrome(null);
