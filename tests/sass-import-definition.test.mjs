import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const providerPath = fileURLToPath(new URL('../dist/providers/definitionProvider.js', import.meta.url));
const probe = String.raw`
  const { readFile, stat } = require('node:fs/promises');
  const { readFileSync, writeSync } = require('node:fs');
  const Module = require('node:module');
  const { join } = require('node:path');
  const { root, line, columns, providerPath, aliases } = JSON.parse(readFileSync(0, 'utf8'));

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
    getConfiguration: () => ({ get: key => key === 'scssAliasJump.aliases' ? aliases : undefined }),
    fs: {
      readFile: uri => readFile(uri.fsPath),
      async stat(uri) {
        const found = await stat(uri.fsPath);
        return { type: found.isDirectory() ? FileType.Directory : FileType.File, size: found.size };
      },
    },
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
    lineAt: n => ({ text: line.split(/\r?\n/)[n] }),
    offsetAt: pos => line.split('\n').slice(0, pos.line).reduce((sum, s) => sum + s.length + 1, pos.character),
    getText: () => line,
    getWordRangeAtPosition: () => null,
  };
  const token = { isCancellationRequested: false };

  async function run() {
    const results = [];
    for (const offset of columns) {
      writeSync(1, 'entered ' + offset + '\n');
      const prefix = line.slice(0, offset).split('\n');
      const result = await provider.provideDefinition(document, { line: prefix.length - 1, character: prefix.at(-1).length }, token);
      results.push(result);
    }
    process.stdout.write(JSON.stringify(results));
  }

  run().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
`;

function runProbe(t, line, columns, additionalFiles = [], { files = {}, aliases } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'scss-import-definition-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src'));
  for (const name of ['first', 'second', 'commented']) {
    writeFileSync(join(root, 'src', name + '.scss'), '');
  }

  for (const name of additionalFiles) writeFileSync(join(root, 'src', name), '');
  for (const [name, content] of Object.entries(files)) {
    const filePath = join(root, name);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }

  const result = spawnSync(process.execPath, ['-e', probe], {
    input: JSON.stringify({ root, line, columns, providerPath, aliases }),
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

it('resolves each comma-separated Sass import to its own origin and target', t => {
  const text = "@import '@/first', \"@/second\";";
  const { root, destinations } = runProbe(t, text, [text.indexOf('second'), text.indexOf('first')]);
  assertImportLink(root, destinations[0], text, 'second');
  assertImportLink(root, destinations[1], text, 'first');
});

for (const directive of ['@use', '@forward', '@import']) {
  it('keeps the definition range on the path line after ' + directive, t => {
    const text = directive + "\r\n  '@/first';";
    const { root, destinations } = runProbe(t, text, [text.indexOf('first')]);
    const link = destinations[0]?.[0];
    assert.equal(link?.targetUri.fsPath, join(root, 'src', 'first.scss'));
    assert.deepEqual(link.originSelectionRange, {
      start: { line: 1, character: 3 }, end: { line: 1, character: 10 },
    });
  });
}

it('skips import examples in block comments and strings and resumes after them', t => {
  const text = "/*\n@use '@/commented';\n*/ .a { content: \"@import '@/first'\"; } @use '@/second';";
  const { root, destinations } = runProbe(t, text, ['commented', 'first', 'second'].map(s => text.indexOf(s)));
  assert.deepEqual(destinations.slice(0, 2), [null, null]);
  assert.equal(destinations[2]?.[0]?.targetUri.fsPath, join(root, 'src', 'second.scss'));
});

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

const sharedImport = '@scss/_base/__reset';
const sharedUse = `@use '${sharedImport}' as *;`;

it('opens the Vite Sass alias without running its configuration or skipping Sass partial lookup', t => {
  const line = "@use '@styles/reset' as *;";
  const { root, destinations } = runProbe(t, line, [line.indexOf('reset')], [], {
    files: {
      'vite.config.js': [
        "import { writeFileSync } from 'node:fs';",
        "import path from 'node:path';",
        "writeFileSync(path.resolve(__dirname, 'config-executed'), 'unexpected');",
        "export default { resolve: { alias: { '@styles': path.resolve(__dirname, 'styles') } } };",
      ].join('\n'),
      'styles/_reset.scss': '',
    },
  });
  assert.equal(destinations[0]?.[0]?.targetUri.fsPath, join(root, 'styles', '_reset.scss'));
  assert.equal(existsSync(join(root, 'config-executed')), false);
});

it('keeps the manual Sass alias authoritative over the Vite alias', t => {
  const { root, destinations } = runProbe(t, sharedUse, [sharedUse.indexOf('__reset')], [], {
    aliases: { '@scss': '${workspaceFolder}/manual' },
    files: {
      'vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'vite-styles') } } };",
      'manual/_base/__reset.scss': '',
      'vite-styles/_base/__reset.scss': '',
    },
  });
  assert.equal(destinations[0]?.[0]?.targetUri.fsPath, join(root, 'manual', '_base', '__reset.scss'));
});

it('declines the vendored Sass fallback when the selected Vite alias is indeterminate', t => {
  const { destinations } = runProbe(t, sharedUse, [sharedUse.indexOf('__reset')], [], {
    files: {
      'vite.config.js': "export default { resolve: { alias: [{ find: '@scss', replacement: process.env.SCSS_ROOT }] } };",
      'vendor/_assets/scss/_base/__reset.scss': '',
    },
  });
  assert.deepEqual(destinations, [null]);
});

it('preserves relative Sass imports even when the Vite config is unsupported', t => {
  const line = "@use './first';";
  const { root, destinations } = runProbe(t, line, [line.indexOf('first')], [], {
    files: { 'vite.config.js': 'export default configureViteDynamically();' },
  });
  assert.equal(destinations[0]?.[0]?.targetUri.fsPath, join(root, 'src', 'first.scss'));
});

it('falls back to vendored Sass defaults when the Vite config has no matching alias', t => {
  const { root, destinations } = runProbe(t, sharedUse, [sharedUse.indexOf('__reset')], [], {
    files: {
      'vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@other': path.resolve(__dirname, 'other') } } };",
      'vendor/_assets/scss/_base/__reset.scss': '',
    },
  });
  assert.equal(destinations[0]?.[0]?.targetUri.fsPath, join(root, 'vendor', '_assets', 'scss', '_base', '__reset.scss'));
});

it('does not fall back when a manual alias or proven Vite alias target is missing', t => {
  const manualMissing = runProbe(t, sharedUse, [sharedUse.indexOf('__reset')], [], {
    aliases: { '@scss': '${workspaceFolder}/missing' },
    files: {
      'vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'vite-styles') } } };",
      'vite-styles/_base/__reset.scss': '',
      'vendor/_assets/scss/_base/__reset.scss': '',
    },
  });
  assert.deepEqual(manualMissing.destinations, [null]);

  const viteMissing = runProbe(t, sharedUse, [sharedUse.indexOf('__reset')], [], {
    files: {
      'vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'missing') } } };",
      'vendor/_assets/scss/_base/__reset.scss': '',
    },
  });
  assert.deepEqual(viteMissing.destinations, [null]);
});

