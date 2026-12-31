'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu, shell, protocol, session } = require('electron');
const path = require('node:path');
const fsp = require('node:fs/promises');
const fs = require('node:fs');

const { saveWithEdits, extractPages } = require('./src/core/edit');
const { readPageBoxes } = require('./src/core/pageinfo');
const { ensureSigner, signPdf } = require('./src/core/sign');
const ocr = require('./src/core/ocr');
const signatures = require('./src/main/signatures');
const recent = require('./src/main/recent');
const updater = require('./src/main/updater');

const SMOKE = process.argv.includes('--smoke');
const APP_URL = 'app://bundle/index.html';

if (process.argv.includes('--update-version')) {
  process.stdout.write('OMNIPDF_VERSION ' + app.getVersion());
  app.exit(0);
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

if (process.platform === 'win32') app.setAppUserModelId('tools.omnipdf.editor');

// Dev runs and the installed app must not fight over the singleton lock or
// share profile data: their userData paths differ only by letter case on
// Windows, which resolves to the same directory.
if (!app.isPackaged) {
  app.setPath('userData', path.join(app.getPath('appData'), 'omnipdf-dev'));
}

// The renderer is served from a custom protocol that changes on every edit;
// the HTTP cache has no business retaining it.
app.commandLine.appendSwitch('disable-http-cache');

// Windows touchscreens report touch points, but Chromium does not expose
// TouchEvent handlers to Electron pages unless touch events are enabled.
// Without this, a two-finger screen pinch only produces pointer events and
// the viewer's pinch gesture never starts.
if (process.platform === 'win32') app.commandLine.appendSwitch('touch-events', 'enabled');

const MIME = new Map(
  Object.entries({
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.wasm': 'application/wasm',
    '.bcmap': 'application/octet-stream',
    '.pfb': 'application/octet-stream',
    '.ttf': 'font/ttf',
  })
);

let mainWindow = null;
let rendererReady = false;
const pendingPaths = [];

function userDir() {
  return app.getPath('userData');
}

const JUMPLIST_CATEGORY = 'Recent Documents';
let lastJumpListKey = null;
let lastJumpListCheck = 0;

/**
 * The document path behind an item the user removed from the Jump List.
 * Current entries are shell links, whose quoted path arrives in `args`; older
 * builds used file destinations, whose path is reported directly.
 */
function removedTarget(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.type !== 'task' && typeof item.path === 'string' && item.path) return item.path;
  const args = typeof item.args === 'string' ? item.args.trim() : '';
  if (args) {
    const quoted = args.match(/"([^"]+)"/);
    const candidate = quoted ? quoted[1] : args.replace(/^"|"$/g, '');
    if (path.extname(candidate).toLowerCase() === '.pdf') return candidate;
  }
  if (typeof item.description === 'string') {
    if (path.extname(item.description).toLowerCase() === '.pdf') return item.description;
  }
  return '';
}

/**
 * Windows ignores empty categories and restores its own Recent category, so
 * an empty OmniPDF history still needs one non-file item to commit a custom
 * category. This placeholder keeps the unrelated OS list out of the menu.
 */
function emptyJumpListItem() {
  return {
    type: 'task',
    title: 'No recent documents',
    program: process.execPath,
    args: '',
    iconPath: process.execPath,
    iconIndex: 0,
    description: 'No recent documents',
  };
}

/**
 * Mirror the in-app recent-document history into the Windows Jump List.
 * Both lists are backed by recent.json, so a file removed in either place
 * (in the app or by right-clicking the taskbar icon) disappears from both,
 * together with its saved reading position. Only OmniPDF's own Jump List is
 * touched; the machine-wide recent-documents list is left alone.
 */
