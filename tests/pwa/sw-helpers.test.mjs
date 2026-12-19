// Loads the real sw.js into a VM with a fake worker global and checks its pure helpers agree with
// the build script (hashes) and the page module (cache prefix).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { hashBytes, setHash, SITE_DIRS, ROOT_FILES, ASSET_EXTENSIONS, selectPrecacheFiles } from '../../tools/build-precache.mjs';
import { rawReferences, resolveRef } from '../../tools/deploy.mjs';
import { cachePrefixForScope } from '../../js/pwa/detect.js';

async function loadWorker(scope = 'https://user.github.io/brickle/') {
  const source = await readFile(new URL('../../sw.js', import.meta.url), 'utf8');
  const listeners = {};
  const self = {
    location: { href: scope + 'sw.js', origin: new URL(scope).origin },
    registration: { scope },
    addEventListener: (type, fn) => (listeners[type] = fn),
  };
  const context = vm.createContext({
    self, crypto: globalThis.crypto, TextEncoder, TextDecoder, URL, Headers, Response,
    console, setTimeout, Promise,
  });
  vm.runInContext(source, context, { filename: 'sw.js' });
  const get = (name) => vm.runInContext(name, context);
  return { get, listeners };
}

test('sw.js registers install/activate/fetch/message listeners', async () => {
  const { listeners } = await loadWorker();
  for (const type of ['install', 'activate', 'fetch', 'message']) assert.equal(typeof listeners[type], 'function', type);
});

test('worker hashing matches the build script byte for byte', async () => {
  const { get } = await loadWorker();
  const sha16 = get('sha16');
  const setHashOf = get('setHashOf');
  for (const sample of ['', 'hello', 'export const A = "ä✓";\n', 'x'.repeat(100000)]) {
    const bytes = new TextEncoder().encode(sample);
    assert.equal(await sha16(bytes), hashBytes(Buffer.from(bytes)));
  }
  const files = { 'index.html': 'aa11', 'js/main.js': 'bb22', 'icons/ä.png': 'cc33', 'B.js': 'dd' };
  assert.equal(await setHashOf(files), setHash(files));
});

test('cache prefix is per scope and matches the page helper', async () => {
  const a = await loadWorker('https://user.github.io/brickle/');
  const b = await loadWorker('https://user.github.io/other/');
  assert.equal(a.get('PREFIX'), cachePrefixForScope('https://user.github.io/brickle/'));
  assert.notEqual(a.get('PREFIX'), b.get('PREFIX'));
  assert.ok(a.get('APP_PREFIX').startsWith(a.get('PREFIX')));
});

test('sub-path URL handling: shell equivalence, keys without query, out-of-scope', async () => {
  const { get } = await loadWorker('https://user.github.io/brickle/');
  const relPath = get('relPath');
  const cacheKeyFor = get('cacheKeyFor');
  const isShellPath = get('isShellPath');
  assert.equal(relPath('https://user.github.io/brickle/'), '');
  assert.equal(relPath('https://user.github.io/brickle/index.html?x=1#y'), 'index.html');
  assert.equal(relPath('https://user.github.io/brickle/js/main.js'), 'js/main.js');
  assert.equal(relPath('https://user.github.io/other/js/main.js'), null);
  assert.equal(relPath('https://evil.example/brickle/js/main.js'), null);
  assert.ok(isShellPath(relPath('https://user.github.io/brickle/?source=pwa')));
  assert.ok(isShellPath(relPath('https://user.github.io/brickle/index.html')));
  assert.ok(!isShellPath(relPath('https://user.github.io/brickle/dev/render.html')));
  assert.equal(cacheKeyFor('https://user.github.io/brickle/'), 'https://user.github.io/brickle/index.html');
  assert.equal(cacheKeyFor('https://user.github.io/brickle/js/a.js?v=3'), 'https://user.github.io/brickle/js/a.js');
});

test('sameFiles compares file maps exactly', async () => {
  const { get } = await loadWorker();
  const sameFiles = get('sameFiles');
  assert.ok(sameFiles({ a: '1', b: '2' }, { b: '2', a: '1' }));
  assert.ok(!sameFiles({ a: '1' }, { a: '1', b: '2' }));
  assert.ok(!sameFiles({ a: '1', b: '2' }, { a: '1', b: '3' }));
});

test('Google Fonts parsing: stylesheet links and latin font files', async () => {
  const { get } = await loadWorker();
  const findFontStylesheets = get('findFontStylesheets');
  const fontUrlsForSubsets = get('fontUrlsForSubsets');
  const links = findFontStylesheets(
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Lilita+One&amp;family=Nunito:wght@600;700&amp;display=swap">' +
      "<link href='css/app.css' rel=stylesheet>",
  );
  assert.deepEqual([...links], ['https://fonts.googleapis.com/css2?family=Lilita+One&family=Nunito:wght@600;700&display=swap']);
  const css = `/* latin-ext */
@font-face { font-family: 'Nunito'; src: url(https://fonts.gstatic.com/s/nunito/v1/ext.woff2) format('woff2'); }
/* latin */
@font-face { font-family: 'Nunito'; src: url(https://fonts.gstatic.com/s/nunito/v1/latin.woff2) format('woff2'); unicode-range: U+0000-00FF; }
/* latin */
@font-face { font-family: 'Lilita One'; src: url("https://fonts.gstatic.com/s/lilita/v1/latin.woff2") format('woff2'); }
/* latin */
@font-face { font-family: 'Nunito'; font-weight: 800; src: url(https://fonts.gstatic.com/s/nunito/v1/latin.woff2) format('woff2'); }`;
  assert.deepEqual([...fontUrlsForSubsets(css, ['latin'])], [
    'https://fonts.gstatic.com/s/nunito/v1/latin.woff2',
    'https://fonts.gstatic.com/s/lilita/v1/latin.woff2',
  ]);
});

