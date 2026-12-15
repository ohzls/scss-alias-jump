import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const dist = process.env.SCSS_ALIAS_JUMP_TEST_DIST ?? fileURLToPath(new URL('../dist', import.meta.url));
const require = createRequire(import.meta.url);
const Module = require('node:module');
const nativeLoad = Module._load;
const file = fsPath => ({ scheme: 'file', fsPath, path: fsPath, with(change) { return { ...this, ...change }; } });
let folder;
let lookedUpPaths;

class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

class Range {
  constructor(start, end) {
    this.start = start;
    this.end = end;
  }
}

class DocumentLink {
  constructor(range, target) {
    this.range = range;
    this.target = target;
  }
}

const FileType = { File: 1, Directory: 2 };
const vscode = {
  FileType,
  CancellationError: class extends Error {},
  Position,
  Range,
  DocumentLink,
  Uri: { file },
  workspace: {
    textDocuments: [],
    get workspaceFolders() { return [folder]; },
    getWorkspaceFolder: () => folder,
    getConfiguration: () => ({ get: () => undefined }),
    fs: {
      readFile: uri => readFile(uri.fsPath),
      async stat(uri) {
        lookedUpPaths.push(uri.fsPath);
        const found = await stat(uri.fsPath);
        return { type: found.isDirectory() ? FileType.Directory : FileType.File, size: found.size };
      },
    },
  },
};

Module._load = function (id, ...args) {
  return id === 'vscode' ? vscode : nativeLoad.call(this, id, ...args);
};
const { getClassNameUnderCursor } = require(join(dist, 'cursorTokens.js'));
const { ScssAliasDocumentLinkProvider } = require(join(dist, 'providers/documentLinkProvider.js'));
const { DOCUMENT_LINK_SELECTOR } = require(join(dist, 'constants.js'));
Module._load = nativeLoad;

it('A7 resolves a Vue class value identical to its attribute name only on the value', () => {
  const line = '<p class="class">';
  const valueStart = line.indexOf('"') + 1;
  assert.equal(getClassNameUnderCursor(line, valueStart), 'class');
  assert.equal(getClassNameUnderCursor(line, valueStart + 4), 'class');
  assert.equal(getClassNameUnderCursor(line, line.indexOf('class') + 2), null);
  assert.equal(getClassNameUnderCursor(line, valueStart + 5), null);
});

it('A7 resolves one-letter and shorthand Svelte directives without accepting the delimiters', () => {
  const line = '<p class:a={a} class:foo>';
  const classStart = line.indexOf(':a') + 1;
  assert.equal(getClassNameUnderCursor(line, classStart), 'a');
  assert.equal(getClassNameUnderCursor(line, line.indexOf('class') + 2), null);
  assert.equal(getClassNameUnderCursor(line, classStart + 1), null);
  assert.equal(getClassNameUnderCursor(line, line.indexOf('{a}') + 1), null);
  const shorthandStart = line.indexOf('foo');
  assert.equal(getClassNameUnderCursor(line, shorthandStart), 'foo');
  assert.equal(getClassNameUnderCursor(line, shorthandStart + 2), 'foo');
  assert.equal(getClassNameUnderCursor(line, shorthandStart + 3), null);
});

it('A7 measures brace-wrapped class values and token boundaries with UTF-16 coordinates', () => {
  const line = '<p title="🐬" className={"className second"}>\r';
  const value = line.lastIndexOf('className');
  assert.equal(getClassNameUnderCursor(line, value), 'className');
  assert.equal(getClassNameUnderCursor(line, value + 'className'.length), null);
  assert.equal(getClassNameUnderCursor(line, line.indexOf('second')), 'second');
  assert.equal(getClassNameUnderCursor(line, line.indexOf('"}')), null);
});

function document(text, languageId, uri) {
  const lines = [0];
  for (let pos = 0; pos < text.length; pos++) {
    if (text[pos] === '\n') lines.push(pos + 1);
  }
  return {
    languageId,
    uri,
    fileName: uri.fsPath,
    getText: () => text,
    offsetAt: ({ line, character }) => lines[line] + character,
    positionAt(offset) {
      let line = 0;
      while (line + 1 < lines.length && lines[line + 1] <= offset) line++;
      return new Position(line, offset - lines[line]);
    },
  };
}