function syncJumpList() {
  // A Jump List needs the installed file-type registration. An unpackaged run
  // would only produce the expected "missing file type registration" warning,
  // so leave the OS list alone until the app is packaged.
  if (process.platform !== 'win32' || !app.isPackaged) return;

  let removed = [];
  try {
    removed = app.getJumpListSettings().removedItems || [];
  } catch {
    removed = [];
  }

  let pruned = false;
  for (const item of removed) {
    const target = removedTarget(item);
    if (!target) continue;
    const before = recent.load(userDir()).length;
    recent.remove(userDir(), target);
    if (recent.load(userDir()).length < before) pruned = true;
  }

  const entries = recent.list(userDir());

  // A file destination is rejected (fileTypeRegistrationError) unless Windows
  // considers the app a registered handler for the type. Shell links to the
  // app itself carry the same document, stay removable from the taskbar, and
  // do not require that registration.
  const items = entries.map((entry) => ({
    type: 'task',
    title: entry.name,
    program: process.execPath,
    args: `"${entry.path}"`,
    iconPath: process.execPath,
    iconIndex: 0,
    description: entry.name,
  }));
  const key = entries.map((entry) => entry.path.toLowerCase()).join('\n');
  // Rebuild only when the list changed. Removed items still need one commit,
  // otherwise Windows keeps reporting them on every launch.
  if (!pruned && !removed.length && key === lastJumpListKey) return;

  let status = 'error';
  try {
    // Windows restores its own Recent category whenever no custom category
    // is committed, including when setJumpList receives an empty array or a
    // category with no items (Electron skips empty categories). Keep one
    // custom "Recent Documents" category in both states; when the history is
    // empty it holds a non-file placeholder. Never call
    // app.clearRecentDocuments() here: it would wipe the machine-wide
    // recent-documents list, not just OmniPDF's entries.
    status = app.setJumpList([
      {
        type: 'custom',
        name: JUMPLIST_CATEGORY,
        items: items.length ? items : [emptyJumpListItem()],
      },
    ]);
  } catch (error) {
    status = (error && error.message) || 'error';
  }

  if (status === 'ok') {
    // Only a committed list counts as synced: a failed call must be retried
    // the next time the history changes.
    lastJumpListKey = key;
  } else {
    console.warn(`[OmniPDF] Could not update the Jump List (${status}); will retry`);
  }

  if (pruned) {
    buildMenu();
    sendMenu({ action: 'recentChanged' });
  }
}

// GPU crashes can leave the window black. Keep an append-only breadcrumb in
// userData so a later black screen can be tied to a process exit.
function recordGpuExit(details) {
  try {
    const dir = userDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, 'gpu-process.log'),
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        exitCode: details.exitCode,
        reason: details.reason,
        serviceName: details.serviceName || null,
      })}\n`
    );
  } catch {
    /* Diagnostics must never break the app. */
  }
}

/** File paths from a launch command line (Explorer "Open with", CLI, etc.). */
function extractPdfPaths(argv) {
  const found = [];
  for (const arg of argv || []) {
    if (typeof arg !== 'string' || !arg.toLowerCase().endsWith('.pdf')) continue;
    try {
      if (fs.existsSync(arg) && fs.statSync(arg).isFile()) found.push(path.resolve(arg));
    } catch {
      /* ignore unreadable arguments */
    }
  }
  return found;
}

function queueOpenPaths(paths) {
  if (SMOKE || !paths.length) return;
  pendingPaths.push(...paths);
  flushOpenPaths();
}

function flushOpenPaths() {
  if (!rendererReady || !mainWindow || !pendingPaths.length) return;
  const paths = pendingPaths.splice(0, pendingPaths.length);
  mainWindow.webContents.send('openPaths', paths);
}

async function serve(request) {
  const url = new URL(request.url);
  let rel = decodeURIComponent(url.pathname);
  if (!rel || rel === '/') rel = '/index.html';

  const isVendor = rel.startsWith('/vendor/');
  const base = isVendor
    ? path.join(__dirname, 'node_modules', 'pdfjs-dist')
    : path.join(__dirname, 'renderer');
  const relative = isVendor ? rel.slice('/vendor/'.length) : rel.slice(1);
  const target = path.resolve(base, relative);

  if (!target.toLowerCase().startsWith(path.resolve(base).toLowerCase())) {
    return new Response('Forbidden', { status: 403 });
  }

  try {
    const data = await fsp.readFile(target);
    return new Response(data, {
      headers: {
        'content-type': MIME.get(path.extname(target).toLowerCase()) || 'application/octet-stream',
        'cache-control': 'no-store',
      },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

/* Chrome viewer smoke: serve the unpacked extension over HTTP so the viewer's
   own text-layer guard runs in a real browser page. */
function startExtensionServer() {
  const http = require('node:http');
  const root = path.join(__dirname, 'chrome-extension');
  const server = http.createServer((request, response) => {
    let rel;
    try {
      rel = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    } catch {
      response.writeHead(400).end('Bad request');
      return;
    }
    const target = path.resolve(root, `.${rel || '/'}`);
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      response.writeHead(403).end('Forbidden');
      return;
    }
    fs.readFile(target, (error, data) => {
      if (error) {
        response.writeHead(404).end('Not found');
        return;
      }
      response.writeHead(200, {
        'content-type': MIME.get(path.extname(target).toLowerCase()) || 'application/octet-stream',
        'cache-control': 'no-store',
      });
      response.end(data);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function runViewerTextLayerSmoke(fixtureBase64) {
  const { server, port } = await startExtensionServer();
  const viewerWindow = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  try {
    await viewerWindow.loadURL(`http://127.0.0.1:${port}/viewer.html`);
    // viewer.js is an ES module, so did-finish-load can fire before it has
    // evaluated. Poll for the hook instead of racing the module graph, which
    // made this check fail intermittently depending on module fetch timing.
    const deadline = Date.now() + 15000;
    while (true) {
      const ready = await viewerWindow.webContents
        .executeJavaScript('typeof window.__smokeTextLayer === "function"')
        .catch(() => false);
      if (ready) break;
      if (Date.now() >= deadline) {
        throw new Error('viewer.js did not define window.__smokeTextLayer within 15 seconds');
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return await viewerWindow.webContents.executeJavaScript(
      `window.__smokeTextLayer(${JSON.stringify(fixtureBase64)})`
    );
  } finally {
    viewerWindow.destroy();
    server.closeAllConnections?.();
    server.close();
  }
}

