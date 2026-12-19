#!/usr/bin/env node
// Assemble the public site for GitHub Pages and prove it is complete. Zero dependencies; never
// runs git and never touches the network.
//
//   node tools/deploy.mjs                    build → check → unit tests → _site/ → verify
//   node tools/deploy.mjs --out <dir>        assemble into <dir> instead of _site/
//   node tools/deploy.mjs --skip-tests       skip `node --test "tests/**/*.test.mjs"`
//   node tools/deploy.mjs --verify <dir>     only verify an already assembled directory
//
// Steps: (a) regenerate the precache list in sw.js, (b) `--check` that it is current, (c) run the
// unit tests, (d) copy ONLY the public files into the output directory (wiped first; a `.git` in
// it is kept, so a gh-pages worktree can be the output), (e) verify the copy: every precached
// file present with its hash, every shipped file precached, no absolute-path references, every
// reference from index.html / the module graph / CSS / the manifest resolves to a shipped file.
// Exit code 0 only if every step passed. Publish the output directory's contents as-is.
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ROOT_FILES,
  SITE_DIRS,
  extractBuild,
  hashBytes,
  listFiles,
  makeBuild,
  selectPrecacheFiles,
} from './build-precache.mjs';

/** Files besides the precache list that belong on the public site. */
export const EXTRA_SITE_FILES = ['sw.js', '.nojekyll'];
const BASE = 'https://site.invalid/app/'; // stand-in for https://<user>.github.io/<repo>/

class DeployError extends Error {}

/* ------------------------------------------------------------------------- reference scanning */

const isExternal = (ref) => !ref || ref[0] === '#' || ref.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(ref);

/**
 * References a file makes to other files (raw strings, as written). Same rules as referencesIn()
 * in sw.js: src/href in HTML; static/dynamic imports and `new URL('…', import.meta.url)` in JS;
 * url() and @import in CSS; icons/start_url/scope in the manifest.
 */
export function rawReferences(path, text) {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  const res = [];
  if (ext === 'html') res.push(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi);
  else if (ext === 'js' || ext === 'mjs') {
    res.push(/\b(?:import|export)\b[\w\s{},*$]*?\bfrom\s*["']([^"'\n]+)["']/g);
    res.push(/\bimport\s*["']([^"'\n]+)["']/g);
    res.push(/\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g);
    res.push(/\bnew\s+URL\s*\(\s*["']([^"'\n]+)["']\s*,\s*import\.meta\.url\s*\)/g);
  } else if (ext === 'css') {
    res.push(/url\(\s*["']?([^"')\s]+)["']?\s*\)/gi);
    res.push(/@import\s+["']([^"']+)["']/gi);
  } else if (ext === 'webmanifest') {
    try {
      const m = JSON.parse(text);
      return [m.start_url, m.scope, ...(m.icons || []).map((i) => i && i.src), ...(m.screenshots || []).map((i) => i && i.src)]
        .filter((x) => typeof x === 'string');
    } catch {
      return [];
    }
  } else return [];
  const out = [];
  const stripped = ext === 'html' ? text.replace(/<!--[\s\S]*?-->/g, '') : ext === 'css' ? stripDataUrls(text) : text;
  for (const re of res) {
    let m;
    while ((m = re.exec(stripped))) out.push(m[1].replace(/&amp;/g, '&').trim());
  }
  return out;
}

