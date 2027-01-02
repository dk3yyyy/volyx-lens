'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const UNSIGNED = ['build-macos-unsigned.yml', 'build-windows-unsigned.yml', 'build-linux-unsigned.yml'];
const SIGNED = ['release-macos.yml', 'release-windows.yml', 'release-linux.yml'];
const RELEASE_WORKFLOWS = [...UNSIGNED, ...SIGNED];
const TOKEN_PREPARE_STEP = 'Pre-download the pinned whisper.cpp runtime';
const RUNTIME_TARGETS = Object.freeze({
  'build-windows-unsigned.yml': { platform: 'win32', arch: 'x64' },
  'build-linux-unsigned.yml': { platform: 'linux', arch: '${{ matrix.arch }}' },
  'release-windows.yml': { platform: 'win32', arch: 'x64' },
  'release-linux.yml': { platform: 'linux', arch: '${{ matrix.arch }}' },
});

function loadWorkflow(name) {
  const source = fs.readFileSync(path.join(root, '.github', 'workflows', name), 'utf8');
  return { source, workflow: yaml.load(source) };
}

function stepsOf(workflow) {
  return Object.values(workflow.jobs).flatMap((job) => job.steps || []);
}

function isPublisherJob(jobId) {
  return /(?:publish|attach)/.test(jobId);
}

test('every release workflow is valid YAML with build and publish jobs', () => {
  for (const name of RELEASE_WORKFLOWS) {
    const { workflow } = loadWorkflow(name);
    assert.ok(workflow && typeof workflow === 'object', `${name} parses as YAML`);
    const jobIds = Object.keys(workflow.jobs);
    assert.ok(jobIds.length >= 2, `${name} separates building from publishing`);
    assert.ok(jobIds.some(isPublisherJob), `${name} has a publishing job`);
  }
});

test('every action in the release workflows is pinned to a full commit SHA', () => {
  for (const name of RELEASE_WORKFLOWS) {
    const { source, workflow } = loadWorkflow(name);
    for (const step of stepsOf(workflow)) {
      if (!step.uses) continue;
      assert.match(step.uses, /^[^@]+@[0-9a-f]{40}$/, `${name}: ${step.uses} must be pinned to a commit SHA`);
    }
    assert.doesNotMatch(source, /uses:\s*[^\s#]+@v\d/, `${name} must not use a mutable major-version tag`);
  }
});

test('release dispatch defaults track the package version instead of a stale tag', () => {
  for (const name of SIGNED) {
    const { workflow } = loadWorkflow(name);
    const tag = workflow.on.workflow_dispatch.inputs.tag;
    assert.equal(tag.default, `v${pkg.version}`, `${name} dispatch default should match package.json`);
  }
});

test('contents: write is scoped to release publishing jobs only', () => {
  for (const name of RELEASE_WORKFLOWS) {
    const { workflow } = loadWorkflow(name);
    assert.notEqual(workflow.permissions && workflow.permissions.contents, 'write', `${name} workflow-level permissions stay read-only`);
    const writers = Object.entries(workflow.jobs)
      .filter(([, job]) => job.permissions && job.permissions.contents === 'write')
      .map(([jobId]) => jobId);
    assert.ok(writers.length > 0, `${name} has a publishing job with contents: write`);
    for (const jobId of writers) {
      assert.match(jobId, /publish|attach/, `${name}: only a publishing job may write contents (${jobId})`);
    }
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      if (isPublisherJob(jobId)) continue;
      assert.notEqual(job.permissions && job.permissions.contents, 'write', `${name}: ${jobId} must not write repository contents`);
    }
  }
});

test('build and pack steps never receive a repository token', () => {
  for (const name of RELEASE_WORKFLOWS) {
    const { workflow } = loadWorkflow(name);
    const packSteps = [];
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps || []) {
        if (/electron-builder/.test(String(step.run || ''))) packSteps.push({ jobId, step });
        if (isPublisherJob(jobId)) continue;
        const tokenKeys = Object.keys(step.env || {}).filter((key) => /TOKEN/i.test(key));
        if (tokenKeys.length) {
          assert.equal(step.name, TOKEN_PREPARE_STEP, `${name}: ${jobId} step "${step.name || 'unnamed'}" is the only build step allowed a repository token`);
          assert.equal(step.env.GITHUB_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
          assert.equal(tokenKeys.length, 1, `${name}: the pre-download step receives only GITHUB_TOKEN`);
          assert.match(String(step.run || ''), /prepareWhisperRuntime/, `${name}: the token step only provisions the whisper runtime`);
          assert.doesNotMatch(String(step.run || ''), /electron-builder|before-pack|beforePack/, `${name}: the token step must not run pack hooks`);
        }
        assert.doesNotMatch(String(step.run || ''), /secrets\.GITHUB_TOKEN|github\.token/, `${name}: ${jobId} step "${step.name || 'unnamed'}" must not reference a token`);
      }
    }
    assert.ok(packSteps.length > 0, `${name} still runs electron-builder`);
    for (const { jobId, step } of packSteps) {
      assert.equal(step.env && step.env.GITHUB_TOKEN, undefined, `${name}: ${jobId} electron-builder step must not receive GITHUB_TOKEN`);
      assert.equal(step.env && step.env.GH_TOKEN, undefined, `${name}: ${jobId} electron-builder step must not receive GH_TOKEN`);
    }
  }
});

