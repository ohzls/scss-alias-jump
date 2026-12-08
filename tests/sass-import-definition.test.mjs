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
