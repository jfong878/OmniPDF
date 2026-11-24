#!/usr/bin/env node
/*
 * Safe regression tests for the installer smoke check's WER handling.
 *
 * These do not touch the real WER stores and do not install OmniPDF. A
 * temporary directory stands in for WER, and a NODE_OPTIONS preload turns
 * node.exe into a stub installer: the smoke check spawns it with /S, it writes
 * the requested fake report into the temporary store (or nothing), and exits 0.
 *
 * Cases:
 *   1. a new OmniPDF report in a readable temporary store must fail the run;
 *   2. a clean run against a readable temporary store must pass;
 *   3. a missing/unreadable store must warn and say "WER check unavailable"
 *      instead of claiming there were no new reports.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SMOKE = path.join(HERE, 'installer-smoke.mjs');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function writeStubInstaller(directory) {
  const stubPath = path.join(directory, 'stub-installer.cjs');
  const report = [
    'EventType=BEX',
    'Sig[0].Name=Application Name',
    'Sig[0].Value=OmniPDF-Setup-1.2.4.exe',
    'Sig[3].Name=Fault Module Name',
    'Sig[3].Value=SpiderBanner.dll_unloaded',
    'Sig[6].Name=Exception Offset',
    'Sig[6].Value=00001b98',
    'Sig[7].Name=Exception Code',
    'Sig[7].Value=c0000005',
    '',
  ].join('\r\n');
  const source = `'use strict';
const fs = require('node:fs');
const path = require('node:path');

// NODE_OPTIONS preloads this into both the smoke process and the stub child.
// Only the child (no installer-smoke.mjs in argv) acts as the fake installer.
const isSmokeProcess = process.argv.some((arg) =>
  arg.endsWith('installer-smoke.mjs')
);

if (!isSmokeProcess) {
  if (process.env.OMNIPDF_SMOKE_TEST_MODE === 'crash') {
    const root = process.env.OMNIPDF_SMOKE_TEST_WER_ROOT;
    const reportDir = path.join(root, 'AppCrash_OmniPDF-Setup-1._test');
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(
      path.join(reportDir, 'Report.wer'),
      Buffer.from(String.fromCharCode(0xfeff) + ${JSON.stringify(report)}, 'utf16le')
    );
  }
  process.exit(0);
}
`;
  fs.writeFileSync(stubPath, source);
  return stubPath;
}

function runSmoke(stubPath, werRoot, mode) {
  const nodeOptions = [];
  if (process.env.NODE_OPTIONS) nodeOptions.push(process.env.NODE_OPTIONS);
  nodeOptions.push(`--require "${stubPath.replace(/\\/g, '/')}"`);
  return spawnSync(
    process.execPath,
    [
      SMOKE,
      '--installer',
      process.execPath,
      '--wer-root',
      werRoot,
      '--wer-wait',
      '2',
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: nodeOptions.join(' '),
        OMNIPDF_SMOKE_TEST_MODE: mode,
        OMNIPDF_SMOKE_TEST_WER_ROOT: werRoot,
      },
      timeout: 60_000,
    }
  );
}

function outputOf(result) {
  return `${result.stdout || ''}${result.stderr || ''}`;
}

function main() {
  if (process.platform !== 'win32') {
    console.log('SKIP: installer smoke check is Windows-only');
    return;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipdf-smoke-test-'));
  try {
    const stubPath = writeStubInstaller(tempRoot);

    const crashStore = path.join(tempRoot, 'wer-crash');
    fs.mkdirSync(crashStore);
    const crash = runSmoke(stubPath, crashStore, 'crash');
    const crashOutput = outputOf(crash);
    assert(
      crash.status === 1,
      `expected exit 1 from the new-WER case, got ${crash.status}\n${crashOutput}`
    );
    assert(
      crashOutput.includes('new WER report'),
      `missing new-report failure:\n${crashOutput}`
    );
    assert(
      crashOutput.includes('AppCrash_OmniPDF-Setup-1._test'),
      `missing report path:\n${crashOutput}`
    );
    assert(
      crashOutput.includes('Fault=SpiderBanner.dll_unloaded'),
      `missing report details:\n${crashOutput}`
    );
    console.log('PASS: new WER report fails the silent installer check');

    const cleanStore = path.join(tempRoot, 'wer-clean');
    fs.mkdirSync(cleanStore);
    const clean = runSmoke(stubPath, cleanStore, 'clean');
    const cleanOutput = outputOf(clean);
    assert(
      clean.status === 0,
      `expected exit 0 from the clean case, got ${clean.status}\n${cleanOutput}`
    );
    assert(
      cleanOutput.includes('no new WER reports'),
      `missing clean result:\n${cleanOutput}`
    );
    console.log('PASS: clean run passes with a readable WER store');

    const missingStore = path.join(tempRoot, 'wer-missing');
    const missing = runSmoke(stubPath, missingStore, 'clean');
    const missingOutput = outputOf(missing);
    assert(
      missing.status === 0,
      `expected limited pass from the missing-store case, got ${missing.status}\n${missingOutput}`
    );
    assert(
      missingOutput.includes('WARNING: no readable WER report store found'),
      `missing warning:\n${missingOutput}`
    );
    assert(
      missingOutput.includes('WER check unavailable'),
      `missing limited result:\n${missingOutput}`
    );
    assert(
      !missingOutput.includes('no new WER reports'),
      `claimed no reports without a readable store:\n${missingOutput}`
    );
    console.log('PASS: missing WER store warns instead of claiming no reports');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error((error && error.stack) || error);
  process.exitCode = 1;
}