it('preserves local Sass paths, missing local targets, bare misses, and manual overrides across Vite configs', t => {
  const localFiles = {
    'src/_local.scss': '',
    '_local.scss': '',
    'styles/_local.scss': '',
    'src/bare.scss': '',
    'vite-styles/local.scss': '',
    'manual/local.scss': '',
  };
  const line = "@use './local'; @use '../local'; @use '/styles/local'; @use 'bare'; @use './missing';";
  const columns = [
    line.indexOf('./local') + 2,
    line.indexOf('../local') + 3,
    line.indexOf('/styles/local') + 8,
    line.indexOf("'bare'") + 2,
    line.indexOf('./missing') + 2,
  ];

  const matchingVite = runProbe(t, line, columns, [], {
    files: {
      ...localFiles,
      'vite.config.js': [
        "import path from 'node:path';",
        'export default { resolve: { alias: [',
        "  { find: './local', replacement: path.resolve(__dirname, 'vite-styles/local') },",
        "  { find: '../local', replacement: path.resolve(__dirname, 'vite-styles/local') },",
        "  { find: '/styles/local', replacement: path.resolve(__dirname, 'vite-styles/local') },",
        '] } };',
      ].join('\n'),
    },
  });
  assert.equal(matchingVite.destinations[0]?.[0]?.targetUri.fsPath, join(matchingVite.root, 'src', '_local.scss'));
  assert.equal(matchingVite.destinations[1]?.[0]?.targetUri.fsPath, join(matchingVite.root, '_local.scss'));
  assert.equal(matchingVite.destinations[2]?.[0]?.targetUri.fsPath, join(matchingVite.root, 'styles', '_local.scss'));
  assert.equal(matchingVite.destinations[3], null);
  assert.equal(matchingVite.destinations[4], null);

  const unsupportedVite = runProbe(t, line, columns, [], {
    files: {
      ...localFiles,
      'vite.config.js': 'export default configureViteDynamically();',
    },
  });
  assert.equal(unsupportedVite.destinations[0]?.[0]?.targetUri.fsPath, join(unsupportedVite.root, 'src', '_local.scss'));
  assert.equal(unsupportedVite.destinations[1]?.[0]?.targetUri.fsPath, join(unsupportedVite.root, '_local.scss'));
  assert.equal(unsupportedVite.destinations[2]?.[0]?.targetUri.fsPath, join(unsupportedVite.root, 'styles', '_local.scss'));
  assert.equal(unsupportedVite.destinations[3], null);
  assert.equal(unsupportedVite.destinations[4], null);

  const manualLine = "@use './local';";
  const manualOverride = runProbe(t, manualLine, [manualLine.indexOf('local')], [], {
    aliases: { './local': '${workspaceFolder}/manual/local' },
    files: {
      ...localFiles,
      'vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { './local': path.resolve(__dirname, 'vite-styles/local') } } };",
    },
  });
  assert.equal(manualOverride.destinations[0]?.[0]?.targetUri.fsPath, join(manualOverride.root, 'manual', 'local.scss'));
});

it('handles paired-slash normalization, Rollup $$ replacements, and unknown trailing-slash replacements on disk', t => {
  const baseFiles = {
    'single$dollar/_base/__reset.scss': '',
    'single$$dollar/_base/__reset.scss': '',
    'second/_base/__reset.scss': '',
    'vendor/_assets/scss/_base/__reset.scss': '',
  };

  const pairedRoot = mkdtempSync(join(tmpdir(), 'scss-import-paired-'));
  t.after(() => rmSync(pairedRoot, { recursive: true, force: true }));
  mkdirSync(join(pairedRoot, 'src'));
  for (const [name, content] of Object.entries(baseFiles)) {
    const filePath = join(pairedRoot, name);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }
  const pairedTarget = join(pairedRoot, 'single$$dollar') + '/';
  writeFileSync(join(pairedRoot, 'vite.config.js'), [
    "import path from 'node:path';",
    'export default { resolve: { alias: [',
    `  { find: '@scss/', replacement: ${JSON.stringify(pairedTarget)} },`,
    "  { find: '@scss', replacement: path.resolve(__dirname, 'second') },",
    '] } };',
  ].join('\n'));
  const pairedRes = spawnSync(process.execPath, ['-e', probe], {
    input: JSON.stringify({ root: pairedRoot, line: sharedUse, columns: [sharedUse.indexOf('__reset')], providerPath }),
    encoding: 'utf8',
    timeout: 1600,
  });
  assert.equal(pairedRes.status, 0, pairedRes.stderr);
  const pairedDest = JSON.parse(pairedRes.stdout.split('\n').at(-1));
  assert.equal(pairedDest[0]?.[0]?.targetUri.fsPath, join(pairedRoot, 'single$dollar', '_base', '__reset.scss'));

  const unpaired = runProbe(t, sharedUse, [sharedUse.indexOf('__reset')], [], {
    files: {
      ...baseFiles,
      'vite.config.js': [
        "import path from 'node:path';",
        'export default { resolve: { alias: [',
        "  { find: '@scss/', replacement: path.resolve(__dirname, 'wrong') },",
        "  { find: '@scss', replacement: path.resolve(__dirname, 'second') },",
        '] } };',
      ].join('\n'),
    },
  });
  assert.equal(unpaired.destinations[0]?.[0]?.targetUri.fsPath, join(unpaired.root, 'second', '_base', '__reset.scss'));

  const unknownTrailing = runProbe(t, sharedUse, [sharedUse.indexOf('__reset')], [], {
    files: {
      ...baseFiles,
      'vite.config.js': [
        "import path from 'node:path';",
        'export default { resolve: { alias: [',
        "  { find: '@scss/', replacement: process.env.UNKNOWN },",
        "  { find: '@scss', replacement: path.resolve(__dirname, 'second') },",
        '] } };',
      ].join('\n'),
    },
  });
  assert.deepEqual(unknownTrailing.destinations, [null]);
});

it('uses Vite config discovery order and blocks lower-priority configs when the selected config is unsupported', t => {
  const tsOnly = runProbe(t, sharedUse, [sharedUse.indexOf('__reset')], [], {
    files: {
      'vite.config.ts': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'ts-styles') } } };",
      'ts-styles/_base/__reset.scss': '',
    },
  });
  assert.equal(tsOnly.destinations[0]?.[0]?.targetUri.fsPath, join(tsOnly.root, 'ts-styles', '_base', '__reset.scss'));

  const blockedLower = runProbe(t, sharedUse, [sharedUse.indexOf('__reset')], [], {
    files: {
      'vite.config.js': 'export default invalid(',
      'vite.config.ts': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'ts-styles') } } };",
      'ts-styles/_base/__reset.scss': '',
      'vendor/_assets/scss/_base/__reset.scss': '',
    },
  });
  assert.deepEqual(blockedLower.destinations, [null]);
});

