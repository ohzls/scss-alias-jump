import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { it } from 'node:test';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const originalLoad = Module._load;
let collectCssClassSelectors;
try {
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return {};
    return originalLoad.call(this, request, parent, isMain);
  };
  const dist = process.env.SCSS_ALIAS_JUMP_TEST_DIST;
  ({ collectCssClassSelectors } = require(dist ? join(dist, 'cssInference.js') : '../dist/cssInference.js'));
} finally {
  Module._load = originalLoad;
}

function token(lines, line, raw, className = raw.slice(1)) {
  const start = lines[line].indexOf(raw);
  assert.notEqual(start, -1, raw);
  return { className, line, start, end: start + raw.length };
}

it('keeps both inline nested siblings and their original selector ranges', () => {
  const lines = ['.root { &-title { color: red; } &-icon { color: blue; } }'];
  assert.deepEqual(collectCssClassSelectors(lines), [
    token(lines, 0, '.root'),
    token(lines, 0, '&-title', 'root-title'),
    token(lines, 0, '&-icon', 'root-icon'),
  ]);
});

it('ignores comment and value decoys without losing selectors after a quoted URL', () => {
  const lines = [
    '// .lineGhost {',
    '/* .blockGhost {',
    '   &-hidden {} */',
    '.root { background: url("https://example.test/a"); &-title { content: "{ .stringGhost }"; }',
    '  .direct[data-text=".attributeGhost"] { color: red; } } // .tailGhost {',
  ];
  assert.deepEqual(collectCssClassSelectors(lines), [
    token(lines, 3, '.root'),
    token(lines, 3, '&-title', 'root-title'),
    token(lines, 4, '.direct'),
  ]);
});

it('maps interpolated selectors to the original range and children to the expanded name', () => {
  const lines = ["$aux: '.aux';", '#{$aux} {', '  &Menu { color: red; }', '}'];
  assert.deepEqual(collectCssClassSelectors(lines, new Map([['aux', '.aux']])), [
    token(lines, 1, '#{$aux}', 'aux'),
    token(lines, 2, '&Menu', 'auxMenu'),
  ]);
});

it('keeps original line positions through a multiline selector list and enclosing at-rule', () => {
  const lines = [
    '@media (min-width: 1px) {',
    '  .card,',
    '  .panel {',
    '    &-title { color: red; }',
    '  }',
    '}',
    '.outside { color: red; }',
  ];
  assert.deepEqual(collectCssClassSelectors(lines), [
    token(lines, 1, '.card'),
    token(lines, 2, '.panel'),
    token(lines, 3, '&-title', 'card-title'),
    token(lines, 3, '&-title', 'panel-title'),
    token(lines, 6, '.outside'),
  ]);
});

it('finds indented Sass suffix definitions through a continued parent list and at-rule', () => {
  const lines = [
    '.card, // the selector list continues below',
    '.panel',
    '  @media (min-width: 1px)',
    '    &-title',
    '      color: red',
    '  &-body',
    '    &-text',
    '      color: blue',
  ];
  const find = name => collectCssClassSelectors(lines, undefined, name, 'sass');
  assert.deepEqual(find('card-title'), [token(lines, 3, '&-title', 'card-title')]);
  assert.deepEqual(find('panel-title'), [token(lines, 3, '&-title', 'panel-title')]);
  assert.deepEqual(find('panel-body-text'), [token(lines, 6, '&-text', 'panel-body-text')]);
});

it('scopes indented Sass suffixes by dedent and skips indentation-based comments', () => {
  const lines = [
    '.panel',
    '  // a silent comment',
    '    &-wrong',
    '      color: red',
    '  /* a loud comment with an optional close',
    '    &-wrong',
    '      color: red',
    '  &-child',
    '    &-wrong',
    '      color: red',
    '  &-final',
    '    background: url("https://example.test/a")',
    '.outside',
    '  &-wrong',
    '    color: blue',
  ];
  const find = name => collectCssClassSelectors(lines, undefined, name, 'sass');
  assert.deepEqual(find('panel-final'), [token(lines, 10, '&-final', 'panel-final')]);
  assert.deepEqual(find('outside-wrong'), [token(lines, 13, '&-wrong', 'outside-wrong')]);
  assert.deepEqual(find('panel-wrong'), []);
  assert.deepEqual(find('panel-child-wrong'), [token(lines, 8, '&-wrong', 'panel-child-wrong')]);
});

