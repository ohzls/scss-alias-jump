import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const uri = fsPath => ({ fsPath, scheme: 'file', toString: () => pathToFileURL(fsPath).href });
const require = createRequire(import.meta.url);
const Module = require('node:module');
const baseLoad = Module._load;
let files, aliases, onStat, workspaceFolders;
const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 };
const vscode = {
  FileType,
  Uri: { file: uri },
  Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
  RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
  CancellationError: class extends Error {},
  CancellationTokenSource: class {
    token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
    cancel() { this.token.isCancellationRequested = true; }
    dispose() {}
  },
  workspace: {
    get workspaceFolders() { return workspaceFolders; },
    getWorkspaceFolder: () => undefined,
    findFiles: async () => files,
    getConfiguration: (_, consumer) => ({ get: key => key === 'scssAliasJump.aliases' ? aliases.get(consumer?.fsPath) : undefined }),
    fs: {
      readFile: file => readFile(file.fsPath),
      async stat(file) {
        await onStat?.(file.fsPath);
        const s = await stat(file.fsPath);
        return Object.assign(s, { type: s.isDirectory() ? FileType.Directory : FileType.File });
      },
    },
  },
};
let findClassUsages, clearClassUsageCache, resolveCssModulePath, clearWorkspaceViteAliasCache;
try {
  Module._load = (name, ...args) => name === 'vscode' ? vscode : baseLoad.call(Module, name, ...args);
  ({ findClassUsages, clearClassUsageCache } = require(join(resolve(process.env.SCSS_ALIAS_JUMP_TEST_DIST ?? 'dist'), 'classUsage.js')));
  ({ resolveCssModulePath } = require(join(resolve(process.env.SCSS_ALIAS_JUMP_TEST_DIST ?? 'dist'), 'cssModules.js')));
  ({ clearWorkspaceViteAliasCache } = require(join(resolve(process.env.SCSS_ALIAS_JUMP_TEST_DIST ?? 'dist'), 'viteWorkspaceAliases.js')));
} finally {
  Module._load = baseLoad;
}

