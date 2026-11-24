#!/usr/bin/env node
/*
 * Remove electron-builder's one-click SpiderBanner call before packaging.
 *
 * electron-builder 26.18.0 calls SpiderBanner::Show in
 * templates/nsis/installSection.nsh without /NOUNLOAD. The plugin creates a
 * window, NSIS frees the plugin DLL, and a later window message executes the
 * unmapped code: an intermittent DEP access violation at
 * SpiderBanner.dll+0x1b98 during installer teardown (WER EventType BEX,
 * exception c0000005, fault module "SpiderBanner.dll_unloaded").
 *
 * This patch is idempotent and runs before every `npm run dist` / `npm run
 * package`, so a fresh `npm ci` cannot silently restore the crash. It only
 * removes the plugin-owned banner window; the one-click installer keeps its
 * normal progress UI and its shutdown-block reason.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = path.join(
  ROOT,
  'node_modules',
  'app-builder-lib',
  'templates',
  'nsis',
  'installSection.nsh'
);
const PATCHED_COMMENT = 'SpiderBanner is intentionally not used';

if (!fs.existsSync(TEMPLATE)) {
  console.error(`[patch-nsis-banner] template not found: ${TEMPLATE}`);
  process.exit(1);
}

const source = fs.readFileSync(TEMPLATE, 'utf8');
if (!source.includes('SpiderBanner::Show')) {
  if (source.includes(PATCHED_COMMENT)) {
    console.log('[patch-nsis-banner] already applied');
    process.exit(0);
  }
  console.error(
    '[patch-nsis-banner] SpiderBanner::Show not found; electron-builder template changed'
  );
  process.exit(1);
}

const eol = source.includes('\r\n') ? '\r\n' : '\n';
const lines = source.split(/\r?\n/);
const callIndex = lines.findIndex((line) => line.includes('SpiderBanner::Show'));

let start = -1;
for (let i = callIndex; i >= 0; i -= 1) {
  if (lines[i].trim() === '${IfNot} ${Silent}') {
    start = i;
    break;
  }
}

let end = -1;
for (let i = callIndex; i < lines.length; i += 1) {
  if (lines[i].trim() === '${endif}') {
    end = i;
    break;
  }
}

if (start === -1 || end === -1) {
  console.error(
    `[patch-nsis-banner] could not locate the banner block (start=${start}, end=${end})`
  );
  process.exit(1);
}

const indent = lines[start].match(/^\s*/)[0];
const replacement = [
  `${indent}\${IfNot} \${Silent}`,
  `${indent}  # ${PATCHED_COMMENT}: NSIS frees the plugin DLL while its banner`,
  `${indent}  # window still exists, so a later window message executes freed`,
  `${indent}  # code (DEP violation at SpiderBanner.dll+0x1b98). Keep the`,
  `${indent}  # shutdown-block reason without creating the plugin window.`,
  `${indent}  StrCpy $1 $hwndparent`,
  `${indent}  System::Call 'user32::ShutdownBlockReasonCreate(\${SYSTYPE_PTR}r1, w "$(installing)")'`,
  `${indent}\${endif}`,
];

lines.splice(start, end - start + 1, ...replacement);
fs.writeFileSync(TEMPLATE, lines.join(eol), 'utf8');
console.log(
  `[patch-nsis-banner] removed SpiderBanner from ${path.relative(ROOT, TEMPLATE)}`
);
