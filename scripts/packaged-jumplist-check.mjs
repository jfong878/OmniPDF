#!/usr/bin/env node
/*
 * Verify a packaged Windows build without changing the normal build path.
 *
 * The check is deliberately opt-in because it installs an NSIS setup, launches
 * a GUI app, and writes the app's Windows Jump List. It uses an isolated
 * Electron profile and a disposable PDF.
 *
 * What it proves:
 *   1. The supplied setup installs and its executable reports the expected
 *      app data directory.
 *   2. A 60-page document can save a reading position on page 46, then reopen
 *      at that page and offset after a full process restart.
 *   3. The Windows custom destination list associated with OmniPDF contains
 *      the recent document, and after clearing history it contains the
 *      "No recent documents" placeholder instead of a file.
 *   4. A restart after clearing keeps that placeholder and does not restore
 *      Windows' automatic recent PDF destinations.
 *
 * Usage:
 *   npm run verify:packaged -- --installer dist/OmniPDF-Setup-1.2.3.exe
 *
 * Options:
 *   --installer <path>  NSIS setup to install. Required if the package version's
 *                       default dist path does not exist.
 *   --port <number>     Remote-debugging port. Defaults to a free port.
 *   --keep              Keep the run directory and logs after success.
 *
 * This script is Windows-only. It installs the supplied build at the normal
 * per-user location, leaves it installed, isolates the test profile, and backs
 * up and restores the user's existing OmniPDF custom Jump List.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const E2E_ROOT = path.join(ROOT, '.e2e', 'packaged-jumplist');
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const TARGET_PAGE = 45; // zero-based: page 46
const TARGET_OFFSET = 0.4;
const APP_ID = 'tools.omnipdf.editor';
const RECENT_DIR = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'Microsoft',
  'Windows',
  'Recent'
);
const CUSTOM_DIR = path.join(RECENT_DIR, 'CustomDestinations');
const AUTOMATIC_DIR = path.join(RECENT_DIR, 'AutomaticDestinations');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv) {
  const options = { keep: false, port: null, installer: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--keep') {
      options.keep = true;
    } else if (arg === '--installer' || arg === '--port') {
      const value = argv[i + 1];
      if (!value) throw new Error(`${arg} needs a value`);
      if (arg === '--installer') options.installer = value;
      else options.port = Number(value);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (!options.installer) {
      options.installer = arg;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function usage() {
  return [
    'Usage: npm run verify:packaged -- --installer <OmniPDF-Setup.exe>',
    '',
    'Installs the setup at the normal per-user location, launches an isolated',
    'profile, restores a saved page-46 position, and checks the app-specific',
    'Windows Jump List before and after clearing history.',
  ].join('\n');
}

function resolveInstaller(input) {
  if (input) return path.resolve(ROOT, input);
  const version = PACKAGE.version;
  const candidates = [
    path.join(ROOT, 'dist', `OmniPDF-Setup-${version}.exe`),
    path.join(ROOT, 'dist', version, `OmniPDF-Setup-${version}.exe`),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(
      `Could not find a built setup for version ${version}. ` +
        `Pass --installer <path> explicitly.\n${usage()}`
    );
  }
  return found;
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function makeRunDirectory() {
  fs.mkdirSync(E2E_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(E2E_ROOT, 'run-'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.setTimeout(2500, () => request.destroy(new Error('CDP discovery timed out')));
  });
}

async function waitForTarget(port, child, timeout = 60000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `app exited before remote debugging became ready (code ${child.exitCode}, signal ${child.signalCode})`
      );
    }
    try {
      const targets = await getJson(`http://127.0.0.1:${port}/json/list`);
      const page = targets.find(
        (target) => target.type === 'page' && target.url.startsWith('app://bundle/')
      );
      if (page && page.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(
    `CDP target did not appear on port ${port}: ${(lastError && lastError.message) || 'unknown error'}`
  );
}

function connect(webSocketUrl) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') {
      reject(new Error('This script requires Node.js 22+ with the built-in WebSocket client'));
      return;
    }
    const socket = new WebSocket(webSocketUrl);
    let nextId = 0;
    let closed = false;
    const pending = new Map();

    const failAll = (reason) => {
      for (const { reject: rejectPending, timer } of pending.values()) {
        clearTimeout(timer);
        rejectPending(new Error(reason));
      }
      pending.clear();
    };

    socket.addEventListener('open', () => {
      resolve({
        send(method, params = {}, timeout = 30000) {
          if (closed) return Promise.reject(new Error('CDP socket is closed'));
          const id = (nextId += 1);
          socket.send(JSON.stringify({ id, method, params }));
          return new Promise((resolvePending, rejectPending) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rejectPending(new Error(`CDP ${method} timed out after ${timeout} ms`));
            }, timeout);
            pending.set(id, { resolve: resolvePending, reject: rejectPending, timer });
          });
        },
        close() {
          closed = true;
          failAll('CDP socket closed');
          try {
            socket.close();
          } catch {
            /* ignore */
          }
        },
      });
    });

    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message.id || !pending.has(message.id)) return;
      const { resolve: resolvePending, reject: rejectPending, timer } = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(timer);
      if (message.error) rejectPending(new Error(message.error.message || JSON.stringify(message.error)));
      else resolvePending(message.result);
    });

    socket.addEventListener('error', () => {
      closed = true;
      failAll('CDP WebSocket failed');
      reject(new Error('CDP WebSocket failed'));
    });
    socket.addEventListener('close', () => {
      closed = true;
      failAll('CDP socket closed');
    });
  });
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    const details = result.exceptionDetails;
    throw new Error(
      `renderer exception: ${
        (details.exception && (details.exception.description || details.exception.value)) ||
        details.text ||
        'unknown error'
      }`
    );
  }
  return result.result ? result.result.value : undefined;
}

