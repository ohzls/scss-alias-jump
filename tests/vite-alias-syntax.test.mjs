import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

const configPath = path.resolve('sample-app', 'vite.config.ts');
const app = (...parts) => path.join(path.dirname(configPath), ...parts);
const sharedImport = '@scss/_base/__reset';

async function parse(source) {
  const { parseViteAliases } = await import('../dist/viteAliasSyntax.js');
  return parseViteAliases(source, configPath);
}

const aliasArray = rows => `export default { resolve: { alias: [${rows}] } };`;
const sharedRow = "{ find: '@scss', replacement: '/shared/scss' }";

test('reads the AACA-style static alias without executing the config or its imports', async () => {
  const key = '__scssAliasJumpConfigExecuted';
  assert.equal(globalThis[key], undefined);
  const lookup = await parse(String.raw`
    import path from 'node:path';
    import { fileURLToPath, URL } from 'node:url';
    import { defineConfig as configure } from 'vite';
    import './not-an-extension-dependency';
    globalThis.__scssAliasJumpConfigExecuted = true;
    const toPosixPath = (p) => String(p || '').replace(/\\/g, '/');
    export default configure(({ mode }) => {
      globalThis.__scssAliasJumpConfigExecuted = true;
      const demo = mode === 'demo';
      return {
        resolve: {
          alias: [
            ...(demo ? [
              { find: /^@\/stores\/auth$/, replacement: path.resolve(__dirname, 'mock-auth') },
              { find: /^@iconify\/vue$/, replacement: path.resolve(__dirname, 'mock-icon') },
            ] : []),
            { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
            { find: '@scss', replacement: toPosixPath(path.resolve(__dirname, '../_assets/scss')) },
          ],
        },
      };
    });
  `);
  assert.equal(lookup?.(sharedImport), app('../_assets/scss').split(path.sep).join('/') + '/_base/__reset');
  assert.equal(lookup?.('@/components/card'), app('src') + '/components/card');
  assert.equal(lookup?.('@/stores/auth'), null);
  assert.equal(lookup?.('@iconify/vue'), null);
  assert.equal(lookup?.('@iconify/vue/deep'), undefined);
  assert.equal(globalThis[key], undefined);
});

test('preserves Vite first-match order and ignores proven non-matches only', async () => {
  const first = await parse(aliasArray(`${sharedRow}, ...unknown, { find: '@scss/_base', replacement: '/other' }`));
  assert.equal(first?.(sharedImport), '/shared/scss/_base/__reset');
  assert.equal(first?.('@scss-extra/reset'), null);
  const before = await parse(aliasArray(`...unknown, ${sharedRow}`));
  assert.equal(before?.(sharedImport), null);
  const different = await parse(aliasArray(`{ find: '@other', replacement: getDynamicValue() }, ${sharedRow}`));
  assert.equal(different?.(sharedImport), '/shared/scss/_base/__reset');
  const potential = await parse(aliasArray(`{ find: /@scss/, replacement: getDynamicValue() }, ${sharedRow}`));
  assert.equal(potential?.(sharedImport), null);
  const resolver = await parse(aliasArray(`{ find: '@scss', replacement: '/wrong', customResolver: opaque }, ${sharedRow}`));
  assert.equal(resolver?.(sharedImport), null);
});

test('applies Vite paired-slash normalization and Rollup literal replacement', async () => {
  const paired = await parse(aliasArray(`{ find: '@scss/', replacement: '/single$$dollar/' }, ${sharedRow}`));
  assert.equal(paired?.(sharedImport), '/single$dollar/_base/__reset');
  const unpaired = await parse(aliasArray(`{ find: '@scss/', replacement: '/wrong' }, ${sharedRow}`));
  assert.equal(unpaired?.(sharedImport), '/shared/scss/_base/__reset');
  const unknown = await parse(aliasArray(`{ find: '@scss/', replacement: unknown }, ${sharedRow}`));
  assert.equal(unknown?.(sharedImport), null);
  assert.equal(unknown?.('@other/value'), undefined);
  const substitution = await parse(aliasArray("{ find: '@scss', replacement: '/shared/$&' }"));
  assert.equal(substitution?.(sharedImport), '/shared/@scss/_base/__reset');
});