async function readDocument(filePath) {
  const data = await fsp.readFile(filePath);
  return {
    path: filePath,
    name: path.basename(filePath),
    bytes: data,
    position: recent.getPosition(userDir(), filePath),
  };
}

function sendMenu(payload) {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  if (!win || win.isDestroyed()) return;
  win.webContents.send('menu', payload);
}

function rememberFile(filePath) {
  try {
    recent.add(userDir(), filePath);
    syncJumpList();
    buildMenu();
  } catch {
    /* recents are a convenience; never fail an open or save over them */
  }
}

function forgetFile(filePath) {
  try {
    recent.remove(userDir(), filePath);
    syncJumpList();
    buildMenu();
  } catch {
    /* ignore */
  }
}

function clearRecentFromMenu() {
  try {
    recent.clear(userDir());
    syncJumpList();
  } finally {
    buildMenu();
    sendMenu({ action: 'recentCleared' });
  }
}

function recentSubmenu() {
  let items = [];
  try {
    items = recent.list(userDir());
  } catch {
    items = [];
  }
  if (!items.length) return [{ label: 'No Recent Files', enabled: false }];

  const counts = new Map();
  for (const item of items) counts.set(item.name, (counts.get(item.name) || 0) + 1);
  const submenu = items.map((item) => ({
    label:
      counts.get(item.name) > 1 ? `${item.name} — ${item.folder}` : item.name,
    click: () => sendMenu({ action: 'openRecent', path: item.path }),
  }));
  submenu.push(
    { type: 'separator' },
    { label: 'Clear Recently Opened', click: clearRecentFromMenu }
  );
  return submenu;
}

