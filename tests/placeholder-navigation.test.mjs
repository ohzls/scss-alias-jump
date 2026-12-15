import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const baseLoad = Module._load;
const dist = resolve(process.env.SCSS_ALIAS_JUMP_TEST_DIST ?? fileURLToPath(new URL('../dist/', import.meta.url)));

const file = fsPath => ({
  fsPath,
  path: fsPath,
  scheme: 'file',
  query: '',
  toString: () => pathToFileURL(fsPath).href,
});
const noListener = () => ({ dispose() {} });
const token = { isCancellationRequested: false, onCancellationRequested: noListener };

class Position {
  constructor(line, character) {
    Object.assign(this, { line, character });
  }
}
class Range {
  constructor(start, end) {
    Object.assign(this, { start, end });
  }
}
class Location {
  constructor(uri, position) {
    Object.assign(this, { uri, range: new Range(position, position) });
  }
}
class CancellationTokenSource {
  token = { ...token };
  cancel() {
    this.token.isCancellationRequested = true;
  }
  dispose() {}
}
class MarkdownString {
  value = '';
  isTrusted = false;
  appendMarkdown(text) {
    this.value += text;
    return this;
  }
}
class Hover {
  constructor(markdown) {
    this.contents = [markdown];
  }
}
class RelativePattern {
  constructor(base, pattern) {
    this.base = base;
    this.pattern = pattern;
  }
}
const FileType = { File: 1, Directory: 2 };

const languageByExtension = {
  '.scss': 'scss',
  '.sass': 'sass',
  '.css': 'css',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.html': 'html',
  '.tsx': 'typescriptreact',
  '.ts': 'typescript',
  '.jsx': 'javascriptreact',
  '.js': 'javascript',
};

let currentWorkspaceFolders = [];
let currentTextDocuments = [];
let currentConfig = { hoverWorkspaceScan: true, aliases: {} };

async function openDocument(uri) {
  const text = await readFile(uri.fsPath, 'utf8');
  const lines = text.split('\n');
  const offsetAt = ({ line, character }) =>
    lines.slice(0, line).reduce((n, raw) => n + raw.length + 1, 0) + character;
  const positionAt = offset => {
    const before = text.slice(0, offset).split('\n');
    return new Position(before.length - 1, before.at(-1).length);
  };
  return {
    uri,
    fileName: uri.fsPath,
    languageId: languageByExtension[extname(uri.fsPath)] ?? 'plaintext',
    lineCount: lines.length,
    version: 1,
    offsetAt,
    positionAt,
    getText: range => (range ? text.slice(offsetAt(range.start), offsetAt(range.end)) : text),
    lineAt: line => ({ text: lines[line] ?? '' }),
    getWordRangeAtPosition(position, regex) {
      const lineText = lines[position.line] ?? '';
      const flags = regex.flags.includes('g') ? regex.flags : regex.flags + 'g';
      const matches = lineText.matchAll(new RegExp(regex.source, flags));
      for (const match of matches) {
        const end = match.index + match[0].length;
        if (match.index <= position.character && position.character <= end) {
          return new Range(new Position(position.line, match.index), new Position(position.line, end));
        }
      }
      return undefined;
    },
  };
}

async function walkFiles(dir, extensions, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (['node_modules', 'dist', 'build', '.git'].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, extensions, out);
    } else if (entry.isFile() && extensions.includes(extname(entry.name))) {
      out.push(file(full));
    }
  }
  return out;
}