it('bounds nested selector alternatives without blocking subsequent ordinary siblings', () => {
  const lines = [
    '.root {',
    ...Array(10).fill('  &-x, &-y {'),
    '    color: red;',
    ...Array(10).fill('  }'),
    '  &-safe {}',
    '}',
    '.outside {}',
  ];
  const selectors = collectCssClassSelectors(lines);
  assert.equal(selectors.filter(item => item.line === 6).length, 64);
  assert.equal(selectors.filter(item => item.line >= 7 && item.line <= 10).length, 0);
  assert.deepEqual(selectors.slice(-2), [
    token(lines, 22, '&-safe', 'root-safe'),
    token(lines, 24, '.outside'),
  ]);
});

it('resolves a plain explicit @at-root class and leaves the control form inherited', () => {
  const lines = [
    '.outer {',
    '  @at-root .inner { &-label { color: red; } }',
    '  @at-root (without: media) { &-control { color: blue; } }',
    '}',
  ];
  assert.deepEqual(collectCssClassSelectors(lines), [
    token(lines, 0, '.outer'),
    token(lines, 1, '.inner'),
    token(lines, 1, '&-label', 'inner-label'),
    token(lines, 2, '&-control', 'outer-control'),
  ]);
});

it('retains the literal class in Vue :deep without treating value functions or attributes as selectors', () => {
  const lines = [
    '.surface {',
    '  background: url("https://example.test/:deep(.urlGhost)");',
    '  :deep( .local ) { color: red; }',
    '  &[data-token=":deep(.attributeGhost)"] { color: blue; }',
    '}',
  ];
  assert.deepEqual(collectCssClassSelectors(lines), [
    token(lines, 0, '.surface'),
    token(lines, 2, '.local'),
  ]);
});

it('keeps all written classes in a wide selector list while skipping oversized inheritance', () => {
  const names = Array.from({ length: 65 }, (_, i) => '.wide' + (i + 1));
  const lines = [names.join(', ') + ' {', '  &-child {}', '}', '.safe {}'];
  assert.deepEqual(collectCssClassSelectors(lines), [
    ...names.map(name => token(lines, 0, name)),
    token(lines, 3, '.safe'),
  ]);
});

it('keeps written classes after generated alternatives exceed the block budget', () => {
  const names = Array.from({ length: 64 }, (_, i) => '.parent' + (i + 1));
  const lines = [names.join(', ') + ' {', '  &-first, &-second, .local {}', '}'];
  assert.deepEqual(collectCssClassSelectors(lines), [
    ...names.map(name => token(lines, 0, name)),
    token(lines, 1, '.local'),
  ]);
});

it('finds the last suffix in a deep chain of overlapping alternatives', () => {
  const depth = 5000;
  const lines = ['.a {', ...Array(depth).fill('&a, &aa {'), ...Array(depth + 1).fill('}')];
  const name = 'a'.repeat(2 * depth + 1);
  assert.deepEqual(collectCssClassSelectors(lines, undefined, name), [token(lines, depth, '&aa', name)]);
});

it('finds a later definition after an ambiguous unrelated selector fails to match', () => {
  const depth = 800;
  const name = 'a'.repeat(2400) + 'z';
  const lines = ['.a {', ...Array(depth).fill('&aa, &aaaa {'), '&z {}', ...Array(depth + 1).fill('}'),
    '.' + 'a'.repeat(2399) + ' {', '  &a {', '    &z {}', '  }', '}'];
  assert.deepEqual(collectCssClassSelectors(lines, undefined, name), [token(lines, lines.length - 3, '&z', name)]);
});

it('uses explicit @at-root selector lists as parents with original source ranges', () => {
  const lines = ['.outer {', '  @at-root .inner, .other, &-relative {', '    &-label {}', '  }', '}'];
  for (const name of ['inner-label', 'other-label', 'outer-relative-label']) {
    assert.deepEqual(collectCssClassSelectors(lines, undefined, name), [token(lines, 2, '&-label', name)]);
    assert.ok(collectCssClassSelectors(lines).some(selector => selector.className === name));
  }
  assert.deepEqual(collectCssClassSelectors(lines, undefined, 'outer-label'), []);
});

it('only appends to a terminal class while keeping valid earlier classes written in the same branches', () => {
  const lines = [
    '.scope button, .scope #id, .scope:hover, .scope[data-x], .ancestor.real /* note */ {',
    '  &-title { color: red; }',
    '}',
    '.root { &:hover { &-fake {} } &-real:hover { &-fake {} } }',
  ];
  for (const name of ['scope-title', 'root-fake', 'root-real-fake']) {
    assert.deepEqual(collectCssClassSelectors(lines, undefined, name), []);
    assert.ok(!collectCssClassSelectors(lines).some(selector => selector.className === name));
  }
  assert.deepEqual(collectCssClassSelectors(lines, undefined, 'real-title'), [token(lines, 1, '&-title', 'real-title')]);
  assert.deepEqual(collectCssClassSelectors(lines, undefined, 'root-real'), [token(lines, 3, '&-real', 'root-real')]);
});