function createWindow() {
  const iconPath = path.join(__dirname, 'assets', 'icon.ico');
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#16181c',
    title: 'OmniPDF',
    show: !SMOKE,
    ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // A smoke run has no one watching the window. Without this, Chromium
      // pauses pdf.js render frames when the window is hidden or covered and
      // the run can stall until its timeout.
      backgroundThrottling: !SMOKE,
      // Preload scripts do not receive the app's own arguments; this flag
      // lets the smoke build expose its real-input test hook only then.
      additionalArguments: SMOKE ? ['--omnipdf-smoke'] : [],
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Quitting must not silently discard documents with unsaved changes. The
  // renderer's beforeunload handler asks for this prompt; allowing the unload
  // here is the user's explicit confirmation.
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['Cancel', 'Discard and quit'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'Unsaved changes',
      message: 'Some documents have unsaved changes.',
      detail: 'Quitting without saving will discard them. Save first if you need these changes.',
    });
    if (choice === 1) event.preventDefault();
  });

  rendererReady = false;
  mainWindow.webContents.once('did-finish-load', () => {
    rendererReady = true;
    flushOpenPaths();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    rendererReady = false;
  });

  // Keep the renderer's fullscreen button in step with F11 and the View menu,
  // which change the window directly rather than going through the button.
  const sendFullscreenState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('window:fullscreen', mainWindow.isFullScreen());
  };
  mainWindow.on('enter-full-screen', sendFullscreenState);
  mainWindow.on('leave-full-screen', sendFullscreenState);
  mainWindow.webContents.on('did-finish-load', sendFullscreenState);

  mainWindow.loadURL(APP_URL);

  if (SMOKE) {
    // CI has no one to notice a hung window: fail with a distinct line when
    // the renderer never loads or the run never finishes, rather than waiting
    // for the job timeout. `npm run smoke` turns this into a red step.
    const smokeStartTimer = setTimeout(() => {
      process.stdout.write(
        'SMOKE_ERROR smoke did not start: the renderer did not finish loading within 60 seconds\n'
      );
      app.exit(1);
    }, 60000);
    const smokeRunTimer = setTimeout(() => {
      process.stdout.write('SMOKE_ERROR smoke did not finish within 4 minutes\n');
      app.exit(1);
    }, 4 * 60 * 1000);
    mainWindow.webContents.once('did-finish-load', () => clearTimeout(smokeStartTimer));
    mainWindow.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (isMainFrame === false) return;
      clearTimeout(smokeStartTimer);
      process.stdout.write(
        `SMOKE_ERROR smoke could not start: the app failed to load (${code} ${description}) at ${url}\n`
      );
      app.exit(1);
    });
    mainWindow.webContents.on('render-process-gone', (_event, details) => {
      clearTimeout(smokeStartTimer);
      process.stdout.write(
        `SMOKE_ERROR smoke did not start: the renderer exited (${(details && details.reason) || 'unknown'})\n`
      );
      app.exit(1);
    });
    mainWindow.webContents.once('did-finish-load', async () => {
      const smokeFinish = (message, code) => {
        clearTimeout(smokeStartTimer);
        clearTimeout(smokeRunTimer);
        process.stdout.write(message);
        app.exit(code);
      };
      // Save/reopen smoke: the renderer needs a real path on disk. Keep it in
      // the project's scratch folder and remove it once the run finishes.
      const savePath = path.join(__dirname, '.e2e', 'smoke-save-reopen.pdf');
      const positionPath = path.join(__dirname, '.e2e', 'smoke-reading-position.pdf');
      const cleanupSave = () => {
        for (const filePath of [savePath, positionPath]) {
          try {
            fs.rmSync(filePath, { force: true });
          } catch {
            /* ignore */
          }
          forgetFile(filePath);
          try {
            recent.remove(userDir(), filePath);
          } catch {
            /* ignore */
          }
        }
      };
      try {
        // Fullscreen has to resize a real native window; a hidden window can
        // stall the transition, so the smoke run shows it without taking focus.
        mainWindow.showInactive();
        fs.mkdirSync(path.dirname(savePath), { recursive: true });
        fs.rmSync(savePath, { force: true });
        const fixture = path.join(__dirname, 'assets', 'fixture.pdf');
        const b64 = fs.readFileSync(fixture).toString('base64');
        // A second PDF with a different first-page size exercises the fit rule
        // without adding another checked-in fixture.
        const { PDFDocument, degrees, rgb, PDFName, PDFNumber } = require('pdf-lib');
        const variant = await PDFDocument.create();
        variant.addPage([400, 600]);
        variant.addPage([612, 792]);
        variant.addPage([612, 792]);
        const variantB64 = Buffer.from(await variant.save()).toString('base64');
        // Thumbnail fit fixture: a wide grid of page shapes in every /Rotate,
        // plus landscape, inherited /Rotate 270, a shifted MediaBox, UserUnit
        // 2, CropBox pages that must still show the whole MediaBox in the
        // strip, and an inherited MediaBox page. Every page has four coloured
        // corner blocks filling a quarter of its MediaBox corners, so a corner
        // probe proves the whole page (not a crop) is shown at the right
        // rotation. First pages are small letter pages (eager main renders).
        const gridSpecs = [];
        const gridShapes = [
          [612, 792],
          [36, 36],
          [595, 842],
          [144, 72],
          [1500, 1500],
          [3000, 4000],
          [300, 2400],
          [2400, 300],
          [1200, 60],
          [60, 1200],
        ];
        for (const [w, h] of gridShapes) {
          for (const rot of [0, 90, 180, 270]) gridSpecs.push({ box: [0, 0, w, h], rot });
        }
        gridSpecs.push({ box: [0, 0, 792, 612], rot: 90 });
        gridSpecs.push({ box: [0, 0, 400, 900], rot: 'inherit' });
        gridSpecs.push({ box: [0, 0, 900, 400], rot: 'inherit' });
        gridSpecs.push({ box: [50, 80, 662, 872], rot: 90 });
        gridSpecs.push({ box: [0, 0, 300, 400], rot: 90, userUnit: 2 });
        gridSpecs.push({ box: [0, 0, 612, 792], rot: 0, crop: [150, 150, 462, 642] });
        gridSpecs.push({ box: [0, 0, 800, 600], rot: 90, crop: [400, 100, 800, 500] });
        gridSpecs.push({ box: [0, 0, 500, 700], rot: 'inherit', inheritBox: true });
        const rotated = await PDFDocument.create();
        const CORNER_FILL = 0.24;
        const paintCorners = (page, box) => {
          const x0 = Math.min(box[0], box[2]);
          const y0 = Math.min(box[1], box[3]);
          const w = Math.abs(box[2] - box[0]);
          const h = Math.abs(box[3] - box[1]);
          const bw = w * CORNER_FILL;
          const bh = h * CORNER_FILL;
          // PDF user space is y-up: the top edge is y0 + h.
          page.drawRectangle({ x: x0, y: y0 + h - bh, width: bw, height: bh, color: rgb(0.9, 0.1, 0.1) });
          page.drawRectangle({ x: x0 + w - bw, y: y0 + h - bh, width: bw, height: bh, color: rgb(0.1, 0.7, 0.2) });
          page.drawRectangle({ x: x0, y: y0, width: bw, height: bh, color: rgb(0.1, 0.3, 0.9) });
          page.drawRectangle({ x: x0 + w - bw, y: y0, width: bw, height: bh, color: rgb(0.95, 0.8, 0.1) });
        };
        for (const spec of gridSpecs) {
          const [x0, y0, x1, y1] = spec.box;
          const page = rotated.addPage([x1 - x0, y1 - y0]);
          if (x0 !== 0 || y0 !== 0) page.setMediaBox(x0, y0, x1 - x0, y1 - y0);
          paintCorners(page, spec.box);
          if (spec.crop) {
            const [cx0, cy0, cx1, cy1] = spec.crop;
            page.setCropBox(cx0, cy0, cx1 - cx0, cy1 - cy0);
          }
          if (spec.userUnit) page.node.set(PDFName.of('UserUnit'), PDFNumber.of(spec.userUnit));
          if (spec.inheritBox) page.node.delete(PDFName.of('MediaBox'));
          if (spec.rot === 'inherit') {
            // No own /Rotate: the page tree's /Rotate 270 applies.
          } else if (spec.rot === 0) {
            page.node.set(PDFName.of('Rotate'), PDFNumber.of(0));
          } else {
            page.setRotation(degrees(spec.rot));
          }
        }
        rotated.catalog.Pages().set(PDFName.of('Rotate'), PDFNumber.of(270));
        rotated.catalog.Pages().set(PDFName.of('MediaBox'), rotated.context.obj([0, 0, 500, 700]));
        const rotatedB64 = Buffer.from(await rotated.save()).toString('base64');
        // A long document gives the reading-position/thumbnail regression
        // enough pages for the left navigator to overflow.
        const longDoc = await PDFDocument.create();
        for (let i = 0; i < 60; i += 1) longDoc.addPage([612, 792]);
        fs.writeFileSync(positionPath, await longDoc.save());
        const result = await mainWindow.webContents.executeJavaScript(
          `window.__smoke(${JSON.stringify(b64)}, ${JSON.stringify(variantB64)}, ${JSON.stringify(savePath)}, ${JSON.stringify(positionPath)}, ${JSON.stringify(rotatedB64)})`
        );
        let textLayerViewer;
        try {
          textLayerViewer = await runViewerTextLayerSmoke(b64);
        } catch (error) {
          textLayerViewer = { ok: false, error: String((error && error.stack) || error) };
        }
        result.textLayerViewer = textLayerViewer;
        result.ok = Boolean(result.ok && textLayerViewer && textLayerViewer.ok);
        cleanupSave();
        smokeFinish(
          `SMOKE_RESULT ${JSON.stringify(result)}\n`,
          result && result.ok ? 0 : 1
        );
      } catch (error) {
        cleanupSave();
        smokeFinish(`SMOKE_ERROR ${(error && error.stack) || error}\n`, 1);
      }
    });
  }
}

