// tools/deploy.mjs on a throw-away project: the whole pipeline (build → check → tests → assemble
// → verify), what lands in the output, and every verifier rule on deliberately broken sites.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile, readdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifySite, findAbsoluteRefs } from '../../tools/deploy.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const APP = {
  'index.html': `<!doctype html><html><head>
<link rel="manifest" href="manifest.webmanifest"><link rel="icon" href="icons/icon.svg">
<link rel="stylesheet" href="css/app.css"><link rel="modulepreload" href="js/main.js">
<!-- <script src="js/commented-out.js"></script> -->
</head><body><script type="module" src="js/main.js"></script></body></html>`,
  'manifest.webmanifest': JSON.stringify({ name: 'T', start_url: './', scope: './', icons: [{ src: 'icons/icon.svg', sizes: 'any' }] }),
  'css/app.css': `@font-face { font-family: L; src: url(../fonts/lilita.woff2) format('woff2'); }
.s { --socket: url("data:image/svg+xml,%3Csvg%3E%3Crect clip-path='url(%23c)'/%3E%3C/svg%3E"); }`,
  'fonts/lilita.woff2': 'wOF2-fake',
  'icons/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  'js/main.js': `import { a } from './core/a.js';\nconst lazy = () => import('./ui/lazy.js');\nconst sw = new URL('../sw.js', import.meta.url);`,
  'js/core/a.js': `export const a = 1;`,
  'js/ui/lazy.js': `export const lazy = 1;`,
  'js/core/a.test.mjs': `throw new Error('test files never ship')`,
  'js/.DS_Store': 'junk',
  'dev/render.html': '<p>dev harness</p>',
  'docs/ARCHITECTURE.md': '# docs',
  'tools/serve.mjs': '// tool',
  'tests/ok.test.mjs': `import { test } from 'node:test'; test('ok', () => {});`,
  'node_modules/x/index.js': 'module',
  'package.json': '{"name":"t"}',
  'package-lock.json': '{}',
  '.env': 'SECRET=1',
  '.gitignore': '_site/',
  '.nojekyll': '',
  'README.md': '# readme',
};

async function makeProject(extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'brickle-deploy-'));
  await mkdir(join(root, 'tools'), { recursive: true });
  await cp(join(ROOT, 'sw.js'), join(root, 'sw.js'));
  for (const t of ['build-precache.mjs', 'deploy.mjs']) await cp(join(ROOT, 'tools', t), join(root, 'tools', t));
  for (const [p, body] of Object.entries({ ...APP, ...extra })) {
    if (body === null) continue;
    await mkdir(join(root, ...p.split('/').slice(0, -1)), { recursive: true });
    await writeFile(join(root, ...p.split('/')), body);
  }
  return root;
}