it('handles multi-root isolation, virtual Vue backing paths, cancellation, cache reset, document links, and Sass module variables', t => {
  const root = mkdtempSync(join(tmpdir(), 'scss-vite-entry-points-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const files = {
    'unrelated/vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'decoy') } } };",
    'unrelated/decoy/_base/__reset.scss': '',
    'app/vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'one') } } };",
    'app/one/_base/__reset.scss': '$accent: #123456;\n',
    'app/two/_base/__reset.scss': '$accent: #654321;\n',
    'app/vendor/_assets/scss/_base/__reset.scss': '$accent: #000000;\n',
    'app/src/main.scss': "@use '@scss/_base/__reset' as reset;\n.a { color: reset.$accent; }\n",
    'app/src/App.vue': "<template><div/></template>\n<style lang=\"scss\">\n@use '@scss/_base/__reset' as *;\n</style>\n",
  };
  for (const [name, content] of Object.entries(files)) {
    const filePath = join(root, name);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }

  const distDir = fileURLToPath(new URL('../dist', import.meta.url));
  const script = String.raw`
    const assert = require('node:assert/strict');
    const { readFileSync, writeFileSync } = require('node:fs');
    const { readFile, stat } = require('node:fs/promises');
    const Module = require('node:module');
    const { join } = require('node:path');
    const { root, distDir } = JSON.parse(readFileSync(0, 'utf8'));

    class Position {
      constructor(line, character) { this.line = line; this.character = character; }
    }
    class Range {
      constructor(startLineOrPos, startCharOrPos, endLine, endChar) {
        if (typeof startLineOrPos === 'number') {
          this.start = new Position(startLineOrPos, startCharOrPos);
          this.end = new Position(endLine, endChar);
        } else {
          this.start = startLineOrPos;
          this.end = startCharOrPos;
        }
      }
    }
    class Location { constructor(uri, position) { this.uri = uri; this.range = { start: position }; } }
    class DocumentLink { constructor(range, target) { this.range = range; this.target = target; } }
    class CancellationError extends Error {}

    const file = fsPath => ({ scheme: 'file', fsPath, toString: () => 'file://' + fsPath });
    const appDir = join(root, 'app');
    const unrelatedDir = join(root, 'unrelated');
    const folders = [{ name: 'unrelated', uri: file(unrelatedDir) }, { name: 'app', uri: file(appDir) }];
    const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };
    const workspace = {
      workspaceFolders: folders,
      getWorkspaceFolder: uri => folders.find(f => uri.fsPath && uri.fsPath.startsWith(f.uri.fsPath + '/')),
      getConfiguration: () => ({ get: () => undefined }),
      fs: {
        readFile: uri => readFile(uri.fsPath),
        async stat(uri) {
          const found = await stat(uri.fsPath);
          return { type: found.isDirectory() ? FileType.Directory : FileType.File, size: found.size };
        },
      },
    };
    const vscode = { workspace, Uri: { file }, Position, Range, Location, DocumentLink, FileType, CancellationError };
    const load = Module._load;
    Module._load = function (request, ...args) {
      return request === 'vscode' ? vscode : load.call(this, request, ...args);
    };
    const { resolveSassAliasToAbsolute } = require(join(distDir, 'aliasResolve.js'));
    const { clearScssAliasJumpCaches } = require(join(distDir, 'cacheReset.js'));
    const { ScssAliasDocumentLinkProvider } = require(join(distDir, 'providers/documentLinkProvider.js'));
    const { resolveSassModuleFromUse, findVariableDefinitionInModule } = require(join(distDir, 'sassModule.js'));
    Module._load = load;

    (async () => {
      const appMainPath = join(appDir, 'src', 'main.scss');
      const appMainUri = file(appMainPath);
      const token = { isCancellationRequested: false };

      // 1. Multi-root isolation
      const multiAbs = await resolveSassAliasToAbsolute('@scss/_base/__reset', appMainPath, {}, appMainUri, token);
      assert.equal(multiAbs, join(appDir, 'one', '_base', '__reset'));

      // 2. Virtual Vue backing context
      const appVuePath = join(appDir, 'src', 'App.vue');
      const vueVirtualUri = {
        scheme: 'vue-semantic-doc',
        fsPath: '/virtual/App.vue',
        path: '/virtual/App.vue',
        query: 'file=' + encodeURIComponent(appVuePath) + '&type=style',
        toString: () => 'vue-semantic-doc:///virtual/App.vue',
      };
      const linkProvider = new ScssAliasDocumentLinkProvider({ appendLine() {} });
      const vueText = "@use '@scss/_base/__reset' as *;\n";
      const vueDoc = {
        uri: vueVirtualUri,
        fileName: '/virtual/App.vue',
        languageId: 'scss',
        getText: () => vueText,
        positionAt: offset => new Position(0, offset),
        offsetAt: pos => pos.character,
      };
      const vueLinks = await linkProvider.provideDocumentLinks(vueDoc, token);
      assert.ok(vueLinks.some(l => l.target?.fsPath === join(appDir, 'one', '_base', '__reset.scss')));

      // 3. Cancellation check does not fall back to vendor
      const cancelled = await resolveSassAliasToAbsolute('@scss/_base/__reset', appMainPath, {}, appMainUri, { isCancellationRequested: true });
      assert.equal(cancelled, null);

      // 4. DocumentLinkProvider on regular SCSS
      const mainText = readFileSync(appMainPath, 'utf8');
      const mainDoc = {
        uri: appMainUri,
        fileName: appMainPath,
        languageId: 'scss',
        getText: () => mainText,
        lineAt: lineNo => ({ text: mainText.split('\n')[lineNo] ?? '' }),
        positionAt: offset => {
          const prefix = mainText.slice(0, offset);
          const lines = prefix.split('\n');
          return new Position(lines.length - 1, lines.at(-1).length);
        },
        offsetAt: pos => {
          const lines = mainText.split('\n').slice(0, pos.line);
          return lines.reduce((sum, l) => sum + l.length + 1, 0) + pos.character;
        },
      };
      const docLinks = await linkProvider.provideDocumentLinks(mainDoc, token);
      assert.ok(docLinks.some(l => l.target?.fsPath === join(appDir, 'one', '_base', '__reset.scss')));

      // 5. Sass module variable lookup via Vite-aliased @use
      const modUri = await resolveSassModuleFromUse('@scss/_base/__reset', mainDoc, token);
      assert.equal(modUri?.fsPath, join(appDir, 'one', '_base', '__reset.scss'));
      const varLoc = await findVariableDefinitionInModule(modUri, 'accent', new Set(), token);
      assert.equal(varLoc?.uri.fsPath, join(appDir, 'one', '_base', '__reset.scss'));
      assert.deepEqual(varLoc?.range.start, new Position(0, 0));

      // 6. Config edit + manual cache reset
      const cfgPath = join(appDir, 'vite.config.js');
      writeFileSync(cfgPath, readFileSync(cfgPath, 'utf8').replace("'one'", "'two'"));
      clearScssAliasJumpCaches('manual-command');
      const updatedAbs = await resolveSassAliasToAbsolute('@scss/_base/__reset', appMainPath, {}, appMainUri, token);
      assert.equal(updatedAbs, join(appDir, 'two', '_base', '__reset'));
    })().catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  `;

  const result = spawnSync(process.execPath, ['-e', script], {
    input: JSON.stringify({ root, distDir }),
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

it('resolves static CommonJS vite.config.cjs aliases without executing side effects', t => {
  const { root, destinations } = runProbe(t, sharedUse, [sharedUse.indexOf('__reset')], [], {
    files: {
      'vite.config.cjs': [
        "const fs = require('node:fs');",
        "const { resolve } = require('node:path');",
        "const { defineConfig } = require('vite');",
        "fs.writeFileSync(resolve(__dirname, 'cjs-executed'), 'unexpected');",
        "const TARGET = resolve(__dirname, 'cjs-styles');",
        'module.exports = defineConfig(() => ({ resolve: { alias: { "@scss": TARGET } } }));',
      ].join('\n'),
      'cjs-styles/_base/__reset.scss': '',
    },
  });
  assert.equal(destinations[0]?.[0]?.targetUri.fsPath, join(root, 'cjs-styles', '_base', '__reset.scss'));
  assert.equal(existsSync(join(root, 'cjs-executed')), false);
});

const nestedHarnessPrelude = String.raw`
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const fsp = require('node:fs/promises');
  const Module = require('node:module');
  const path = require('node:path');
  const { root, distDir, config } = JSON.parse(fs.readFileSync(0, 'utf8'));

  class Position {
    constructor(line, character) { this.line = line; this.character = character; }
  }
  class Range {
    constructor(a, b, c, d) {
      if (typeof a === 'number') {
        this.start = new Position(a, b);
        this.end = new Position(c, d);
      } else {
        this.start = a;
        this.end = b;
      }
    }
  }
  class Location { constructor(uri, pos) { this.uri = uri; this.range = new Range(pos, pos); } }
  class DocumentLink { constructor(range, target) { this.range = range; this.target = target; } }
  class Selection { constructor(a, b) { this.anchor = a; this.active = b || a; } }
  class CancellationError extends Error {}
  const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };
  const file = fsPath => ({ scheme: 'file', fsPath, path: fsPath, toString: () => 'file://' + fsPath });

  function makeDoc(fsPath, docText, { uri, languageId = 'scss' } = {}) {
    const docLines = docText.split(/\r?\n/);
    return {
      uri: uri || file(fsPath),
      fileName: uri ? uri.fsPath : fsPath,
      languageId,
      getText(range) {
        if (!range) return docText;
        const lineStr = docLines[range.start.line] || '';
        return lineStr.slice(range.start.character, range.end.character);
      },
      lineAt: n => ({ text: docLines[n] || '' }),
      getWordRangeAtPosition(pos, regex) {
        const l = docLines[pos.line] || '';
        const re = regex ? new RegExp(regex.source, regex.flags.replace('g', '')) : /[\w-]+/;
        const gRe = new RegExp(re.source, 'g');
        let m;
        while ((m = gRe.exec(l))) {
          if (pos.character >= m.index && pos.character <= m.index + m[0].length) {
            return new Range(pos.line, m.index, pos.line, m.index + m[0].length);
          }
        }
        return undefined;
      },
      positionAt(offset) {
        const pre = docText.slice(0, offset).split('\n');
        return new Position(pre.length - 1, pre[pre.length - 1].length);
      },
      offsetAt: pos => docLines.slice(0, pos.line).reduce((s, l) => s + l.length + 1, 0) + pos.character,
    };
  }
`;

function createTreeFixture(t, prefix, files) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const filePath = join(root, name);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }
  return root;
}

function runNestedProbe(root, config, body, timeout = 5000) {
  const distDir = fileURLToPath(new URL('../dist', import.meta.url));
  const script = `${nestedHarnessPrelude}\n(async () => {\n${body}\n})().catch(error => { console.error(error); process.exitCode = 1; });`;
  const result = spawnSync(process.execPath, ['-e', script], {
    input: JSON.stringify({ root, distDir, config }),
    encoding: 'utf8',
    timeout,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

it('resolves nested monorepo Vite aliases across Definition, DocumentLink, Sass module var, openImportUnderCursor, and virtual Vue URIs', t => {
  const root = createTreeFixture(t, 'scss-nested-monorepo-', {
    'aacaidss_front_user/vite.config.js': [
      "import { fileURLToPath, URL } from 'node:url';",
      "import path from 'node:path';",
      "export default { resolve: { alias: [",
      "  { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },",
      "  { find: '@scss', replacement: path.resolve(__dirname, '../_assets/scss') },",
      '] } };',
    ].join('\n'),
    'aacaidss_front_user/src/assets/css/scss/_base.scss': [
      "// header",
      "/* comment */",
      "@use './local' as *;",
      "@use '@scss/_base/__reset' as *;",
    ].join('\n') + '\n',
    'aacaidss_front_user/src/assets/css/scss/_local.scss': '',
    'aacaidss_front_user/src/assets/css/scss/_module_var.scss': [
      "@use '@scss/_base/__reset' as reset;",
      '.probe { content: reset.$project-style; }',
    ].join('\n') + '\n',
    'aacaidss_front_user/src/App.vue': "<template><div/></template>\n<style lang=\"scss\">\n@use '@scss/_base/__reset' as *;\n</style>\n",
    '_assets/scss/_base/__reset.scss': [
      '// reset',
      ':root {',
      '  --p: 1;',
      '}',
      '  .a {',
      "    $project-style: 'base'!default;",
      '  }',
    ].join('\n') + '\n',
    'sibling_app/vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'sibling-decoy') } } };",
    'sibling_app/sibling-decoy/_base/__reset.scss': '',
    'other_no_vite/src/plain.scss': "@use '@scss/_base/__reset' as *;\n",
    'vendor/_assets/scss/_base/__reset.scss': '',
  });

  runNestedProbe(root, {}, String.raw`
    const folders = [{ name: 'projects', uri: file(root) }];
    const opened = [];
    const warnings = [];
    const commands = new Map();
    let activeTextEditor = null;
    const vscode = {
      workspace: {
        workspaceFolders: folders,
        getWorkspaceFolder: uri => folders.find(f => uri.fsPath && uri.fsPath.startsWith(f.uri.fsPath + '/')),
        getConfiguration: () => ({ get: () => undefined }),
        fs: {
          readFile: uri => fsp.readFile(uri.fsPath),
          async stat(uri) {
            const s = await fsp.stat(uri.fsPath);
            return { type: s.isDirectory() ? FileType.Directory : FileType.File, size: s.size };
          },
        },
        openTextDocument: async uri => makeDoc(uri.fsPath, fs.readFileSync(uri.fsPath, 'utf8')),
        onDidChangeConfiguration: () => ({ dispose() {} }),
        onDidSaveTextDocument: () => ({ dispose() {} }),
        onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
        createFileSystemWatcher: () => ({ onDidCreate: () => ({ dispose() {} }), onDidChange: () => ({ dispose() {} }), onDidDelete: () => ({ dispose() {} }), dispose() {} }),
      },
      window: {
        get activeTextEditor() { return activeTextEditor; },
        showTextDocument: async target => { opened.push(target?.uri?.fsPath ?? target?.fsPath); return { document: target }; },
        showWarningMessage: msg => warnings.push(msg),
        showInformationMessage: () => {},
      },
      commands: { registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; } },
      languages: { match: () => 0 },
      Uri: { file }, Position, Range, Location, DocumentLink, Selection, FileType, CancellationError,
    };
    const load = Module._load;
    Module._load = (req, ...args) => req === 'vscode' ? vscode : load.call(Module, req, ...args);
    const { ScssAliasDefinitionProvider } = require(path.join(distDir, 'providers/definitionProvider.js'));
    const { ScssAliasDocumentLinkProvider } = require(path.join(distDir, 'providers/documentLinkProvider.js'));
    const { resolveSassModuleFromUse, findVariableDefinitionInModule } = require(path.join(distDir, 'sassModule.js'));
    const { registerCommands } = require(path.join(distDir, 'commands.js'));
    Module._load = load;

    const token = { isCancellationRequested: false };
    const expectedReset = path.join(root, '_assets', 'scss', '_base', '__reset.scss');
    const basePath = path.join(root, 'aacaidss_front_user', 'src', 'assets', 'css', 'scss', '_base.scss');
    const baseText = fs.readFileSync(basePath, 'utf8');
    const baseDoc = makeDoc(basePath, baseText);
    const col = baseDoc.lineAt(3).text.indexOf('__reset') + 2;

    // 1. DefinitionProvider on nested _base.scss
    const defProvider = new ScssAliasDefinitionProvider({ appendLine() {} });
    const def = await defProvider.provideDefinition(baseDoc, new Position(3, col), token);
    assert.equal(def?.[0]?.targetUri?.fsPath, expectedReset);

    // 2. DocumentLinkProvider on nested _base.scss (full path + basename segment) & virtual Vue URI
    const linkProvider = new ScssAliasDocumentLinkProvider({ appendLine() {} });
    const links = await linkProvider.provideDocumentLinks(baseDoc, token);
    const line3Links = links.filter(l => l.range.start.line === 3);
    assert.equal(line3Links.length, 2);
    assert.ok(line3Links.every(l => l.target?.fsPath === expectedReset && l.tooltip === 'SCSS Alias Jump: Open __reset.scss'));
    assert.equal(baseDoc.getText(line3Links[0].range), '@scss/_base/__reset');
    assert.equal(baseDoc.getText(line3Links[1].range), '__reset');

    const appVuePath = path.join(root, 'aacaidss_front_user', 'src', 'App.vue');
    const vueVirtualUri = {
      scheme: 'vue-semantic-doc',
      fsPath: '/virtual/App.vue',
      path: '/virtual/App.vue',
      query: 'file=' + encodeURIComponent(appVuePath) + '&type=style',
      toString: () => 'vue-semantic-doc:///virtual/App.vue',
    };
    const vueDoc = makeDoc('/virtual/App.vue', "@use '@scss/_base/__reset' as *;\n", { uri: vueVirtualUri });
    const vueLinks = await linkProvider.provideDocumentLinks(vueDoc, token);
    assert.ok(vueLinks.some(l => l.target?.fsPath === expectedReset));

    // 3. Sass module variable lookup (direct helpers + DefinitionProvider)
    const modVarPath = path.join(root, 'aacaidss_front_user', 'src', 'assets', 'css', 'scss', '_module_var.scss');
    const modVarDoc = makeDoc(modVarPath, fs.readFileSync(modVarPath, 'utf8'));
    const modUri = await resolveSassModuleFromUse('@scss/_base/__reset', modVarDoc, token);
    assert.equal(modUri?.fsPath, expectedReset);
    const varLoc = await findVariableDefinitionInModule(modUri, 'project-style', new Set(), token);
    assert.equal(varLoc?.uri?.fsPath, expectedReset);
    assert.deepEqual(varLoc?.range?.start, new Position(5, 4));
    const varCol = modVarDoc.lineAt(1).text.indexOf('project-style') + 2;
    const varDef = await defProvider.provideDefinition(modVarDoc, new Position(1, varCol), token);
    assert.equal(varDef?.uri?.fsPath, expectedReset);
    assert.deepEqual(varDef?.range?.start, new Position(5, 4));

    // 4. openImportUnderCursor command callback
    registerCommands({ subscriptions: [] }, { appendLine() {} });
    const openCmd = commands.get('scss-alias-jump.openImportUnderCursor');
    assert.equal(typeof openCmd, 'function');
    activeTextEditor = { document: baseDoc, selection: new Selection(new Position(3, col), new Position(3, col)) };
    await openCmd();
    assert.deepEqual(opened, [expectedReset]);
    assert.deepEqual(warnings, []);

    // Non-Vite subfolder still falls back to owningFolder/vendor/_assets/scss and ignores sibling_app
    const plainPath = path.join(root, 'other_no_vite', 'src', 'plain.scss');
    const plainDoc = makeDoc(plainPath, fs.readFileSync(plainPath, 'utf8'));
    const plainDef = await defProvider.provideDefinition(plainDoc, new Position(0, 12), token);
    assert.equal(plainDef?.[0]?.targetUri?.fsPath, path.join(root, 'vendor', '_assets', 'scss', '_base', '__reset.scss'));
  `);
});

it('uses nested configDir on valid no-match and owningFolder on no-config without inheriting parent Vite aliases', t => {
  const rootWithParentVite = createTreeFixture(t, 'scss-nomatch-parent-', {
    'vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'parent-scss'), '@': path.resolve(__dirname, 'parent-src') } } };",
    'parent-scss/_base/__reset.scss': '',
    'parent-src/local.scss': '',
    'vendor/_assets/scss/_base/__reset.scss': '',
    'src/local.scss': '',
    'sub/vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@other': path.resolve(__dirname, 'other') } } };",
    'sub/vendor/_assets/scss/_base/__reset.scss': '',
    'sub/src/local.scss': '',
    'sub/src/a.scss': '',
  });
  const rootWithoutParentVite = createTreeFixture(t, 'scss-nomatch-plain-', {
    'vendor/_assets/scss/_base/__reset.scss': '',
    'src/local.scss': '',
    'sub/vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@other': path.resolve(__dirname, 'other') } } };",
    'sub/vendor/_assets/scss/_base/__reset.scss': '',
    'sub/src/local.scss': '',
    'sub/src/a.scss': '',
    'plain/src/a.scss': '',
  });

  const body = String.raw`
    const folders = [{ name: 'ws', uri: file(config.wsRoot) }];
    const vscode = {
      workspace: {
        workspaceFolders: folders,
        getWorkspaceFolder: () => folders[0],
        getConfiguration: () => ({ get: () => undefined }),
        fs: {
          readFile: uri => fsp.readFile(uri.fsPath),
          async stat(uri) {
            const s = await fsp.stat(uri.fsPath);
            return { type: s.isDirectory() ? FileType.Directory : FileType.File, size: s.size };
          },
        },
      },
      Uri: { file }, FileType,
    };
    const load = Module._load;
    Module._load = (req, ...args) => req === 'vscode' ? vscode : load.call(Module, req, ...args);
    const { resolveSassAliasToAbsolute } = require(path.join(distDir, 'aliasResolve.js'));
    Module._load = load;
    const token = { isCancellationRequested: false };
    const subDoc = path.join(config.wsRoot, 'sub', 'src', 'a.scss');
    assert.equal(await resolveSassAliasToAbsolute('@scss/_base/__reset', subDoc, {}, file(subDoc), token), path.join(config.wsRoot, 'sub', 'vendor', '_assets', 'scss', '_base', '__reset'));
    assert.equal(await resolveSassAliasToAbsolute('@/local', subDoc, {}, file(subDoc), token), path.join(config.wsRoot, 'sub', 'src', 'local'));
    if (config.hasPlain) {
      const plainDoc = path.join(config.wsRoot, 'plain', 'src', 'a.scss');
      assert.equal(await resolveSassAliasToAbsolute('@scss/_base/__reset', plainDoc, {}, file(plainDoc), token), path.join(config.wsRoot, 'vendor', '_assets', 'scss', '_base', '__reset'));
      assert.equal(await resolveSassAliasToAbsolute('@/local', plainDoc, {}, file(plainDoc), token), path.join(config.wsRoot, 'src', 'local'));
    }
  `;
  runNestedProbe(rootWithParentVite, { wsRoot: rootWithParentVite, hasPlain: false }, body);
  runNestedProbe(rootWithoutParentVite, { wsRoot: rootWithoutParentVite, hasPlain: true }, body);
});

