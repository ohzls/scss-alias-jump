import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/publish-vscode-extension.yml', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');
const jobs = workflow.slice(workflow.indexOf('\njobs:'));

function job(name) {
  const lines = jobs.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  assert.notEqual(start, -1, `expected a separate ${name} job`);
  const end = lines.findIndex((line, index) => index > start && /^ {2}[\w-]+:/.test(line));
  return lines.slice(start, end < 0 ? lines.length : end).join('\n');
}

test('dry runs build without an OIDC identity and only real releases reach the publisher', () => {
  const build = job('build');
  const publish = job('publish');
  assert.match(workflow, /dry_run:[\s\S]*?type: boolean\n\s+default: true/);
  assert.doesNotMatch(workflow.slice(0, workflow.indexOf('jobs:')) + build, /id-token:\s*write/);
  assert.match(publish, /id-token:\s*write/);
  assert.match(publish, /needs: build/);
  assert.match(publish, /needs\.build\.result == 'success'/);
  assert.match(publish, /if: .*github\.event_name == 'push'.*inputs\.dry_run == false/);
  assert.doesNotMatch(workflow, /secrets\.VSCE_PAT/);
});

test('build validates the exact tag and commit before running tagged source', () => {
  const build = job('build');
  assert.match(build, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /expected_commit:[\s\S]*?required: true/);
  assert.match(build, /refs\/tags\//);
  const gate = build.indexOf('name: Confirm release commit and version');
  const install = build.indexOf('run: npm ci');
  assert.ok(gate >= 0 && install > gate);
  assert.match(build.slice(gate, install), /actual_commit.*EXPECTED_COMMIT|EXPECTED_COMMIT.*actual_commit/);
  assert.match(build.slice(gate, install), /package\.json/);
});

test('publish verifies the same-run VSIX before calling the pinned OIDC publisher', () => {
  const publish = job('publish');
  const validation = publish.indexOf('name: Verify release VSIX');
  const upload = publish.indexOf('vsce publish --oidc --packagePath');
  assert.ok(validation >= 0 && upload > validation);
  assert.match(publish, /uses: actions\/download-artifact@/);
  assert.match(publish.slice(validation, upload), /sha256/);
  assert.match(publish.slice(validation, upload), /extension\/package\.json/);
  assert.match(publish, /--package=@vscode\/vsce@4\.1\.1/);
  assert.doesNotMatch(publish, /actions\/checkout|npm ci|npm run/);
});