function deploy(root, ...args) {
  const r = spawnSync(process.execPath, [join(root, 'tools', 'deploy.mjs'), ...args], { cwd: root, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

async function listAll(dir) {
  const out = [];
  async function walk(d) {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else out.push(relative(dir, full).split(sep).join('/'));
    }
  }
  await walk(dir);
  return out.sort();
}

const EXPECTED_SITE = [
  '.nojekyll', 'css/app.css', 'fonts/lilita.woff2', 'icons/icon.svg', 'index.html', 'js/core/a.js',
  'js/main.js', 'js/ui/lazy.js', 'manifest.webmanifest', 'sw.js',
];

test('deploy builds, tests, and assembles exactly the public files into _site/', async () => {
  const root = await makeProject();
  try {
    const r = deploy(root);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /unit tests/);
    assert.match(r.out, /READY: .*_site\n\s+10 files, [\d.]+ KB, version [0-9a-f]{16}/);
    assert.deepEqual(await listAll(join(root, '_site')), EXPECTED_SITE);
    // The project's own sw.js was rebuilt and the site carries that exact file.
    assert.equal(await readFile(join(root, '_site', 'sw.js'), 'utf8'), await readFile(join(root, 'sw.js'), 'utf8'));
    assert.match(await readFile(join(root, 'sw.js'), 'utf8'), /"fonts\/lilita\.woff2"/);
    // Running it again rebuilds from scratch (stale files in the output are wiped).
    await writeFile(join(root, '_site', 'stale.js'), 'old');
    assert.equal(deploy(root, '--skip-tests').code, 0);
    assert.deepEqual(await listAll(join(root, '_site')), EXPECTED_SITE);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('failing unit tests abort before anything is assembled, unless --skip-tests', async () => {
  const root = await makeProject({ 'tests/bad.test.mjs': `import { test } from 'node:test'; test('bad', () => { throw new Error('boom'); });` });
  try {
    const r = deploy(root);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /DEPLOY ABORTED: unit tests failed/);
    await assert.rejects(readdir(join(root, '_site')));
    const s = deploy(root, '--skip-tests', '--out', 'public');
    assert.equal(s.code, 0, s.out);
    assert.match(s.out, /SKIPPED/);
    assert.deepEqual(await listAll(join(root, 'public')), EXPECTED_SITE);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the output directory: a .git entry survives, foreign or project directories are refused', async () => {
  const root = await makeProject();
  try {
    await mkdir(join(root, 'out', '.git'), { recursive: true });
    await writeFile(join(root, 'out', '.git', 'HEAD'), 'ref: refs/heads/gh-pages');
    assert.equal(deploy(root, '--skip-tests', '--out', 'out').code, 0);
    assert.equal(await readFile(join(root, 'out', '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/gh-pages');
    await mkdir(join(root, 'notes'));
    await writeFile(join(root, 'notes', 'todo.txt'), 'precious');
    const r = deploy(root, '--skip-tests', '--out', 'notes');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /refusing to wipe/);
    assert.equal(await readFile(join(root, 'notes', 'todo.txt'), 'utf8'), 'precious');
    assert.match(deploy(root, '--skip-tests', '--out', '.').out, /contains the project/);
    assert.match(deploy(root, '--skip-tests', '--out', 'js/site').out, /inside the app's own files/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Assemble a good site, break it with `mutate`, return the verifier's errors. */
async function brokenSite(mutate) {
  const root = await makeProject();
  try {
    assert.equal(deploy(root, '--skip-tests').code, 0);
    const site = join(root, '_site');
    await mutate(site);
    const v = await verifySite(site);
    const cli = deploy(root, '--verify', site);
    assert.equal(cli.code === 0, v.errors.length === 0, cli.out);
    return v.errors;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('verifier: a good site has no errors', async () => {
  assert.deepEqual(await brokenSite(async () => {}), []);
});

test('verifier: a module that is shipped but missing from the precache list (stale sw.js)', async () => {
  const errors = await brokenSite(async (site) => {
    await writeFile(join(site, 'js', 'core', 'new.js'), 'export const n = 1;');
    await writeFile(join(site, 'js', 'core', 'a.js'), `export { n } from './new.js'; export const a = 1;`);
  });
  assert.ok(errors.some((e) => /not in the precache list.*js\/core\/new\.js/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /differs from the hash.*js\/core\/a\.js/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /js\/core\/a\.js loads js\/core\/new\.js, which is not precached/.test(e)), errors.join('\n'));
});

test('verifier: a precached file missing, and a module importing a file that does not exist', async () => {
  const errors = await brokenSite(async (site) => {
    await unlink(join(site, 'js', 'ui', 'lazy.js'));
  });
  assert.ok(errors.some((e) => /precached file missing from the site: js\/ui\/lazy\.js/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /js\/main\.js loads a file that does not exist: \.\/ui\/lazy\.js/.test(e)), errors.join('\n'));
});

test('verifier: files that do not belong on the public site', async () => {
  const errors = await brokenSite(async (site) => {
    await mkdir(join(site, 'tests'));
    await writeFile(join(site, 'tests', 'x.test.mjs'), '');
    await writeFile(join(site, 'package.json'), '{}');
    await writeFile(join(site, '.env'), 'SECRET=1');
    await mkdir(join(site, 'dev'));
    await writeFile(join(site, 'dev', 'render.html'), '');
  });
  for (const p of ['tests/x.test.mjs', 'package.json', '.env', 'dev/render.html']) {
    assert.ok(errors.some((e) => e.includes(`does not belong on the public site: ${p}`)), p);
  }
});

test('verifier: absolute paths and dangling references in index.html', async () => {
  const errors = await brokenSite(async (site) => {
    const html = await readFile(join(site, 'index.html'), 'utf8');
    await writeFile(join(site, 'index.html'), html.replace('href="css/app.css"', 'href="/css/app.css"').replace('</head>', '<script src="js/gone.js"></script></head>'));
  });
  assert.ok(errors.some((e) => /absolute-path reference in index\.html:\d+/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /index\.html references a file that does not exist: js\/gone\.js/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /index\.html refers outside the site|absolute-path/.test(e)));
});

test('verifier: a stale version stamp and a missing .nojekyll', async () => {
  const errors = await brokenSite(async (site) => {
    const sw = await readFile(join(site, 'sw.js'), 'utf8');
    await writeFile(join(site, 'sw.js'), sw.replace("'use strict';", "'use strict'; // edited after the build"));
    await unlink(join(site, '.nojekyll'));
  });
  assert.ok(errors.some((e) => /version stamp does not match/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /\.nojekyll is missing/.test(e)));
});

test('findAbsoluteRefs flags root-relative URLs only', () => {
  const bad = [
    '<script src="/js/main.js"></script>', "<link href='/css/app.css'>", `import { a } from '/js/a.js';`,
    `import('/js/lazy.js')`, `import '/js/side.js';`, '.a{background:url(/icons/x.svg)}', `.b{background:url("/x.png")}`,
    `@import "/css/tokens.css";`, `fetch('/data.json')`, `new URL('/sw.js', location)`,
  ];
  for (const line of bad) assert.equal(findAbsoluteRefs(line.startsWith('<') ? 'a.html' : line.startsWith('.') || line.startsWith('@') ? 'a.css' : 'a.js', line).length, 1, line);
  const good = [
    '<script src="js/main.js"></script>', '<a href="//cdn.example/x">', '<img src="https://x/y.png">', `import { a } from './a.js';`,
    '.a{background:url(../icons/x.svg)}', `.s{--x:url("data:image/svg+xml,<svg><rect clip-path='url(/c)'/></svg>")}`, `const re = /^\\/+/; s.split('/')`, '.c{background:url(data:image/png;base64,AA)}',
  ];
  for (const line of good) assert.deepEqual(findAbsoluteRefs(line.startsWith('<') ? 'a.html' : line.startsWith('.') ? 'a.css' : 'a.js', line), [], line);
});
