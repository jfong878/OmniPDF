#!/usr/bin/env node
/*
 * Smoke-test a built NSIS installer without changing the normal build path.
 *
 * The setup is launched with a literal /S through child_process (no shell), so
 * Git Bash's MSYS path conversion cannot rewrite the switch to S:/ and turn the
 * install into an interactive one. Each run must exit 0 and must not leave a
 * new Windows Error Reporting (WER) crash report for OmniPDF behind.
 *
 * Usage:
 *   npm run verify:installer -- --installer dist/1.2.4/OmniPDF-Setup-1.2.4.exe
 *
 * Options:
 *   --installer <path>  NSIS setup to run. Defaults to the package version's
 *                       dist path.
 *   --runs <number>     Number of silent installs. Defaults to 1.
 *   --wer-wait <sec>    Seconds to wait for WER to publish a report. Default 10.
 *   --timeout <sec>     Per-run installer timeout. Default 600.
 *   --wer-root <path>   WER report store to scan instead of the system stores
 *                       (repeatable; intended for tests).
 *
 * Windows-only. Installs over the current per-user build and leaves it
 * installed, like the packaged Jump List check. Close OmniPDF first.
 */

import { spawnSync } from 'node:child_process';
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
    'Usage: npm run verify:installer -- --installer <OmniPDF-Setup.exe>',
    '',
    'Runs the setup silently with a literal /S and fails if it exits nonzero',
    'or leaves a new OmniPDF crash report in Windows Error Reporting.',
    '',
    'Options:',
    '  --installer <path>  NSIS setup to run (default: package version in dist).',
    '  --runs <number>     Number of silent installs (default: 1).',
    '  --wer-wait <sec>    Seconds to wait for a WER report (default: 10).',
        '  --timeout <sec>    Per-run installer timeout (default: 600).',
    '  --wer-root <path>  WER report store to scan instead of the system stores',
    '                     (repeatable; intended for tests).',
  ].join('\n');
}

function parseArgs(argv) {
  const options = {
    installer: '',
    runs: 1,
    werWaitMs: 10_000,
    timeoutMs: 10 * 60 * 1000,
    werRoots: [],
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (
      arg === '--installer' ||
      arg === '--runs' ||
      arg === '--wer-wait' ||
      arg === '--timeout' ||
      arg === '--wer-root'
    ) {
      const value = argv[i + 1];
      if (!value) throw new Error(`${arg} needs a value`);
      i += 1;
      if (arg === '--installer') {
        options.installer = value;
      } else if (arg === '--runs') {
        options.runs = Number(value);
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
  if (!Number.isInteger(options.runs) || options.runs < 1) {
    throw new Error('--runs must be a positive integer');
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
      // Missing or unreadable; the caller warns when none are usable.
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
  const installerName = path.basename(installer);

  console.log('OmniPDF installer smoke check');
  console.log(`installer: ${installer}`);
  console.log(`runs: ${options.runs} (silent, literal /S)`);

  const { candidates: werCandidates, readable: werStores } = resolveWerRoots(
    options.werRoots
  );
  const werAvailable = werStores.length > 0;
  if (!werAvailable) {
    console.error(
      'WARNING: no readable WER report store found; installer crashes will only be caught by a nonzero exit code.'
    );
    for (const candidate of werCandidates) {
      console.error(`  checked: ${candidate}`);
    }
  }

  let failures = 0;
  for (let run = 1; run <= options.runs; run += 1) {
    const before = new Set(listWerReports(werStores).keys());
    console.log(`[run ${run}/${options.runs}] installing silently...`);
    const started = Date.now();
    // No shell is involved, so /S is passed literally and is not subject to
    // MSYS/Git Bash path conversion.
    const result = spawnSync(installer, ['/S'], {
      cwd: ROOT,
      windowsHide: true,
      encoding: 'utf8',
      timeout: options.timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    let runFailed = false;

    if (result.error) {
      runFailed = true;
      console.error(
        `[run ${run}/${options.runs}] FAIL: could not run installer: ${result.error.message}`
      );
    } else if (result.status !== 0) {
      runFailed = true;
      console.error(
        `[run ${run}/${options.runs}] FAIL: installer exited with code ${result.status} after ${elapsed}s`
      );
      if (result.stderr && result.stderr.trim()) {
        console.error(`  stderr: ${result.stderr.trim()}`);
      }
      if (result.stdout && result.stdout.trim()) {
        console.error(`  stdout: ${result.stdout.trim()}`);
      }
    }

    const newReports = werAvailable
      ? await collectNewReports(before, installerName, options.werWaitMs, werStores)
      : [];
    if (newReports.length) {
      runFailed = true;
      console.error(
        `[run ${run}/${options.runs}] FAIL: ${newReports.length} new WER report(s) after ${elapsed}s`
      );
      for (const report of newReports) printReport(report);
    }

    if (runFailed) {
      failures += 1;
    } else {
      console.log(
        `[run ${run}/${options.runs}] exit 0 in ${elapsed}s; ` +
          (werAvailable ? 'no new WER reports' : 'WER check unavailable')
      );
    }

    if (run < options.runs) await delay(1000);
  }

  if (failures > 0) {
    console.error(`FAIL: ${failures} of ${options.runs} run(s) failed`);
    process.exitCode = 1;
    return;
  }
  if (!werAvailable) {
    console.log(
      `PASS (limited): ${options.runs} silent install(s) exited 0; WER check unavailable`
    );
    return;
  }
  console.log(`PASS: ${options.runs} silent install(s) exited 0 with no new WER reports`);
}

main().catch((error) => {
  process.stderr.write(`${(error && error.stack) || error}\n`);
  process.exitCode = 1;
});
