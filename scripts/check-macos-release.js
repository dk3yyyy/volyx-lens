const fs = require('fs');
const path = require('path');

const REQUIRED_ENTITLEMENTS = Object.freeze(['com.apple.security.cs.allow-jit']);
const FORBIDDEN_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.allow-unsigned-executable-memory',
  'com.apple.security.cs.disable-library-validation',
]);

// Electron needs JIT; it does not need unsigned executable memory or a disabled
// library check. Those two widen the Hardened Runtime for anything loaded into
// the signed bundle, so their absence is part of the release contract (VR-24).
// A key mapped to <false/> does not enable JIT, so the value is checked too.
function readEntitlementValues(entitlements = '') {
  const source = String(entitlements);
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    if (source.startsWith('<!--', index)) {
      const end = source.indexOf('-->', index + 4);
      if (end === -1) break;
      index = end + 3;
      continue;
    }
    if (source.startsWith('<key>', index)) {
      const end = source.indexOf('</key>', index + '<key>'.length);
      if (end === -1) break;
      tokens.push(source.slice(index, end + '</key>'.length));
      index = end + '</key>'.length;
      continue;
    }
    if (source[index] === '<') {
      const end = source.indexOf('>', index + 1);
      if (end === -1) break;
      tokens.push(source.slice(index, end + 1));
      index = end + 1;
      continue;
    }
    index += 1;
  }

  const values = new Map();
  for (let position = 0; position < tokens.length; position += 1) {
    const token = tokens[position];
    if (!token.startsWith('<key>') || !token.endsWith('</key>')) continue;
    const key = token.slice('<key>'.length, -'</key>'.length).trim();
    if (!key) continue;
    const value = tokens[position + 1] || '';
    const closing = tokens[position + 2] || '';
    const enabled = /^<true\s*\/>$/.test(value)
      || (/^<true\s*>$/.test(value) && /^<\/true\s*>$/.test(closing));
    const previous = values.get(key);
    values.set(key, previous === undefined ? enabled : previous && enabled);
  }
  return values;
}

function entitlementErrors(entitlements = '') {
  const values = readEntitlementValues(entitlements);
  const errors = [];
  for (const key of REQUIRED_ENTITLEMENTS) {
    if (!values.has(key)) {
      errors.push(`Missing entitlement: ${key}`);
      continue;
    }
    if (values.get(key) !== true) errors.push(`Entitlement must be set to true: ${key}`);
  }
  for (const key of FORBIDDEN_ENTITLEMENTS) {
    if (values.has(key)) errors.push(`Entitlement must not be present: ${key}`);
  }
  return errors;
}

function credentialErrors(env = process.env) {
  const errors = [];
  const hasCertificate = !!env.CSC_LINK;
  const hasNotaryApiKey = !!(env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER);
  const hasAppleId = !!(env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID);
  if (!hasCertificate) errors.push('CSC_LINK is required for a signed release.');
  if (!hasNotaryApiKey && !hasAppleId) errors.push('Provide either App Store Connect API-key variables or Apple ID notarization variables.');
  return errors;
}

function checkMacRelease({ pkg, entitlements = '', entitlementsPathExists = true, env = process.env, requireCredentials = false } = {}) {
  const errors = [];
  const mac = (pkg && pkg.build && pkg.build.mac) || {};
  if (!pkg || !pkg.build || !pkg.build.appId) errors.push('build.appId is required.');
  if (mac.hardenedRuntime !== true) errors.push('mac.hardenedRuntime must be true.');
  if (mac.notarize !== true) errors.push('mac.notarize must be true for release builds.');
  if (!mac.entitlements || !entitlementsPathExists) errors.push('mac.entitlements must reference an existing file.');
  errors.push(...entitlementErrors(entitlements));
  if (requireCredentials) errors.push(...credentialErrors(env));
  return errors;
}

function main(argv = process.argv.slice(2)) {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const entitlementsPath = pkg.build && pkg.build.mac && pkg.build.mac.entitlements
    ? path.join(root, pkg.build.mac.entitlements)
    : null;
  const entitlementsPathExists = Boolean(entitlementsPath && fs.existsSync(entitlementsPath));
  const entitlements = entitlementsPathExists ? fs.readFileSync(entitlementsPath, 'utf8') : '';
  const requireCredentials = argv.includes('--require-credentials');
  const errors = checkMacRelease({ pkg, entitlements, entitlementsPathExists, env: process.env, requireCredentials });

  if (errors.length) {
    for (const error of errors) console.error(`release-check: ${error}`);
    process.exit(1);
  }
  console.log(`macOS release configuration is ready${requireCredentials ? ' and required credential variables are present' : ' (credentials not inspected)'}.`);
}

module.exports = {
  REQUIRED_ENTITLEMENTS,
  FORBIDDEN_ENTITLEMENTS,
  entitlementErrors,
  credentialErrors,
  checkMacRelease,
  main,
};

if (require.main === module) main();
