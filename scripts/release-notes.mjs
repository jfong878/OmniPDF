#!/usr/bin/env node
// Print the CHANGELOG section for one version, so the release workflow takes
// its notes from the tagged CHANGELOG and nowhere else. The output keeps the
// "## [version] - date" heading, the same shape as earlier release notes.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const rawVersion = args[0] || '';
const version = rawVersion.replace(/^v/, '');
const outIndex = args.indexOf('--out');
const outPath = outIndex === -1 ? null : args[outIndex + 1];

if (!/^\d+\.\d+\.\d+$/.test(version) || (outIndex !== -1 && !outPath)) {
  console.error('usage: node scripts/release-notes.mjs <version> [--out <file>]');
  process.exit(2);
}

const changelogPath = path.join(process.cwd(), 'CHANGELOG.md');
if (!fs.existsSync(changelogPath)) {
  console.error(`Missing ${changelogPath}`);
  process.exit(1);
}
const text = fs.readFileSync(changelogPath, 'utf8').replace(/\r\n/g, '\n');
const escaped = version.replace(/\./g, '\\.');
const heading = new RegExp(`^## \\[${escaped}\\](?:[ \\t].*)?$`, 'm');
const match = heading.exec(text);
if (!match) {
  console.error(
    `CHANGELOG.md has no "## [${version}]" section; add it before tagging v${version}.`
  );
  process.exit(1);
}

const after = text.slice(match.index + match[0].length);
const nextHeading = /^## \[/m.exec(after);
const body = (nextHeading ? after.slice(0, nextHeading.index) : after).trim();
if (!body || !/^- /m.test(body)) {
  console.error(
    `CHANGELOG.md section for ${version} has no notes; add at least one "- " bullet.`
  );
  process.exit(1);
}

const notes = `${match[0].trim()}\n\n${body}\n`;
if (outPath) {
  fs.writeFileSync(outPath, notes);
  console.log(`wrote ${outPath} (${notes.length} bytes)`);
} else {
  process.stdout.write(notes);
}