async function waitFor(cdp, expression, label, timeout = 45000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await evaluate(cdp, expression);
      if (last) return last;
    } catch (error) {
      last = `error: ${error.message}`;
    }
    await delay(200);
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

function assert(condition, message, details) {
  if (!condition) {
    throw new Error(`${message}${details === undefined ? '' : `: ${JSON.stringify(details)}`}`);
  }
}

function utf16Includes(buffer, text) {
  return buffer.includes(Buffer.from(text, 'utf16le'));
}

function appCustomCaches() {
  let names;
  try {
    names = fs.readdirSync(CUSTOM_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of names) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.customdestinations-ms')) continue;
    const filePath = path.join(CUSTOM_DIR, entry.name);
    let bytes;
    let stat;
    try {
      bytes = fs.readFileSync(filePath);
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (!utf16Includes(bytes, 'Recent Documents') || !utf16Includes(bytes, 'OmniPDF')) continue;
    found.push({ path: filePath, bytes, mtimeMs: stat.mtimeMs });
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function snapshotCustomCaches(runDir) {
  const caches = appCustomCaches();
  const backupDir = path.join(runDir, 'custom-jumplist-backup');
  if (caches.length) fs.mkdirSync(backupDir, { recursive: true });
  const snapshots = [];
  for (const cache of caches) {
    const backup = path.join(backupDir, path.basename(cache.path));
    fs.writeFileSync(backup, cache.bytes);
    snapshots.push({ path: cache.path, backup });
  }
  return snapshots;
}

async function restoreCustomCaches(state) {
  if (!state || !state.runDir) return;
  const restored = [];
  for (const item of state.customCacheSnapshots) {
    let lastError;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        fs.copyFileSync(item.backup, item.path);
        restored.push(item.path);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        await delay(250);
      }
    }
    if (lastError) {
      throw new Error(
        `could not restore the original Jump List cache ${item.path}: ${lastError.message}`
      );
    }
  }

  if (!state.customCacheSnapshots.length) {
    for (const filePath of state.generatedCustomCaches) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch (error) {
        throw new Error(`could not remove the test Jump List cache ${filePath}: ${error.message}`);
      }
    }
  }
  return restored;
}

async function waitForCustomCache(state, predicate, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let candidates = [];
  while (Date.now() < deadline) {
    candidates = appCustomCaches();
    const match = candidates.find(predicate);
    if (match) {
      state.generatedCustomCaches.add(match.path);
      return {
        path: match.path,
        hasPdf: cacheContainsPdf(match, state),
        hasPlaceholder: utf16Includes(match.bytes, 'No recent documents'),
      };
    }
    await delay(250);
  }
  throw new Error(
    `${label}; app-specific custom caches: ${
      candidates.length ? candidates.map((cache) => path.basename(cache.path)).join(', ') : 'none'
    }`
  );
}