async function fixture(t, input) {
  const root = await mkdtemp(join(tmpdir(), 'scss-module-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  aliases = new Map();
  onStat = undefined;
  clearClassUsageCache();
  const paths = {};
  for (const [name, text] of Object.entries(input)) {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
    paths[name] = uri(file);
  }
  files = Object.keys(paths).filter(name => /\.(?:tsx?|jsx?|vue|svelte|html)$/.test(name)).map(name => paths[name]);
  return paths;
}
async function positions(className, moduleUri) {
  const refs = await findClassUsages(className, { forUri: moduleUri, moduleUri });
  return refs.map(({ uri, pos }) => [uri.fsPath, pos.line, pos.character]);
}

test('module usages resolve exact imports and exclude decoys, property chains and parameter shadows', async t => {
  const source = [
    "import live from './a/Panel.module.scss';",
    "import * as other from './b/Panel.module';",
    "/* import ghost from './a/Panel.module.scss'; */",
    'const first = live.title;',
    'const bracket = live["title"];',
    'const unrelated = props.live.title;',
    'const ignored = `live.title`;',
    'const use = (live) => live.title;',
    'const strict = other.title;',
    'const ghostUse = ghost.title;',
    'const node = <div className={live.title}/>;',
    'const plain = <div className="title"/>;',
    '{ const live = local; const ignored = live.title; }',
    'const after = live.title;',
  ];
  const paths = await fixture(t, {
    'a/Panel.module.scss': '.title {}', 'b/Panel.module.scss': '.title {}', 'view.tsx': source.join('\n'),
  });
  const view = paths['view.tsx'].fsPath;
  const a = paths['a/Panel.module.scss'];
  const b = paths['b/Panel.module.scss'];
  const location = line => [view, line, source[line].indexOf('title')];
  const expectedA = [3, 4, 10, 13].map(location);
  const expectedB = [location(8)];
  assert.deepEqual(await Promise.all([positions('title', a), positions('title', b)]), [expectedA, expectedB]);
  assert.deepEqual(await positions('title', b), expectedB);
  assert.deepEqual(await positions('title', a), expectedA);
});

test('stylesheet import resolution uses each consumer resource and handles a Vue template expression', async t => {
  const source = [
    '<script setup>',
    "import sheet from '@styles/Panel.module';",
    '</script>',
    '<template>',
    '  <div :class="sheet.title"/>',
    '  <div class="title"/>',
    '  <div :class="props.sheet.title"/>',
    '</template>',
  ];
  const paths = await fixture(t, {
    'a/Panel.module.scss': '.title {}', 'b/Panel.module.scss': '.title {}',
    'view.vue': source.join('\n'), 'other.tsx': "import sty from '@styles/Panel.module';\nsty.title",
  });
  aliases.set(paths['view.vue'].fsPath, { '@styles': dirname(paths['a/Panel.module.scss'].fsPath) });
  aliases.set(paths['other.tsx'].fsPath, { '@styles': dirname(paths['b/Panel.module.scss'].fsPath) });
  assert.deepEqual(await positions('title', paths['a/Panel.module.scss']), [[paths['view.vue'].fsPath, 4, source[4].indexOf('title')]]);
  assert.deepEqual(await positions('title', paths['b/Panel.module.scss']), [[paths['other.tsx'].fsPath, 1, 4]]);
});

test('unchanged global scans still find plain CSS imports, template classes and Vue local module bindings', async t => {
  const paths = await fixture(t, {
    'theme.css': '.title {}', 'view.tsx': "import theme from './theme.css';\ntheme.title",
    'plain.html': '<div class="title"/>', 'local.vue': '<template><i :class="$style.title"/></template><style module>.title {}</style>',
  });
  const refs = await findClassUsages('title', { forUri: paths['theme.css'] });
  assert.deepEqual(refs.map(x => x.uri.fsPath).sort(), [paths['view.tsx'].fsPath, paths['plain.html'].fsPath, paths['local.vue'].fsPath].sort());
});

test('cache invalidation leaves a stalled request in its old alias generation', { timeout: 1800 }, async t => {
  const paths = await fixture(t, {
    'a/Panel.module.scss': '.title {}', 'b/Panel.module.scss': '.title {}',
    'view.tsx': "import sty from '@styles/Panel.module';\nsty.title",
  });
  const a = paths['a/Panel.module.scss'];
  const b = paths['b/Panel.module.scss'];
  const view = paths['view.tsx'].fsPath;
  aliases.set(view, { '@styles': dirname(a.fsPath) });
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  onStat = async name => {
    if (name !== a.fsPath) return;
    entered();
    await wait;
  };
  const old = positions('title', a);
  const timer = setTimeout(() => entered(false), 500);
  try {
    assert.notEqual(await started, false, 'the first scan must resolve its module before being released');
    aliases.set(view, { '@styles': dirname(b.fsPath) });
    clearClassUsageCache();
    assert.deepEqual(await positions('title', a), []);
    assert.deepEqual(await positions('title', b), [[view, 1, 4]]);
    release();
    assert.deepEqual(await old, [[view, 1, 4]]);
    assert.deepEqual(await positions('title', a), []);
  } finally {
    clearTimeout(timer);
    release();
    await old;
  }
});

test('loop temporaries and method parameters shadow only their own module references', async t => {
  const source = [
    "import live from './Panel.module.scss';",
    'const first = live.title;',
    'for (const live of items) { use(live.title); }',
    'class Viewer { render(live) { return live.title; } }',
    'const renderer = { render(live) { return live.title; } };',
    'const after = live.title;',
  ];
  const paths = await fixture(t, { 'Panel.module.scss': '.title {}', 'view.tsx': source.join('\n') });
  assert.deepEqual(await positions('title', paths['Panel.module.scss']), [1, 5].map(line => [
    paths['view.tsx'].fsPath, line, source[line].indexOf('title'),
  ]));
});

test('JSX and template literal text are ignored while embedded expressions retain source coordinates', async t => {
  const source = [
    "import live from './Panel.module.scss';",
    'const node = <div>live.title <i title={live.title}/>{live.title}</div>;',
    'const label = `literal live.title, ${live.title}`;',
  ];
  const paths = await fixture(t, { 'Panel.module.scss': '.title {}', 'view.tsx': source.join('\n') });
  const consumer = paths['view.tsx'].fsPath;
  assert.deepEqual(await positions('title', paths['Panel.module.scss']), [
    [consumer, 1, source[1].indexOf('live.title', source[1].indexOf('title={')) + 5],
    [consumer, 1, source[1].lastIndexOf('live.title') + 5],
    [consumer, 2, source[2].lastIndexOf('live.title') + 5],
  ]);
});

test('module references under the file-size limit keep shadow lookup within the existing scan budget', async t => {
  const repeats = 14_000;
  const source = "import live from './Panel.module.scss';\n"
    + '{ const live = other; void live; }\n'.repeat(repeats)
    + 'void live.title;\n'.repeat(repeats);
  assert.ok(Buffer.byteLength(source) < 1024 * 1024);
  const paths = await fixture(t, { 'Panel.module.scss': '.title {}', 'view.tsx': source });
  const started = performance.now();
  const result = await positions('title', paths['Panel.module.scss']);
  const elapsed = performance.now() - started;
  assert.equal(result.length, 200);
  assert.deepEqual(result[0], [paths['view.tsx'].fsPath, repeats + 1, 10]);
  assert.ok(elapsed < 1500, 'module reference scan took ' + Math.round(elapsed) + 'ms');
});

test('keeps exact repeated static component classes while excluding surrounding markup and JS decoys', async t => {
  const vue = [
    '<script>const markup = \'<div class="q q" />\';</script>',
    '<template>',
    '  <!-- <div class="q" /> -->',
    '  <div title=\'class="q"\' data-class="q" :class="dynamic" class="q q q-longer"/>',
    '</template>',
    '<style>/* <div class="q"/> */</style>',
  ];
  const svelte = [
    '<script>const ignored = \'<div class="q" />\';</script>',
    '<div title={\'class="q"\'} class="q q-longer q"/>',
    '<!-- <div class="q"/> -->',
  ];
  const paths = await fixture(t, {
    'Panel.module.scss': '.q {}',
    'Component.vue': vue.join('\n'),
    'Other.svelte': svelte.join('\n'),
    'View.tsx': 'export const view = <div className="q"/>;',
  });
  const vueOffset = vue[3].indexOf('q q q-longer');
  const svelteOffset = svelte[1].indexOf('q q-longer q');
  assert.deepEqual(await positions('q', paths['Panel.module.scss']), [
    [paths['Component.vue'].fsPath, 3, vueOffset],
    [paths['Component.vue'].fsPath, 3, vueOffset + 2],
    [paths['Other.svelte'].fsPath, 1, svelteOffset],
    [paths['Other.svelte'].fsPath, 1, svelteOffset + 'q q-longer '.length],
  ]);
});

test('prefers explicitly imported module references on the same tag as static attributes', async t => {
  const line = '  <div class="title title" :class="live.title" title="title"/>';
  const paths = await fixture(t, {
    'Panel.module.scss': '.title {}',
    'Component.vue': "<script setup>import live from './Panel.module.scss';</script>\n<template>\n" + line + '\n</template>',
  });
  assert.deepEqual(await positions('title', paths['Panel.module.scss']), [
    [paths['Component.vue'].fsPath, 2, line.indexOf('live.title') + 5],
  ]);
});

test('resolves nested monorepo CSS Module aliases forward and reverse under parent workspace root', async t => {
  const paths = await fixture(t, {
    'nlrc/vite.config.ts': [
      "import { defineConfig } from 'vite';",
      "import path from 'path';",
      "const toPosixPath = (p: string) => p.replace(/\\\\/g, '/');",
      'export default defineConfig({',
      '  resolve: {',
      '    alias: [',
      "      { find: /^katex$/, replacement: toPosixPath(path.resolve(__dirname, './vendor/katex.js')) },",
      "      { find: '@', replacement: toPosixPath(path.resolve(__dirname, './src')) },",
      '    ],',
      '  },',
      '});',
    ].join('\n'),
    'nlrc/src/AppLayout.module.scss': '.pageInner { color: red; }\n',
    'nlrc/src/App.tsx': [
      "import layout from '@/AppLayout.module.scss';",
      'export const view = <main className={layout.pageInner} />;',
    ].join('\n'),
  });
  const rootDir = dirname(dirname(dirname(paths['nlrc/src/App.tsx'].fsPath)));
  workspaceFolders = [{ name: 'projects', uri: uri(rootDir) }];
  clearWorkspaceViteAliasCache();
  try {
    const appPath = paths['nlrc/src/App.tsx'].fsPath;
    const modulePath = paths['nlrc/src/AppLayout.module.scss'].fsPath;
    const resolved = await resolveCssModulePath('@/AppLayout.module.scss', appPath, {}, paths['nlrc/src/App.tsx']);
    assert.equal(resolved, modulePath);
    assert.deepEqual(await positions('pageInner', paths['nlrc/src/AppLayout.module.scss']), [
      [appPath, 1, 'export const view = <main className={layout.'.length],
    ]);
  } finally {
    workspaceFolders = undefined;
    clearWorkspaceViteAliasCache();
  }
});