function openBugReport() {
  const title = '[Bug] ';
  const body = [
    '**What happened?**',
    '',
    '',
    '**What did you expect?**',
    '',
    '',
    '**Steps to reproduce**',
    '1. ',
    '2. ',
    '',
    '---',
    `OmniPDF: ${app.getVersion()}`,
    `Windows: ${process.getSystemVersion() || 'unknown'} (${process.arch})`,
    `Electron: ${process.versions.electron}`,
    '',
    'Please do not attach confidential PDFs; GitHub issues are public.',
  ].join('\n');
  const url = `https://github.com/jfong878/OmniPDF/issues/new?${new URLSearchParams({ title, body }).toString()}`;
  shell.openExternal(url).catch((error) => {
    dialog.showErrorBox('Report a Bug', `Could not open GitHub: ${(error && error.message) || error}`);
  });
}

function buildMenu() {
  const send = (action) => () => sendMenu({ action });

  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'New Tab…', accelerator: 'CmdOrCtrl+T', click: send('newTab') },
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: send('open') },
        { label: 'Open Recent', submenu: recentSubmenu() },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: send('closeTab') },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: send('save') },
        { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: send('saveAs') },
        { label: 'Print…', accelerator: 'CmdOrCtrl+P', click: send('print') },
        { label: 'Extract Page…', click: send('extract') },
        { label: 'Properties…', accelerator: 'CmdOrCtrl+D', click: send('properties') },
        { type: 'separator' },
        { label: 'Next Tab', accelerator: 'Ctrl+Tab', registerAccelerator: false, click: send('nextTab') },
        { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', registerAccelerator: false, click: send('prevTab') },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Find', accelerator: 'CmdOrCtrl+F', click: send('focusSearch') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: send('zoomIn') },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: send('zoomOut') },
        { label: 'Fit Width', accelerator: 'CmdOrCtrl+0', click: send('fit') },
        { label: 'Fit Page', accelerator: 'CmdOrCtrl+2', click: send('fitPage') },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+1', click: send('actualSize') },
        { label: 'Go to Page…', accelerator: 'CmdOrCtrl+G', click: send('gotoPage') },
        { type: 'separator' },
        { label: 'Rotate Page', accelerator: 'CmdOrCtrl+R', click: send('rotate') },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Tools',
      submenu: [
        { label: 'Run OCR…', accelerator: 'CmdOrCtrl+Shift+O', click: send('ocr') },
        { label: 'Sign Document…', accelerator: 'CmdOrCtrl+Shift+D', click: send('sign') },
        { type: 'separator' },
        { label: 'Signing Identity…', click: send('cert') },
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Report a Bug…', click: openBugReport },
        { type: 'separator' },
        { label: 'Check for Updates…', click: () => updater.check({ interactive: true }) },
        {
          label: 'Open Update Log',
          click: () => {
            const logPath = path.join(userDir(), 'updates.log');
            try { fs.appendFileSync(logPath, ''); } catch { /* ignore */ }
            shell.openPath(logPath);
          },
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// "Open with OmniPDF" on a .pdf launches a second process with the file on
// its command line. Hand the path to the running instance instead of opening
// a duplicate window; smoke runs bypass the lock so they always execute.
const gotLock = SMOKE || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('child-process-gone', (_event, details) => {
    if (!details || details.type !== 'GPU') return;
    recordGpuExit(details);
    // The replacement GPU process starts with no canvas contents. Tell the
    // window so it redraws pages and thumbnails that look empty or black.
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send('gpu:lost');
      } catch {
        /* window is shutting down */
      }
    }
  });

  app.on('second-instance', (_event, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    queueOpenPaths(extractPdfPaths(argv));
  });

  // Pick up files the user removed from the taskbar Jump List while the app
  // is open, so the in-app history drops them as well.
  app.on('browser-window-focus', () => {
    if (process.platform !== 'win32') return;
    const now = Date.now();
    if (now - lastJumpListCheck < 1000) return;
    lastJumpListCheck = now;
    syncJumpList();
  });
}

