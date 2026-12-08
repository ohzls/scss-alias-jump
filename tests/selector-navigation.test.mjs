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
  '.vue': 'vue', '.svelte': 'svelte', '.html': 'html',
  '.tsx': 'typescriptreact', '.ts': 'typescript', '.jsx': 'javascriptreact', '.js': 'javascript',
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

it('finds every CSS Module usage of a shared nesting token through one reverse lookup', async context => {
  const { 'panel.module.scss': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.module.scss': '.first, .second { &-title { color: red; } }\n',
    'usage.tsx': importStyles + 'export const pair = [styles["first-title"], styles["second-title"]];\n',
  });
  assert.deepEqual(await definitions(style, '&-title', 2), [at(usage, 'first-title'), at(usage, 'second-title')]);
});

it('shows and jumps to the used CSS Module class in the 65th parent without matching decoys', async context => {
  const parents = Array.from({ length: 65 }, (_, index) => `.wide${index + 1}`).join(', ');
  const { 'panel.module.scss': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.module.scss': `${parents} { &-title { color: red; } }\n`,
    'other.module.scss': '.wide65-title { color: blue; }\n',
    'usage.tsx': importStyles + 'export const pair = [styles["wide65-title"], styles["wide65-title-extra"]];\n',
    'wrong.tsx': "import styles from './other.module.scss';\nexport const result = styles['wide65-title'];\n",
  });
  assert.deepEqual(await definitions(style, '&-title', 2), [at(usage, 'wide65-title')]);
  await assertHover(style, '&-title', 2, 'wide65-title', usage, 'wide65-title');
});

it('finds the written Vue template usages of both shared global classes', async context => {
  const { 'panel.scss': style, 'Panel.vue': usage } = await workspace(context, {
    'panel.scss': '.left, .right { &-heading { color: red; } }\n',
    'Panel.vue': '<template><div class="left-heading right-heading right-heading-extra"></div></template>\n',
  });
  assert.deepEqual(await definitions(style, '&-heading', 2), [at(usage, 'left-heading'), at(usage, 'right-heading')]);
});

it('preserves existing clsx usage lookup when the nesting token resolves to one class', async context => {
  const { 'panel.scss': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.scss': '.single { &-heading { color: red; } }\n',
    'usage.tsx': 'export const classes = clsx("single-heading");\n',
  });
  assert.deepEqual(await definitions(style, '&-heading', 2), [at(usage, 'single-heading')]);
});

it('finds a nested usage after a long static class list without rescanning the list per token', async context => {
  const decoys = Array.from({ length: 32000 }, (_, index) => `unused${index}-heading`);
  const { 'panel.scss': style, 'Panel.vue': view } = await workspace(context, {
    'panel.scss': '.first, .second { &-heading { color: red; } }\n',
    'Panel.vue': '<template><div class="' + decoys.concat('second-heading').join(' ') + '"></div></template>\n',
  });
  assert.deepEqual(await definitions(style, '&-heading', 2), [at(view, 'second-heading')]);
});

it('finds multiline Vue class attributes and omits HTML comments from nested usages', async context => {
  const { 'panel.scss': style, 'Panel.vue': view } = await workspace(context, {
    'panel.scss': '.left, .right { &-heading { color: red; } }\n',
    'Panel.vue': [
      '<template>',
      '  <!-- <div class="left-heading"></div> -->',
      '  <div class="',
      '    right-heading',
      '  " :class="[\'left-heading\', mode === \'right-heading\']"></div>',
      '</template>',
      '<script>const example = \'<div class="right-heading"></div>\';</script>',
    ].join('\r\n'),
  });
  const bound = cursor(view, "['left-heading'", 2);
  assert.deepEqual(await definitions(style, '&-heading', 2), [at(view, 'right-heading'), [view.uri.toString(), ...coordinates(bound)]]);
});

it('jumps from a Vue template class to its inline nested selector in external SCSS', async context => {
  const { 'panel.scss': style, 'Panel.vue': view } = await workspace(context, {
    'panel.scss': '.root { &-title { color: red; } }\n',
    'Panel.vue': '<template><div class="root-title"></div></template>\n',
  });
  assert.deepEqual(await definitions(view, 'root-title', 2), [at(style, '&-title')]);
});