it('never stats or reads configs above owningFolder, in siblings, or across nested multi-root boundaries', t => {
  const root = createTreeFixture(t, 'scss-boundary-spy-', {
    'vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'outside-styles') } } };",
    'outside-styles/_base/__reset.scss': '',
    'ws/sibling/vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'sib-styles') } } };",
    'ws/app/vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'app-styles') } } };",
    'ws/app/app-styles/_base/__reset.scss': '',
    'ws/app/src/a.scss': '',
    'ws/plain/src/a.scss': '',
  });
  const nestedMultiRoot = createTreeFixture(t, 'scss-nested-multiroot-', {
    'ws/vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'parent-styles') } } };",
    'ws/parent-styles/_base/__reset.scss': '',
    'ws/sub/src/a.scss': '',
  });

  runNestedProbe(root, { nestedMultiRoot }, String.raw`
    const wsRoot = path.join(root, 'ws');
    const touched = [];
    let folders = [{ name: 'ws', uri: file(wsRoot) }];
    const vscode = {
      workspace: {
        get workspaceFolders() { return folders; },
        getWorkspaceFolder: uri => folders.find(f => uri.fsPath && uri.fsPath.startsWith(f.uri.fsPath + '/')),
        getConfiguration: () => ({ get: () => undefined }),
        fs: {
          async readFile(uri) { touched.push('read:' + uri.fsPath); return fsp.readFile(uri.fsPath); },
          async stat(uri) {
            touched.push('stat:' + uri.fsPath);
            const s = await fsp.stat(uri.fsPath);
            return { type: s.isDirectory() ? FileType.Directory : FileType.File, size: s.size };
          },
        },
      },
      Uri: { file }, FileType,
    };
    const load = Module._load;
    Module._load = (req, ...args) => req === 'vscode' ? vscode : load.call(Module, req, ...args);
    const { resolveSassAliasToAbsolute } = require(path.join(distDir, 'aliasResolve.js'));
    Module._load = load;
    const token = { isCancellationRequested: false };

    const appDoc = path.join(wsRoot, 'app', 'src', 'a.scss');
    const plainDoc = path.join(wsRoot, 'plain', 'src', 'a.scss');
    assert.equal(await resolveSassAliasToAbsolute('@scss/_base/__reset', appDoc, {}, file(appDoc), token), path.join(wsRoot, 'app', 'app-styles', '_base', '__reset'));
    assert.equal(await resolveSassAliasToAbsolute('@scss/_base/__reset', plainDoc, {}, file(plainDoc), token), path.join(wsRoot, 'vendor', '_assets', 'scss', '_base', '__reset'));
    assert.equal(touched.some(e => e.includes(path.join(root, 'vite.config'))), false);
    assert.equal(touched.some(e => e.includes(path.join(wsRoot, 'sibling'))), false);

    // Nested multi-root: longer root/ws/sub wins and stops before root/ws/vite.config.*
    touched.length = 0;
    const nmWs = path.join(config.nestedMultiRoot, 'ws');
    const nmSub = path.join(nmWs, 'sub');
    folders = [{ name: 'ws', uri: file(nmWs) }, { name: 'sub', uri: file(nmSub) }];
    const subDoc = path.join(nmSub, 'src', 'a.scss');
    assert.equal(await resolveSassAliasToAbsolute('@scss/_base/__reset', subDoc, {}, file(subDoc), token), path.join(nmSub, 'vendor', '_assets', 'scss', '_base', '__reset'));
    assert.equal(touched.some(e => e.includes(path.join(nmWs, 'vite.config'))), false);
  `);
});