if (gotLock) {
  app.whenReady().then(async () => {
    protocol.handle('app', serve);
    try {
      // Chromium keeps compiled module code across launches; the renderer is
      // local source and must always reflect the current files on disk.
      await session.defaultSession.clearCache();
      await session.defaultSession.clearCodeCaches({});
    } catch {
      /* best effort */
    }
    ocr.setCacheDir(path.join(userDir(), 'tessdata'));
    queueOpenPaths(extractPdfPaths(process.argv));
    updater.onStatus((status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update:status', status);
      }
    });
    updater.setup();
    buildMenu();
    syncJumpList();
    createWindow();
    if (process.argv.includes('--update-e2e')) updater.runE2E();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  ocr.dispose();
});

/* --------------------------------------------------------------------- IPC */

ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  dataDir: userDir(),
}));

ipcMain.handle('update:state', () => updater.snapshot());
ipcMain.handle('update:check', () => updater.check({ interactive: true }));
ipcMain.handle('update:download', () => updater.download());
ipcMain.handle('update:install', () => updater.install());

ipcMain.handle('window:toggleFullscreen', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return false;
  const next = !win.isFullScreen();
  win.setFullScreen(next);
  return next;
});

if (SMOKE) {
  // Smoke-only: inject a real key through Chromium's input pipeline so tests
  // can prove native behaviors such as Escape closing a modal dialog.
  ipcMain.handle('smoke:key', (event, key) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    const keyCode = typeof key === 'string' && key ? key : 'Escape';
    // A closed modal dialog can leave the page without focus; the injected
    // key still needs a focused webContents to reach the document handlers.
    if (!win.webContents.isFocused()) win.webContents.focus();
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
    return true;
  });
  // Smoke-only: resize the real window so the suite can prove thumbnails
  // still fit after a window resize.
  ipcMain.handle('smoke:resize', (event, width, height) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    const w = Math.max(960, Math.round(Number(width) || 1200));
    const h = Math.max(620, Math.round(Number(height) || 900));
    win.setSize(w, h);
    return true;
  });
}