function cacheContainsPdf(cache, state) {
  return (
    cache.bytes.includes(Buffer.from(state.pdfName, 'utf16le')) ||
    cache.bytes.includes(Buffer.from(state.pdfName, 'utf8')) ||
    cache.bytes.includes(Buffer.from(state.pdfPath, 'utf16le')) ||
    cache.bytes.includes(Buffer.from(state.pdfPath, 'utf8'))
  );
}

function automaticDestinationCaches() {
  let names;
  try {
    names = fs.readdirSync(AUTOMATIC_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of names) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.automaticdestinations-ms')) {
      continue;
    }
    const filePath = path.join(AUTOMATIC_DIR, entry.name);
    try {
      const bytes = fs.readFileSync(filePath);
      const stat = fs.statSync(filePath);
      found.push({ path: filePath, bytes, mtimeMs: stat.mtimeMs });
    } catch {
      // A cache can disappear while Windows rewrites it; scan again.
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function customCachesContainingPdf(state) {
  return appCustomCaches().filter((cache) => cacheContainsPdf(cache, state));
}

async function checkNoAutomaticRecentPdf(state) {
  const deadline = Date.now() + 3000;
  let caches = [];
  let matches = [];
  while (true) {
    caches = automaticDestinationCaches();
    matches = caches.filter((cache) => cacheContainsPdf(cache, state));
    if (matches.length || Date.now() >= deadline) break;
    await delay(250);
  }
  state.log('AUTOMATIC_JUMPLIST_CHECK', {
    stores: caches.length,
    matches: matches.map((cache) => path.basename(cache.path)),
  });
  assert(
    matches.length === 0,
    'Windows automatic recent destinations contain the cleared PDF',
    matches.map((cache) => path.basename(cache.path))
  );
  return { stores: caches.length, matches: [] };
}


async function createFixture(pdfPath) {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  const bold = await document.embedFont(StandardFonts.HelveticaBold);
  for (let pageNumber = 1; pageNumber <= 60; pageNumber += 1) {
    const page = document.addPage([612, 792]);
    page.drawText(`Page ${pageNumber}`, {
      x: 72,
      y: 700,
      size: 32,
      font: bold,
      color: rgb(0.1, 0.1, 0.12),
    });
    page.drawText('OmniPDF packaged Jump List check', {
      x: 72,
      y: 664,
      size: 13,
      font,
      color: rgb(0.35, 0.35, 0.4),
    });
    page.drawRectangle({
      x: 72,
      y: 470,
      width: 468,
      height: 160,
      borderColor: rgb(0.55, 0.6, 0.7),
      borderWidth: 2,
      color: pageNumber % 2 ? rgb(0.93, 0.95, 0.99) : rgb(0.98, 0.95, 0.9),
    });
    page.drawText(`This is page ${pageNumber} of 60.`, {
      x: 92,
      y: 540,
      size: 18,
      font,
      color: rgb(0.15, 0.17, 0.22),
    });
  }
  fs.writeFileSync(pdfPath, await document.save());
}

function installSetup(state) {
  state.log('INSTALL_START', { installer: state.installer, installDir: state.installDir });
  // Install at the normal per-user location, as the manual packaged check did.
  // Do not pass /D to a temporary directory: the NSIS uninstaller can remove
  // the previously installed app's shortcuts and destination list as well.
  const result = spawnSync(state.installer, ['/S'], {
    cwd: ROOT,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10 * 60 * 1000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `installer exited with code ${result.status}\nstdout:\n${result.stdout || ''}\nstderr:\n${
        result.stderr || ''
      }`
    );
  }
  state.exe = path.join(state.installDir, 'OmniPDF.exe');
  if (!fs.existsSync(state.exe)) {
    throw new Error(`installer did not create ${state.exe}`);
  }
  const executable = fs.statSync(state.exe);
  state.log('INSTALL_OK', { exe: state.exe, bytes: executable.size });
}

function launchApp(state, pdfPath = state.pdfPath) {
  state.log('APP_LAUNCH', {
    port: state.port,
    exe: state.exe,
    pdf: pdfPath || null,
    userData: state.profile,
  });
  const args = [];
  if (pdfPath) args.push(pdfPath);
  // This is a foreground test, but the terminal can occlude the app window.
  // Keep Chromium from throttling the renderer's timers and thumbnails while
  // the window is not focused.
  args.push(
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    `--user-data-dir=${state.profile}`,
    `--remote-debugging-port=${state.port}`
  );
  const child = spawn(
    state.exe,
    args,
    {
      // Keep the app out of the temporary run directory: Windows can refuse to
      // remove a directory that is still the working directory of a Chromium
      // child process after the main process exits.
      cwd: ROOT,
      windowsHide: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  state.child = child;
  const capture = (stream, name) => {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) state.log(name, line.trim());
      }
    });
  };
  capture(child.stdout, 'APP_OUT');
  capture(child.stderr, 'APP_ERR');
  child.on('exit', (code, signal) => state.log('APP_EXIT', { code, signal }));
  return child;
}