test('Windows and Linux release builds pre-download the pinned whisper runtime outside pack hooks', () => {
  for (const [name, target] of Object.entries(RUNTIME_TARGETS)) {
    const { workflow } = loadWorkflow(name);
    const buildId = Object.keys(workflow.jobs).find((jobId) => !isPublisherJob(jobId));
    const steps = workflow.jobs[buildId].steps || [];
    const prepareIndex = steps.findIndex((step) => step.name === TOKEN_PREPARE_STEP);
    const builderIndex = steps.findIndex((step) => /electron-builder/.test(String(step.run || '')));
    assert.ok(prepareIndex >= 0, `${name} pre-downloads the whisper.cpp runtime`);
    assert.ok(builderIndex > prepareIndex, `${name} runs the pre-download before electron-builder`);
    const prepare = steps[prepareIndex];
    assert.equal(prepare.env && prepare.env.GITHUB_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
    assert.equal(prepare.env && prepare.env.WHISPER_PLATFORM, target.platform);
    assert.equal(prepare.env && prepare.env.WHISPER_ARCH, target.arch);
    assert.match(String(prepare.run || ''), /prepareWhisperRuntime/);
    assert.doesNotMatch(String(prepare.run || ''), /electron-builder/);
    const builder = steps[builderIndex];
    assert.equal(builder.env && builder.env.GITHUB_TOKEN, undefined);
    assert.equal(builder.env && builder.env.GH_TOKEN, undefined);
  }
  for (const name of ['build-macos-unsigned.yml', 'release-macos.yml']) {
    const { workflow } = loadWorkflow(name);
    const buildId = Object.keys(workflow.jobs).find((jobId) => !isPublisherJob(jobId));
    for (const step of workflow.jobs[buildId].steps || []) {
      for (const key of Object.keys(step.env || {})) {
        assert.doesNotMatch(key, /TOKEN/i, `${name} macOS builds need no repository token (${key})`);
      }
    }
  }
});

test('dispatch tag inputs reach shell steps through env, never raw expression interpolation', () => {
  for (const name of RELEASE_WORKFLOWS) {
    const { workflow } = loadWorkflow(name);
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps || []) {
        assert.doesNotMatch(String(step.run || ''), /\$\{\{\s*inputs\./, `${name}: ${jobId} step "${step.name || 'unnamed'}" interpolates an input into shell text`);
      }
    }
  }
});

test('unsigned attach jobs pass the tag via env and verify it against the package version', () => {
  for (const name of UNSIGNED) {
    const { workflow } = loadWorkflow(name);
    const attach = workflow.jobs['attach-release'];
    assert.ok(attach, `${name} has an attach-release job`);
    assert.equal(attach.needs, 'build');
    assert.match(String(attach.if || ''), /inputs\.tag != ''/);
    const attachStep = (attach.steps || []).find((step) => /gh release upload/.test(String(step.run || '')));
    assert.ok(attachStep, `${name} attach job uploads assets`);
    assert.equal(attachStep.env && attachStep.env.TAG, '${{ inputs.tag }}');
    assert.match(attachStep.run, /gh release view "\$TAG" --repo "\$GITHUB_REPOSITORY"/);
    assert.match(attachStep.run, /gh release upload "\$TAG" dist\/\* --repo "\$GITHUB_REPOSITORY" --clobber/);

    const guard = (workflow.jobs.build.steps || []).find((step) => step.name === 'Verify tag matches package version');
    assert.ok(guard, `${name} verifies the dispatch tag before building`);
    assert.equal(guard.env && guard.env.TAG, '${{ inputs.tag }}');
    assert.match(guard.run, /test "\$TAG" = "v\$\(node -p /);
  }
});

test('signed publish jobs pass the resolved release tag via env and quote it', () => {
  for (const name of SIGNED) {
    const { workflow } = loadWorkflow(name);
    const publishId = Object.keys(workflow.jobs).find(isPublisherJob);
    const publish = workflow.jobs[publishId];
    const step = (publish.steps || []).find((entry) => /gh release create/.test(String(entry.run || '')));
    assert.ok(step, `${name} publish job creates the release`);
    assert.equal(step.env && step.env.RELEASE_TAG, '${{ inputs.tag || github.ref_name }}');
    assert.match(step.run, /TAG="\$RELEASE_TAG"/);
    assert.match(step.run, /gh release create "\$TAG" --repo "\$GITHUB_REPOSITORY"/);
    assert.match(step.run, /gh release upload "\$TAG" dist\/\* --repo "\$GITHUB_REPOSITORY" --clobber/);

    const guard = (workflow.jobs[Object.keys(workflow.jobs).find((jobId) => !isPublisherJob(jobId))].steps || [])
      .find((entry) => entry.name === 'Verify tag matches package version');
    assert.ok(guard, `${name} verifies the tag matches package.json`);
    assert.equal(guard.env && guard.env.RELEASE_TAG, '${{ inputs.tag || github.ref_name }}');
    assert.match(guard.run, /test "\$RELEASE_TAG" = "v\$\(node -p /);
  }
});
