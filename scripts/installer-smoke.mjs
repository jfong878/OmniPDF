#!/usr/bin/env node
/*
 * Smoke-test a built NSIS installer without changing the normal build path.
 *
 * The setup is launched with a literal /S through child_process (no shell), so
 * Git Bash's MSYS path conversion cannot rewrite the switch to S:/ and turn the
 * install into an interactive one. Install, uninstall, and upgrade modes check
 * exit codes, the installed version, and new Windows Error Reporting (WER)
 * crash reports for OmniPDF.
 *
 * Usage:
 *   npm run verify:installer -- --installer dist/1.2.4/OmniPDF-Setup-1.2.4.exe
 *   npm run verify:installer -- --mode uninstall --installer <setup.exe>
 *   npm run verify:installer -- --mode upgrade --from <1.2.3.exe> --installer <1.2.4.exe>
 *
 * Windows-only. Close OmniPDF first. Install mode leaves the target installed;
 * uninstall mode leaves the app uninstalled; upgrade mode leaves the target
 * installed.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const require = createRequire(import.meta.url);
// Test-only: the stub suite shortens this so a version-mismatch failure does
// not wait out the full production window.
const VERSION_WAIT_MS =
  Number(process.env.OMNIPDF_SMOKE_TEST_VERSION_WAIT_MS) > 0
    ? Number(process.env.OMNIPDF_SMOKE_TEST_VERSION_WAIT_MS)
    : 15_000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function usage() {
  return [
    'Usage:',
    '  npm run verify:installer -- --installer <OmniPDF-Setup.exe>',
    '  npm run verify:installer -- --mode uninstall --installer <OmniPDF-Setup.exe>',
    '  npm run verify:installer -- --mode upgrade --from <old-setup.exe> --installer <new-setup.exe>',
    '',
    'Modes:',
    '  install    Run the setup silently --runs times and verify the installed',
    '             version after each run.',
    '  uninstall  Install the setup, verify its version, then run its uninstaller',
    '             silently and verify the install directory is removed.',
    '  upgrade    Install --from, verify its version, then install --installer',
    '             over it and verify the target version.',
    '',
    'All modes fail on a nonzero exit code or a new OmniPDF WER report.',
    '',
    'Options:',
    '  --mode <name>          install (default), uninstall, or upgrade.',
    '  --installer <path>     NSIS setup to run (default: package version in dist).',
    '  --from <path>          Baseline setup for upgrade (default: 1.2.3 in dist).',
    '  --from-version <ver>   Expected baseline version (default: parsed from --from).',
    '  --expect-version <ver> Expected installed version (default: parsed from',
    '                         --installer, or the package version).',
    '  --uninstaller <path>   Uninstaller override (default: discovered in install dir).',
    '  --runs <number>        Number of silent installs in install mode (default: 1).',
    '  --wer-wait <sec>       Seconds to wait for a WER report (default: 10).',
    '  --timeout <sec>        Per-step timeout (default: 600).',
    '  --wer-root <path>      WER report store to scan instead of the system stores',
    '                         (repeatable; intended for tests).',
  ].join('\n');
}

function parseArgs(argv) {
  const options = {
    mode: 'install',
    installer: '',
    from: '',
    fromVersion: '',
    expectVersion: '',
    uninstaller: '',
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
      arg === '--mode' ||
      arg === '--installer' ||
      arg === '--from' ||
      arg === '--from-version' ||
      arg === '--expect-version' ||
      arg === '--uninstaller' ||
      arg === '--runs' ||
      arg === '--wer-wait' ||
      arg === '--timeout' ||
      arg === '--wer-root'
    ) {
      const value = argv[i + 1];
      if (!value) throw new Error(`${arg} needs a value`);
      i += 1;
      if (arg === '--mode') {
        options.mode = value.toLowerCase();
      } else if (arg === '--installer') {
        options.installer = value;
      } else if (arg === '--from') {
        options.from = value;
      } else if (arg === '--from-version') {
        options.fromVersion = value;
      } else if (arg === '--expect-version') {
        options.expectVersion = value;
      } else if (arg === '--uninstaller') {
        options.uninstaller = value;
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
  if (!['install', 'uninstall', 'upgrade'].includes(options.mode)) {
    throw new Error('--mode must be install, uninstall, or upgrade');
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
  if (options.mode !== 'install' && options.runs !== 1) {
    throw new Error('--runs is only supported with --mode install');
  }
  if (options.mode !== 'upgrade' && (options.from || options.fromVersion)) {
    throw new Error('--from and --from-version are only supported with --mode upgrade');
  }
  if (options.mode !== 'uninstall' && options.uninstaller) {
    throw new Error('--uninstaller is only supported with --mode uninstall');
  }
  return options;
}

function resolveInstaller(input, version = PACKAGE.version) {
  if (input) return path.resolve(ROOT, input);
  const candidates = [
    path.join(ROOT, 'dist', version, `OmniPDF-Setup-${version}.exe`),
    path.join(ROOT, 'dist', `OmniPDF-Setup-${version}.exe`),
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

function resolveFromInstaller(input) {
  if (input) return path.resolve(ROOT, input);
  const version = '1.2.3';
  const candidates = [
    path.join(ROOT, 'dist', version, `OmniPDF-Setup-${version}.exe`),
    path.join(ROOT, 'dist', `OmniPDF-Setup-${version}.exe`),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(
      `Could not find the ${version} baseline setup. Pass --from <path> explicitly.\n${usage()}`
    );
  }
  return found;
}

function versionFromPath(file) {
  const match = path.basename(file).match(/(\d+\.\d+\.\d+)/);
  return match ? match[1] : '';
}

function defaultInstallDir() {
  if (!process.env.LOCALAPPDATA) {
    throw new Error('LOCALAPPDATA is not set; cannot locate the per-user install directory');
  }
  return path.join(process.env.LOCALAPPDATA, 'Programs', 'OmniPDF');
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

function findUninstaller(installDir) {
  let entries;
  try {
    entries = fs.readdirSync(installDir);
  } catch {
    return '';
  }
  const matches = entries.filter(
    (name) => name.toLowerCase().endsWith('.exe') && name.toLowerCase().startsWith('uninstall')
  );
  const preferred =
    matches.find((name) => name.toLowerCase().replace(/\s+/g, '') === 'uninstallomnipdf.exe') ||
    matches[0];
  return preferred ? path.join(installDir, preferred) : '';
}

function sameVersion(actual, expected) {
  return (
    actual === expected ||
    actual === `${expected}.0` ||
    expected === `${actual}.0`
  );
}

function readInstalledVersion(installDir) {
  const asarPath = path.join(installDir, 'resources', 'app.asar');
  if (fs.existsSync(asarPath)) {
    try {
      const asar = require('@electron/asar');
      const pkg = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8'));
      if (pkg.version) return String(pkg.version);
    } catch {
      // Fall through to an unpacked package.json or the executable metadata.
    }
  }

  for (const packagePath of [
    path.join(installDir, 'resources', 'app', 'package.json'),
    path.join(installDir, 'package.json'),
  ]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
      if (pkg.version) return String(pkg.version);
    } catch {
      // Try the next source.
    }
  }

  const executable = path.join(installDir, 'OmniPDF.exe');
  if (fs.existsSync(executable)) {
    const escaped = executable.replace(/'/g, "''");
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Item -LiteralPath '${escaped}').VersionInfo.ProductVersion`,
      ],
      { cwd: ROOT, windowsHide: true, encoding: 'utf8', timeout: 10_000 }
    );
    const version = `${result.stdout || ''}`.trim();
    if (version) return version;
  }
  return '';
}

async function waitForInstalledVersion(installDir, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let actual = '';
  while (true) {
    actual = readInstalledVersion(installDir);
    if (actual && sameVersion(actual, expected)) {
      return { ok: true, actual };
    }
    if (Date.now() >= deadline) return { ok: false, actual };
    await delay(250);
  }
}

async function waitForInstallRemoval(installDir, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (fs.existsSync(installDir)) {
    if (Date.now() >= deadline) {
      let remaining = [];
      try {
        remaining = fs.readdirSync(installDir);
      } catch {
        // The directory disappeared while we were looking at it.
        return { ok: true, remaining: [] };
      }
      return { ok: false, remaining };
    }
    await delay(250);
  }
  return { ok: true, remaining: [] };
}

async function checkStep(context, step) {
  const before = new Set(listWerReports(context.werStores).keys());
  console.log(`[${step.label}] ${step.description}...`);
  const started = Date.now();
  // No shell is involved, so /S is passed literally and is not subject to
  // MSYS/Git Bash path conversion.
  const result = spawnSync(step.executable, step.args, {
    cwd: ROOT,
    windowsHide: true,
    encoding: 'utf8',
    timeout: context.timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  let ok = true;

  if (result.error) {
    ok = false;
    console.error(
      `[${step.label}] FAIL: could not run ${path.basename(step.executable)}: ${result.error.message}`
    );
  } else if (result.status !== 0) {
    ok = false;
    console.error(
      `[${step.label}] FAIL: ${path.basename(step.executable)} exited with code ${result.status} after ${elapsed}s`
    );
    if (result.stderr && result.stderr.trim()) {
      console.error(`  stderr: ${result.stderr.trim()}`);
    }
    if (result.stdout && result.stdout.trim()) {
      console.error(`  stdout: ${result.stdout.trim()}`);
    }
  }

  if (ok && step.expectedVersion) {
    const version = await waitForInstalledVersion(
      context.installDir,
      step.expectedVersion,
      VERSION_WAIT_MS
    );
    if (!version.ok) {
      ok = false;
      console.error(
        `[${step.label}] FAIL: installed version ${version.actual || '(unreadable)'} ` +
          `(expected ${step.expectedVersion}) in ${context.installDir}`
      );
    }
  }

  if (ok && step.verifyRemoved) {
    const removal = await waitForInstallRemoval(context.installDir, 15_000);
    if (!removal.ok) {
      ok = false;
      console.error(
        `[${step.label}] FAIL: install directory still exists: ${context.installDir}`
      );
      if (removal.remaining.length) {
        console.error(`  remaining: ${removal.remaining.join(', ')}`);
      }
    }
  }

  const newReports = context.werAvailable
    ? await collectNewReports(
        before,
        step.werName || path.basename(step.executable),
        context.werWaitMs,
        context.werStores
      )
    : [];
  if (newReports.length) {
    ok = false;
    console.error(
      `[${step.label}] FAIL: ${newReports.length} new WER report(s) after ${elapsed}s`
    );
    for (const report of newReports) printReport(report);
  }

  if (!ok) return false;

  const details = [`exit 0 in ${elapsed}s`];
  if (step.expectedVersion) details.push(`installed version ${step.expectedVersion}`);
  if (step.verifyRemoved) details.push('install directory removed');
  details.push(context.werAvailable ? 'no new WER reports' : 'WER check unavailable');
  console.log(`[${step.label}] ${details.join('; ')}`);
  return true;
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
  // An explicit older setup should check its own version, not the version this
  // checkout builds. The filename carries it; fall back for unversioned names.
  const targetVersion =
    options.expectVersion || versionFromPath(installer) || PACKAGE.version;
  // Test-only override for where the checks look for the app. The NSIS setup
  // always installs at the normal per-user location, so this must never be a
  // user-facing way to request a different install destination.
  const testInstallDir = process.env.OMNIPDF_SMOKE_TEST_INSTALL_DIR;
  const installDir = testInstallDir ? path.resolve(testInstallDir) : defaultInstallDir();
  const uninstaller = options.uninstaller ? path.resolve(ROOT, options.uninstaller) : '';

  let fromInstaller = '';
  let fromVersion = '';
  if (options.mode === 'upgrade') {
    fromInstaller = resolveFromInstaller(options.from);
    if (!fs.existsSync(fromInstaller)) {
      throw new Error(`baseline installer not found: ${fromInstaller}`);
    }
    fromVersion = options.fromVersion || versionFromPath(fromInstaller);
    if (!fromVersion) {
      throw new Error('Could not determine the baseline version; pass --from-version');
    }
  }

  console.log('OmniPDF installer smoke check');
  console.log(`mode: ${options.mode}`);
  console.log(`installer: ${installer} (expected version ${targetVersion})`);
  if (fromInstaller) {
    console.log(`baseline: ${fromInstaller} (expected version ${fromVersion})`);
  }
  console.log(`verifying install dir: ${installDir}`);
  if (options.mode === 'install') {
    console.log(`runs: ${options.runs} (silent, literal /S)`);
  }

  const { candidates: werCandidates, readable: werStores } = resolveWerRoots(
    options.werRoots
  );
  const werAvailable = werStores.length > 0;
  if (!werAvailable) {
    console.error(
      'WARNING: no readable WER report store found; crashes will only be caught by a nonzero exit code.'
    );
    for (const candidate of werCandidates) {
      console.error(`  checked: ${candidate}`);
    }
  }

  const context = {
    installDir,
    timeoutMs: options.timeoutMs,
    werWaitMs: options.werWaitMs,
    werStores,
    werAvailable,
  };
  let failures = 0;

  if (options.mode === 'install') {
    for (let run = 1; run <= options.runs; run += 1) {
      const ok = await checkStep(context, {
        label: `run ${run}/${options.runs}`,
        description: `installing ${installerName} silently`,
        executable: installer,
        args: ['/S'],
        werName: installerName,
        expectedVersion: targetVersion,
      });
      if (!ok) failures += 1;
      if (run < options.runs) await delay(1000);
    }
  } else if (options.mode === 'uninstall') {
    const installed = await checkStep(context, {
      label: 'install',
      description: `installing ${installerName} silently`,
      executable: installer,
      args: ['/S'],
      werName: installerName,
      expectedVersion: targetVersion,
    });
    if (!installed) {
      failures += 1;
      console.error('skipping uninstall because the install step failed');
    } else {
      const uninstallerPath = uninstaller || findUninstaller(installDir);
      if (!uninstallerPath) {
        failures += 1;
        console.error(
          `FAIL: no uninstaller found in ${installDir}; pass --uninstaller explicitly`
        );
      } else if (!fs.existsSync(uninstallerPath)) {
        failures += 1;
        console.error(`FAIL: uninstaller not found: ${uninstallerPath}`);
      } else {
        const removed = await checkStep(context, {
          label: 'uninstall',
          description: `running ${path.basename(uninstallerPath)} silently`,
          executable: uninstallerPath,
          args: ['/S'],
          werName: path.basename(uninstallerPath),
          verifyRemoved: true,
        });
        if (!removed) failures += 1;
      }
    }
  } else {
    const baseline = await checkStep(context, {
      label: 'baseline install',
      description: `installing ${path.basename(fromInstaller)} silently`,
      executable: fromInstaller,
      args: ['/S'],
      werName: path.basename(fromInstaller),
      expectedVersion: fromVersion,
    });
    if (!baseline) {
      failures += 1;
      console.error('skipping target install because the baseline install failed');
    } else {
      const upgraded = await checkStep(context, {
        label: 'upgrade install',
        description: `installing ${installerName} silently over ${fromVersion}`,
        executable: installer,
        args: ['/S'],
        werName: installerName,
        expectedVersion: targetVersion,
      });
      if (!upgraded) failures += 1;
    }
  }

  const summary =
    options.mode === 'install'
      ? `${options.runs} silent install(s) at version ${targetVersion}`
      : options.mode === 'uninstall'
        ? `install at version ${targetVersion} and clean uninstall`
        : `upgrade from ${fromVersion} to ${targetVersion}`;

  if (failures > 0) {
    console.error(`FAIL: ${summary} failed`);
    process.exitCode = 1;
    return;
  }
  if (!werAvailable) {
    console.log(`PASS (limited): ${summary} exited 0; WER check unavailable`);
    return;
  }
  console.log(`PASS: ${summary} exited 0 with no new WER reports`);
}

main().catch((error) => {
  process.stderr.write(`${(error && error.stack) || error}\n`);
  process.exitCode = 1;
});