test('handles scoped static object aliases and rejects potential overwrites', async () => {
  const known = await parse("export default { resolve: { alias: { '@scss': '/old', '@scss': '/chosen', '@other': '/other' } } }");
  assert.equal(known?.(sharedImport), '/chosen/_base/__reset');
  assert.equal(known?.('@scssx/ignored'), undefined);
  const ts = await parse(`import { defineConfig } from 'vite'; import { resolve as absolute } from 'node:path';
    export default defineConfig(() => ({ resolve: { alias: { '@scss': absolute(__dirname, './styles') } } }) satisfies UserConfig);`);
  assert.equal(ts?.(sharedImport), app('styles') + '/_base/__reset');
  const before = await parse("export default { ...extend(), resolve: { ...defaults, alias: { '@scss': '/fixed' } } }");
  assert.equal(before?.(sharedImport), '/fixed/_base/__reset');
  assert.equal(await parse("export default { resolve: { alias: { '@scss': '/fixed' } }, ...override() }"), null);
  assert.equal(await parse("export default { resolve: { alias: { '@scss': '/fixed' }, ...override() } }"), null);
  assert.equal(await parse("export default { resolve: { alias: { '@scss': '/fixed', ...otherAliases } } }"), null);
  const absent = await parse("export default { server: { alias: { '@scss': '/decoy' } } }");
  assert.equal(typeof absent, 'function');
  assert.equal(absent?.(sharedImport), undefined);
  assert.equal(await parse("export default { resolve: { alias: ["), null);
});

test('blocks inherited alias fields while preserving own overrides and computed keys', async () => {
  const proto = "__proto__: { customResolver: () => '/other' }";
  const blocked = await parse(aliasArray(`{ ${proto}, find: '@scss', replacement: '/wrong' }`));
  assert.equal(blocked?.(sharedImport), null);
  const strProto = "'__proto__': { customResolver: () => '/other' }";
  const strBlocked = await parse(aliasArray(`{ ${strProto}, find: '@scss', replacement: '/wrong' }`));
  assert.equal(strBlocked?.(sharedImport), null);

  const firstOwn = await parse(aliasArray(`{ customResolver: null, ${proto}, find: '@scss', replacement: '/own' }`));
  const lastOwn = await parse(aliasArray(`{ ${proto}, customResolver: null, find: '@scss', replacement: '/own' }`));
  const undefOwn = await parse(aliasArray(`{ ${proto}, customResolver: undefined, find: '@scss', replacement: '/own' }`));
  const shadowedUndef = await parse(`const undefined = () => '/other'; ${aliasArray(`{ ${proto}, customResolver: undefined, find: '@scss', replacement: '/own' }`)}`);
  const computed = await parse(aliasArray("{ ['__proto__']: { customResolver: () => '/other' }, find: '@scss', replacement: '/own' }"));
  assert.equal(firstOwn?.(sharedImport), '/own/_base/__reset');
  assert.equal(lastOwn?.(sharedImport), '/own/_base/__reset');
  assert.equal(undefOwn?.(sharedImport), '/own/_base/__reset');
  assert.equal(shadowedUndef?.(sharedImport), null);
  assert.equal(computed?.(sharedImport), '/own/_base/__reset');

  const inheritedConfig = await parse("export default { __proto__: { resolve: { alias: { '@scss': '/inherited' } } } }");
  assert.equal(inheritedConfig, null);
  const ownObjectKey = await parse("export default { resolve: { alias: { ['__proto__']: '/own' } } }");
  assert.equal(ownObjectKey?.('__proto__/file'), '/own/file');
});

