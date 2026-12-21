#!/usr/bin/env node
// Check that dist/ holds the updater files for one version and that latest.yml
// describes that exact installer. Runs before and after the release upload.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const version = (process.argv[2] || '').replace(/^v/, '');
const dir = process.argv[3] || 'dist';
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('usage: node scripts/verify-release-assets.mjs <version> [dir]');
  process.exit(2);
}

const installer = path.join(dir, `OmniPDF-Setup-${version}.exe`);
const blockmap = `${installer}.blockmap`;
const feed = path.join(dir, 'latest.yml');
const problems = [];
const requireFile = (file) => {
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
    problems.push(`${file} is missing or empty`);
    return false;
  }
  return true;
};

const hasInstaller = requireFile(installer);
requireFile(blockmap);
const hasFeed = requireFile(feed);

if (hasFeed) {
  const text = fs.readFileSync(feed, 'utf8');
  if (!new RegExp(`^version: ${version}$`, 'm').test(text)) {
    problems.push(`latest.yml does not say version: ${version}`);
  }
  if (!text.includes(`url: OmniPDF-Setup-${version}.exe`)) {
    problems.push(`latest.yml does not point at OmniPDF-Setup-${version}.exe`);
  }
  if (hasInstaller) {
    const hash = crypto.createHash('sha512').update(fs.readFileSync(installer)).digest('base64');
    if (!text.includes(`sha512: ${hash}`)) {
      problems.push('latest.yml sha512 does not match the installer');
    }
  }
}

if (problems.length) {
  for (const problem of problems) console.error(`FAIL ${problem}`);
  process.exit(1);
}
console.log(`assets for ${version} are consistent: installer, blockmap and latest.yml`);