async function stopApp(state) {
  if (state.cdp) {
    state.cdp.close();
    state.cdp = null;
  }
  const child = state.child;
  if (!child) return;
  state.child = null;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (exited()) return;
  state.log('APP_STOP', { pid: child.pid });
  try {
    child.kill();
  } catch {
    /* fall through to taskkill */
  }
  const deadline = Date.now() + 8000;
  while (!exited() && Date.now() < deadline) await delay(100);
  if (!exited()) {
    state.log('APP_STOP_FORCE', { pid: child.pid });
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const forcedDeadline = Date.now() + 5000;
    while (!exited() && Date.now() < forcedDeadline) await delay(100);
  }
  if (!exited()) throw new Error('app process would not exit');
}

async function openApp(state, pdfPath = state.pdfPath) {
  // A stopped Electron app can leave its DevTools endpoint visible for a
  // moment. Reusing the port can attach to the previous run's page, which may
  // still be mid-render. Use a fresh port and let the old process tree settle.
  if (state.launches > 0) {
    await delay(1500);
    state.port = await getFreePort();
  }
  state.launches += 1;
  launchApp(state, pdfPath);
  const webSocketUrl = await waitForTarget(state.port, state.child);
  state.log('CDP_READY', { port: state.port });
  state.cdp = await connect(webSocketUrl);
  await waitFor(
    state.cdp,
    'document.readyState === "complete" && Boolean(window.omnipdf)',
    'the renderer and preload bridge'
  );
  const info = await evaluate(state.cdp, 'window.omnipdf.appInfo()');
  state.log('APP_INFO', info);
  assert(info && info.version, 'the installed app did not report its version', info);
  assert(
    path.resolve(info.dataDir).toLowerCase() === path.resolve(state.profile).toLowerCase(),
    'the test profile was not isolated',
    { expected: state.profile, actual: info.dataDir }
  );
  return info;
}

async function readPageMetrics(cdp) {
  return await evaluate(
    cdp,
    `(() => {
      const input = document.getElementById('page-input');
      const viewer = document.getElementById('viewer');
      const sidebar = document.getElementById('sidebar');
      const page = document.querySelector('#pages > .page:nth-child(${TARGET_PAGE + 1})');
      const thumbs = [...document.querySelectorAll('#thumbs > .thumb')];
      const active = thumbs.find((thumb) => thumb.classList.contains('is-current')) || null;
      const badge = active ? active.querySelector('.thumb-label') : null;
      const pageRect = page ? page.getBoundingClientRect() : null;
      const viewerRect = viewer ? viewer.getBoundingClientRect() : null;
      const thumbRect = active ? active.getBoundingClientRect() : null;
      const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : null;
      return {
        pageInput: input ? input.value : null,
        pageCount: document.querySelectorAll('#pages > .page').length,
        thumbCount: thumbs.length,
        activeThumb: Boolean(active && active.classList.contains('is-current')),
        activeThumbDone: Boolean(active && active.dataset.done === '1'),
        thumbLabel: badge ? badge.textContent.trim() : null,
        restoredOffset: pageRect && viewerRect && pageRect.height
          ? Number(((viewerRect.top - pageRect.top) / pageRect.height).toFixed(3))
          : null,
        thumbVisible: Boolean(
          thumbRect && sidebarRect &&
          thumbRect.top >= sidebarRect.top - 1.5 &&
          thumbRect.bottom <= sidebarRect.bottom + 1.5
        ),
        thumbCentered: Boolean(
          thumbRect && sidebarRect &&
          Math.abs((thumbRect.top + thumbRect.height / 2) - (sidebarRect.top + sidebarRect.height / 2)) <= 1.5
        ),
        sidebarScrollTop: sidebar ? Math.round(sidebar.scrollTop) : null,
      };
    })()`
  );
}