function setup(t, names) {
  const root = mkdtempSync(join(tmpdir(), 'scss-links-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  folder = { name: 'app', uri: file(root) };
  lookedUpPaths = [];
  mkdirSync(join(root, 'src', 'styles'), { recursive: true });
  for (const name of names) writeFileSync(join(root, 'src', 'styles', name + '.scss'), '');
  return root;
}

function expectedLink(doc, root, importPath) {
  const start = doc.getText().indexOf(importPath);
  assert.notEqual(start, -1);
  const end = start + importPath.length;
  const basename = importPath.slice(importPath.lastIndexOf('/') + 1);
  const basenameStart = end - basename.length;
  return [start, basenameStart].map(offset => ({
    target: join(root, 'src', 'styles', basename + '.scss'),
    span: [doc.positionAt(offset), doc.positionAt(end)],
  }));
}

async function links(doc, token = { isCancellationRequested: false }) {
  const provider = new ScssAliasDocumentLinkProvider({ appendLine() {} });
  const result = await provider.provideDocumentLinks(doc, token);
  return result.map(link => ({ target: link.target.fsPath, span: [link.range.start, link.range.end] }));
}

it('links only bound TSX module members to the exact selector, including aliases and nested classes', async t => {
  const root = setup(t, []);
  const local = join(root, 'src', 'Card.module.scss');
  const shared = join(root, 'src', 'styles', 'Layout.module.scss');
  writeFileSync(local, '// .root {}\r\n.root {\r\n  &Title {}\r\n}\r\n');
  writeFileSync(shared, '.other {}\n  .root {}');
  const text = [
    "import styles from './Card.module.scss'",
    "import layout from '@/styles/Layout.module.scss'",
    "import plain from './plain.scss'",
    "const decoy = 'styles.root' // layout.root",
    'function shadow(styles) { return styles.root }',
    'const example = <p title="🐬" className={styles.root}>{layout.root}</p>',
    'const title = styles.rootTitle',
    'const ignore = [plain.root, styles.absent, object.styles.root]',
  ].join('\r\n');
  const doc = document(text, 'typescriptreact', file(join(root, 'src', 'Card.tsx')));
  const provider = new ScssAliasDocumentLinkProvider({});
  const result = await provider.provideDocumentLinks(doc, { isCancellationRequested: false });
  const mapped = result.map(({ range, target }) => [
    range.start.line, text.slice(doc.offsetAt(range.start), doc.offsetAt(range.end)), target.fsPath, target.fragment,
  ]);
  assert.deepEqual(mapped, [
    [5, 'styles.root', local, 'L2,2'],
    [5, 'layout.root', shared, 'L2,4'],
    [6, 'styles.rootTitle', local, 'L3,3'],
  ]);
  assert.ok(DOCUMENT_LINK_SELECTOR.some(item => item.language === 'typescriptreact'));
});

it('uses the edited module buffer and skips missing selectors, unbound names and cancelled TSX requests', async t => {
  const root = setup(t, []);
  const local = file(join(root, 'src', 'Card.module.scss'));
  writeFileSync(local.fsPath, '.old {}');
  vscode.workspace.textDocuments = [document('\n\n.fresh {}', 'scss', local)];
  t.after(() => { vscode.workspace.textDocuments = []; });
  const doc = document("import styles from './Card.module.scss'\nconst list = [styles.fresh, styles.old, other.fresh]",
    'typescriptreact', file(join(root, 'src', 'Card.tsx')));
  assert.deepEqual(await links(doc, { isCancellationRequested: true }), []);
  assert.deepEqual(lookedUpPaths, []);
  const result = await new ScssAliasDocumentLinkProvider({}).provideDocumentLinks(doc, { isCancellationRequested: false });
  assert.deepEqual(result.map(link => [link.target.fsPath, link.target.fragment]), [[local.fsPath, 'L3,2']]);
});

it('follows directly imported SCSS selectors, preferring local definitions and skipping ambiguous partials', async t => {
  const root = setup(t, []);
  const folder = join(root, 'src', 'styles');
  const card = join(folder, '_card.scss');
  const entry = join(root, 'src', 'Entry.module.scss');
  writeFileSync(entry, "@use '@/styles/card';\n@use './styles/other';\n#shell {}\n.title {}");
  writeFileSync(card, [
    '.title {} .common {}',
    '.card { &Body {} }',
    '.button:is(:hover, .active) {}',
    "$mode: '.sticky';",
    '.tab:not(#{$mode}) {}',
    ':global(.external) {}',
    '// .commented {}',
  ].join('\n'));
  writeFileSync(join(folder, '_other.scss'), '.common {}');
  const text = "import ui from './Entry.module.scss'\n" +
    '[ui.shell, ui.title, ui.cardBody, ui.active, ui.sticky, ui.external, ui.commented, ui.common]';
  const doc = document(text, 'typescriptreact', file(join(root, 'src', 'Entry.tsx')));
  const result = await new ScssAliasDocumentLinkProvider({}).provideDocumentLinks(doc, { isCancellationRequested: false });
  assert.deepEqual(result.map(({ range, target }) => [
    text.slice(doc.offsetAt(range.start), doc.offsetAt(range.end)), target.fsPath, target.fragment,
  ]), [
    ['ui.shell', entry, 'L3,2'],
    ['ui.title', entry, 'L4,2'],
    ['ui.cardBody', card, 'L2,9'],
    ['ui.active', card, 'L3,21'],
    ['ui.sticky', card, 'L5,10'],
  ]);
});

it('links each quoted Sass import across comments and lines, without extending @use or media queries', async t => {
  const root = setup(t, ['a', 'b', 'c', 'd', 'fake']);
  const text = [
    '<style lang="scss">🐬 @import "@/styles/a", /* gap */ "@/styles/b", // next',
    "  '@/styles/c'; @use '@/styles/d', '@/styles/fake';",
    '@import "sass:math" screen, "@/styles/fake";</style>',
  ].join('\r\n');
  const doc = document(text, 'vue', file(join(root, 'src', 'entry.vue')));
  assert.deepEqual(await links(doc), ['a', 'b', 'c', 'd'].flatMap(name => expectedLink(doc, root, '@/styles/' + name)));
  assert.ok(lookedUpPaths.every(p => !p.includes('fake')));
});

it('A8 links only the active import immediately after a multiline block comment', async t => {
  const root = setup(t, ['ghost', 'live', 'unclosed']);
  const text = "/* note\n @use '@/styles/ghost';\n*/ @use '@/styles/live';\n/*\n @use '@/styles/unclosed';";
  const doc = document(text, 'scss', file(join(root, 'src', 'entry.scss')));
  assert.deepEqual(await links(doc), expectedLink(doc, root, '@/styles/live'));
  assert.ok(lookedUpPaths.every(p => !/ghost|unclosed/.test(p)), 'ignored candidates must not reach resolution');
});

for (const language of ['vue', 'svelte']) {
  it('A8 resets comment state at the real ' + language + ' style block boundary', async t => {
    const root = setup(t, ['fake', 'ghost', 'palette']);
    const text = [
      '<div>🐬 /*</div>',
      "<script>const fake = \"<style>@use '@/styles/fake';</style>\";</script>",
      '<style lang="scss">',
      '/* unterminated state in this style',
      "@use '@/styles/ghost';",
      '</style>',
      '<style lang="scss">/* local comment */ @use',
      "  '@/styles/palette';",
      '</style>',
    ].join('\r\n');
    const doc = document(text, language, file(join(root, 'src', 'entry.' + language)));
    assert.deepEqual(await links(doc), expectedLink(doc, root, '@/styles/palette'));
    assert.ok(lookedUpPaths.every(p => !/ghost|fake/.test(p)), 'SFC decoys must not reach resolution');
  });
}

it('A8 respects indentation boundaries for Sass block and silent comments', async t => {
  const root = setup(t, ['ghost', 'quiet', 'live']);
  const text = [
    '<style lang="sass">',
    '  /*',
    "    @use '@/styles/ghost'",
    '  // silent',
    "    @use '@/styles/quiet'",
    "  @use '@/styles/live'",
    '</style>',
  ].join('\n');
  const doc = document(text, 'vue', file(join(root, 'src', 'entry.vue')));
  assert.deepEqual(await links(doc), expectedLink(doc, root, '@/styles/live'));
  assert.ok(lookedUpPaths.every(p => !/ghost|quiet/.test(p)));
});

it('A8 ignores import lookalikes in quotes and preserves links after a quoted URL', async t => {
  const root = setup(t, ['fake', 'quiet', 'palette']);
  const text = "/* inline */ $note: \"@use '@/styles/fake'\"; "
    + "$url: \"https://example.test/a/*\"; @use '@/styles/palette'; // @use '@/styles/quiet'";
  const doc = document(text, 'scss', file(join(root, 'src', 'entry.scss')));
  assert.deepEqual(await links(doc), expectedLink(doc, root, '@/styles/palette'));
  assert.ok(lookedUpPaths.every(p => !/fake|quiet/.test(p)));
});

it('A8 retains CSS import and tagless virtual SCSS document link spans', async t => {
  const root = setup(t, ['palette']);
  const sheet = document("@import '@/styles/palette';", 'css', file(join(root, 'src', 'entry.css')));
  assert.deepEqual(await links(sheet), expectedLink(sheet, root, '@/styles/palette'));
  const host = join(root, 'src', 'host.vue');
  const projection = document("@use\n'@/styles/palette';", 'scss', {
    scheme: 'volar-embedded-content', fsPath: '/style.scss', path: '/style.scss',
    query: 'file=' + encodeURIComponent(host),
  });
  assert.deepEqual(await links(projection), expectedLink(projection, root, '@/styles/palette'));
});

it('A8 preserves both import links after an escaped quote in an unquoted Sass value', async t => {
  const root = setup(t, ['actual']);
  const text = "$name: escaped\\'word;\n@use './actual.scss';";
  const doc = document(text, 'scss', file(join(root, 'src', 'styles', 'entry.scss')));
  const start = text.indexOf('./actual.scss');
  const end = start + './actual.scss'.length;
  const target = join(root, 'src', 'styles', 'actual.scss');
  assert.deepEqual(await links(doc), [start, start + 2].map(offset => ({
    target,
    span: [doc.positionAt(offset), doc.positionAt(end)],
  })));
});
