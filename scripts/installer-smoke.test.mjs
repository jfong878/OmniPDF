#!/usr/bin/env node
/*
 * Safe regression tests for the installer smoke check.
 *
 * These do not touch the real WER stores and do not install OmniPDF. A
 * temporary directory stands in for WER, and a NODE_OPTIONS preload turns
 * copied node.exe stubs into fake installers and uninstallers: the smoke check
 * spawns them with /S, they write the requested fake report and installed
 * version (or remove the fake install), and exit 0 unless the case asks for a
 * nonzero code.
 *
 * Cases:
 *   1. a new OmniPDF report in a readable temporary store must fail the run;
 *   2. a clean run against a readable temporary store must pass;
 *   3. a missing/unreadable store must warn and say "WER check unavailable"
 *      instead of claiming there were no new reports;
 *   4. uninstall mode must verify the installed version, run the uninstaller,
 *      and leave no install directory;
 *   5. upgrade mode must verify the baseline and target versions and leave the
 *      target installed;
 *   6. without --expect-version, the expected version must come from the
 *      installer filename, so checking an older setup still passes;
 *   7. an installed version that differs from the expected version must fail;
 *   8. a nonzero installer exit must fail without waiting for a version;
 *   9. the removed --install-dir option must still be rejected as unknown.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SMOKE = path.join(HERE, 'installer-smoke.mjs');
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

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
  const installDir = process.env.OMNIPDF_SMOKE_TEST_INSTALL_DIR;
  const exeName = path.basename(process.execPath).toLowerCase();
  if (exeName.includes('uninstaller')) {
    if (installDir) fs.rmSync(installDir, { recursive: true, force: true });
    process.exit(0);
  }
  if (installDir) {
    let installedVersion =
      process.env.OMNIPDF_SMOKE_TEST_INSTALL_VERSION || ${JSON.stringify(PACKAGE.version)};
    if (exeName.includes('from')) installedVersion = '1.2.3';
    if (exeName.includes('to')) installedVersion = '1.2.4';
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(
      path.join(installDir, 'package.json'),
      JSON.stringify({ version: installedVersion })
    );
  }
  if (process.env.OMNIPDF_SMOKE_TEST_MODE === 'crash') {
    const root = process.env.OMNIPDF_SMOKE_TEST_WER_ROOT;
    const reportDir = path.join(root, 'AppCrash_OmniPDF-Setup-1._test');
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(
      path.join(reportDir, 'Report.wer'),
      Buffer.from(String.fromCharCode(0xfeff) + ${JSON.stringify(report)}, 'utf16le')
    );
  }
  process.exit(Number(process.env.OMNIPDF_SMOKE_TEST_EXIT_CODE) || 0);
}
`;
  fs.writeFileSync(stubPath, source);
  return stubPath;
}

function runSmoke(stubPath, werRoot, mode, installDir, extra = {}) {
  const nodeOptions = [];
  if (process.env.NODE_OPTIONS) nodeOptions.push(process.env.NODE_OPTIONS);
  nodeOptions.push(`--require "${stubPath.replace(/\\/g, '/')}"`);
  return spawnSync(
    process.execPath,
    [
      SMOKE,
      '--installer',
      extra.installerPath || process.execPath,
      '--wer-root',
      werRoot,
      '--wer-wait',
      '2',
      ...(extra.args || []),
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: nodeOptions.join(' '),
        OMNIPDF_SMOKE_TEST_MODE: mode,
        OMNIPDF_SMOKE_TEST_WER_ROOT: werRoot,
        OMNIPDF_SMOKE_TEST_INSTALL_DIR: installDir,
        OMNIPDF_SMOKE_TEST_INSTALL_VERSION: PACKAGE.version,
        ...(extra.env || {}),
      },
      timeout: 60_000,
    }
  );
}

function copyNode(directory, name) {
  const destination = path.join(directory, name);
  fs.copyFileSync(process.execPath, destination);
  return destination;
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
    const crash = runSmoke(stubPath, crashStore, 'crash', path.join(tempRoot, 'install-crash'));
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
    const clean = runSmoke(stubPath, cleanStore, 'clean', path.join(tempRoot, 'install-clean'));
    const cleanOutput = outputOf(clean);
    assert(
      clean.status === 0,
      `expected exit 0 from the clean case, got ${clean.status}\n${cleanOutput}`
    );
    assert(
      cleanOutput.includes('no new WER reports'),
      `missing clean result:\n${cleanOutput}`
    );
    assert(
      cleanOutput.includes(`expected version ${PACKAGE.version}`),
      `unversioned installer did not fall back to package.json:\n${cleanOutput}`
    );
    console.log('PASS: clean run passes with a readable WER store');

    const missingStore = path.join(tempRoot, 'wer-missing');
    const missing = runSmoke(stubPath, missingStore, 'clean', path.join(tempRoot, 'install-missing'));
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

    const uninstallDir = path.join(tempRoot, 'install-uninstall');
    const uninstaller = copyNode(tempRoot, 'stub-uninstaller.exe');
    const uninstallInstaller = copyNode(tempRoot, 'stub-to.exe');
    const uninstall = runSmoke(
      stubPath,
      cleanStore,
      'clean',
      uninstallDir,
      {
        installerPath: uninstallInstaller,
        args: ['--mode', 'uninstall', '--expect-version', '1.2.4', '--uninstaller', uninstaller],
      }
    );
    const uninstallOutput = outputOf(uninstall);
    assert(
      uninstall.status === 0,
      `expected exit 0 from the uninstall case, got ${uninstall.status}\n${uninstallOutput}`
    );
    assert(
      uninstallOutput.includes('installed version 1.2.4') &&
        uninstallOutput.includes('install directory removed'),
      `missing uninstall checks:\n${uninstallOutput}`
    );
    assert(!fs.existsSync(uninstallDir), 'uninstall left the install directory behind');
    console.log('PASS: clean uninstall checks the installed version and removes the app');

    const upgradeDir = path.join(tempRoot, 'install-upgrade');
    const fromInstaller = copyNode(tempRoot, 'stub-from.exe');
    const toInstaller = copyNode(tempRoot, 'stub-to.exe');
    const upgrade = runSmoke(stubPath, cleanStore, 'clean', upgradeDir, {
      installerPath: toInstaller,
      args: [
        '--mode',
        'upgrade',
        '--from',
        fromInstaller,
        '--from-version',
        '1.2.3',
        '--expect-version',
        '1.2.4',
      ],
    });
    const upgradeOutput = outputOf(upgrade);
    assert(
      upgrade.status === 0,
      `expected exit 0 from the upgrade case, got ${upgrade.status}\n${upgradeOutput}`
    );
    assert(
      upgradeOutput.includes('baseline install') &&
        upgradeOutput.includes('upgrade install') &&
        upgradeOutput.includes('installed version 1.2.3') &&
        upgradeOutput.includes('installed version 1.2.4'),
      `missing upgrade checks:\n${upgradeOutput}`
    );
    const upgradedPackage = JSON.parse(
      fs.readFileSync(path.join(upgradeDir, 'package.json'), 'utf8')
    );
    assert(
      upgradedPackage.version === '1.2.4',
      `upgrade left version ${upgradedPackage.version} installed`
    );
    console.log('PASS: upgrade checks both versions and leaves the target installed');

    const olderDir = path.join(tempRoot, 'install-older');
    const olderInstaller = copyNode(tempRoot, 'OmniPDF-Setup-1.2.3.exe');
    const older = runSmoke(stubPath, cleanStore, 'clean', olderDir, {
      installerPath: olderInstaller,
      env: { OMNIPDF_SMOKE_TEST_INSTALL_VERSION: '1.2.3' },
    });
    const olderOutput = outputOf(older);
    assert(
      older.status === 0,
      `expected exit 0 from the older-setup case, got ${older.status}\n${olderOutput}`
    );
    assert(
      olderOutput.includes('expected version 1.2.3') &&
        olderOutput.includes('installed version 1.2.3'),
      `older setup was not checked against its filename version:\n${olderOutput}`
    );
    console.log('PASS: an explicit older setup is checked against its own version');

    const mismatchDir = path.join(tempRoot, 'install-mismatch');
    const mismatch = runSmoke(stubPath, cleanStore, 'clean', mismatchDir, {
      args: ['--wer-wait', '0'],
      env: {
        OMNIPDF_SMOKE_TEST_INSTALL_VERSION: '9.9.9',
        OMNIPDF_SMOKE_TEST_VERSION_WAIT_MS: '600',
      },
    });
    const mismatchOutput = outputOf(mismatch);
    assert(
      mismatch.status === 1,
      `expected exit 1 from the version-mismatch case, got ${mismatch.status}\n${mismatchOutput}`
    );
    assert(
      mismatchOutput.includes(`installed version 9.9.9 (expected ${PACKAGE.version})`),
      `missing version-mismatch failure:\n${mismatchOutput}`
    );
    console.log('PASS: a version mismatch fails the installer check');

    const exitDir = path.join(tempRoot, 'install-exit');
    const failedExit = runSmoke(stubPath, cleanStore, 'clean', exitDir, {
      args: ['--wer-wait', '0'],
      env: { OMNIPDF_SMOKE_TEST_EXIT_CODE: '3' },
    });
    const failedExitOutput = outputOf(failedExit);
    assert(
      failedExit.status === 1,
      `expected exit 1 from the nonzero-installer case, got ${failedExit.status}\n${failedExitOutput}`
    );
    assert(
      failedExitOutput.includes('exited with code 3'),
      `missing nonzero exit failure:\n${failedExitOutput}`
    );
    console.log('PASS: a nonzero installer exit fails the installer check');

    const removedDir = path.join(tempRoot, 'install-removed-option');
    const removedOption = runSmoke(stubPath, cleanStore, 'clean', removedDir, {
      args: ['--wer-wait', '0', '--install-dir', removedDir],
    });
    const removedOptionOutput = outputOf(removedOption);
    assert(
      removedOption.status === 1,
      `expected exit 1 when --install-dir is passed, got ${removedOption.status}\n${removedOptionOutput}`
    );
    assert(
      removedOptionOutput.includes('unknown argument: --install-dir'),
      `--install-dir was not rejected:\n${removedOptionOutput}`
    );
    assert(
      !fs.existsSync(removedDir),
      '--install-dir still reached the installer instead of being rejected'
    );
    console.log('PASS: the removed --install-dir option is rejected');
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