async function checkJumpListPopulated(state) {
  const cache = await waitForCustomCache(
    state,
    (candidate) =>
      utf16Includes(candidate.bytes, 'Recent Documents') &&
      candidate.bytes.includes(Buffer.from(state.pdfName, 'utf16le')),
    'Jump List did not contain the recent PDF'
  );
  state.log('JUMPLIST_POPULATED', { cache: cache.path, hasPdf: cache.hasPdf });
  assert(cache.hasPdf, 'Jump List cache does not contain the recent PDF', cache);
  state.jumpListCache = cache.path;
  return cache;
}

async function checkJumpListEmpty(state) {
  const cache = await waitForCustomCache(
    state,
    (candidate) =>
      candidate.path === state.jumpListCache &&
      utf16Includes(candidate.bytes, 'No recent documents') &&
      !cacheContainsPdf(candidate, state),
    'Jump List did not switch to the empty placeholder'
  );
  state.log('JUMPLIST_EMPTY', { cache: cache.path, hasPlaceholder: cache.hasPlaceholder });
  assert(cache.hasPlaceholder, 'Jump List cache is missing the empty placeholder', cache);
  assert(!cache.hasPdf, 'Jump List cache still contains the cleared PDF', cache);
  return cache;
}

async function waitForStoredPosition(state, page, offset, timeout = 15000) {
  const store = path.join(state.profile, 'recent.json');
  const fixture = path.resolve(state.pdfPath).toLowerCase();
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const entries = JSON.parse(fs.readFileSync(store, 'utf8'));
      const entry = Array.isArray(entries)
        ? entries.find(
            (candidate) =>
              candidate &&
              typeof candidate.path === 'string' &&
              path.resolve(candidate.path).toLowerCase() === fixture
          )
        : null;
      last = entry || null;
      if (
        entry &&
        entry.page === page &&
        Math.abs((Number(entry.offset) || 0) - offset) <= 0.06
      ) {
        return entry;
      }
    } catch (error) {
      last = error.message;
    }
    await delay(200);
  }
  throw new Error(`reading position was not saved; last=${JSON.stringify(last)}`);
}