ipcMain.handle('print:document', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return { success: false, failureReason: 'No window to print' };
  return new Promise((resolve) => {
    win.webContents.print(
      { silent: false, printBackground: true, color: true },
      (success, failureReason) => resolve({ success, failureReason: failureReason || '' })
    );
  });
});

ipcMain.handle('recent:list', () => {
  // Looking at the history is also when taskbar removals become visible.
  syncJumpList();
  return recent.list(userDir());
});
ipcMain.handle('recent:clear', () => {
  recent.clear(userDir());
  syncJumpList();
  buildMenu();
  return [];
});
ipcMain.handle('recent:remove', (_event, filePath) => {
  recent.remove(userDir(), filePath);
  syncJumpList();
  buildMenu();
  return recent.list(userDir());
});
ipcMain.handle('recent:position', (_event, payload) => {
  if (!payload || typeof payload.path !== 'string') return null;
  try {
    return recent.setPosition(userDir(), payload.path, payload);
  } catch {
    return null;
  }
});

ipcMain.handle('cert:info', () => {
  const signer = ensureSigner(userDir());
  return { ...signer.info, path: path.join(userDir(), 'signer.p12') };
});

ipcMain.handle('signatures:list', () => signatures.list(userDir()));
ipcMain.handle('signatures:save', (_event, payload) => signatures.save(userDir(), payload));
ipcMain.handle('signatures:delete', (_event, id) => signatures.remove(userDir(), id));

