// Static checks on index.html that the browser would only report as slow or broken at runtime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');

/** Static import graph from js/main.js (dynamic import() calls are deliberately left out). */
function moduleGraph(entry) {
  const seen = new Set();
  const walk = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const src = readFileSync(join(root, rel), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    for (const m of src.matchAll(/(?:^|[;\s])(?:import|export)\s[^;'"]*?from\s*['"](\.[^'"]+)['"]|(?:^|[;\s])import\s*['"](\.[^'"]+)['"]/gm)) {
      walk(normalize(join(dirname(rel), m[1] || m[2])).split('\\').join('/'));
    }
  };
  walk(entry);
  return seen;
}

test('modulepreload covers exactly the static module graph', (t) => {
  const preloaded = new Set([...html.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map((m) => m[1]));
  const graph = moduleGraph('js/main.js');
  // A stale entry is a 404 on every launch: that fails.
  for (const f of preloaded) assert.ok(existsSync(join(root, f)), `preloaded file is missing: ${f}`);
  const extra = [...preloaded].filter((f) => !graph.has(f));
  assert.deepEqual(extra, [], 'modules preloaded in index.html that main.js no longer imports');
  // A module that is not preloaded only costs a round trip: report it for index.html's owner.
  const missing = [...graph].filter((f) => !preloaded.has(f));
  if (missing.length) t.diagnostic(`add to index.html modulepreload: ${missing.join(', ')}`);
});

test('every id the UI looks up exists exactly once', () => {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(dupes, []);
  const src = ['ui.js', 'hud.js', 'coach.js'].map((f) => readFileSync(join(root, 'js/ui', f), 'utf8')).join('\n');
  for (const m of src.matchAll(/\$\('([\w-]+)'\)/g)) assert.ok(ids.includes(m[1]), `#${m[1]} is used by js/ui but not in index.html`);
});

test('every icon referenced exists, and every icon defined is used', () => {
  const defined = [...html.matchAll(/<symbol id="([^"]+)"/g)].map((m) => m[1]);
  const js = ['ui.js', 'hud.js', 'coach.js'].map((f) => readFileSync(join(root, 'js/ui', f), 'utf8')).join('\n');
  const used = new Set([...(html + js).matchAll(/#([ig]-[\w-]+)/g)].map((m) => m[1]));
  for (const u of used) assert.ok(defined.includes(u), `icon ${u} is used but not defined`);
  for (const d of defined) assert.ok(used.has(d), `icon ${d} is defined but never used`);
});

test('head keeps the required PWA tags, self-hosts its fonts and makes no external request', () => {
  for (const s of [
    'name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no"',
    'rel="manifest" href="manifest.webmanifest"',
    'rel="apple-touch-icon" href="icons/apple-touch-icon.png"',
    'name="apple-mobile-web-app-title" content="Brickle"',
    '<script type="module" src="js/main.js"></script>',
  ]) assert.ok(html.includes(s), s);
  assert.ok(!/(href|src)="\//.test(html), 'all URLs must be relative');
  assert.ok(!/(href|src)="https?:/.test(html), 'no external URLs (fonts are self-hosted)');
  // Every preloaded font exists and is the one the CSS uses, and the CSS uses no other font file.
  const css = readFileSync(join(root, 'css/tokens.css'), 'utf8');
  const cssFonts = [...css.matchAll(/url\("\.\.\/(fonts\/[^"]+\.woff2)"\)/g)].map((m) => m[1]).sort();
  const preloaded = [...html.matchAll(/<link rel="preload" href="([^"]+)" as="font" type="font\/woff2" crossorigin>/g)].map((m) => m[1]).sort();
  assert.deepEqual(preloaded, cssFonts);
  for (const f of cssFonts) assert.ok(existsSync(join(root, f)), `missing font ${f}`);
  assert.ok(existsSync(join(root, 'fonts/OFL.txt')), 'fonts/OFL.txt (licence) is missing');
  for (const f of ['index.html', 'css/tokens.css', 'css/app.css', 'css/screens.css']) {
    assert.ok(!/fonts\.(googleapis|gstatic)\.com/.test(readFileSync(join(root, f), 'utf8')), `${f} still points at Google Fonts`);
  }
});

test('theme colour has a static tag per colour scheme, and the iOS status bar stays readable', () => {
  assert.match(html, /<meta name="theme-color" content="#FFF4E4" media="\(prefers-color-scheme: light\)">/);
  assert.match(html, /<meta name="theme-color" content="#1B1426" media="\(prefers-color-scheme: dark\)">/);
  assert.match(html, /<meta name="apple-mobile-web-app-status-bar-style" content="default">/);
  assert.match(html, /<link rel="icon" type="image\/png" sizes="192x192" href="icons\/icon-192.png">/);
});

test('the first paint has a board placeholder for the UI to remove', () => {
  assert.match(html, /<div id="band" class="band"><div id="board-ph" class="board-ph" aria-hidden="true"><\/div><\/div>/);
});

test('every #id the stylesheets select exists in index.html', () => {
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const f of ['css/app.css', 'css/screens.css']) {
    const css = readFileSync(join(root, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    // Each "}"-separated chunk is "selector { [selector {] declarations"; only selectors are checked.
    for (const chunk of css.split('}')) {
      const parts = chunk.split('{');
      for (const sel of parts.slice(0, -1)) {
        for (const m of sel.matchAll(/#([A-Za-z][\w-]*)/g)) assert.ok(ids.has(m[1]), `${f} styles #${m[1]}, which index.html does not have`);
      }
    }
  }
});

test('every theme defines the colours the renderer reads', () => {
  const css = readFileSync(join(root, 'css/tokens.css'), 'utf8');
  const blocks = [/:root \{([\s\S]*?)\n\}/, /:root\[data-theme="day"\] \{([\s\S]*?)\n\}/, /:root:not\(\[data-theme\]\) \{([\s\S]*?)\n {2}\}/];
  for (const re of blocks) {
    const body = css.match(re)[1];
    for (const name of ['--star', ...Array.from({ length: 7 }, (_, i) => `--tile-${i + 1}`)]) {
      assert.match(body, new RegExp(`${name}:\\s*#[0-9A-Fa-f]{6};`), `${name} missing from ${re}`);
    }
  }
});