const api = {
  Position,
  Range,
  Location,
  MarkdownString,
  Hover,
  RelativePattern,
  FileType,
  CancellationError: class extends Error {},
  CancellationTokenSource,
  Uri: { file, parse: value => ({ toString: () => value, fsPath: value.replace(/^file:\/\//, '') }) },
  workspace: {
    get workspaceFolders() {
      return currentWorkspaceFolders;
    },
    get textDocuments() {
      return currentTextDocuments;
    },
    getWorkspaceFolder(uri) {
      return currentWorkspaceFolders.find(
        folder => uri.fsPath === folder.uri.fsPath || uri.fsPath?.startsWith(folder.uri.fsPath + '/')
      );
    },
    getConfiguration: () => ({
      get: key => {
        if (key === 'scssAliasJump.hoverWorkspaceScan') return currentConfig.hoverWorkspaceScan;
        if (key === 'scssAliasJump.aliases') return currentConfig.aliases;
        return undefined;
      },
    }),
    fs: {
      readFile: uri => readFile(uri.fsPath),
      async stat(uri) {
        const st = await stat(uri.fsPath);
        return { type: st.isDirectory() ? FileType.Directory : FileType.File, size: st.size };
      },
      async readDirectory(uri) {
        const entries = await readdir(uri.fsPath, { withFileTypes: true });
        return entries.map(entry => [entry.name, entry.isDirectory() ? FileType.Directory : FileType.File]);
      },
    },
    openTextDocument: openDocument,
    async findFiles(glob, _exclude, maxResults, tok) {
      if (tok?.isCancellationRequested) throw new api.CancellationError();
      const pattern = typeof glob === 'string' ? glob : glob.pattern;
      const baseDirs = typeof glob === 'string'
        ? currentWorkspaceFolders.map(folder => folder.uri.fsPath)
        : [glob.base?.uri?.fsPath ?? glob.base?.fsPath].filter(Boolean);
      const extMatch = pattern.match(/\{(.+)\}/);
      const extensions = extMatch ? extMatch[1].split(',').map(ext => '.' + ext) : ['.scss', '.sass'];
      const found = [];
      for (const baseDir of baseDirs) {
        await walkFiles(baseDir, extensions, found);
      }
      return typeof maxResults === 'number' ? found.slice(0, maxResults) : found;
    },
  },
};

let definitionProvider, hoverProvider, clearExtendRefsCache, clearSassResolveCache, clearWorkspaceViteAliasCache;
try {
  Module._load = function (name, ...args) {
    return name === 'vscode' ? api : baseLoad.call(this, name, ...args);
  };
  const { ScssAliasDefinitionProvider } = require(join(dist, 'providers/definitionProvider.js'));
  const { ScssAliasHoverProvider } = require(join(dist, 'providers/hoverProvider.js'));
  ({ clearExtendRefsCache } = require(join(dist, 'extendRefs.js')));
  ({ clearSassResolveCache } = require(join(dist, 'sassResolve.js')));
  ({ clearWorkspaceViteAliasCache } = require(join(dist, 'viteWorkspaceAliases.js')));
  definitionProvider = new ScssAliasDefinitionProvider({ appendLine() {} });
  hoverProvider = new ScssAliasHoverProvider();
} finally {
  Module._load = baseLoad;
}

async function setupWorkspace(context, { folders = ['app'], files = {}, aliases = {}, hoverWorkspaceScan = true }) {
  const root = await mkdtemp(join(tmpdir(), 'scss-placeholder-nav-'));
  context.after(async () => {
    currentWorkspaceFolders = [];
    currentTextDocuments = [];
    currentConfig = { hoverWorkspaceScan: true, aliases: {} };
    clearExtendRefsCache();
    clearSassResolveCache();
    clearWorkspaceViteAliasCache();
    await rm(root, { recursive: true, force: true });
  });

  currentConfig = { hoverWorkspaceScan, aliases };
  clearExtendRefsCache();
  clearSassResolveCache();
  clearWorkspaceViteAliasCache();

  const docs = {};
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    docs[rel] = await openDocument(file(full));
  }
  currentWorkspaceFolders = folders.map(name => ({
    name,
    uri: file(join(root, name)),
  }));
  currentTextDocuments = [];
  return { root, docs };
}

function posAt(doc, needle, offset = 0) {
  const idx = doc.getText().indexOf(needle);
  assert.notEqual(idx, -1, `fixture must contain ${JSON.stringify(needle)}`);
  return doc.positionAt(idx + offset);
}

async function defsAt(doc, needle, offset = 0, tok = token) {
  const res = await definitionProvider.provideDefinition(doc, posAt(doc, needle, offset), tok);
  return [res].flat().filter(Boolean).map(loc => [
    loc.uri.fsPath,
    loc.range.start.line + 1,
    loc.range.start.character + 1,
  ]);
}

async function hoverText(doc, needle, offset = 0, tok = token) {
  const hover = await hoverProvider.provideHover(doc, posAt(doc, needle, offset), tok);
  return hover?.contents.map(c => c.value).join('\n') ?? null;
}

describe('Placeholder @extend definition and declaration hover navigation', () => {
  it('resolves Svelte @extend %chat__result to external _assets mixin &__result and hovers usage', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['svelte-app'],
      files: {
        'svelte-app/vite.config.js': `import path from 'node:path';\nexport default { resolve: { alias: { '@scss': path.resolve(__dirname, '../_assets/scss') } } };\n`,
        '_assets/scss/_layout/chat/__chat.scss': `@use './__result' as chatResult;\n%chat {\n  @include chatResult.contract($bp);\n}\n`,
        '_assets/scss/_layout/chat/__result.scss': `@mixin contract($base-breakpoint) {\n  &__result {\n    &-list {\n      &__dt { color: red; }\n    }\n  }\n}\n`,
        'svelte-app/src/lib/chat/ui/ChatTurnList.svelte': `<ol class="container"></ol>\n<style lang="scss">\n  @use '@scss/_layout/chat/__chat' as *;\n  .container {\n    @extend %chat__result;\n  }\n</style>\n`,
      },
    });

    const usage = docs['svelte-app/src/lib/chat/ui/ChatTurnList.svelte'];
    const resultFile = docs['_assets/scss/_layout/chat/__result.scss'];
    const expected = [[resultFile.uri.fsPath, 2, 3]];

    assert.deepEqual(await defsAt(usage, '%chat__result', 0), expected);
    assert.deepEqual(await defsAt(usage, '%chat__result', 8), expected);

    const md = await hoverText(resultFile, '&__result', 3);
    assert.ok(md, 'expected hover markdown for &__result');
    assert.ok(md.includes('**%chat__result**'), md);
    assert.ok(md.includes('@extend references in workspace: **1**'), md);
    assert.ok(md.includes('ChatTurnList.svelte:5'), md);
  });

  it('follows transitive @use to vendor/_assets, ignores comments, and isolates sibling _assets', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['vendor-app'],
      files: {
        'vendor-app/vite.config.ts': `import path from 'node:path';\nexport default {\n  resolve: {\n    alias: [\n      { find: '@', replacement: path.resolve(__dirname, './src') },\n      { find: '@scss', replacement: path.resolve(__dirname, './vendor/_assets/scss') },\n    ],\n  },\n};\n`,
        'vendor-app/vendor/_assets/scss/_layout/chat/__chat.scss': `@use './__result' as chatResult;\n%chat {\n  @include chatResult.contract($bp);\n}\n`,
        'vendor-app/vendor/_assets/scss/_layout/chat/__result.scss': `@mixin contract($base-breakpoint) {\n  &__result {\n    &-list {\n      &__dt { color: blue; }\n    }\n  }\n}\n`,
        // Sibling _assets trap — must NOT be picked for vendor-app
        '_assets/scss/_layout/chat/__chat.scss': `@use './__result' as chatResult;\n%chat {\n  @include chatResult.contract($bp);\n}\n`,
        '_assets/scss/_layout/chat/__result.scss': `@mixin contract($base-breakpoint) {\n  &__result { color: green; }\n}\n`,
        'vendor-app/src/assets/css/scss/layout/_chat_sources.scss': `@use '@scss/_layout/chat/__chat' as *;\n`,
        'vendor-app/src/assets/css/scss/components/_button.scss': `@use '@/assets/css/scss/layout/chat_sources' as *;\n`,
        'vendor-app/src/components/chat/AnswerList.module.scss': [
          `@use '@/assets/css/scss/components/button' as *;`,
          `.container {`,
          `  @extend %chat__result;`,
          `  // (%chat__result is centered)`,
          `  & > li { width: 100%; }`,
          `  dt { @extend %chat__result-list__dt; }`,
          `}`,
          ``,
        ].join('\n'),
      },
    });

    const usage = docs['vendor-app/src/components/chat/AnswerList.module.scss'];
    const vendorResult = docs['vendor-app/vendor/_assets/scss/_layout/chat/__result.scss'];

    assert.deepEqual(await defsAt(usage, '%chat__result', 0), [[vendorResult.uri.fsPath, 2, 3]]);
    assert.deepEqual(await defsAt(usage, '%chat__result', 8), [[vendorResult.uri.fsPath, 2, 3]]);
    assert.deepEqual(await defsAt(usage, '%chat__result-list__dt', 1), [[vendorResult.uri.fsPath, 4, 7]]);

    const md = await hoverText(vendorResult, '&__result', 3);
    assert.ok(md, 'expected hover markdown for vendor &__result');
    assert.ok(md.includes('**%chat__result**'), md);
    assert.ok(md.includes('@extend references in workspace: **1**'), md);
    assert.ok(md.includes('AnswerList.module.scss:3'), md);
    assert.ok(!md.includes('AnswerList.module.scss:4'), md);
    assert.ok(!md.includes('AnswerList.module.scss:6'), md);
  });

  it('resolves SCSS @extend %chat__result without matching preceding comment decoy', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['scss-app'],
      files: {
        'scss-app/vite.config.js': `import path from 'node:path';\nexport default {\n  resolve: { alias: [{ find: '@scss', replacement: path.resolve(__dirname, '../_assets/scss') }] },\n};\n`,
        '_assets/scss/_layout/chat/__chat.scss': `@use './__result' as chatResult;\n%chat {\n  @include chatResult.contract($bp);\n}\n`,
        '_assets/scss/_layout/chat/__result.scss': `@mixin contract($base-breakpoint) {\n  &__result {\n    width: 100%;\n  }\n}\n`,
        'scss-app/src/assets/css/scss/layout/_chat_result.scss': [
          `@use '@scss/_layout/chat/__chat' as *;`,
          `// NOTE: layout is handled by %chat__result (shell contract).`,
          ``,
          `.chat {`,
          `  &-result {`,
          `    @extend %chat__result;`,
          `  }`,
          `}`,
          ``,
        ].join('\n'),
      },
    });

    const usage = docs['scss-app/src/assets/css/scss/layout/_chat_result.scss'];
    const resultFile = docs['_assets/scss/_layout/chat/__result.scss'];
    const expected = [[resultFile.uri.fsPath, 2, 3]];

    assert.deepEqual(await defsAt(usage, '%chat__result;', 0), expected);
    assert.deepEqual(await defsAt(usage, '%chat__result;', 8), expected);

    const md = await hoverText(resultFile, '&__result', 3);
    assert.ok(md, 'expected hover markdown for &__result');
    assert.ok(md.includes('**%chat__result**'), md);
    assert.ok(md.includes('@extend references in workspace: **1**'), md);
    assert.ok(md.includes('_chat_result.scss:6'), md);
  });

  it('rejects comment, string, unreferenced mixin comment, and similar-name false positives', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      files: {
        'app/src/_defs.scss': [
          `// %chat__result { color: red; }`,
          `/* %chat { &__result { color: blue; } } */`,
          `.literal { content: "%chat__result {"; }`,
          `// Include from %chat root`,
          `@mixin unreferenced() {`,
          `  &__result { color: green; }`,
          `}`,
          `%chat {`,
          `  &__result { display: flex; }`,
          `}`,
          ``,
        ].join('\n'),
        'app/src/usage.scss': [
          `@use './defs' as *;`,
          `.a {`,
          `  // @extend %chat__result;`,
          `  /* @extend %chat__result; */`,
          `  content: "@extend %chat__result;";`,
          `  @extend %chat__results;`,
          `  @extend %chat__result-missing;`,
          `  @extend %chat__result-list;`,
          `  @extend %chat__result;`,
          `}`,
          ``,
        ].join('\n'),
        'app/src/View.svelte': [
          `<!-- @extend %chat__result; -->`,
          `<style lang="scss">`,
          `  .box {`,
          `    // @extend %chat__result;`,
          `    content: "@extend %chat__result;";`,
          `  }`,
          `</style>`,
          ``,
        ].join('\n'),
      },
    });

    const defsDoc = docs['app/src/_defs.scss'];
    const usageDoc = docs['app/src/usage.scss'];
    const svelteDoc = docs['app/src/View.svelte'];

    assert.deepEqual(await defsAt(usageDoc, '// @extend %chat__result;', 12), []);
    assert.deepEqual(await defsAt(usageDoc, '/* @extend %chat__result; */', 12), []);
    assert.deepEqual(await defsAt(usageDoc, 'content: "@extend %chat__result;";', 19), []);
    assert.deepEqual(await defsAt(usageDoc, '%chat__results', 1), []);
    assert.deepEqual(await defsAt(usageDoc, '%chat__result-missing', 1), []);
    assert.deepEqual(await defsAt(svelteDoc, '<!-- @extend %chat__result; -->', 14), []);
    assert.deepEqual(await defsAt(svelteDoc, '// @extend %chat__result;', 12), []);

    // Hover on comment/string/extend lines or unreferenced mixin must return null
    assert.equal(await hoverText(defsDoc, '// %chat__result {', 4), null);
    assert.equal(await hoverText(defsDoc, '"%chat__result {"', 2), null);
    assert.equal(await hoverText(defsDoc, '&__result { color: green; }', 3), null);
    assert.equal(await hoverText(usageDoc, '@extend %chat__result;', 9), null);

    // Real %chat { &__result } hover counts only the single real usage line
    const md = await hoverText(defsDoc, '&__result { display: flex; }', 3);
    assert.ok(md, 'expected hover markdown for real &__result');
    assert.ok(md.includes('**%chat__result**'), md);
    assert.ok(md.includes('@extend references in workspace: **1**'), md);
    assert.ok(md.includes('usage.scss:9'), md);
    assert.ok(!md.includes('usage.scss:3'), md);
    assert.ok(!md.includes('usage.scss:4'), md);
    assert.ok(!md.includes('usage.scss:5'), md);
    assert.ok(!md.includes('usage.scss:8'), md);
    assert.ok(!md.includes('View.svelte'), md);
  });

  it('supports same-file mixin, @forward prefix, nested mixin, Vue SFC, indented Sass, and interpolation', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      files: {
        'app/src/_inner.scss': `@mixin contract {\n  &__item { color: red; }\n}\n@mixin progress {\n  %progress-log {\n    &__message { color: gray; }\n  }\n}\n`,
        'app/src/_mid.scss': `@use './inner' as inner;\n@forward './inner' as fwd-*;\n@mixin wrap() {\n  @include inner.contract;\n}\n`,
        'app/src/_local.scss': `@mixin local-part {\n  &__badge { display: inline; }\n}\n%card {\n  @include local-part();\n}\n`,
        'app/src/_entry.scss': `@use './mid' as mid;\n%panel {\n  @include mid.wrap;\n}\n%prefixed {\n  @include mid.fwd-contract();\n}\n@include mid.fwd-progress();\n`,
        'app/src/Panel.vue': `<template><div class="box" /></template>\n<style lang="scss">\n@use './entry';\n@use './local';\n.box {\n  @extend %panel__item;\n  @extend %prefixed__item;\n  @extend %progress-log__message;\n  @extend %card__badge;\n}\n</style>\n`,
        'app/src/indented.sass': `%chip\n  &__label\n    color: black\n.tag\n  @extend %chip__label\n`,
        'app/src/_interp.scss': `%font {\n  &-#{$weight} {\n    font-weight: 700;\n  }\n}\n`,
        'app/src/_interp_use.scss': `@use './interp';\n.b { @extend %font-bold; }\n`,
      },
    });

    const vueDoc = docs['app/src/Panel.vue'];
    const innerDoc = docs['app/src/_inner.scss'];
    const localDoc = docs['app/src/_local.scss'];
    const sassDoc = docs['app/src/indented.sass'];
    const interpDoc = docs['app/src/_interp.scss'];
    const interpUseDoc = docs['app/src/_interp_use.scss'];

    assert.deepEqual(await defsAt(vueDoc, '%panel__item', 2), [[innerDoc.uri.fsPath, 2, 3]]);
    assert.deepEqual(await defsAt(vueDoc, '%prefixed__item', 2), [[innerDoc.uri.fsPath, 2, 3]]);
    assert.deepEqual(await defsAt(vueDoc, '%progress-log__message', 2), [[innerDoc.uri.fsPath, 6, 5]]);
    assert.deepEqual(await defsAt(vueDoc, '%card__badge', 2), [[localDoc.uri.fsPath, 2, 3]]);
    assert.deepEqual(await defsAt(sassDoc, '%chip__label', 2), [[sassDoc.uri.fsPath, 2, 3]]);
    assert.deepEqual(await defsAt(interpUseDoc, '%font-bold', 2), [[interpDoc.uri.fsPath, 2, 3]]);

    const innerHover = await hoverText(innerDoc, '&__item', 3);
    assert.ok(innerHover?.includes('**%panel__item**'), innerHover);
    assert.ok(innerHover?.includes('**%prefixed__item**'), innerHover);
    assert.ok(innerHover?.includes('Panel.vue:6'), innerHover);
    assert.ok(innerHover?.includes('Panel.vue:7'), innerHover);

    const localHover = await hoverText(localDoc, '&__badge', 3);
    assert.ok(localHover?.includes('**%card__badge**'), localHover);
    assert.ok(localHover?.includes('Panel.vue:9'), localHover);

    const sassHover = await hoverText(sassDoc, '&__label', 3);
    assert.ok(sassHover?.includes('**%chip__label**'), sassHover);
    assert.ok(sassHover?.includes('indented.sass:5'), sassHover);
  });

  it('respects cancellation tokens and hoverWorkspaceScan=false', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      hoverWorkspaceScan: false,
      files: {
        'app/src/_chat.scss': `@use './result' as r;\n%chat { @include r.contract(); }\n`,
        'app/src/_result.scss': `@mixin contract() {\n  &__result { color: red; }\n}\n`,
        'app/src/use.scss': `@use './chat';\n.a { @extend %chat__result; }\n`,
      },
    });

    const resultDoc = docs['app/src/_result.scss'];
    const useDoc = docs['app/src/use.scss'];

    assert.equal(await hoverText(resultDoc, '&__result', 3), null);

    const cts = new CancellationTokenSource();
    cts.cancel();
    assert.deepEqual(await defsAt(useDoc, '%chat__result', 2, cts.token), []);
    assert.equal(await hoverText(resultDoc, '&__result', 3, cts.token), null);
  });

  it('P0-1: handles unquoted url(https://...) without breaking remaining stylesheet parsing', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      files: {
        'app/src/main.scss': [
          `@import url(https://fonts.googleapis.com/css2?family=Inter);`,
          `.box { background: url(https://example.com/bg.png); @extend %chat__result; }`,
          `%chat { &__result { color: red; } }`,
          ``,
        ].join('\n'),
      },
    });

    const doc = docs['app/src/main.scss'];
    assert.deepEqual(await defsAt(doc, '%chat__result', 2), [[doc.uri.fsPath, 3, 9]]);
    const md = await hoverText(doc, '&__result', 3);
    assert.ok(md?.includes('**%chat__result**'), md ?? 'null');
    assert.ok(md?.includes('main.scss:2'), md ?? 'null');
  });

  it('P0-2: resolves @extend inside external _assets file to sibling _assets file without cross-wiring to vendor/_assets', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['vendor-app'],
      files: {
        'vendor-app/vendor/_assets/scss/_layout/chat/__chat.scss': `%chat {\n  &-width { width: 100%; }\n}\n`,
        '_assets/scss/_layout/chat/__chat.scss': `%chat {\n  &-width { width: 100%; }\n}\n`,
        '_assets/scss/_layout/chat/__result.scss': `@mixin contract() {\n  &__result {\n    & > div { @extend %chat-width; }\n  }\n}\n`,
      },
    });

    const extResult = docs['_assets/scss/_layout/chat/__result.scss'];
    const extChat = docs['_assets/scss/_layout/chat/__chat.scss'];
    assert.deepEqual(await defsAt(extResult, '%chat-width', 2), [[extChat.uri.fsPath, 2, 3]]);
  });

  it('P0-3: keeps indented Sass comment line sync across consecutive indented comments', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      files: {
        'app/src/styles.sass': [
          `// first comment`,
          `  still commented`,
          `// second comment`,
          `  %fake`,
          `    &__result`,
          `      color: red`,
          `.box`,
          `  @extend %fake__result`,
          ``,
        ].join('\n'),
      },
    });

    const doc = docs['app/src/styles.sass'];
    assert.deepEqual(await defsAt(doc, '%fake__result', 2), []);
    assert.equal(await hoverText(doc, '&__result', 3), null);
  });

  it('P1-4: deduplicates externalQueue so repeated @scss imports do not crowd out unique external targets', async context => {
    const files = {
      '_assets/scss/_vars.scss': `$gap: 8px;\n`,
      '_assets/scss/_target.scss': `%secret-placeholder { color: red; }\n`,
      'app/vite.config.js': `import path from 'node:path';\nexport default { resolve: { alias: { '@scss': path.resolve(__dirname, '../_assets/scss') } } };\n`,
      'app/src/consumer.scss': `.a { @extend %secret-placeholder; }\n`,
      'app/src/target-importer.scss': `@use '@scss/_target' as *;\n`,
    };
    for (let i = 0; i < 135; i++) {
      files[`app/src/many/f${String(i).padStart(3, '0')}.scss`] = `@use '@scss/_vars' as *;\n`;
    }
    const { docs } = await setupWorkspace(context, { folders: ['app'], files });
    const consumer = docs['app/src/consumer.scss'];
    const target = docs['_assets/scss/_target.scss'];
    assert.deepEqual(await defsAt(consumer, '%secret-placeholder', 2), [[target.uri.fsPath, 1, 1]]);
  });

  it('P1-5 & P1-6 & P1-7: handles @forward prefix+show/hide, multi-hop @import barrels, and bare relative @forward', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      files: {
        'app/vite.config.js': `import path from 'node:path';\nexport default { resolve: { alias: { '@scss': path.resolve(__dirname, '../_assets/scss') } } };\n`,
        'app/src/_inner.scss': [
          `@mixin contract() { &__item { color: red; } }`,
          `@mixin secret() { &__hidden { color: blue; } }`,
          ``,
        ].join('\n'),
        'app/src/_fwd.scss': [
          `@forward './inner' as fwd-* show contract;`,
          `@forward './inner' as hid-* hide secret;`,
          ``,
        ].join('\n'),
        'app/src/_leaf.scss': `@mixin barrel-mixin() { &__leaf { color: green; } }\n`,
        'app/src/_barrel.scss': `@import './leaf';\n`,
        'app/src/_entry_barrel.scss': `@import './barrel';\n`,
        '_assets/scss/_utils/__placeholders.scss': `%ext-util { display: block; }\n`,
        '_assets/scss/_utils/_index.scss': `@forward '__placeholders';\n`,
        'app/src/use.scss': [
          `@use './fwd' as f;`,
          `@use './entry_barrel' as eb;`,
          `@import './entry_barrel';`,
          `@use '@scss/_utils' as *;`,
          `%ok { @include f.fwd-contract(); }`,
          `%no1 { @include f.fwd-secret(); }`,
          `%no2 { @include f.hid-secret(); }`,
          `%bar { @include barrel-mixin(); }`,
          `%bar2 { @include eb.barrel-mixin(); }`,
          `.x {`,
          `  @extend %ok__item;`,
          `  @extend %no1__hidden;`,
          `  @extend %no2__hidden;`,
          `  @extend %bar__leaf;`,
          `  @extend %bar2__leaf;`,
          `  @extend %ext-util;`,
          `}`,
          ``,
        ].join('\n'),
      },
    });

    const useDoc = docs['app/src/use.scss'];
    const innerDoc = docs['app/src/_inner.scss'];
    const leafDoc = docs['app/src/_leaf.scss'];
    const extUtilDoc = docs['_assets/scss/_utils/__placeholders.scss'];

    assert.deepEqual(await defsAt(useDoc, '%ok__item', 2), [[innerDoc.uri.fsPath, 1, 21]]);
    assert.deepEqual(await defsAt(useDoc, '%no1__hidden', 2), []);
    assert.deepEqual(await defsAt(useDoc, '%no2__hidden', 2), []);
    assert.deepEqual(await defsAt(useDoc, '%bar__leaf', 2), [[leafDoc.uri.fsPath, 1, 25]]);
    assert.deepEqual(await defsAt(useDoc, '%bar2__leaf', 2), [[leafDoc.uri.fsPath, 1, 25]]);
    assert.deepEqual(await defsAt(useDoc, '%ext-util', 2), [[extUtilDoc.uri.fsPath, 1, 1]]);
  });

  it('P1-8: finds workspace mixin callers even when a neighbor caller also exists', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      files: {
        'app/src/mixins/_card.scss': `@mixin body() {\n  &__title { font-weight: 700; }\n}\n`,
        'app/src/mixins/_caller1.scss': `@use './card' as c;\n%alpha { @include c.body(); }\n`,
        'app/src/pages/deep/_caller2.scss': `@use '../../mixins/card' as c;\n%beta { @include c.body(); }\n`,
        'app/src/pages/use.scss': `@use './deep/caller2';\n.box { @extend %beta__title; }\n`,
      },
    });

    const cardDoc = docs['app/src/mixins/_card.scss'];
    const md = await hoverText(cardDoc, '&__title', 3);
    assert.ok(md?.includes('**%alpha__title**'), md ?? 'null');
    assert.ok(md?.includes('**%beta__title**'), md ?? 'null');
    assert.ok(md?.includes('use.scss:2'), md ?? 'null');
  });

  it('P1-9: separates relative and absolute interpolated definitions inside mixins', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      files: {
        'app/src/_theme.scss': [
          `@mixin theme() {`,
          `  &-dark-#{$x} { color: black; }`,
          `}`,
          `@mixin with-abs() {`,
          `  %abs-#{$y} { color: red; }`,
          `}`,
          `.regular-class { @include theme(); }`,
          `%chat { @include with-abs(); }`,
          ``,
        ].join('\n'),
        'app/src/use.scss': [
          `@use './theme';`,
          `.a { @extend %-dark-mode; }`,
          `.b { @extend %chatabs-foo; }`,
          `.c { @extend %abs-foo; }`,
          ``,
        ].join('\n'),
      },
    });

    const themeDoc = docs['app/src/_theme.scss'];
    const useDoc = docs['app/src/use.scss'];
    assert.deepEqual(await defsAt(useDoc, '%-dark-mode', 2), []);
    assert.deepEqual(await defsAt(useDoc, '%chatabs-foo', 2), []);
    assert.deepEqual(await defsAt(useDoc, '%abs-foo', 2), [[themeDoc.uri.fsPath, 5, 3]]);
  });

  it('P1-10: handles quoted strings containing #{...} with inner matching quotes', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      files: {
        'app/src/main.scss': [
          `.box {`,
          `  content: "hello #{map.get($m, "a(b")} world";`,
          `  content: "a #{"@extend %chat__result;"} b";`,
          `  @extend %chat__result;`,
          `}`,
          `%chat { &__result { color: red; } }`,
          ``,
        ].join('\n'),
      },
    });

    const doc = docs['app/src/main.scss'];
    assert.deepEqual(await defsAt(doc, '%chat__result;', 2), []);
    const lastExtendOffset = doc.getText().lastIndexOf('%chat__result;');
    const res = await definitionProvider.provideDefinition(doc, doc.positionAt(lastExtendOffset + 2), token);
    assert.deepEqual(
      [res].flat().filter(Boolean).map(loc => [loc.uri.fsPath, loc.range.start.line + 1, loc.range.start.character + 1]),
      [[doc.uri.fsPath, 6, 9]]
    );
    const md = await hoverText(doc, '&__result', 3);
    assert.ok(md?.includes('@extend references in workspace: **1**'), md ?? 'null');
    assert.ok(md?.includes('main.scss:4'), md ?? 'null');
    assert.ok(!md?.includes('main.scss:3'), md ?? 'null');
  });

  it('P1-11: detects Vue <style lang="sass"> +mixin callers during reverse hover', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      files: {
        'app/src/_m.scss': `@mixin contract() {\n  &__item { color: red; }\n}\n`,
        'app/src/Comp.vue': [
          `<template><div class="box" /></template>`,
          `<style lang="sass">`,
          `@use './m' as m`,
          `%card`,
          `  +m.contract`,
          `.box`,
          `  @extend %card__item`,
          `</style>`,
          ``,
        ].join('\n'),
      },
    });

    const mDoc = docs['app/src/_m.scss'];
    const md = await hoverText(mDoc, '&__item', 3);
    assert.ok(md?.includes('**%card__item**'), md ?? 'null');
    assert.ok(md?.includes('Comp.vue:7'), md ?? 'null');
  });

  it('P2: handles combinator placeholder, meta.load-css, compact !optional, @include using, bare &, accurate containerLine, and backtick sanitization', async context => {
    const { docs } = await setupWorkspace(context, {
      folders: ['app'],
      files: {
        'app/src/_ico.scss': `%ico {\n  &-bg {\n    &-base { background-repeat: no-repeat; }\n  }\n}\n`,
        'app/src/_loader.scss': `@use 'sass:meta';\n@include meta.load-css('./ico');\n`,
        'app/src/_defs.scss': [
          `@mixin responsive() { @content; }`,
          `@mixin wrap() {`,
          `  @include responsive using ($bp) {`,
          `    &__result { color: red; }`,
          `  }`,
          `}`,
          `%chat {`,
          `  & {`,
          `    @include wrap();`,
          `  }`,
          `}`,
          `.parent {`,
          `  > %weather-md-grid-placement { grid-column: span 2; }`,
          `}`,
          ``,
        ].join('\n'),
        'app/src/use.scss': [
          `@use './loader';`,
          `@use './defs';`,
          `.card,`,
          `[data-x="\`hack\`"] {`,
          `  // comment before extend`,
          `  @extend %ico-bg-base!optional;`,
          `  @extend %chat__result!optional;`,
          `  @extend %weather-md-grid-placement;`,
          `}`,
          ``,
        ].join('\n'),
      },
    });

    const icoDoc = docs['app/src/_ico.scss'];
    const defsDoc = docs['app/src/_defs.scss'];
    const useDoc = docs['app/src/use.scss'];

    assert.deepEqual(await defsAt(useDoc, '%ico-bg-base', 2), [[icoDoc.uri.fsPath, 3, 5]]);
    assert.deepEqual(await defsAt(useDoc, '%chat__result', 2), [[defsDoc.uri.fsPath, 4, 5]]);
    assert.deepEqual(await defsAt(useDoc, '%weather-md-grid-placement', 2), [[defsDoc.uri.fsPath, 13, 5]]);

    const md = await hoverText(defsDoc, '&__result', 3);
    assert.ok(md?.includes('**%chat__result**'), md ?? 'null');
    assert.ok(md?.includes('use.scss:7'), md ?? 'null');
    assert.ok(!md?.includes('``hack``'), md ?? 'null');
  });
});
