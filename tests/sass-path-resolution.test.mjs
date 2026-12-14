import { strict as assert } from 'node:assert';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const { contributes } = require('../package.json');
const normalDist = fileURLToPath(new URL('../dist', import.meta.url));
const dist = resolve(process.env.SCSS_ALIAS_JUMP_TEST_DIST ?? normalDist);
const resourceAliases = new Map();
const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };
const file = fsPath => ({
  scheme: 'file',
  fsPath,
  toString: () => pathToFileURL(fsPath).href,
});
const workspace = {
  workspaceFolders: [],
  getWorkspaceFolder(uri) {
    return this.workspaceFolders.find(folder => uri.fsPath.startsWith(folder.uri.fsPath + '/'));
  },
  getConfiguration(_section, uri) {
    return {
      get(key) {
        const property = contributes.configuration.properties[key];
        if (property?.scope === 'resource' && uri) return resourceAliases.get(uri.fsPath);
        return undefined;
      },
    };
  },
  fs: {
    async stat(uri) {
      const target = await stat(uri.fsPath);
      const entry = await lstat(uri.fsPath);
      const type = target.isFile() ? FileType.File : target.isDirectory() ? FileType.Directory : FileType.Unknown;
      return { size: target.size, type: type | (entry.isSymbolicLink() ? FileType.SymbolicLink : 0) };
    },
    readFile: uri => readFile(uri.fsPath),
  },
};
const vscode = {
  workspace,
  FileType,
  Uri: { file },
  Position: class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  },
  Location: class Location {
    constructor(uri, position) {
      this.uri = uri;
      this.range = { start: position };
    }
  },
  CancellationError: class CancellationError extends Error {},
};

const load = Module._load;
let resolvePath, clearCache, resolveAlias, getAliases, resolveModule, findVariable;
try {
  Module._load = function (name, ...args) {
    return name === 'vscode' ? vscode : load.call(this, name, ...args);
  };
  ({ resolveSassPathCached: resolvePath, clearSassResolveCache: clearCache } = require(join(dist, 'sassResolve.js')));
  ({ resolveAliasToAbsolute: resolveAlias } = require(join(dist, 'aliasResolve.js')));
  ({ getAliases } = require(join(dist, 'settings.js')));
  ({ resolveSassModuleFromUse: resolveModule, findVariableDefinitionInModule: findVariable } = require(join(dist, 'sassModule.js')));
} finally {
  Module._load = load;
}

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'scss-path-resolution-'));
  t.after(async () => {
    clearCache();
    resourceAliases.clear();
    workspace.workspaceFolders = [];
    await rm(root, { recursive: true, force: true });
  });
  for (const [name, content] of files) {
    const absolute = join(root, name);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  return root;
}

it('keeps an explicit Sass or CSS suffix even while an extensionless hit is warm', async t => {
  const root = await fixture(t, [
    ['theme.scss', ''], ['theme.sass', ''], ['theme.css', ''], ['_theme.sass', ''],
  ]);
  const base = join(root, 'theme');

  assert.equal(await resolvePath(base), base + '.scss');
  assert.deepEqual(await Promise.all([resolvePath(base + '.sass'), resolvePath(base + '.css')]), [
    base + '.sass', base + '.css',
  ]);
  clearCache();
  assert.equal(await resolvePath(base + '.sass'), base + '.sass');
  assert.equal(await resolvePath(base), base + '.scss');
});

it('falls back from an explicit file only to the partial with the same suffix', async t => {
  const root = await fixture(t, [['_theme.sass', ''], ['theme.scss', ''], ['only.scss', '']]);

  assert.equal(await resolvePath(join(root, 'theme.sass')), join(root, '_theme.sass'));
  assert.equal(await resolvePath(join(root, 'only.sass')), null);
  assert.equal(await resolvePath(join(root, 'only')), join(root, 'only.scss'));
});

it('skips directories at extensionless file, partial and index candidates', async t => {
  const root = await fixture(t, [
    ['theme.scss/keep', ''], ['_theme.scss', ''], ['_only.sass/keep', ''],
    ['folder/index.scss/keep', ''], ['folder/_index.scss', ''],
  ]);
  assert.equal(await resolvePath(join(root, 'theme')), join(root, '_theme.scss'));
  assert.equal(await resolvePath(join(root, 'only')), null);
  assert.equal(await resolvePath(join(root, 'folder')), join(root, 'folder', '_index.scss'));
});

it('skips a directory at the explicit Sass path and selects its file partial', async t => {
  const root = await fixture(t, [['theme.sass/keep.txt', ''], ['_theme.sass', '']]);

  assert.equal(await resolvePath(join(root, 'theme.sass')), join(root, '_theme.sass'));
});

it('returns no explicit Sass result when the matching partial is a directory', async t => {
  const root = await fixture(t, [['_theme.sass/keep.txt', ''], ['theme.scss', '']]);

  assert.equal(await resolvePath(join(root, 'theme.sass')), null);
});