/** Inline data: URIs can hold url(#…) / url(/…) of their own (SVG): not file references. */
const stripDataUrls = (css) => css.replace(/url\(\s*(["'])data:[\s\S]*?\1\s*\)/gi, 'url()').replace(/url\(\s*data:[^)]*\)/gi, 'url()');

/** Resolve a raw reference from `fromPath` to a site-relative path ('' = the root), or null. */
export function resolveRef(fromPath, ref) {
  if (isExternal(ref)) return null;
  const u = new URL(ref, new URL(fromPath, BASE));
  if (!u.href.startsWith(BASE)) return { escapes: true, path: u.pathname };
  return { path: decodeURIComponent(u.pathname.slice(new URL(BASE).pathname.length)) };
}

/** Absolute-path references ("/x" breaks under a sub-path like /brickle/). Returns [{line, text}]. */
export function findAbsoluteRefs(path, text) {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  if (!['html', 'css', 'js', 'mjs'].includes(ext)) return [];
  const patterns = [
    /\b(?:src|href|action|poster|data)\s*=\s*["']\/(?!\/)/gi,
    /\b(?:import|export)\b[\w\s{},*$]*?\bfrom\s*["']\/(?!\/)/g,
    /\bimport\s*\(\s*["']\/(?!\/)/g,
    /\bimport\s*["']\/(?!\/)/g,
    /url\(\s*["']?\/(?!\/)/gi,
    /@import\s+["']\/(?!\/)/gi,
    /\bfetch\s*\(\s*["']\/(?!\/)/g,
    /\bnew\s+URL\s*\(\s*["']\/(?!\/)/g,
  ];
  const hits = [];
  if (ext === 'css') text = stripDataUrls(text);
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text))) {
      const line = text.slice(0, m.index).split('\n').length;
      const lineText = text.split('\n')[line - 1].trim().slice(0, 120);
      if (!hits.some((h) => h.line === line)) hits.push({ line, text: lineText });
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}

/* ------------------------------------------------------------------------------ verification */

async function listAll(dir) {
  const out = [];
  async function walk(d) {
    for (const ent of await readdir(d, { withFileTypes: true })) {
      const full = join(d, ent.name);
      const rel = relative(dir, full).split(sep).join('/');
      if (rel === '.git') continue; // a gh-pages worktree's own metadata
      if (ent.isDirectory()) await walk(full);
      else out.push(rel);
    }
  }
  await walk(dir);
  return out.sort();
}

/**
 * Check an assembled site directory. Returns { errors: string[], files, bytes, version }.
 * Pure function of the directory's contents (no network, no project files).
 */
export async function verifySite(dir) {
  const errors = [];
  const fail = (msg) => errors.push(msg);
  let present = [];
  try {
    present = await listAll(dir);
  } catch (err) {
    return { errors: [`cannot read ${dir}: ${err.message}`], files: 0, bytes: 0, version: null };
  }
  const has = new Set(present);
  let build = null;
  let swSource = '';
  if (!has.has('sw.js')) fail('sw.js is missing');
  else {
    swSource = await readFile(join(dir, 'sw.js'), 'utf8');
    try {
      build = extractBuild(swSource);
    } catch (err) {
      fail(`sw.js has no readable precache block: ${err.message}`);
    }
  }
  if (!has.has('index.html')) fail('index.html is missing');
  if (!has.has('.nojekyll')) fail('.nojekyll is missing (GitHub Pages would run Jekyll over the files)');

  const listed = new Set(build ? Object.keys(build.files || {}) : []);
  if (build) {
    if (!build.set || !build.version) fail('sw.js was never built (empty version/set): run node tools/build-precache.mjs');
    // 1. Every precached file is there, byte for byte.
    for (const p of listed) {
      if (!has.has(p)) {
        fail(`precached file missing from the site: ${p}`);
        continue;
      }
      const h = hashBytes(await readFile(join(dir, ...p.split('/'))));
      if (h !== build.files[p]) fail(`precached file differs from the hash in sw.js: ${p} (${h} ≠ ${build.files[p]})`);
    }
    // The stamp must describe exactly these files and this worker code (i.e. the build is fresh).
    const fresh = makeBuild(build.files, swSource);
    if (fresh.set !== build.set || fresh.version !== build.version) {
      fail('sw.js version stamp does not match its file list / worker code: run node tools/build-precache.mjs');
    }
    // What the build would select from this directory must be exactly the list.
    const wanted = selectPrecacheFiles(present);
    for (const p of wanted) if (!listed.has(p)) fail(`shipped file is not in the precache list (unreachable offline): ${p}`);
  }
  // 2. Nothing else ships.
  for (const p of present) {
    if (listed.has(p) || EXTRA_SITE_FILES.includes(p)) continue;
    fail(`file does not belong on the public site: ${p}`);
  }
  // 3. No absolute-path references; 4. every reference resolves to a shipped, precached file.
  const text = new Map();
  for (const p of present) {
    if (/\.(html|css|m?js|webmanifest)$/i.test(p)) text.set(p, await readFile(join(dir, ...p.split('/')), 'utf8'));
  }
  for (const [p, t] of text) {
    for (const hit of findAbsoluteRefs(p, t)) fail(`absolute-path reference in ${p}:${hit.line}: ${hit.text}`);
  }
  const checkRefs = (from, refs, onMissing) => {
    const found = [];
    for (const ref of refs) {
      const r = resolveRef(from, ref);
      if (!r) continue;
      if (r.escapes) {
        fail(`${from} refers outside the site: ${ref}`);
        continue;
      }
      const path = r.path === '' || r.path.endsWith('/') ? r.path + 'index.html' : r.path;
      if (!has.has(path)) onMissing(ref, path);
      else if (path !== 'sw.js' && !listed.has(path)) fail(`${from} loads ${path}, which is not precached`);
      else found.push(path);
    }
    return found;
  };
  if (text.has('index.html')) {
    checkRefs('index.html', rawReferences('index.html', text.get('index.html')), (ref) =>
      fail(`index.html references a file that does not exist: ${ref}`),
    );
  }
  if (text.has('manifest.webmanifest')) {
    checkRefs('manifest.webmanifest', rawReferences('manifest.webmanifest', text.get('manifest.webmanifest')), (ref) =>
      fail(`manifest.webmanifest references a file that does not exist: ${ref}`),
    );
  }
  // Module graph and stylesheets reachable from index.html.
  const seen = new Set();
  const queue = text.has('index.html') ? ['index.html'] : [];
  while (queue.length) {
    const p = queue.shift();
    if (seen.has(p)) continue;
    seen.add(p);
    if (!text.has(p)) continue;
    const next = checkRefs(p, rawReferences(p, text.get(p)), (ref, path) => {
      if (p !== 'index.html') fail(`${p} loads a file that does not exist: ${ref} (→ ${path})`);
    });
    queue.push(...next.filter((n) => /\.(html|css|m?js)$/i.test(n) && n !== 'sw.js'));
  }
  let bytes = 0;
  for (const p of present) bytes += (await stat(join(dir, ...p.split('/')))).size;
  return { errors, files: present.length, bytes, version: build && build.version, reachable: seen.size };
}

/* -------------------------------------------------------------------------------- assembling */

/** Refuse output directories whose wiping could destroy something that is not a previous site. */
async function checkOutDir(root, out) {
  if (out === root || root.startsWith(out + sep)) throw new DeployError(`refusing to use ${out}: it contains the project`);
  const rel = relative(root, out).split(sep);
  if (!rel[0].startsWith('..') && (SITE_DIRS.includes(rel[0]) || ROOT_FILES.has(rel[0]) || EXTRA_SITE_FILES.includes(rel[0]))) {
    throw new DeployError(`refusing to use ${out}: it is inside the app's own files`);
  }
  const entries = await readdir(out).catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!entries) return;
  const real = entries.filter((e) => e !== '.git');
  if (real.length && !(real.includes('sw.js') && real.includes('index.html'))) {
    throw new DeployError(`refusing to wipe ${out}: it is not empty and does not look like a previously assembled site`);
  }
}

/** Copy the public files from `root` into `out` (wiped first, except a .git entry). */
export async function assembleSite(root, out) {
  root = resolve(root);
  out = resolve(out);
  await checkOutDir(root, out);
  await mkdir(out, { recursive: true });
  for (const e of await readdir(out)) if (e !== '.git') await rm(join(out, e), { recursive: true, force: true });
  const files = [...selectPrecacheFiles(await listFiles(root)), 'sw.js'];
  for (const p of files) {
    const dest = join(out, ...p.split('/'));
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(join(root, ...p.split('/')), dest);
  }
  await writeFile(join(out, '.nojekyll'), '');
  return files.length + 1;
}

/* ---------------------------------------------------------------------------------------- CLI */

function run(label, cmd, args, cwd) {
  console.log(`\n▶ ${label}`);
  // A parent `node --test` (e.g. this script under test) must not turn the child into a sub-runner
  // that always exits 0.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', env });
  if (r.error) throw new DeployError(`${label}: ${r.error.message}`);
  return r.status === 0;
}

const kb = (n) => (n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`);

async function main(argv) {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const opt = (name) => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new DeployError(`${name} needs a directory`);
    return argv[i + 1];
  };
  const verifyOnly = opt('--verify');
  if (!verifyOnly) {
    const out = resolve(opt('--out') || join(root, '_site'));
    const node = process.execPath;
    const tool = join(root, 'tools', 'build-precache.mjs');
    if (!run('precache build', node, [tool], root)) throw new DeployError('precache build failed');
    if (!run('precache check', node, [tool, '--check'], root)) throw new DeployError('sw.js is stale after the build (were files changing meanwhile?)');
    if (argv.includes('--skip-tests')) console.log('\n▶ unit tests: SKIPPED (--skip-tests)');
    else if (!run('unit tests', node, ['--test', 'tests/**/*.test.mjs'], root)) throw new DeployError('unit tests failed (use --skip-tests to deploy anyway)');
    console.log(`\n▶ assemble ${relative(process.cwd(), out) || out}`);
    const n = await assembleSite(root, out);
    console.log(`  copied ${n} files`);
    return report(out);
  }
  return report(resolve(verifyOnly));
}

async function report(dir) {
  console.log(`\n▶ verify ${dir}`);
  const v = await verifySite(dir);
  if (v.errors.length) {
    for (const e of v.errors) console.error(`  ✗ ${e}`);
    console.error(`\nDEPLOY CHECK FAILED: ${v.errors.length} problem(s). Do not publish ${dir}.`);
    return 1;
  }
  console.log(`  ✓ every precached file present with its hash; nothing unlisted; no absolute paths`);
  console.log(`  ✓ index.html, manifest and the module graph (${v.reachable} files reachable) resolve to shipped files`);
  console.log(`\nREADY: ${dir}\n  ${v.files} files, ${kb(v.bytes)}, version ${v.version}\n  Publish the CONTENTS of this directory as the site root (e.g. the gh-pages branch).`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof DeployError ? `\nDEPLOY ABORTED: ${err.message}` : err);
      process.exit(1);
    },
  );
}