it('jumps from a Vue class through more than 64 parent selectors without reviving a replaced parent', async context => {
  const parents = Array.from({ length: 65 }, (_, index) => `.wide${index + 1}`).join(', ');
  const { 'Panel.vue': view, 'panel.scss': style } = await workspace(context, {
    'Panel.vue': '<template><div class="wide65-child wide65-child-leaf local-leaf"></div></template>\n',
    'panel.scss': `${parents} { &-child.local { &-leaf { color: red; } } }\n`,
  });

  assert.deepEqual(await definitions(view, 'wide65-child', 2), [at(style, '&-child')]);
  assert.deepEqual(await definitions(view, 'wide65-child-leaf', 14), []);
  assert.deepEqual(await definitions(view, 'local-leaf', 2), [at(style, '&-leaf')]);
});

it('jumps from a CSS Module use through a deeply multiplied selector list', async context => {
  const depth = 24;
  const className = 'root' + '-right'.repeat(depth) + '-label';
  const text = ['.root {', ...Array(depth).fill('&-left, &-right {'),
    '&-label { color: red; }', ...Array(depth + 1).fill('}')].join('\n');
  const { 'panel.module.scss': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.module.scss': text,
    'usage.tsx': importStyles + `export const node = styles[${JSON.stringify(className)}];\n`,
  });

  assert.deepEqual(await definitions(usage, className, 2), [at(style, '&-label')]);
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

it('finds a bare indented Sass definition without landing on an indented comment', async context => {
  const { 'panel.module.sass': style, 'usage.tsx': usage } = await workspace(context, {
    'panel.module.sass': '// disabled theme\n  .title:hover\n    color: blue\n.title\n  color: red\n',
    'usage.tsx': "import styles from './panel.module.sass';\n" + use('title'),
  });
  assert.deepEqual(await definitions(usage, 'title', 2), [[style.uri.toString(), 3, 1]]);
});

it('jumps to the ampersand in an imported indented Sass CSS Module', async context => {
  const { 'panel.module.sass': style, 'usage.tsx': view } = await workspace(context, {
    'panel.module.sass': '.panel,\r\n.card\r\n  // &-caption\r\n  @media (min-width: 1px)\r\n    &-caption\r\n      color: red\r\n',
    'usage.tsx': "import styles from './panel.module.sass';\nexport const title = styles['card-caption'];\n",
  });
  assert.deepEqual(await definitions(view, 'card-caption', 2), [at(style, '    &-caption', 4)]);
});

it('resolves global nested classes from an indented Sass module and keeps local siblings private', async context => {
  const { 'panel.module.sass': style, 'Panel.vue': view } = await workspace(context, {
    'panel.module.sass': ':global .panel\n  &-caption\n    color: red\n.local\n  &-caption\n    color: blue\n',
    'Panel.vue': '<template><div class="panel-caption local-caption"></div></template>\n',
  });
  assert.deepEqual(await definitions(view, 'panel-caption', 2), [at(style, '&-caption')]);
  assert.deepEqual(await definitions(view, 'local-caption', 2), []);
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

it('excludes another stylesheet’s local CSS Module class from an ordinary Vue class jump', async context => {
  const { 'panel.scss': style, 'Panel.vue': view } = await workspace(context, {
    'decoy.module.scss': '.caption {}\n',
    'panel.scss': '.caption {}\n',
    'Panel.vue': '<template><div class="caption"></div></template>\n',
  });
  assert.deepEqual(await definitions(view, 'caption', 2), [at(style, '.caption', 1)]);
});

it('resolves a CSS Module class in Vue only when its selector makes the class global', async context => {
  const { 'panel.module.scss': style, 'Panel.vue': view } = await workspace(context, {
    'panel.module.scss': [
      '/* :global .local {} */',
      '.wrapper:global(.visible) .local { color: red; }',
      ':global .region {',
      '  @media (min-width: 1px) { &-caption, .caption { color: blue; } }',
      '}',
      ':global .region :local(.forced) .released { color: green; }',
      ':global .left { &-item { color: purple; } }',
      '.right { &-item { color: purple; } }',
      '.wrapper:global(.before) :local .guarded { color: yellow; }',
    ].join('\n'),
    'Panel.vue': '<template><div class="visible local region-caption caption forced released left-item right-item guarded"></div></template>\n',
  });
  const expected = {
    visible: [at(style, '.visible', 1)],
    local: [],
    'region-caption': [at(style, '&-caption')],
    caption: [at(style, '.caption', 1)],
    forced: [],
    released: [at(style, '.released', 1)],
    'left-item': [at(style, '&-item')],
    'right-item': [],
    guarded: [],
  };
  for (const [name, targets] of Object.entries(expected)) {
    const cursorText = name === 'caption' ? ' caption' : name;
    assert.deepEqual(await definitions(view, cursorText, 2), targets, name);
  }
});

it('keeps local CSS Modules in the same Vue file out of plain template class lookup', async context => {
  const { 'Panel.vue': view } = await workspace(context, {
    'Panel.vue': [
      '<template><div class="caption exported"></div></template>',
      '<style module>.caption { color: red; } :global(.exported) { color: green; }</style>',
      '<style scoped>.caption { color: blue; }</style>',
    ].join('\n'),
  });
  const scopedCaption = cursor(view, '<style scoped>.caption', '<style scoped>.'.length);
  assert.deepEqual(await definitions(view, 'caption', 2), [[view.uri.toString(), ...coordinates(scopedCaption)]]);
  assert.deepEqual(await definitions(view, 'exported', 2), [at(view, '.exported', 1)]);
});

it('finds a foreign Vue CSS Module global inside a selector function without exposing its peers', async context => {
  const { 'Foreign.vue': style, 'Panel.vue': view } = await workspace(context, {
    'Foreign.vue': '<style module>:is(:global(.external), .private) .private { color: red; }</style>',
    'Panel.vue': '<template><div class="external private"></div></template>',
  });
  assert.deepEqual(await definitions(view, 'external', 2), [at(style, '.external', 1)]);
  assert.deepEqual(await definitions(view, 'private', 2), []);
});

it('keeps CSS Module shorthand scope through a selector function’s list and restores outer scope', async context => {
  const { 'scoped.module.css': style, 'Panel.vue': view } = await workspace(context, {
    'scoped.module.css': [
      ':is(:global .first, .second) .third { color: red; }',
      ':global .outer :is(:local .inner, .private) .tail { color: blue; }',
      ':host(:global(.shadow)) { color: green; }',
      ':IS(:global(.upper)) { color: purple; }',
    ].join('\n'),
    'Panel.vue': '<template><div class="first second third outer inner private tail shadow upper"></div></template>',
  });
  for (const name of ['first', 'second', 'outer', 'tail', 'shadow', 'upper']) {
    assert.deepEqual(await definitions(view, name, 2), [at(style, '.' + name, 1)], name);
  }
  for (const name of ['third', 'inner', 'private']) {
    assert.deepEqual(await definitions(view, name, 2), [], name);
  }
});

it('finds multiline HTML, Svelte, JSX, and clsx usages while ignoring comments and scripts', async context => {
  const { 'panel.scss': style, 'plain.html': html, 'View.svelte': svelte, 'Logic.ts': ts, 'Comp.tsx': tsx } = await workspace(context, {
    'panel.scss': '.left, .right { &-heading { color: red; } }\n.solo-heading { color: blue; }\n',
    'plain.html': [
      '<!-- <div class="left-heading solo-heading"></div> -->',
      '<script>const decoy = \'<div class="right-heading solo-heading"></div>\';</script>',
      '<div class="',
      '  right-heading solo-heading',
      '"></div>',
    ].join('\r\n'),
    'View.svelte': [
      '<!-- <div class="left-heading solo-heading"></div> -->',
      '<script>const decoy = \'<div class="right-heading solo-heading"></div>\'; let ok = true;</script>',
      '<div class="',
      '  right-heading',
      '" class:left-heading={ok} class:solo-heading></div>',
      '<span class={"left-heading"} />',
      '<p class="base {ok ? \'right-heading\' : \'\'}"></p>',
    ].join('\r\n'),
    'Logic.ts': [
      '// <div class="right-heading solo-heading"></div>',
      'const decoy = \'<div class="right-heading solo-heading"></div>\';',
      'const tpl = `<div class="left-heading solo-heading"></div>`;',
      'export const cls = clsx("right-heading", mode === "left-heading" && "left-heading", "solo-heading");',
    ].join('\n'),
    'Comp.tsx': [
      'const decoy = \'<div className="right-heading"></div>\';',
      'export const view = <div className="\n  left-heading\n" />;',
    ].join('\n'),
  });

  const expectedNested = [
    at(tsx, '  left-heading', 2),
    at(ts, 'clsx("right-heading"', 6),
    at(ts, '&& "left-heading"', 4),
    at(svelte, '  right-heading', 2),
    at(svelte, 'left-heading={ok}'),
    at(svelte, '{"left-heading"}', 2),
    at(svelte, "ok ? 'right-heading'", 6),
    [html.uri.toString(), 3, 2],
  ];
  assert.deepEqual(await definitions(style, '&-heading', 2), expectedNested);

  assert.deepEqual(await definitions(style, '.solo-heading', 2), [
    [ts.uri.toString(), 3, ts.getText().split('\n')[3].indexOf('solo-heading')],
    [svelte.uri.toString(), 4, 32],
    [html.uri.toString(), 3, 16],
  ]);
});

it('jumps from multiline Vue and Svelte template classes and ignores HTML comments', async context => {
  const { 'panel.scss': style, 'Panel.vue': vue, 'View.svelte': svelte } = await workspace(context, {
    'panel.scss': '.root { &-title { color: red; } }\n',
    'Panel.vue': [
      '<template>',
      '  <!-- <div class="root-title"></div> -->',
      '  <div class="',
      '    root-title',
      '  "></div>',
      '</template>',
      '<script>const x = \'<div class="root-title"></div>\';</script>',
    ].join('\n'),
    'View.svelte': [
      '<!-- <div class="root-title"></div> -->',
      '<div class="',
      '  root-title',
      '"></div>',
    ].join('\n'),
  });

  assert.deepEqual(await definitions(vue, '    root-title', 5), [at(style, '&-title')]);
  assert.deepEqual(await definitions(vue, '<!-- <div class="root-title"', 18), []);
  assert.deepEqual(await definitions(svelte, '  root-title', 3), [at(style, '&-title')]);
  assert.deepEqual(await definitions(svelte, '<!-- <div class="root-title"', 18), []);
});

it('resolves explicit :global selectors in foreign scoped Vue and Svelte styles while keeping local classes private', async context => {
  const { 'Other.vue': otherVue, 'Other.svelte': otherSvelte, 'OtherSass.vue': otherSass, 'Panel.vue': view } = await workspace(context, {
    'Other.vue': [
      '<style scoped lang="scss">',
      '.private { color: red; }',
      ':deep(.child) { color: blue; }',
      '/* :global(.ghost) { color: gray; } */',
      ':global(.exposed) { color: green; }',
      ':global(.outer) .scoped-descendant { color: yellow; }',
      ':global { .nested { &-item { color: purple; } } }',
      '</style>',
    ].join('\n'),
    'Other.svelte': '<style lang="scss">.svelte-local {} :global(.svelte-global) {}</style>\n',
    'OtherSass.vue': [
      '<style scoped lang="sass">',
      '.sass-local',
      '  color: red',
      ':global .sass-global',
      '  &-item',
      '    color: blue',
      '</style>',
    ].join('\n'),
    'Panel.vue': '<template><div class="exposed outer nested-item svelte-global sass-global-item private child ghost scoped-descendant svelte-local sass-local"></div></template>\n',
  });

  assert.deepEqual(await definitions(view, 'exposed', 2), [at(otherVue, '.exposed', 1)]);
  assert.deepEqual(await definitions(view, 'outer', 2), [at(otherVue, '.outer', 1)]);
  assert.deepEqual(await definitions(view, 'nested-item', 2), [at(otherVue, '&-item')]);
  assert.deepEqual(await definitions(view, 'svelte-global', 2), [at(otherSvelte, '.svelte-global', 1)]);
  assert.deepEqual(await definitions(view, 'sass-global-item', 2), [at(otherSass, '&-item')]);

  for (const hidden of ['private', 'child', 'ghost', 'scoped-descendant', 'svelte-local', 'sass-local']) {
    assert.deepEqual(await definitions(view, hidden, 2), [], hidden);
  }
});