async function runCheck(state) {
  if (process.platform !== 'win32') throw new Error('This check is Windows-only');
  if (!fs.existsSync(state.installer)) throw new Error(`installer not found: ${state.installer}`);
  if (!process.env.APPDATA) throw new Error('APPDATA is required to locate the Jump List');
  state.customCacheSnapshots = snapshotCustomCaches(state.runDir);
  state.log('CUSTOM_JUMPLIST_BACKUP', {
    files: state.customCacheSnapshots.map((item) => path.basename(item.path)),
  });

  installSetup(state);
  await createFixture(state.pdfPath);
  state.log('PDF_READY', { path: state.pdfPath, bytes: fs.statSync(state.pdfPath).size });

  // Phase 1: open the fixture, land on page 46 at 40%, and let the reading
  // position debounce reach the main process. openPath() also calls
  // rememberFile(), exercising the same recent-history path as opening a file.
  const phase1 = { appInfo: await openApp(state) };
  state.result.appVersion = phase1.appInfo.version;
  try {
    await waitFor(
      state.cdp,
      `document.querySelectorAll('#pages > .page').length === 60`,
      'the 60-page fixture',
      60000
    );
    await waitFor(
      state.cdp,
      `(() => {
        const page = document.querySelector('#pages > .page:nth-child(${TARGET_PAGE + 1})');
        return Boolean(page && page.offsetHeight > 400);
      })()`,
      'page 46 layout'
    );
    phase1.scrolled = await evaluate(
      state.cdp,
      `(() => {
        const viewer = document.getElementById('viewer');
        const page = document.querySelector('#pages > .page:nth-child(${TARGET_PAGE + 1})');
        viewer.scrollTop = page.offsetTop + page.offsetHeight * ${TARGET_OFFSET};
        viewer.dispatchEvent(new Event('scroll'));
        return { scrollTop: Math.round(viewer.scrollTop) };
      })()`
    );
    // The page tracker starts after buildPages() completes, so a single scroll
    // event can arrive too early. Repeat it once, then wait for the actual
    // debounced IPC write instead of relying on a fixed delay.
    await delay(600);
    await evaluate(
      state.cdp,
      `document.getElementById('viewer').dispatchEvent(new Event('scroll'))`
    );
    await waitForStoredPosition(state, TARGET_PAGE, TARGET_OFFSET);
    phase1.stored = await evaluate(
      state.cdp,
      `window.omnipdf.openPath(${JSON.stringify(state.pdfPath)}).then((doc) => doc && doc.position)`
    );
    phase1.ui = await readPageMetrics(state.cdp);
    state.log('PHASE1_SAVED', { stored: phase1.stored, ui: phase1.ui });
    assert(phase1.stored && phase1.stored.page === TARGET_PAGE, 'page 46 was not saved', phase1.stored);
    assert(
      Math.abs((phase1.stored.offset || 0) - TARGET_OFFSET) <= 0.06,
      'the saved page-46 offset is wrong',
      phase1.stored
    );
    await checkJumpListPopulated(state);
    state.result.phase1 = phase1;
  } finally {
    await stopApp(state);
  }

  // Phase 2: a fresh process must restore page 46 from recent.json, and the
  // taskbar data must still contain the same one-item history.
  const phase2 = { appInfo: await openApp(state) };
  try {
    await waitFor(
      state.cdp,
      `(() => {
        const input = document.getElementById('page-input');
        const page = document.querySelector('#pages > .page:nth-child(${TARGET_PAGE + 1})');
        const active = document.querySelector('#thumbs > .thumb.is-current');
        return input && input.value === '${TARGET_PAGE + 1}' && Boolean(page) && Boolean(active);
      })()`,
      'restored page 46',
      60000
    );
    await waitFor(
      state.cdp,
      `(() => {
        const active = document.querySelector('#thumbs > .thumb.is-current');
        return Boolean(active && active.dataset.done === '1');
      })()`,
      'the restored page-46 thumbnail',
      30000
    );
    await delay(1000);
    phase2.metrics = await readPageMetrics(state.cdp);
    state.log('PHASE2_RESTORED', phase2.metrics);
    assert(phase2.metrics.pageInput === String(TARGET_PAGE + 1), 'page input did not restore to 46', phase2.metrics);
    assert(phase2.metrics.pageCount === 60, 'the reopened document has the wrong page count', phase2.metrics);
    assert(phase2.metrics.activeThumb, 'the page-46 thumbnail is not active', phase2.metrics);
    assert(phase2.metrics.activeThumbDone, 'the page-46 thumbnail did not render', phase2.metrics);
    assert(phase2.metrics.thumbLabel === String(TARGET_PAGE + 1), 'the active thumbnail label is wrong', phase2.metrics);
    assert(
      phase2.metrics.restoredOffset != null &&
        Math.abs(phase2.metrics.restoredOffset - TARGET_OFFSET) <= 0.06,
      'the viewer did not restore the page-46 offset',
      phase2.metrics
    );
    await checkJumpListPopulated(state);

    // Clear through the same IPC the in-app Clear button uses. The recent
    // history and the app-specific custom destinations must both empty, with
    // no automatic Recent category to fall back to.
    const cleared = await evaluate(
      state.cdp,
      'window.omnipdf.clearRecent().then((list) => list.length === 0)'
    );
    assert(cleared, 'clearRecent() did not empty the in-app history');
    await waitFor(
      state.cdp,
      'window.omnipdf.listRecent().then((list) => list.length === 0)',
      'the cleared in-app history'
    );
    phase2.jumpList = await checkJumpListEmpty(state);
    state.result.phase2 = phase2;
  } finally {
    await stopApp(state);
  }

  // Phase 3: restart after clearing, without reopening the fixture. The app
  // must keep the empty placeholder instead of rebuilding a Recent category
  // from Windows' own recent-document data.
  const phase3 = { appInfo: await openApp(state, null) };
  try {
    await waitFor(
      state.cdp,
      'window.omnipdf.listRecent().then((list) => list.length === 0)',
      'the restarted app history to stay empty'
    );
    await delay(1000);
    phase3.recent = await evaluate(state.cdp, 'window.omnipdf.listRecent()');
    assert(
      Array.isArray(phase3.recent) && phase3.recent.length === 0,
      'the restarted app restored a recent PDF',
      phase3.recent
    );
    phase3.jumpList = await checkJumpListEmpty(state);
    phase3.automatic = await checkNoAutomaticRecentPdf(state);
    const customMatches = customCachesContainingPdf(state);
    assert(
      customMatches.length === 0,
      'an app-specific Jump List cache still contains the cleared PDF after restart',
      customMatches.map((cache) => path.basename(cache.path))
    );
    phase3.customCaches = { stores: appCustomCaches().length, matches: [] };
    state.log('PHASE3_EMPTY_PERSISTED', {
      recent: phase3.recent,
      jumpList: phase3.jumpList,
      automatic: phase3.automatic,
      customCaches: phase3.customCaches,
    });
    state.result.phase3 = phase3;
  } finally {
    await stopApp(state);
  }

  state.result.ok = true;
}