test('what the worker may discover matches what the build ships', async () => {
  const { get } = await loadWorker();
  assert.deepEqual(JSON.parse(get('JSON.stringify(SHIP_DIRS)')).sort(), [...SITE_DIRS].sort());
  assert.deepEqual(JSON.parse(get('JSON.stringify(SHIP_ROOT_FILES)')).sort(), [...ROOT_FILES].sort());
  assert.deepEqual(
    JSON.parse(get('JSON.stringify(SHIP_EXTENSIONS)')).sort(),
    [...ASSET_EXTENSIONS].map((e) => e.slice(1)).sort(),
  );
  const isShippable = get('isShippable');
  const samples = [
    'index.html', 'manifest.webmanifest', 'sw.js', 'package.json', 'favicon.ico', '.nojekyll',
    'js/main.js', 'js/ui/coach.js', 'js/core/board.test.mjs', 'js/x.js.map', 'js/.hidden/a.js',
    'css/app.css', 'fonts/lilita.woff2', 'fonts/OFL.txt', 'icons/icon.svg', 'icons/a/b.png',
    'dev/render.html', 'tests/pwa/e2e.mjs', 'tools/deploy.mjs', 'docs/x.md', '_site/index.html',
    'img/x.png', 'css/notes.md', 'js/data.json',
  ];
  const built = new Set(selectPrecacheFiles(samples));
  for (const p of samples) assert.equal(isShippable(p), built.has(p), p);
});

test('worker discovery and the deploy verifier read references the same way', async () => {
  const { get } = await loadWorker('https://user.github.io/brickle/');
  const referencesIn = get('referencesIn');
  const cases = {
    'index.html': `<link rel="manifest" href="manifest.webmanifest"><link href="css/app.css?v=2" rel="stylesheet">
      <script type="module" src="./js/main.js"></script><a href="#top">x</a><img src="https://x.test/a.png">
      <link rel="modulepreload" href="js/core/index.js"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=A&amp;display=swap">`,
    'js/ui/ui.js': `import { a } from './a.js';\nimport * as core from '../core/index.js';\nexport { b } from "./b.js";
      import './side.js';\nconst lazy = () => import('../meta/lazy.js');\nconst img = new URL('../../icons/icon.svg', import.meta.url);
      import {\n  c,\n  d,\n} from './multi.js';\nconst s = 'not an import from "./nope.js"'; import x from 'https://cdn.test/x.js';`,
    'css/app.css': `@import "tokens.css"; @font-face { src: url(../fonts/lilita.woff2) format('woff2'); }
      .a { background: url("../icons/bg.svg") } .b { background: url(data:image/png;base64,AAA) }
      .c { --socket: url("data:image/svg+xml,%3Csvg%3E%3CclipPath id='c'/%3E%3Crect clip-path='url(%23c)' fill='%232F2445'/%3E%3C/svg%3E"); }
      .d { background: url('data:image/svg+xml,<svg><use href="url(/x)"/></svg>') }`,
  };
  for (const [path, text] of Object.entries(cases)) {
    const sw = [...referencesIn(path, text)].sort();
    const deploy = [...new Set(rawReferences(path, text).map((r) => resolveRef(path, r)).filter(Boolean)
      .map((r) => (r.path === '' ? 'index.html' : r.path)))].filter((p) => selectPrecacheFiles([p]).length).sort();
    assert.deepEqual(sw, deploy, path);
  }
  assert.deepEqual([...referencesIn('js/ui/ui.js', cases['js/ui/ui.js'])].sort(), [
    'icons/icon.svg', 'js/core/index.js', 'js/meta/lazy.js', 'js/ui/a.js', 'js/ui/b.js', 'js/ui/multi.js',
    'js/ui/nope.js', 'js/ui/side.js',
  ]);
  assert.deepEqual([...referencesIn('css/app.css', cases['css/app.css'])].sort(), ['css/tokens.css', 'fonts/lilita.woff2', 'icons/bg.svg']);
});

test('copyHeaders makes every stored/served response revalidate with the worker', async () => {
  const { get } = await loadWorker();
  const copyHeaders = get('copyHeaders');
  const h = copyHeaders(new Headers({
    'cache-control': 'max-age=600', expires: 'Sat, 19 Dec 2026 02:00:00 GMT', etag: '"x"',
    'content-type': 'text/javascript', 'content-length': '10', 'content-encoding': 'gzip', age: '30',
  }));
  assert.equal(h.get('cache-control'), 'no-cache');
  for (const gone of ['expires', 'content-length', 'content-encoding', 'age']) assert.equal(h.get(gone), null, gone);
  assert.equal(h.get('etag'), '"x"');
  assert.equal(h.get('content-type'), 'text/javascript');
});
