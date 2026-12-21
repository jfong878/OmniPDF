#!/usr/bin/env node
// Check that the packaged app behind the new installer contains the working
// tree's main-process, core and renderer files. A stale package (an installer
// built before a fix) must fail the build instead of shipping.
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const asarPath = path.resolve(
  root,
  process.argv[2] || path.join('dist', 'win-unpacked', 'resources', 'app.asar')
);

if (!fs.existsSync(asarPath)) {
  console.error(`FAIL packaged app is missing: ${asarPath}`);
  process.exit(1);
}

function readPacked(filePath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    const headerPickleSize = head.readUInt32LE(4);
    const jsonSize = head.readUInt32LE(12);
    const header = Buffer.alloc(jsonSize);
    fs.readSync(fd, header, 0, jsonSize, 16);
    const tree = JSON.parse(header.toString('utf8'));
    let node = tree;
    for (const part of filePath.split('/')) node = node && node.files ? node.files[part] : null;
    if (!node || typeof node.size !== 'number' || node.unpacked) return null;
    const data = Buffer.alloc(node.size);
    fs.readSync(fd, data, 0, node.size, 8 + headerPickleSize + Number(node.offset));
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

const files = ['main.js', 'preload.js'];
function collect(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(full);
    else if (entry.isFile()) files.push(path.relative(root, full).split(path.sep).join('/'));
  }
}
collect(path.join(root, 'renderer'));
collect(path.join(root, 'src'));

const problems = [];
for (const file of files) {
  const source = fs.readFileSync(path.join(root, file));
  let packed;
  try {
    packed = readPacked(file);
  } catch (error) {
    problems.push(`packaged ${file} cannot be read (${error.message})`);
    continue;
  }
  if (!packed) {
    problems.push(`packaged ${file} is missing`);
  } else if (Buffer.compare(source, packed) !== 0) {
    problems.push(
      `packaged ${file} differs from source (${packed.length} bytes packaged, ${source.length} bytes in the working tree)`
    );
  }
}

let version = '';
try {
  const packedPkg = readPacked('package.json');
  version = JSON.parse(packedPkg.toString('utf8')).version || '';
} catch {
  /* reported below */
}
const sourceVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
if (version !== sourceVersion) {
  problems.push(`packaged version ${version || '(missing)'} does not match source version ${sourceVersion}`);
}

// An installer left over from an earlier build must not pass as the output of
// this package, even when the unpacked app itself is current.
const installer = path.join(root, 'dist', `OmniPDF-Setup-${sourceVersion}.exe`);
if (!fs.existsSync(installer)) {
  problems.push(`installer is missing: ${installer}`);
} else if (fs.statSync(installer).mtimeMs < fs.statSync(asarPath).mtimeMs - 1000) {
  problems.push('the installer is older than the packaged app; it was not rebuilt from this package');
}

if (problems.length) {
  for (const problem of problems) console.error(`FAIL ${problem}`);
  console.error('Rebuild the app; do not ship an installer whose packaged files are stale.');
  process.exit(1);
}
console.log(
  `packaged app matches source: ${files.length} files, version ${version}, installer ${path.basename(installer)}`
);
