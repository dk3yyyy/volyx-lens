const fs = require('fs');
const path = require('path');

const REQUIRED_ENTITLEMENTS = Object.freeze(['com.apple.security.cs.allow-jit']);
const FORBIDDEN_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.allow-unsigned-executable-memory',
  'com.apple.security.cs.disable-library-validation',
]);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripXmlComments(value) {
  return String(value).replace(/<!--[\s\S]*?-->/g, '');
}

// Electron needs JIT; it does not need unsigned executable memory or a disabled
// library check. Those two widen the Hardened Runtime for anything loaded into
// the signed bundle, so their absence is part of the release contract (VR-24).
// A key mapped to <false/> does not enable JIT, so the value is checked too.
function entitlementErrors(entitlements = '') {
  const content = stripXmlComments(entitlements);
  const errors = [];
  for (const key of REQUIRED_ENTITLEMENTS) {
    const present = content.includes(`<key>${key}</key>`);
    if (!present) {
      errors.push(`Missing entitlement: ${key}`);
      continue;
    }
    const enabled = new RegExp(`<key>${escapeRegExp(key)}</key>\\s*<true\\s*/>`).test(content);
    if (!enabled) errors.push(`Entitlement must be set to true: ${key}`);
  }
  for (const key of FORBIDDEN_ENTITLEMENTS) {
    if (content.includes(`<key>${key}</key>`)) errors.push(`Entitlement must not be present: ${key}`);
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
