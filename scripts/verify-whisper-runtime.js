'use strict';

// Verifies that a packaged app really contains the pinned whisper.cpp server,
// not just that packaging was configured to copy one. Runs after
// electron-builder in the packaging jobs, where the extraResources step is the
// only thing standing between the manifest and a shipped offline engine.

const fs = require('node:fs');
const path = require('node:path');
const { runtimeFor, platformKey } = require('../src/whisper-runtime-manifest');
const { sha256File } = require('./prepare-whisper-runtime');

// electron-builder names the unpacked application directory by target.
// Searching only that directory keeps a stale build for another architecture
// (for example linux-unpacked while packaging arm64) from satisfying the check.
const UNPACKED_DIRECTORIES = Object.freeze({
  'win32-x64': 'win-unpacked',
  'linux-x64': 'linux-unpacked',
  'linux-arm64': 'linux-arm64-unpacked',
});

function expectedNativeDirectory(distDir, { platform = process.platform, arch = process.arch } = {}) {
  const key = platformKey({ platform, arch });
  const unpacked = key ? UNPACKED_DIRECTORIES[key] : null;
  if (!unpacked) return null;
  return path.join(distDir, unpacked, 'resources', 'native');
}

function findPackagedBinary(distDir, fileName, { platform = process.platform, arch = process.arch } = {}) {
  const directory = expectedNativeDirectory(distDir, { platform, arch });
  if (!directory) return null;
  const candidate = path.join(directory, fileName);
  try {
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return candidate;
  } catch {
    return null;
  }
}

// Throws on any mismatch so the CLI exits non-zero; returns { supported: false }
// only when whisper.cpp publishes no prebuilt server for the target (macOS),
// which is a deliberate absence rather than a broken package.
function verifyPackagedWhisper({ distDir, platform = process.platform, arch = process.arch, runtime }) {
  const target = runtime === undefined ? runtimeFor({ platform, arch }) : runtime;
  if (!target) return { supported: false, target: platformKey({ platform, arch }) || `${platform}-${arch}` };

  const binary = findPackagedBinary(distDir, target.binaryName, { platform, arch });
  if (!binary) {
    const expected = expectedNativeDirectory(distDir, { platform, arch });
    throw new Error(`The packaged app does not contain ${target.binaryName} under Resources/native for ${platformKey({ platform, arch }) || `${platform}-${arch}`} (expected ${expected || path.join(distDir, 'Resources', 'native')}; searched ${distDir}). The beforePack step did not provision it.`);
  }
  const stat = fs.statSync(binary);
  if (!stat.isFile()) throw new Error(`The packaged ${target.binaryName} is not a regular file: ${binary}`);
  if (platform !== 'win32') {
    try {
      fs.accessSync(binary, fs.constants.X_OK);
    } catch {
      throw new Error(`The packaged ${target.binaryName} is not executable: ${binary}`);
    }
  }

  const actual = sha256File(binary);
  if (actual !== target.binarySha256) {
    throw new Error(`The packaged ${target.binaryName} does not match the pinned ${target.release} (${target.tag}) binary: expected ${target.binarySha256}, got ${actual}.`);
  }

  // whisper-server is dynamically linked, so the libraries must travel beside it
  // in the same directory or the executable cannot start on a user's machine.
  const directory = path.dirname(binary);
  for (const library of target.libraries) {
    const installed = path.join(directory, library.name);
    if (!fs.existsSync(installed)) {
      throw new Error(`The packaged whisper.cpp runtime is missing ${library.name} next to ${target.binaryName}.`);
    }
    if (sha256File(installed) !== library.sha256) {
      throw new Error(`The packaged whisper.cpp runtime has a mismatched ${library.name} next to ${target.binaryName}.`);
    }
  }

  return { supported: true, binary, target, libraries: target.libraries.length };
}

function parseArgs(argv = []) {
  const options = {};
  for (const argument of argv) {
    const match = /^--(platform|arch|dist)=(.+)$/.exec(argument);
    if (!match) throw new Error(`Unknown argument: ${argument}. Use --platform=<name>, --arch=<name> or --dist=<dir>.`);
    options[match[1]] = match[2];
  }
  return options;
}

function main(argv = process.argv.slice(2)) {
  try {
    const options = parseArgs(argv);
    const distDir = path.resolve(options.dist || path.join(__dirname, '..', 'dist'));
    const result = verifyPackagedWhisper({ distDir, platform: options.platform, arch: options.arch });
    if (!result.supported) {
      console.log(`No prebuilt whisper.cpp server is published for ${result.target}; skipping packaged whisper-server verification.`);
      return;
    }
    console.log(`Packaged whisper-server verified: ${path.relative(process.cwd(), result.binary)} (${result.target.release} ${result.target.tag}, sha256 ${result.target.binarySha256}, ${result.libraries} runtime libraries).`);
  } catch (error) {
    console.error(String(error && error.message ? error.message : error));
    process.exitCode = 1;
  }
}

module.exports = { verifyPackagedWhisper, findPackagedBinary, expectedNativeDirectory, UNPACKED_DIRECTORIES, parseArgs, main };

if (require.main === module) main();
