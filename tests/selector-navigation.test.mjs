import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const baseLoad = Module._load;
const dist = resolve(process.env.SCSS_ALIAS_JUMP_TEST_DIST ?? fileURLToPath(new URL('../dist/', import.meta.url)));

const file = fsPath => ({
  fsPath, path: fsPath, scheme: 'file', query: '',
  toString: () => pathToFileURL(fsPath).href,
});
const noListener = () => ({ dispose() {} });
const token = { isCancellationRequested: false, onCancellationRequested: noListener };
class Position {
  constructor(line, character) { Object.assign(this, { line, character }); }
}
class Range {
  constructor(start, end) { Object.assign(this, { start, end }); }
  contains(position) {
    const compare = (left, right) => left.line - right.line || left.character - right.character;
    return compare(position, this.start) >= 0 && compare(position, this.end) <= 0;
  }
}
class Location {
  constructor(uri, position) { Object.assign(this, { uri, range: new Range(position, position) }); }
}
class CancellationTokenSource {
  token = { ...token };
  cancel() { this.token.isCancellationRequested = true; }
  dispose() {}
}
class MarkdownString {
  value = '';
  appendMarkdown(text) { this.value += text; return this; }
}
class Hover {
  constructor(markdown) { this.contents = [markdown]; }
}