it('blocks valid parent Vite config and vendor fallback across all 4 child-config blocking modes', t => {
  const root = createTreeFixture(t, 'scss-child-blocking-', {
    'vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'parent-styles') } } };",
    'parent-styles/_base/__reset.scss': '',
    'vendor/_assets/scss/_base/__reset.scss': '',
    'sub-unreadable-stat/vite.config.js': "export default {};",
    'sub-unreadable-stat/vite.config.ts': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, '../parent-styles') } } };",
    'sub-unreadable-stat/vendor/_assets/scss/_base/__reset.scss': '',
    'sub-unreadable-stat/src/a.scss': "@use '@scss/_base/__reset' as *;\n",
    'sub-unreadable-read/vite.config.js': "export default {};",
    'sub-unreadable-read/vendor/_assets/scss/_base/__reset.scss': '',
    'sub-unreadable-read/src/a.scss': "@use '@scss/_base/__reset' as *;\n",
    'sub-dir/vite.config.js/placeholder': '',
    'sub-dir/vendor/_assets/scss/_base/__reset.scss': '',
    'sub-dir/src/a.scss': "@use '@scss/_base/__reset' as *;\n",
    'sub-oversize-stat/vite.config.js': "export default {};",
    'sub-oversize-stat/vendor/_assets/scss/_base/__reset.scss': '',
    'sub-oversize-stat/src/a.scss': "@use '@scss/_base/__reset' as *;\n",
    'sub-oversize-read/vite.config.js': "export default {};",
    'sub-oversize-read/vendor/_assets/scss/_base/__reset.scss': '',
    'sub-oversize-read/src/a.scss': "@use '@scss/_base/__reset' as *;\n",
    'sub-syntax/vite.config.js': 'export default invalid(',
    'sub-syntax/vendor/_assets/scss/_base/__reset.scss': '',
    'sub-syntax/src/a.scss': "@use '@scss/_base/__reset' as *;\n",
    'sub-indeterminate/vite.config.js': "export default { resolve: { alias: [{ find: '@scss', replacement: process.env.SCSS_ROOT }] } };",
    'sub-indeterminate/vendor/_assets/scss/_base/__reset.scss': '',
    'sub-indeterminate/src/a.scss': "@use '@scss/_base/__reset' as *;\n",
  });

  runNestedProbe(root, {}, String.raw`
    const folders = [{ name: 'ws', uri: file(root) }];
    let oversizeStatReadCount = 0;
    const vscode = {
      workspace: {
        workspaceFolders: folders,
        getWorkspaceFolder: () => folders[0],
        getConfiguration: () => ({ get: () => undefined }),
        fs: {
          async readFile(uri) {
            if (uri.fsPath.endsWith(path.join('sub-unreadable-read', 'vite.config.js'))) {
              throw Object.assign(new Error('EACCES'), { code: 'NoPermissions' });
            }
            if (uri.fsPath.endsWith(path.join('sub-oversize-stat', 'vite.config.js'))) {
              oversizeStatReadCount += 1;
            }
            if (uri.fsPath.endsWith(path.join('sub-oversize-read', 'vite.config.js'))) {
              return Buffer.alloc(256 * 1024 + 1, 0x20);
            }
            return fsp.readFile(uri.fsPath);
          },
          async stat(uri) {
            if (uri.fsPath.endsWith(path.join('sub-unreadable-stat', 'vite.config.js'))) {
              throw Object.assign(new Error('EACCES'), { code: 'NoPermissions' });
            }
            const s = await fsp.stat(uri.fsPath);
            if (uri.fsPath.endsWith(path.join('sub-oversize-stat', 'vite.config.js'))) {
              return { type: FileType.File, size: 256 * 1024 + 1 };
            }
            return { type: s.isDirectory() ? FileType.Directory : FileType.File, size: s.size };
          },
        },
      },
      Uri: { file }, Position, Range, DocumentLink, FileType,
    };
    const load = Module._load;
    Module._load = (req, ...args) => req === 'vscode' ? vscode : load.call(Module, req, ...args);
    const { resolveSassAliasToAbsolute } = require(path.join(distDir, 'aliasResolve.js'));
    const { ScssAliasDefinitionProvider } = require(path.join(distDir, 'providers/definitionProvider.js'));
    const { ScssAliasDocumentLinkProvider } = require(path.join(distDir, 'providers/documentLinkProvider.js'));
    Module._load = load;

    const defP = new ScssAliasDefinitionProvider({ appendLine() {} });
    const linkP = new ScssAliasDocumentLinkProvider({ appendLine() {} });
    const token = { isCancellationRequested: false };
    for (const dir of ['sub-unreadable-stat', 'sub-unreadable-read', 'sub-dir', 'sub-oversize-stat', 'sub-oversize-read', 'sub-syntax', 'sub-indeterminate']) {
      const docPath = path.join(root, dir, 'src', 'a.scss');
      const doc = makeDoc(docPath, fs.readFileSync(docPath, 'utf8'));
      assert.equal(await resolveSassAliasToAbsolute('@scss/_base/__reset', docPath, {}, file(docPath), token), null, dir + ' resolveSassAliasToAbsolute');
      assert.equal(await defP.provideDefinition(doc, new Position(0, 12), token), null, dir + ' definition');
      assert.deepEqual(await linkP.provideDocumentLinks(doc, token), [], dir + ' links');
    }
    assert.equal(oversizeStatReadCount, 0);
  `);
});