ipcMain.handle('file:open', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Open PDF',
    properties: ['openFile'],
    filters: [{ name: 'PDF documents', extensions: ['pdf'] }],
  });
  if (result.canceled || !result.filePaths.length) return null;
  const doc = await readDocument(result.filePaths[0]);
  rememberFile(doc.path);
  return doc;
});

ipcMain.handle('file:openPath', async (_event, filePath) => {
  if (!filePath || path.extname(filePath).toLowerCase() !== '.pdf') return null;
  try {
    const doc = await readDocument(filePath);
    rememberFile(doc.path);
    return doc;
  } catch (err) {
    forgetFile(filePath);
    throw err;
  }
});

ipcMain.handle('file:save', async (_event, payload) => {
  if (!payload || !payload.path) return null;
  await fsp.writeFile(payload.path, Buffer.from(payload.bytes));
  rememberFile(payload.path);
  return { path: payload.path, name: path.basename(payload.path) };
});

ipcMain.handle('file:saveAs', async (_event, payload) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save PDF As',
    defaultPath: payload.suggestedName || 'document.pdf',
    filters: [{ name: 'PDF documents', extensions: ['pdf'] }],
  });
  if (result.canceled || !result.filePath) return null;
  await fsp.writeFile(result.filePath, Buffer.from(payload.bytes));
  rememberFile(result.filePath);
  return { path: result.filePath, name: path.basename(result.filePath) };
});

ipcMain.handle('core:edit', async (_event, payload) => {
  const result = await saveWithEdits(payload.bytes, payload);
  return { bytes: result.bytes, errors: result.errors };
});

// The thumbnail strip draws each page's whole MediaBox, not the CropBox that
// PDF.js exposes as the view. pdf-lib reads the boxes; a parse failure returns
// null and the viewer falls back to the PDF.js view for every page.
ipcMain.handle('core:pageBoxes', async (_event, payload) => {
  try {
    const bytes = payload && payload.bytes ? Buffer.from(payload.bytes) : null;
    return await readPageBoxes(bytes);
  } catch {
    return null;
  }
});

ipcMain.handle('core:sign', async (_event, payload) => {
  const edited = await saveWithEdits(payload.bytes, payload);
  const signer = ensureSigner(userDir());
  let signatureImage;
  if (payload.signatureImage) {
    if (typeof payload.signatureImage !== 'string') throw new Error('Invalid signature image');
    signatureImage = Buffer.from(payload.signatureImage, 'base64');
  }
  const signed = await signPdf(edited.bytes, {
    pageIndex: payload.pageIndex,
    rect: payload.rect,
    name: payload.name,
    reason: payload.reason,
    location: payload.location,
    contactInfo: payload.contactInfo,
    signatureImage,
    signer,
  });
  return { bytes: signed, errors: edited.errors };
});

ipcMain.handle('core:ocr', async (_event, payload) => {
  const edited = await saveWithEdits(payload.bytes, payload);
  const built = await ocr.buildSearchable(edited.bytes, payload.pages);
  return { bytes: built.bytes, results: built.results, errors: edited.errors };
});

ipcMain.handle('core:extract', async (_event, payload) => {
  const bytes = await extractPages(payload.bytes, payload.indices || []);
  return { bytes };
});

ipcMain.handle('shell:reveal', (_event, filePath) => {
  if (filePath && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
});
