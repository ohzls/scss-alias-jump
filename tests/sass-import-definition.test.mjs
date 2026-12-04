import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const providerPath = fileURLToPath(new URL('../dist/providers/definitionProvider.js', import.meta.url));
const probe = String.raw`
  const { stat } = require('node:fs/promises');
  const { readFileSync, writeSync } = require('node:fs');
  const Module = require('node:module');
  const { join } = require('node:path');
  const { root, line, columns, providerPath } = JSON.parse(readFileSync(0, 'utf8'));

  class Range {
    constructor(startLine, startCharacter, endLine, endCharacter) {
      this.start = { line: startLine, character: startCharacter };
      this.end = { line: endLine, character: endCharacter };
    }
  }

  const file = fsPath => ({ scheme: 'file', fsPath });
  const folder = { name: 'app', uri: file(root) };
  const FileType = { File: 1, Directory: 2 };
  const workspace = {
    workspaceFolders: [folder],
    getWorkspaceFolder: () => folder,
    getConfiguration: () => ({ get: () => undefined }),
    fs: { async stat(uri) { const found = await stat(uri.fsPath); return { type: found.isDirectory() ? FileType.Directory : FileType.File }; } },
  };

  const load = Module._load;
  Module._load = function (request, ...args) {
    return request === 'vscode'
      ? { workspace, Uri: { file }, Range, FileType }
      : load.call(this, request, ...args);
  };
  const { ScssAliasDefinitionProvider } = require(providerPath);
  Module._load = load;

  const provider = new ScssAliasDefinitionProvider({ appendLine() {} });
  const document = {
    uri: file(join(root, 'src', 'navigation.scss')),
    languageId: 'scss',
    lineAt: () => ({ text: line }),
    getText: () => line,
    getWordRangeAtPosition: () => null,
  };
  const token = { isCancellationRequested: false };

  async function run() {
    const results = [];
    for (const character of columns) {
      writeSync(1, 'entered ' + character + '\n');
      const result = await provider.provideDefinition(document, { line: 0, character }, token);
      results.push(result);
    }
    process.stdout.write(JSON.stringify(results));
  }

  run().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
`;

function runProbe(t, line, columns, additionalFiles = []) {
  const root = mkdtempSync(join(tmpdir(), 'scss-import-definition-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src'));
  for (const name of ['first', 'second', 'commented']) {
    writeFileSync(join(root, 'src', name + '.scss'), '');
  }

  for (const name of additionalFiles) writeFileSync(join(root, 'src', name), '');

  const result = spawnSync(process.execPath, ['-e', probe], {
    input: JSON.stringify({ root, line, columns, providerPath }),
    encoding: 'utf8',
    timeout: 1600,
  });
  assert.ifError(result.error && new Error(
    'Provider watchdog: ' + result.error.code + '\n' + result.stdout,
  ));
  assert.equal(result.status, 0, result.stderr);
  return { root, destinations: JSON.parse(result.stdout.split('\n').at(-1)) };
}

function assertImportLink(root, result, line, name) {
  assert.equal(result.length, 1);
  const [link] = result;
  const start = line.indexOf('@/' + name);
  assert.deepEqual(link.targetUri, { scheme: 'file', fsPath: join(root, 'src', name + '.scss') });
  assert.deepEqual(link.originSelectionRange, {
    start: { line: 0, character: start },
    end: { line: 0, character: start + 2 + name.length },
  });
}

for (const outsideToken of ['@use', 'as theme']) {
  it('returns no definition with the cursor on ' + outsideToken + ' outside the import path', t => {
    const line = "@use '@/first' as theme;";
    const { destinations } = runProbe(t, line, [line.indexOf(outsideToken) + 1]);
    assert.deepEqual(destinations, [null]);
  });
}

for (const order of [['first', 'second'], ['second', 'first']]) {
  it('pairs each same-line import with its own target and origin when visiting ' + order.join(' then '), t => {
    const line = "@use '@/first' as first; @use '@/second' as second;";
    const columns = order.map(name => line.indexOf('@/' + name) + 2);
    const { root, destinations } = runProbe(t, line, columns);
    order.forEach((name, index) => assertImportLink(root, destinations[index], line, name));
  });
}

for (const directive of ['@use', '@forward', '@import']) {
  it('resolves a single ' + directive + ' path without jumping through a line comment or missing path', t => {
    const line = directive + " '@/first'; " + directive + " '@/missing'; // " + directive + " '@/commented';";
    const columns = ['@/first', '@/missing', '@/commented'].map(name => line.indexOf(name) + 2);
    const { root, destinations } = runProbe(t, line, columns);
    assertImportLink(root, destinations[0], line, 'first');
    assert.deepEqual(destinations.slice(1), [null, null]);
  });
}

it('navigates to an explicitly requested Sass extension when the SCSS sibling also exists', t => {
  const line = "@use '@/first.sass';";
  const { root, destinations } = runProbe(t, line, [line.indexOf('first')], ['first.sass']);
  assert.equal(destinations[0]?.[0]?.targetUri.fsPath, join(root, 'src', 'first.sass'));
});