it('preserves manual alias and local/root/scheme precedence over nested Vite configs', t => {
  const root = createTreeFixture(t, 'scss-nested-precedence-', {
    'sub/vite.config.js': 'export default invalid(',
    'sub/src/_local.scss': '',
    'sub/manual/_base/__reset.scss': '',
    'sub/src/a.scss': '',
    '_root.scss': '',
  });
  runNestedProbe(root, {}, String.raw`
    const folders = [{ name: 'ws', uri: file(root) }];
    const vscode = {
      workspace: {
        workspaceFolders: folders,
        getWorkspaceFolder: () => folders[0],
        getConfiguration: () => ({ get: () => undefined }),
        fs: {
          readFile: uri => fsp.readFile(uri.fsPath),
          async stat(uri) {
            const s = await fsp.stat(uri.fsPath);
            return { type: s.isDirectory() ? FileType.Directory : FileType.File, size: s.size };
          },
        },
      },
      Uri: { file }, FileType,
    };
    const load = Module._load;
    Module._load = (req, ...args) => req === 'vscode' ? vscode : load.call(Module, req, ...args);
    const { resolveSassAliasToAbsolute } = require(path.join(distDir, 'aliasResolve.js'));
    Module._load = load;
    const token = { isCancellationRequested: false };
    const docPath = path.join(root, 'sub', 'src', 'a.scss');
    assert.equal(
      await resolveSassAliasToAbsolute('@scss/_base/__reset', docPath, { '@scss': '$' + '{workspaceFolder}/sub/manual' }, file(docPath), token),
      path.join(root, 'sub', 'manual', '_base', '__reset')
    );
    assert.equal(await resolveSassAliasToAbsolute('./local', docPath, {}, file(docPath), token), path.join(root, 'sub', 'src', 'local'));
    assert.equal(await resolveSassAliasToAbsolute('../src/local', docPath, {}, file(docPath), token), path.join(root, 'sub', 'src', 'local'));
    assert.equal(await resolveSassAliasToAbsolute('/_root', docPath, {}, file(docPath), token), path.join(root, '_root'));
    assert.equal(await resolveSassAliasToAbsolute('sass:math', docPath, {}, file(docPath), token), null);
  `);
});