test('rejects misleading implementations, shadowed bindings and multiple possible returns', async () => {
  const body = "return { resolve: { alias: { '@scss': path.resolve(__dirname, '../_assets/scss') } } };";
  const imports = "import path from 'node:path'; import { defineConfig } from 'vite';";
  for (const code of [
    `${imports} export default defineConfig(path => { ${body} });`,
    `${imports} export default defineConfig(() => { const {path} = process; ${body} });`,
    `${imports} const __dirname = process.cwd(); export default defineConfig(() => { ${body} });`,
    `${imports} path.resolve = (...parts) => parts.join('/'); export default defineConfig(() => { ${body} });`,
    "import path from './different'; export default { resolve: { alias: { '@scss': path.resolve(__dirname, 'decoy') } } };",
    `${imports} const toPosixPath = value => value + '/decoy';
      export default defineConfig({resolve:{alias:{'@scss':toPosixPath(path.resolve(__dirname,'styles'))}}});`,
  ]) {
    assert.equal((await parse(code))?.(sharedImport), null);
  }
  assert.equal(await parse("const defineConfig = (x) => x; export default defineConfig({ resolve: { alias: { '@scss': '/fixed' } } })"), null);
  assert.equal(await parse(`${imports} export default defineConfig(({ mode }) => {
    if (mode === 'demo') return { resolve: { alias: { '@scss': '/demo' } } };
    ${body}
  });`), null);
  const nested = await parse(`${imports} export default defineConfig(() => { const unrelated = () => { return 1; }; ${body} });`);
  assert.equal(nested?.(sharedImport), app('../_assets/scss') + '/_base/__reset');
});

test('supports static CommonJS module.exports, require, immutable const bindings, and URL pathname', async () => {
  const cjsObj = await parse(String.raw`
    const path = require('path');
    const { defineConfig } = require('vite');
    const SHARED = path.resolve(__dirname, '../_assets/scss');
    const aliases = { '@scss': SHARED, '@dup': SHARED };
    module.exports = defineConfig({ resolve: { alias: aliases } });
  `);
  assert.equal(cjsObj?.(sharedImport), app('../_assets/scss') + '/_base/__reset');
  assert.equal(cjsObj?.('@dup/a'), app('../_assets/scss') + '/a');

  const cjsFactory = await parse(String.raw`
    const { resolve } = require('node:path');
    const cfg = () => {
      const ALIAS = resolve(__dirname, 'styles');
      const rules = [{ find: '@scss', replacement: ALIAS }];
      return { resolve: { alias: rules } };
    };
    module.exports = cfg;
  `);
  assert.equal(cjsFactory?.(sharedImport), app('styles') + '/_base/__reset');

  const urlPathname = await parse(String.raw`
    export default {
      resolve: {
        alias: {
          '@': new URL('./src', import.meta.url).pathname,
          '@scss': new URL('../_assets/scss', import.meta.url).pathname,
        },
      },
    };
  `);
  assert.equal(urlPathname?.('@/App.vue'), app('src') + '/App.vue');
  assert.equal(urlPathname?.(sharedImport), app('../_assets/scss') + '/_base/__reset');
});

test('rejects mutated alias containers, multiple exports, mixed module forms, and shadowed require', async () => {
  for (const code of [
    "const aliases = [{ find: '@scss', replacement: '/a' }]; aliases.push({ find: '@scss', replacement: '/b' }); export default { resolve: { alias: aliases } };",
    "const aliases = [{ find: '@scss', replacement: '/a' }]; function init() { aliases.push({ find: '@scss', replacement: '/b' }); } export default { resolve: { alias: aliases } };",
    "let target = '/a'; target = '/b'; export default { resolve: { alias: { '@scss': target } } };",
    "module.exports = { resolve: { alias: { '@scss': '/a' } } }; module.exports = { resolve: { alias: { '@scss': '/b' } } };",
    "module.exports = { resolve: { alias: { '@scss': '/a' } } }; exports.extra = true;",
    "export default { resolve: { alias: { '@scss': '/a' } } }; module.exports = { resolve: { alias: { '@scss': '/b' } } };",
    "const require = () => ({ resolve: () => '/decoy' }); const path = require('node:path'); module.exports = { resolve: { alias: { '@scss': path.resolve(__dirname, 'styles') } } };",
  ]) {
    assert.equal((await parse(code))?.(sharedImport) ?? null, null, code);
  }
});