const languageByExtension = {
  '.scss': 'scss', '.sass': 'sass', '.css': 'css',
  '.vue': 'vue', '.svelte': 'svelte', '.tsx': 'typescriptreact',
};
let root;
async function openDocument(uri) {
  const text = await readFile(uri.fsPath, 'utf8');
  const lines = text.split('\n');
  const offsetAt = ({ line, character }) => lines.slice(0, line).reduce((n, raw) => n + raw.length + 1, 0) + character;
  const positionAt = (offset) => {
    const before = text.slice(0, offset).split('\n');
    return new Position(before.length - 1, before.at(-1).length);
  };
  return {
    uri, fileName: uri.fsPath, languageId: languageByExtension[extname(uri.fsPath)],
    lineCount: lines.length, version: 1, offsetAt, positionAt,
    getText: range => range ? text.slice(offsetAt(range.start), offsetAt(range.end)) : text,
    lineAt: line => ({ text: lines[line] }),
    getWordRangeAtPosition(position, regex) {
      const matches = lines[position.line].matchAll(new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g'));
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
const api = {
  Position, Range, Location, MarkdownString, Hover,
  CancellationError: class extends Error {}, CancellationTokenSource,
  Uri: { file, parse: value => ({ toString: () => value }) },
  workspace: {
    getWorkspaceFolder: () => undefined,
    getConfiguration: () => ({ get: key => key === 'scssAliasJump.hoverWorkspaceScan' ? true : undefined }),
    fs: { readFile: uri => readFile(uri.fsPath), stat: uri => stat(uri.fsPath) },
    openTextDocument: openDocument,
    async findFiles(glob) {
      const extensions = glob.match(/\{(.+)\}/)[1].split(',').map(ext => '.' + ext);
      return (await readdir(root)).filter(name => extensions.includes(extname(name))).map(name => file(join(root, name)));
    },
  },
};
let definitionProvider, hoverProvider, clearClassUsageCache;
try {
  Module._load = function (name, ...args) {
    return name === 'vscode' ? api : baseLoad.call(this, name, ...args);
  };
  const { ScssAliasDefinitionProvider } = require(join(dist, 'providers/definitionProvider.js'));
  const { ScssAliasHoverProvider } = require(join(dist, 'providers/hoverProvider.js'));
  ({ clearClassUsageCache } = require(join(dist, 'classUsage.js')));
  definitionProvider = new ScssAliasDefinitionProvider({ appendLine() {} });
  hoverProvider = new ScssAliasHoverProvider();
} finally {
  Module._load = baseLoad;
}

async function workspace(context, fixtures) {
  root = await mkdtemp(join(tmpdir(), 'scss-selector-navigation-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  clearClassUsageCache();
  return Object.fromEntries(await Promise.all(Object.entries(fixtures).map(async ([name, content]) => {
    const uri = file(join(root, name));
    await writeFile(uri.fsPath, content);
    return [name, await openDocument(uri)];
  })));
}

function cursor(document, text, offset = 0) {
  const index = document.getText().indexOf(text);
  assert.notEqual(index, -1, 'test fixture must contain ' + text);
  return document.positionAt(index + offset);
}
const coordinates = ({ line, character }) => [line, character];
const at = (document, text, offset = 0) => [document.uri.toString(), ...coordinates(cursor(document, text, offset))];
async function definitions(document, text, offset = 0) {
  const result = await definitionProvider.provideDefinition(document, cursor(document, text, offset), token);
  return [result].flat().filter(Boolean).map(({ uri, range }) => [uri.toString(), ...coordinates(range.start)]);
}
async function assertHover(doc, text, offset, expectedClass, usage, useAt) {
  const hover = await hoverProvider.provideHover(doc, cursor(doc, text, offset), token);
  const contents = hover?.contents.map(markdown => markdown.value).join('\n') ?? '';
  assert.ok(contents.startsWith('**.' + expectedClass + '**\n'), contents || 'no class hover returned');
  assert.ok(contents.includes('class usages in workspace: **1**'), contents);
  const links = [...contents.matchAll(/command:scss-alias-jump\.openLocation\?([^\s)]+)/g)]
    .map(([, payload]) => JSON.parse(decodeURIComponent(payload)));
  assert.deepEqual(links, [at(usage, useAt)]);
}

const importStyles = "import styles from './panel.module.scss';\n";
const use = name => 'export const node = styles.' + name + ';\n';

it('returns the CSS Module reference when its selector and closing brace share a line', async context => {
  const { 'panel.module.scss': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.module.scss': '.title { color: red; }\n',
    'usage.tsx': importStyles + use('title'),
  });
  assert.deepEqual(await definitions(style, '.title', 2), [at(usage, 'title')]);
});

it('resolves each reverse jump from its own same-line sibling selector span', async context => {
  const { 'panel.module.scss': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.module.scss': '.root { &-title { color: red; } &-icon { color: blue; } }\n',
    'usage.tsx': importStyles + 'export const pair = [styles["root-title"], styles["root-icon"]];\n',
  });
  const actual = await Promise.all([definitions(style, '&-title', 2), definitions(style, '&-icon', 2)]);
  assert.deepEqual(actual, [[at(usage, 'root-title')], [at(usage, 'root-icon')]]);
});

it('jumps from a Vue template class to its inline nested selector in external SCSS', async context => {
  const { 'panel.scss': style, 'Panel.vue': view } = await workspace(context, {
    'panel.scss': '.root { &-title { color: red; } }\n',
    'Panel.vue': '<template><div class="root-title"></div></template>\n',
  });
  assert.deepEqual(await definitions(view, 'root-title', 2), [at(style, '&-title')]);
});

it('jumps from a CSS Module use to the suffix under an interpolated selector', async context => {
  const { 'panel.module.scss': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.module.scss': "$stem: '.root';\n#{$stem} {\n  &Title {\n    color: red;\n  }\n}\n",
    'usage.tsx': importStyles + use('rootTitle'),
  });
  assert.deepEqual(await definitions(usage, 'rootTitle', 2), [at(style, '&Title')]);
});

it('keeps the exact nested selector and usage hover after a quoted URL on the same line', async context => {
  const { 'panel.module.scss': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.module.scss': '.root { background: url("https://example.test/a"); &-title { color: red; } }\n',
    'usage.tsx': importStyles + 'export const node = styles["root-title"];\n',
  });
  await assertHover(style, '&-title', 2, 'root-title', usage, 'root-title');
  assert.deepEqual(await definitions(style, '&-title', 2), [at(usage, 'root-title')]);
});

it('retains the class usage hover when its own rule contains an inline extend', async context => {
  const { 'panel.module.scss': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.module.scss': '%base { color: red; }\n.title { @extend %base; }\n',
    'usage.tsx': importStyles + use('title'),
  });
  await assertHover(style, '.title', 2, 'title', usage, 'title');
});