it('normalizes paths and enforces containment across boundary edge cases without probing above owningFolder', t => {
  const root = createTreeFixture(t, 'scss-path-containment-', {
    'vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'outside') } } };",
    'ws/sub/a.scss': '',
  });
  runNestedProbe(root, {}, String.raw`
    const touched = [];
    const vscode = {
      workspace: {
        workspaceFolders: [],
        fs: {
          readFile: uri => { touched.push(uri.fsPath); return fsp.readFile(uri.fsPath); },
          stat: uri => { touched.push(uri.fsPath); return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })); },
        },
      },
      Uri: { file }, FileType,
    };
    const load = Module._load;
    Module._load = (req, ...args) => req === 'vscode' ? vscode : load.call(Module, req, ...args);
    const { normalizeFsPath, isPathInsideOrEqual, resolveWorkspaceViteAlias } = require(path.join(distDir, 'viteWorkspaceAliases.js'));
    Module._load = load;

    assert.equal(isPathInsideOrEqual('/tmp/ws/sub/../../outside/a.scss', '/tmp/ws', path.posix), false);
    assert.equal(isPathInsideOrEqual('/tmp/ws/', '/tmp/ws', path.posix), true);
    assert.equal(isPathInsideOrEqual('/tmp/ws/..foo/a.scss', '/tmp/ws', path.posix), true);
    assert.equal(isPathInsideOrEqual('/tmp/ws2/a.scss', '/tmp/ws', path.posix), false);
    assert.equal(isPathInsideOrEqual('/ws/a.scss', '/', path.posix), true);
    assert.equal(isPathInsideOrEqual('', '/tmp/ws', path.posix), false);
    assert.equal(isPathInsideOrEqual('relative/a.scss', '/tmp/ws', path.posix), false);
    assert.equal(isPathInsideOrEqual('/Tmp/Ws/a.scss', '/tmp/ws', path.posix), false);
    assert.equal(normalizeFsPath('C:\\Projects\\App\\', path.win32), 'c:\\Projects\\App');
    assert.equal(isPathInsideOrEqual('C:\\Projects\\a.scss', 'c:\\Projects', path.win32), true);
    assert.equal(isPathInsideOrEqual('D:\\Projects\\a.scss', 'C:\\Projects', path.win32), false);
    assert.equal(isPathInsideOrEqual('C:\\', 'c:\\', path.win32), true);

    const wsRoot = path.join(root, 'ws');
    const res = await resolveWorkspaceViteAlias(wsRoot, wsRoot, '@scss/_base/__reset', { isCancellationRequested: false });
    assert.deepEqual(res, { kind: 'no-config' });
    assert.equal(touched.some(p => p.startsWith(path.join(root, 'vite.config'))), false);
    assert.equal(touched.every(p => p.startsWith(wsRoot + path.sep)), true);
  `);
});