async function cleanup(state) {
  if (!state) return;
  try {
    await stopApp(state);
  } catch (error) {
    state.log('CLEANUP_STOP_ERROR', String((error && error.stack) || error));
  }

  try {
    const restored = await restoreCustomCaches(state);
    if (restored && restored.length) state.log('CUSTOM_JUMPLIST_RESTORED', restored);
  } catch (error) {
    state.log('CUSTOM_JUMPLIST_RESTORE_ERROR', String((error && error.stack) || error));
    process.exitCode = 1;
  }

  if (state.runDir) {
    if (state.keep || process.exitCode) {
      state.log('RUN_DIR_KEPT', state.runDir);
    } else {
      await delay(500);
      try {
        fs.rmSync(state.runDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 300,
        });
      } catch (error) {
        // A transient renderer/profile handle is not a failed verification.
        state.log('RUN_DIR_REMOVE_SKIPPED', {
          runDir: state.runDir,
          error: error.message,
        });
      }
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  const installer = resolveInstaller(options.installer);
  const runDir = makeRunDirectory();
  if (!process.env.LOCALAPPDATA) {
    throw new Error('LOCALAPPDATA is not set; this check is Windows-only.');
  }
  const state = {
    keep: options.keep,
    runDir,
    installer,
    installDir: path.join(process.env.LOCALAPPDATA, 'Programs', 'OmniPDF'),
    profile: path.join(runDir, 'profile'),
    pdfPath: path.join(runDir, 'page-46.pdf'),
    pdfName: 'page-46.pdf',
    port: options.port || (await getFreePort()),
    launches: 0,
    child: null,
    cdp: null,
    customCacheSnapshots: [],
    generatedCustomCaches: new Set(),
    result: {
      startedAt: new Date().toISOString(),
      installer,
      installDir: path.join(process.env.LOCALAPPDATA, 'Programs', 'OmniPDF'),
      packageVersion: PACKAGE.version,
      target: { page: TARGET_PAGE + 1, offset: TARGET_OFFSET },
      appId: APP_ID,
    },
    log(label, data) {
      const line = `${new Date().toISOString()} ${label}${
        data === undefined ? '' : ` ${JSON.stringify(data)}`
      }`;
      try {
        fs.appendFileSync(path.join(runDir, 'run.log'), `${line}\n`);
      } catch {
        /* logging must not break cleanup */
      }
      process.stdout.write(`${line}\n`);
    },
  };

  try {
    state.log('START', {
      installer,
      runDir,
      installDir: state.installDir,
      profile: state.profile,
      port: state.port,
    });
    await runCheck(state);
    writeJson(path.join(runDir, 'result.json'), state.result);
    state.log('PACKAGED_JUMPLIST_OK', { result: path.join(runDir, 'result.json') });
  } catch (error) {
    state.result.ok = false;
    state.result.error = String((error && error.stack) || error);
    try {
      writeJson(path.join(runDir, 'result.json'), state.result);
    } catch {
      /* best effort */
    }
    state.log('PACKAGED_JUMPLIST_ERROR', state.result.error);
    process.exitCode = 1;
  } finally {
    await cleanup(state);
  }
}

main().catch((error) => {
  process.stderr.write(`${(error && error.stack) || error}\n`);
  process.exitCode = 1;
});