it('retains navigation and hover for an indented Sass CSS Module selector', async context => {
  const { 'panel.module.sass': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.module.sass': '.title:hover\n  color: red\n',
    'usage.tsx': "import styles from './panel.module.sass';\n" + use('title'),
  });
  assert.deepEqual(await definitions(usage, 'title', 2), [at(style, '.title', 1)]);
  await assertHover(style, '.title', 2, 'title', usage, 'title');
});

it('retains the direct class definition inside a Vue style block', async context => {
  const { 'Panel.vue': view } = await workspace(context, {
    'Panel.vue': '<template><div class="ready"></div></template>\n<style lang="scss">\n.ready { color: red; }\n</style>\n',
  });
  assert.deepEqual(await definitions(view, 'ready', 2), [at(view, '.ready', 1)]);
});

it('does not navigate or hover when the same ampersand suffix occurs only in a line comment', async context => {
  const { 'panel.module.scss': style } = await workspace(context, {
    'panel.module.scss': '.root {\n  // &-unused { color: red; }\n}\n',
    'usage.tsx': importStyles + 'export const node = styles["root-unused"];\n',
  });
  assert.deepEqual(await definitions(style, '&-unused', 2), []);
  assert.equal(await hoverProvider.provideHover(style, cursor(style, '&-unused', 2), token), null);
});

it('does not use a style language name embedded inside a different attribute value', async context => {
  const { 'Panel.vue': view } = await workspace(context, {
    'Panel.vue': '<template><div class="root-title"></div></template>\n'
      + "<style data-note=' lang=\"sass\"' lang='scss'>.root { &-title { color: red; } }</style>\n",
  });
  assert.deepEqual(await definitions(view, 'root-title', 2), [at(view, '&-title')]);
});

it('keeps a following inline Vue style after a self-closing external style tag', async context => {
  const { 'Panel.vue': view } = await workspace(context, {
    'Panel.vue': '<template><div class="root-title"></div></template>\n'
      + '<style lang="sass" src="./external.sass" />\n'
      + '<style lang="scss">.root { &-title { color: red; } }</style>\n',
  });
  assert.deepEqual(await definitions(view, 'root-title', 2), [at(view, '&-title')]);
});

it('uses the top-level Vue style instead of a nested template style lookalike', async context => {
  const { 'Panel.vue': view } = await workspace(context, {
    'Panel.vue': '<template>\n<template v-if="show"><style>.ready { color: red; }</style></template>'
      + '\n<div class="ready"></div>\n</template>\n'
      + '<style scoped>.ready { color: blue; }</style>\n',
  });
  assert.deepEqual(await definitions(view, 'class="ready"', 8), [at(view, '.ready { color: blue', 1)]);
});

it('keeps a missing CSS Module member unresolved when a different module declares the same class', async context => {
  const { 'usage.tsx': usage } = await workspace(context, {
    'panel.module.scss': '.here { color: red; }\n',
    'other.module.scss': '.elsewhere { color: blue; }\n',
    'usage.tsx': importStyles + use('elsewhere'),
  });
  assert.deepEqual(await definitions(usage, 'elsewhere', 2), []);
});

it('keeps CSS Module reverse navigation and hover tied to the imported stylesheet', async context => {
  const { 'panel.module.scss': style, 'right.tsx': usage } = await workspace(context, {
    'panel.module.scss': '.title { color: red; }\n',
    'other.module.scss': '.title { color: blue; }\n',
    'right.tsx': importStyles + use('title'),
    'wrong.tsx': "import styles from './other.module.scss';\n" + use('title'),
  });
  assert.deepEqual(await definitions(style, '.title', 2), [at(usage, 'title')]);
  await assertHover(style, '.title', 2, 'title', usage, 'title');
});

for (const [componentName, source] of [
  ['Other.svelte', '<style lang="scss">.shared { color: red; }</style>\n'],
  ['Other.vue', '<style scoped lang="scss">.shared { color: red; }</style>\n'],
]) {
  it('leaves component-scoped styles local when another template resolves a class from ' + componentName, async context => {
    const { 'shared.scss': global, 'Panel.vue': view } = await workspace(context, {
      [componentName]: source,
      'shared.scss': '.shared { color: blue; }\n',
      'Panel.vue': '<template><div class="shared"></div></template>\n',
    });
    assert.deepEqual(await definitions(view, 'shared', 2), [at(global, '.shared', 1)]);
  });
}