it('deduplicates concurrent lookups, bounds LRU cache, avoids cancellation poisoning, invalidates caches, and honors MAX_GENERATION_RETRIES', t => {
  const root = createTreeFixture(t, 'scss-cache-generation-', {
    'app/vite.config.js': "import path from 'node:path'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'one') } } };",
    'app/one/_a.scss': '',
    'app/one/_b.scss': '',
    'app/two/_a.scss': '',
    'app/vendor/_assets/scss/_a.scss': '',
    'app/src/deep/mid/leaf/entry.scss': "@use '@scss/a';\n@use '@scss/b';\n",
  });

  runNestedProbe(root, {}, String.raw`
    const wsRoot = root;
    const folders = [{ name: 'ws', uri: file(wsRoot) }];
    const statCounts = new Map();
    const readCounts = new Map();
    const watcherCallbacks = { create: null, change: null, del: null };
    const wsCallbacks = { save: null, createFiles: null, deleteFiles: null, renameFiles: null, folders: null };
    let afterNextAppStat = null;

    const vscode = {
      workspace: {
        workspaceFolders: folders,
        getWorkspaceFolder: () => folders[0],
        getConfiguration: () => ({ get: () => undefined }),
        fs: {
          async readFile(uri) {
            readCounts.set(uri.fsPath, (readCounts.get(uri.fsPath) || 0) + 1);
            return fsp.readFile(uri.fsPath);
          },
          async stat(uri) {
            statCounts.set(uri.fsPath, (statCounts.get(uri.fsPath) || 0) + 1);
            if (afterNextAppStat && uri.fsPath === path.join(root, 'app', 'vite.config.js')) {
              const fn = afterNextAppStat;
              afterNextAppStat = null;
              fn();
            }
            const s = await fsp.stat(uri.fsPath);
            return { type: s.isDirectory() ? FileType.Directory : FileType.File, size: s.size };
          },
        },
        createFileSystemWatcher: () => ({
          onDidCreate: fn => { watcherCallbacks.create = fn; return { dispose() {} }; },
          onDidChange: fn => { watcherCallbacks.change = fn; return { dispose() {} }; },
          onDidDelete: fn => { watcherCallbacks.del = fn; return { dispose() {} }; },
          dispose() {},
        }),
        onDidChangeWorkspaceFolders: fn => { wsCallbacks.folders = fn; return { dispose() {} }; },
        onDidSaveTextDocument: fn => { wsCallbacks.save = fn; return { dispose() {} }; },
        onDidCreateFiles: fn => { wsCallbacks.createFiles = fn; return { dispose() {} }; },
        onDidDeleteFiles: fn => { wsCallbacks.deleteFiles = fn; return { dispose() {} }; },
        onDidRenameFiles: fn => { wsCallbacks.renameFiles = fn; return { dispose() {} }; },
      },
      Uri: { file }, Position, Range, DocumentLink, FileType,
    };
    const load = Module._load;
    Module._load = (req, ...args) => req === 'vscode' ? vscode : load.call(Module, req, ...args);
    const { ScssAliasDocumentLinkProvider } = require(path.join(distDir, 'providers/documentLinkProvider.js'));
    const { resolveSassAliasToAbsolute } = require(path.join(distDir, 'aliasResolve.js'));
    const {
      MAX_CACHED_DIRS,
      MAX_GENERATION_RETRIES,
      clearWorkspaceViteAliasCache,
      registerViteAliasCacheInvalidation,
      resolveWorkspaceViteAlias,
    } = require(path.join(distDir, 'viteWorkspaceAliases.js'));
    Module._load = load;

    // 1. Concurrent links deduplicate per directory
    const entryPath = path.join(root, 'app', 'src', 'deep', 'mid', 'leaf', 'entry.scss');
    const entryDoc = makeDoc(entryPath, fs.readFileSync(entryPath, 'utf8'));
    const linkProvider = new ScssAliasDocumentLinkProvider({ appendLine() {} });
    const links = await linkProvider.provideDocumentLinks(entryDoc, { isCancellationRequested: false });
    assert.equal(links.length, 4);
    assert.equal(statCounts.get(path.join(root, 'app', 'vite.config.js')), 1);
    assert.equal(readCounts.get(path.join(root, 'app', 'vite.config.js')), 1);

    // 2. Non-poisoning cancellation (pre-cancelled + mid-walk cancel)
    clearWorkspaceViteAliasCache();
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: true }), null);
    const midCancelToken = { isCancellationRequested: false };
    afterNextAppStat = () => { midCancelToken.isCancellationRequested = true; };
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), midCancelToken), null);
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: false }), path.join(root, 'app', 'one', 'a'));

    // 3. Bounded LRU eviction above MAX_CACHED_DIRS
    clearWorkspaceViteAliasCache();
    statCounts.clear();
    for (let i = 0; i < MAX_CACHED_DIRS + 5; i++) {
      const d = path.join(root, 'lru-' + i, 'a.scss');
      await resolveWorkspaceViteAlias(root, d, '@scss/a', { isCancellationRequested: false });
    }
    const oldestKey = path.join(root, 'lru-0', 'vite.config.js');
    const beforeEvictCheck = statCounts.get(oldestKey) || 0;
    await resolveWorkspaceViteAlias(root, path.join(root, 'lru-0', 'a.scss'), '@scss/a', { isCancellationRequested: false });
    assert.ok((statCounts.get(oldestKey) || 0) > beforeEvictCheck);

    // 4. Watcher + save/create/delete/rename invalidation
    const ctx = { subscriptions: [] };
    registerViteAliasCacheInvalidation(ctx);
    const appCfg = path.join(root, 'app', 'vite.config.js');
    const origCfg = fs.readFileSync(appCfg, 'utf8');
    clearWorkspaceViteAliasCache();
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: false }), path.join(root, 'app', 'one', 'a'));
    fs.writeFileSync(appCfg, origCfg.replace("'one'", "'two'"));
    wsCallbacks.save(makeDoc(entryPath, ''));
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: false }), path.join(root, 'app', 'one', 'a'));
    wsCallbacks.save(makeDoc(appCfg, ''));
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: false }), path.join(root, 'app', 'two', 'a'));
    fs.writeFileSync(appCfg, origCfg);
    watcherCallbacks.change(file(appCfg));
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: false }), path.join(root, 'app', 'one', 'a'));
    fs.writeFileSync(appCfg, origCfg.replace("'one'", "'two'"));
    wsCallbacks.deleteFiles({ files: [file(path.join(root, 'app'))] });
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: false }), path.join(root, 'app', 'two', 'a'));
    fs.writeFileSync(appCfg, origCfg);
    wsCallbacks.renameFiles({ files: [{ oldUri: file(root), newUri: file(root) }] });
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: false }), path.join(root, 'app', 'one', 'a'));

    // Minimal mock without optional workspace events should not throw
    const origSave = vscode.workspace.onDidSaveTextDocument;
    delete vscode.workspace.onDidSaveTextDocument;
    delete vscode.workspace.onDidCreateFiles;
    delete vscode.workspace.onDidDeleteFiles;
    delete vscode.workspace.onDidRenameFiles;
    registerViteAliasCacheInvalidation({ subscriptions: [] });
    vscode.workspace.onDidSaveTextDocument = origSave;

    // 5. MAX_GENERATION_RETRIES: single, double (save+watcher), and exhaustion
    assert.equal(MAX_GENERATION_RETRIES, 4);
    clearWorkspaceViteAliasCache();
    fs.writeFileSync(appCfg, origCfg.replace("'one'", "'two'"));
    afterNextAppStat = () => { clearWorkspaceViteAliasCache(); };
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: false }), path.join(root, 'app', 'two', 'a'));

    clearWorkspaceViteAliasCache();
    fs.writeFileSync(appCfg, origCfg);
    let doubleCount = 0;
    const origStat = vscode.workspace.fs.stat;
    vscode.workspace.fs.stat = async uri => {
      if (uri.fsPath === appCfg && doubleCount < 2) {
        doubleCount += 1;
        clearWorkspaceViteAliasCache();
      }
      return origStat(uri);
    };
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: false }), path.join(root, 'app', 'one', 'a'));

    clearWorkspaceViteAliasCache();
    let exhaustAttempts = 0;
    vscode.workspace.fs.stat = async uri => {
      if (uri.fsPath === appCfg) {
        exhaustAttempts += 1;
        clearWorkspaceViteAliasCache();
      }
      return origStat(uri);
    };
    assert.deepEqual(await resolveWorkspaceViteAlias(root, entryPath, '@scss/a', { isCancellationRequested: false }), { kind: 'indeterminate' });
    assert.equal(exhaustAttempts, MAX_GENERATION_RETRIES);
    assert.equal(await resolveSassAliasToAbsolute('@scss/a', entryPath, {}, file(entryPath), { isCancellationRequested: false }), null);
  `);
});
