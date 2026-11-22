'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_RECENT = 10;

function storePath(userDir) {
  return path.join(userDir, 'recent.json');
}

function isPdf(filePath) {
  return typeof filePath === 'string' && path.extname(filePath).toLowerCase() === '.pdf';
}

/**
 * Accept both the current entry shape and the legacy bare path string, so
 * history written by older versions keeps working after an update.
 */
function normalizeEntry(entry) {
  const raw = typeof entry === 'string' ? { path: entry } : entry;
  if (!raw || !isPdf(raw.path)) return null;
  return {
    path: path.resolve(raw.path),
    page: Math.max(0, Math.floor(Number(raw.page) || 0)),
    offset: Math.min(1, Math.max(0, Number(raw.offset) || 0)),
  };
}

/** Newest first, de-duplicated, valid PDF paths only. */
function loadEntries(userDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(userDir), 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const entries = [];
    for (const raw of parsed) {
      const entry = normalizeEntry(raw);
      if (!entry) continue;
      const key = entry.path.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
      if (entries.length >= MAX_RECENT) break;
    }
    return entries;
  } catch {
    return [];
  }
}

/** Kept as a plain path list for callers that only need file names. */
function load(userDir) {
  return loadEntries(userDir).map((entry) => entry.path);
}

function save(userDir, entries) {
  fs.mkdirSync(userDir, { recursive: true });
  const target = storePath(userDir);
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(entries.slice(0, MAX_RECENT), null, 2));
  fs.renameSync(temp, target);
}

function add(userDir, filePath) {
  if (!isPdf(filePath)) return load(userDir);
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return load(userDir);

  const key = resolved.toLowerCase();
  const entries = loadEntries(userDir);
  const previous = entries.find((entry) => entry.path.toLowerCase() === key);
  const next = [
    // Reopening a file must keep the place the reader had reached.
    {
      path: resolved,
      page: previous ? previous.page : 0,
      offset: previous ? previous.offset : 0,
    },
    ...entries.filter((entry) => entry.path.toLowerCase() !== key),
  ];
  save(userDir, next);
  return next.map((entry) => entry.path).slice(0, MAX_RECENT);
}

function remove(userDir, filePath) {
  if (!filePath) return load(userDir);
  const key = path.resolve(filePath).toLowerCase();
  const next = loadEntries(userDir).filter((entry) => entry.path.toLowerCase() !== key);
  save(userDir, next);
  return next.map((entry) => entry.path);
}

function clear(userDir) {
  save(userDir, []);
  return [];
}

/** The saved place in a document that is still in the history, or null. */
function getPosition(userDir, filePath) {
  if (!isPdf(filePath)) return null;
  const key = path.resolve(filePath).toLowerCase();
  const entry = loadEntries(userDir).find((item) => item.path.toLowerCase() === key);
  if (!entry) return null;
  return { page: entry.page, offset: entry.offset };
}

function setPosition(userDir, filePath, position) {
  if (!isPdf(filePath) || !position) return null;
  const key = path.resolve(filePath).toLowerCase();
  const entries = loadEntries(userDir);
  const entry = entries.find((item) => item.path.toLowerCase() === key);
  // The history entry owns the reading position: if the file was removed from
  // recents, a late position update must not bring it (or its place) back.
  if (!entry) return null;
  entry.page = Math.max(0, Math.floor(Number(position.page) || 0));
  entry.offset = Math.min(1, Math.max(0, Number(position.offset) || 0));
  save(userDir, entries);
  return { page: entry.page, offset: entry.offset };
}

/** Existing PDFs only, newest first, with display metadata. */
function list(userDir) {
  const entries = loadEntries(userDir);
  const existing = [];
  let pruned = false;
  for (const entry of entries) {
    try {
      if (fs.existsSync(entry.path) && fs.statSync(entry.path).isFile()) existing.push(entry);
      else pruned = true;
    } catch {
      pruned = true;
    }
  }
  if (pruned) {
    try {
      save(userDir, existing);
    } catch {
      /* keep the menu usable even if the cache cannot be rewritten */
    }
  }
  return existing.map((entry) => ({
    path: entry.path,
    name: path.basename(entry.path),
    folder: path.dirname(entry.path),
    page: entry.page,
  }));
}

module.exports = {
  MAX_RECENT,
  load,
  add,
  remove,
  clear,
  list,
  getPosition,
  setPosition,
};