it('accepts explicit symbolic-link files and skips symbolic-link directories', async t => {
  const root = await fixture(t, [['target.sass', ''], ['target-dir/keep.txt', ''], ['_theme.sass', '']]);
  await symlink(join(root, 'target.sass'), join(root, 'alias.sass'), 'file');
  await symlink(join(root, 'target-dir'), join(root, 'theme.sass'), 'dir');

  assert.equal(await resolvePath(join(root, 'alias.sass')), join(root, 'alias.sass'));
  assert.equal(await resolvePath(join(root, 'theme.sass')), join(root, '_theme.sass'));
});

it('does not look for a second underscore when the explicit basename is already a partial', async t => {
  const root = await fixture(t, [['__theme.sass', ''], ['_exact.sass', '']]);

  assert.equal(await resolvePath(join(root, '_theme.sass')), null);
  assert.equal(await resolvePath(join(root, '_exact.sass')), join(root, '_exact.sass'));
});

it('keeps the extensionless direct, partial, index and underscore index search order', async t => {
  const root = await fixture(t, [
    ['direct.sass', ''], ['_direct.scss', ''], ['direct/index.scss', ''],
    ['_partial.css', ''], ['partial/index.scss', ''],
    ['index/index.sass', ''], ['index/_index.scss', ''], ['underscore/_index.scss', ''],
  ]);
  for (const [name, expected] of [
    ['direct', 'direct.sass'], ['partial', '_partial.css'],
    ['index', 'index/index.sass'], ['underscore', 'underscore/_index.scss'],
  ]) assert.equal(await resolvePath(join(root, name)), join(root, expected));
});

it('keeps named and absolute explicit aliases in their configured workspace root', async t => {
  const root = await fixture(t, [['app/src/theme.scss', ''], ['shared-disk-name/src/theme.scss', '']]);
  const app = join(root, 'app');
  const shared = join(root, 'shared-disk-name');
  workspace.workspaceFolders = [
    { name: 'App', uri: file(app) },
    { name: 'Shared', uri: file(shared) },
  ];
  const document = join(app, 'src', 'main.scss');
  const uri = file(document);

  for (const target of ['${workspaceFolder:Shared}/src', join(shared, 'src')]) {
    const aliases = { '@': target };
    const exact = resolveAlias('@/theme.scss', document, aliases, uri);
    assert.equal(exact, join(shared, 'src', 'theme.scss'));
    assert.equal(await resolvePath(exact), exact);
  }
});

it('does not fall back to the local workspace when a configured alias target is missing', async t => {
  const root = await fixture(t, [['app/src/theme.scss', ''], ['shared/README.md', '']]);
  const app = join(root, 'app');
  const shared = join(root, 'shared');
  workspace.workspaceFolders = [{ name: 'App', uri: file(app) }, { name: 'Shared', uri: file(shared) }];
  const document = join(app, 'src', 'main.scss');
  const exact = resolveAlias('@/theme.scss', document, { '@': '${workspaceFolder:Shared}/src' }, file(document));

  assert.equal(exact, join(shared, 'src', 'theme.scss'));
  assert.equal(await resolvePath(exact), null);
});

it('keeps default aliases, relative paths, and the longest configured alias prefix', async t => {
  const root = await fixture(t, [['app/src/theme.scss', '']]);
  const app = join(root, 'app');
  workspace.workspaceFolders = [{ name: 'App', uri: file(app) }];
  const document = join(app, 'src', 'main.scss');
  const uri = file(document);

  assert.equal(resolveAlias('@/theme', document, {}, uri), join(app, 'src', 'theme'));
  assert.equal(resolveAlias('@scss/theme', document, {}, uri), join(app, 'vendor', '_assets', 'scss', 'theme'));
  assert.equal(resolveAlias('@/theme', document, { '@': '${workspaceFolder}/styles' }, uri), join(app, 'styles', 'theme'));
  assert.equal(resolveAlias('./theme', document, {}, uri), join(app, 'src', 'theme'));
  assert.equal(resolveAlias('@/shared/theme', document, {
    '@': join(app, 'src'), '@/shared': join(app, 'styles'),
  }, uri), join(app, 'styles', 'theme'));
});

it('contributes resource-scoped aliases and reads the active document configuration', async t => {
  const root = await fixture(t, [['app/main.scss', ''], ['shared/main.scss', '']]);
  for (const folder of ['app', 'shared']) {
    const document = join(root, folder, 'main.scss');
    const aliases = { '@style': join(root, folder, 'styles') };
    resourceAliases.set(document, aliases);
    assert.deepEqual(getAliases(file(document)), aliases);
  }
});

it('uses the explicit suffix for @use and nested @forward variable lookups', async t => {
  const root = await fixture(t, [
    ['entry.scss', '$wrong: 0;'], ['entry.sass', '@forward "./theme.sass"'],
    ['theme.scss', '$colour: red;'], ['_theme.sass', '$colour: blue'],
  ]);
  const module = await resolveModule('./entry.sass', { uri: file(join(root, 'consumer.scss')) });
  assert.equal(module?.fsPath, join(root, 'entry.sass'));
  const variable = await findVariable(module, 'colour', new Set());
  assert.equal(variable?.uri.fsPath, join(root, '_theme.sass'));
  assert.deepEqual(variable?.range.start, new vscode.Position(0, 0));
});
