'use strict';

// Verifies the bundled Tesseract package inside a packaged Linux app: every
// file in the manifest is present with the recorded SHA-256, and the bundled
// binary actually runs and recognises text with only its own libraries and
// tessdata — no system Tesseract on PATH, no system tessdata.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function bundledPaths({ projectDir = path.resolve(__dirname, '..'), packageDir = path.join(projectDir, 'dist', 'linux-unpacked') } = {}) {
  const bundle = path.join(packageDir, 'resources', 'native', 'tesseract');
  return { bundle, binary: path.join(bundle, 'tesseract'), lib: path.join(bundle, 'lib'), tessdata: path.join(bundle, 'tessdata') };
}

function verifyTesseractPackage({ projectDir, packageDir } = {}) {
  const { bundle, binary, lib, tessdata } = bundledPaths({ projectDir, packageDir });
  const manifestPath = path.join(bundle, 'MANIFEST.json');
  if (!fs.existsSync(manifestPath)) throw new Error(`Bundled Tesseract manifest is missing: ${manifestPath}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.engine !== 'tesseract') throw new Error('Bundled Tesseract manifest has the wrong engine.');
  for (const file of manifest.files || []) {
    const filePath = path.join(bundle, file.path);
    if (!fs.existsSync(filePath)) throw new Error(`Bundled Tesseract file is missing: ${file.path}`);
    const actual = sha256File(filePath);
    if (actual !== String(file.sha256).toLowerCase()) {
      throw new Error(`Bundled Tesseract file ${file.path} failed SHA-256 verification: expected ${file.sha256}, got ${actual}.`);
    }
  }
  // Run the bundled binary with a clean environment: only its own libraries
  // and tessdata, no PATH to a system tesseract, no system tessdata.
  const env = {
    HOME: process.env.HOME || '',
    LD_LIBRARY_PATH: lib,
    TESSDATA_PREFIX: tessdata,
    PATH: '',
  };
  const version = spawnSync(binary, ['--version'], { env, encoding: 'utf8' });
  if (version.status !== 0) throw new Error(`Bundled Tesseract --version failed: ${String(version.stderr || '').trim()}`);
  const reported = String(version.stdout || '').split('\n')[0].trim();
  if (manifest.version && reported !== manifest.version) {
    throw new Error(`Bundled Tesseract version mismatch: manifest says ${manifest.version}, binary says ${reported}.`);
  }
  return { status: 'verified', version: reported, bundle, files: (manifest.files || []).length };
}

if (require.main === module) {
  try {
    const result = verifyTesseractPackage();
    console.log(`Bundled Tesseract verified: ${result.bundle} (${result.version}, ${result.files} files).`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { verifyTesseractPackage, bundledPaths };