test('supports posix normalizer variants, dirname(fileURLToPath), reused const bases, and Object.entries().map spread', async () => {
  const nlrcAndPredictourist = await parse(String.raw`
    import { defineConfig } from 'vite';
    import path from 'path';
    const toPosixA = (p: string) => p.replace(/\\/g, '/');
    const toPosixB = (p) => p.replace(/\\/g, '/');
    const toPosixC = (p) => String(p).replace(/\\/g, '/');
    const toPosixD = (p) => p.replaceAll('\\', '/');
    const toPosixE = (p) => { return p.replace(/\\/g, '/'); };
    export default defineConfig(() => ({
      resolve: {
        alias: [
          { find: /^katex$/, replacement: '/vendor/katex.min.js' },
          { find: '@', replacement: toPosixA(path.resolve(__dirname, './src')) },
          { find: '@scss', replacement: toPosixB(path.resolve(__dirname, './vendor/_assets/scss')) },
          { find: '@c', replacement: toPosixC(path.resolve(__dirname, './c')) },
          { find: '@d', replacement: toPosixD(path.resolve(__dirname, './d')) },
          { find: '@e', replacement: toPosixE(path.resolve(__dirname, './e')) },
        ],
      },
    }));
  `);
  assert.equal(nlrcAndPredictourist?.('@/AppLayout.module.scss'), app('src') + '/AppLayout.module.scss');
  assert.equal(nlrcAndPredictourist?.(sharedImport), app('vendor/_assets/scss') + '/_base/__reset');
  assert.equal(nlrcAndPredictourist?.('@c/x'), app('c') + '/x');
  assert.equal(nlrcAndPredictourist?.('@d/x'), app('d') + '/x');
  assert.equal(nlrcAndPredictourist?.('@e/x'), app('e') + '/x');
  assert.equal(nlrcAndPredictourist?.('katex'), '/vendor/katex.min.js');

  const sharedConstAndEntries = await parse(String.raw`
    import path from 'node:path';
    import { fileURLToPath } from 'node:url';
    import { defineConfig } from 'vite';
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const assetsRoot = path.resolve(__dirname, '../_assets');
    export default defineConfig({
      server: { fs: { allow: [assetsRoot] } },
      resolve: {
        alias: [
          { find: /^three$/, replacement: path.resolve(__dirname, 'three.js') },
          ...Object.entries({
            '@': path.resolve(__dirname, './src'),
            '@scss': path.join(assetsRoot, 'scss'),
            '@ui': path.join(assetsRoot, 'ui'),
          }).map(([find, replacement]) => ({ find, replacement })),
        ],
      },
    });
  `);
  assert.equal(sharedConstAndEntries?.('@/App.svelte'), app('src') + '/App.svelte');
  assert.equal(sharedConstAndEntries?.(sharedImport), app('../_assets/scss') + '/_base/__reset');
  assert.equal(sharedConstAndEntries?.('@ui/Button'), app('../_assets/ui') + '/Button');
  assert.equal(sharedConstAndEntries?.('three'), app('three.js'));
});

test('rejects relative path bases, mutated shared consts, shadowed globals, and non-identity Object.entries mappers', async () => {
  const imports = "import path from 'node:path'; import { fileURLToPath } from 'node:url';";
  for (const code of [
    `${imports} export default { resolve: { alias: { '@scss': path.resolve('styles') } } };`,
    `${imports} const d = path.dirname('relative/file'); export default { resolve: { alias: { '@scss': path.resolve(d, 'styles') } } };`,
    `${imports} let root = path.resolve(__dirname, '../_assets'); root = '/other'; export default { resolve: { alias: { '@scss': path.join(root, 'scss') } } };`,
    `${imports} const Object = { entries: () => [] }; export default { resolve: { alias: [...Object.entries({ '@scss': '/a' }).map(([find, replacement]) => ({ find, replacement }))] } };`,
    `${imports} export default { resolve: { alias: [...Object.entries({ '@scss': '/a' }).map(([k, v]) => ({ find: k, replacement: v + '/x' }))] } };`,
    `${imports} export default { resolve: { alias: [...Object.entries({ '@scss': '/a' }).map(([k, v]) => ({ find: v, replacement: k }))] } };`,
    `${imports} export default { resolve: { alias: [...Object.entries({ '@scss': '/a' }).map(([k, v]) => ({ find: k, replacement: v, customResolver: null }))] } };`,
    `${imports} const toPosix = (p) => { const String = v => v + '/bad'; return String(p).replace(/\\\\/g, '/'); }; export default { resolve: { alias: { '@scss': toPosix(path.resolve(__dirname, 'styles')) } } };`,
  ]) {
    assert.equal((await parse(code))?.(sharedImport) ?? null, null, code);
  }
});
