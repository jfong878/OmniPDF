#!/usr/bin/env node
/*
 * Opt-in packaged-installer check.
 *
 * Unlike verify:installer, this runs the built NSIS setup with no /S switch,
 * so the real one-click UI and its teardown path are exercised. The check
 * records the setup's exit code and compares Windows Error Reporting (WER)
 * reports before and after the run. It fails on a nonzero exit, a timeout, or
 * a fresh OmniPDF crash report.
 *
 * Usage:
 *   npm run verify:packaged-installer -- --installer dist/1.2.4/OmniPDF-Setup-1.2.4.exe
 *
 * Options:
 *   --installer <path>  NSIS setup to run. Defaults to the package version's
 *                       dist path.
 *   --timeout <sec>     Per-run installer timeout. Default 600.
 *   --wer-wait <sec>    Seconds to wait for WER to publish a report. Default 10.
 *   --wer-root <path>   WER report store to scan instead of the system stores
 *                       (repeatable; intended for tests).
 *
 * Windows-only. Close OmniPDF first: the interactive setup otherwise waits on
 * its "OmniPDF is running" prompt. The setup installs at the normal per-user
 * location and launches the app when it finishes; this check closes the app it
 * launched before returning.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function usage() {
  return [
    'Usage: npm run verify:packaged-installer -- --installer <OmniPDF-Setup.exe>',
    '',
    'Runs the setup interactively (no /S), records its exit code, and fails on',
    'a nonzero exit or a fresh OmniPDF WER report.',
    '',
    'Options:',
    '  --installer <path>  NSIS setup to run (default: package version in dist).',
    '  --timeout <sec>     Per-run installer timeout (default: 600).',
    '  --wer-wait <sec>    Seconds to wait for WER (default: 10).',
    '  --wer-root <path>   WER report store to scan instead of the system stores',
    '                      (repeatable; intended for tests).',
  ].join('\n');
}

function parseArgs(argv) {
  const options = {
    installer: '',
    timeoutMs: 10 * 60 * 1000,
    werWaitMs: 10_000,
    werRoots: [],
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (
      arg === '--installer' ||
      arg === '--timeout' ||
      arg === '--wer-wait' ||
      arg === '--wer-root'
    ) {
      const value = argv[i + 1];
      if (!value) throw new Error(`${arg} needs a value`);
      i += 1;
      if (arg === '--installer') {
        options.installer = value;
      } else if (arg === '--wer-wait') {
        options.werWaitMs = Math.round(Number(value) * 1000);
      } else if (arg === '--wer-root') {
        options.werRoots.push(path.resolve(ROOT, value));
      } else {
        options.timeoutMs = Math.round(Number(value) * 1000);
      }
    } else if (!options.installer) {
      options.installer = arg;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!Number.isFinite(options.werWaitMs) || options.werWaitMs < 0) {
    throw new Error('--wer-wait must be zero or a positive number of seconds');
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error('--timeout must be a positive number of seconds');
  }
  return options;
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

function isOmniPdfRunning() {
  const result = spawnSync(
    'tasklist',
    ['/FI', 'IMAGENAME eq OmniPDF.exe', '/NH'],
    { windowsHide: true, encoding: 'utf8' }
  );
  return /OmniPDF\.exe/i.test(result.stdout || '');
}

function stopApp() {
  // The check requires OmniPDF to be closed before it starts, so any OmniPDF
  // process now belongs to the setup's runAfterFinish launch.
  spawnSync('taskkill', ['/IM', 'OmniPDF.exe', '/T', '/F'], {
    windowsHide: true,
    stdio: 'ignore',
  });
}

function defaultWerRoots() {
  const roots = [];
  const bases = [process.env.PROGRAMDATA || 'C:\\ProgramData', process.env.LOCALAPPDATA];
  for (const base of bases) {
    if (!base) continue;
    for (const queue of ['ReportArchive', 'ReportQueue']) {
      roots.push(path.join(base, 'Microsoft', 'Windows', 'WER', queue));
    }
  }
  return roots;
}

function resolveWerRoots(overrides) {
  const candidates = overrides.length > 0 ? overrides : defaultWerRoots();
  const readable = [];
  for (const root of candidates) {
    try {
      fs.readdirSync(root);
      readable.push(root);
    } catch {
      // Missing or unreadable; the caller reports the unusable candidates.
    }
  }
  return { candidates, readable };
}

function listWerReports(roots) {
  const reports = new Map();
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const reportPath = path.join(root, entry.name);
      reports.set(reportPath, { path: reportPath, name: entry.name });
    }
  }
  return reports;
}

function decodeReport(buffer) {
  let text = buffer.toString('utf16le');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.replace(/\0/g, '');
}

function readReportDetails(reportPath) {
  const reportFile = path.join(reportPath, 'Report.wer');
  let text;
  try {
    text = decodeReport(fs.readFileSync(reportFile));
  } catch {
    return {};
  }
  const fields = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_.\[\]]+)=(.*)$/);
    if (match) fields[match[1]] = match[2];
  }
  return {
    appName: fields['Sig[0].Value'] || '',
    eventType: fields.EventType || '',
    faultModule: fields['Sig[3].Value'] || '',
    exceptionCode: fields['Sig[7].Value'] || '',
    offset: fields['Sig[6].Value'] || '',
  };
}

function isOmniPdfReport(report, details, installerName) {
  const haystack = `${report.name} ${details.appName || ''}`.toLowerCase();
  return haystack.includes('omnipdf') || haystack.includes(installerName.toLowerCase());
}

function printReport(report) {
  console.error(`  new WER report: ${report.path}`);
  const details = [
    report.appName ? `App=${report.appName}` : '',
    report.eventType ? `EventType=${report.eventType}` : '',
    report.faultModule ? `Fault=${report.faultModule}` : '',
    report.exceptionCode ? `Exception=${report.exceptionCode}` : '',
    report.offset ? `Offset=${report.offset}` : '',
  ].filter(Boolean);
  if (details.length) console.error(`    ${details.join(' ')}`);
}

async function collectNewReports(before, installerName, waitMs, roots) {
  const deadline = Date.now() + waitMs;
  const found = new Map();
  while (true) {
    for (const report of listWerReports(roots).values()) {
      if (before.has(report.path) || found.has(report.name)) continue;
      const details = readReportDetails(report.path);
      if (isOmniPdfReport(report, details, installerName)) {
        found.set(report.name, { ...report, ...details });
      }
    }
    if (found.size > 0 || Date.now() >= deadline) break;
    await delay(400);
  }
  return [...found.values()];
}

function runInstaller(installer, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(installer, [], {
      cwd: ROOT,
      windowsHide: false,
      stdio: 'ignore',
    });
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      // Kill the installer's process tree, not just the launcher process.
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      finish({ exitCode: null, signal: 'timeout', timedOut: true });
    }, timeoutMs);
    child.on('error', (error) => finish({ exitCode: null, error, timedOut: false }));
    child.on('exit', (code, signal) =>
      finish({ exitCode: code, signal, timedOut: false })
    );
  });
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('This check is Windows-only');
  }
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  const installer = resolveInstaller(options.installer);
  if (!fs.existsSync(installer)) {
    throw new Error(`installer not found: ${installer}`);
  }
  if (isOmniPdfRunning()) {
    throw new Error(
      'OmniPDF is running. Close it before running the interactive installer check.'
    );
  }

  const installerName = path.basename(installer);
  const { candidates: werCandidates, readable: werStores } = resolveWerRoots(
    options.werRoots
  );
  if (werStores.length === 0) {
    throw new Error(
      `No readable WER report store found; cannot verify a fresh crash.\n${werCandidates
        .map((candidate) => `  checked: ${candidate}`)
        .join('\n')}`
    );
  }

  const before = new Set(listWerReports(werStores).keys());
  console.log('OmniPDF interactive installer check');
  console.log(`installer: ${installer}`);
  console.log('mode: interactive (no /S)');
  console.log(`WER store entries before: ${before.size}`);

  const started = Date.now();
  const outcome = await runInstaller(installer, options.timeoutMs);
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  console.log(`exit code: ${outcome.exitCode === null ? 'none' : outcome.exitCode}`);
  console.log(`elapsed: ${elapsed}s`);

  const newReports = await collectNewReports(
    before,
    installerName,
    options.werWaitMs,
    werStores
  );
  console.log(`new OmniPDF WER reports: ${newReports.length}`);
  if (newReports.length) {
    console.error(`FAIL: ${newReports.length} new OmniPDF WER report(s)`);
    for (const report of newReports) printReport(report);
  }

  stopApp();

  if (outcome.timedOut) {
    console.error(`FAIL: installer timed out after ${options.timeoutMs / 1000}s`);
    process.exitCode = 1;
    return;
  }
  if (outcome.error) {
    console.error(`FAIL: could not run installer: ${outcome.error.message}`);
    process.exitCode = 1;
    return;
  }
  if (outcome.exitCode !== 0) {
    console.error(
      `FAIL: installer exited with code ${outcome.exitCode}` +
        (outcome.signal ? ` (signal ${outcome.signal})` : '')
    );
    process.exitCode = 1;
    return;
  }
  if (newReports.length) {
    process.exitCode = 1;
    return;
  }

  console.log('PASS: interactive setup exited 0 with no new OmniPDF WER reports');
}

main().catch((error) => {
  process.stderr.write(`${(error && error.stack) || error}\n`);
  process.exitCode = 1;
});
