#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MAX_SCAN_BYTES = 2 * 1024 * 1024;
// Skip known binary formats by extension, then treat everything else as text
// unless it contains NUL bytes. Extensionless files (Git hooks, Makefile) and
// source/config formats outside the old allowlist are therefore scanned too.
const BINARY_EXTENSIONS = /\.(?:png|jpe?g|gif|ico|icns|webp|bmp|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|bz2|xz|7z|wav|mp3|m4a|ogg|flac|mp4|mov|webm|node|so|dll|dylib|exe|wasm|appimage)$/i;
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{24,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /Authorization\s*:\s*['"]Bearer\s+[A-Za-z0-9._-]{20,}['"]/i,
];

function isCandidateFile(file) {
  const normalized = String(file).replace(/\\/g, '/');
  if (normalized === 'package-lock.json') return false;
  if (normalized.startsWith('dist/') || normalized.startsWith('node_modules/')) return false;
  return !BINARY_EXTENSIONS.test(normalized);
}

function scanFiles(files, { root = process.cwd(), readFile = fs.readFileSync, statFile = fs.statSync } = {}) {
  const findings = [];
  let scanned = 0;
  for (const file of files) {
    if (!isCandidateFile(file)) continue;
    const fullPath = path.join(root, file);
    let buffer;
    try {
      const stat = statFile(fullPath);
      if (!stat.isFile() || stat.size > MAX_SCAN_BYTES) continue;
      buffer = readFile(fullPath);
    } catch {
      continue;
    }
    if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(String(buffer));
    if (buffer.includes(0)) continue;
    scanned += 1;
    const text = buffer.toString('utf8');
    for (const pattern of SECRET_PATTERNS) if (pattern.test(text)) findings.push(`${file}: ${pattern}`);
  }
  return { scanned, findings };
}

function listFiles() {
  return execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' })
    .split(/\r?\n/).filter(Boolean);
}

function main() {
  const { scanned, findings } = scanFiles(listFiles());
  if (findings.length) {
    console.error('Potential committed secrets found:\n' + findings.join('\n'));
    process.exit(1);
  }
  console.log(`Secret scan passed across ${scanned} text files.`);
}

module.exports = {
  MAX_SCAN_BYTES,
  BINARY_EXTENSIONS,
  SECRET_PATTERNS,
  isCandidateFile,
  scanFiles,
  listFiles,
  main,
};

if (require.main === module) main();
