#!/usr/bin/env node
// Writes the precache list + content-hash version stamp into the BUILD block of sw.js.
//
//   node tools/build-precache.mjs           regenerate (run before every deploy)
//   node tools/build-precache.mjs --check   exit 1 if sw.js is stale (for CI / pre-deploy hooks)
//
// The list lives inside sw.js itself (not a side file) so that any change to any deployable file
// changes the bytes of sw.js, which is the one thing every browser reliably checks for updates.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const START_MARK = '/* @precache-start */';
export const END_MARK = '/* @precache-end */';

/** Top-level directories whose files ship (a missing one, e.g. fonts/ before it exists, is fine).
 *  Mirrored by SHIP_DIRS in sw.js; tools/deploy.mjs copies exactly these. Anything else at the
 *  top level (dev/, tests/, tools/, docs/, node_modules/, _site/, …) never ships. */
export const SITE_DIRS = ['css', 'fonts', 'icons', 'js'];
/** Kept for callers that used it; SITE_DIRS is the rule. */
export const EXCLUDED_DIRS = new Set(['dev', 'tests', 'tools', 'docs', 'node_modules', '_site']);
/** Root-level files that ship and are precached. sw.js ships but is fetched by the browser itself
 *  and never precached; .nojekyll ships so GitHub Pages serves the files untouched. */
export const ROOT_FILES = new Set(['index.html', 'manifest.webmanifest']);
/** File types that ship from the SITE_DIRS (mirrored by SHIP_EXTENSIONS in sw.js). */
export const ASSET_EXTENSIONS = new Set([
  '.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.png', '.jpg', '.jpeg',
  '.webp', '.avif', '.gif', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.txt', '.wasm',
  '.mp3', '.ogg', '.wav', '.m4a',
]);

/**
 * Pure: pick the deployable files from a list of project-relative paths (either separator).
 * @param {string[]} paths
 * @returns {string[]} sorted POSIX paths
 */
export function selectPrecacheFiles(paths) {
  const out = new Set();
  for (const raw of paths) {
    const p = raw.split(/[\\/]+/).filter(Boolean).join('/');
    const parts = p.split('/');
    if (!p || parts.some((s) => s.startsWith('.'))) continue; // dotfiles and dot-dirs
    if (parts.length === 1) {
      if (ROOT_FILES.has(p)) out.add(p);
      continue;
    }
    if (!SITE_DIRS.includes(parts[0])) continue;
    if (!ASSET_EXTENSIONS.has(extname(p).toLowerCase())) continue;
    if (/\.(test|spec)\.m?js$/i.test(p) || /\.map$/i.test(p)) continue;
    out.add(p);
  }
  return [...out].sort();
}

/** First 16 hex chars of SHA-256 (64 bits) — same as sha16() in sw.js. */
export function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

/** Hash of a whole file set — same as setHashOf() in sw.js. */
export function setHash(files) {
  const lines = Object.keys(files)
    .sort()
    .map((p) => `${p} ${files[p]}\n`)
    .join('');
  return hashBytes(Buffer.from(lines, 'utf8'));
}

/** sw.js with the generated block blanked, so the stamp also changes when the worker's code does. */
export function swTemplate(swSource) {
  const { before, after } = splitBlock(swSource);
  return before + '{}' + after;
}

function splitBlock(swSource) {
  const a = swSource.indexOf(START_MARK);
  const b = swSource.indexOf(END_MARK);
  if (a < 0 || b < a) throw new Error(`sw.js is missing the ${START_MARK} … ${END_MARK} block`);
  return {
    before: swSource.slice(0, a + START_MARK.length),
    block: swSource.slice(a + START_MARK.length, b),
    after: swSource.slice(b),
  };
}

/** @returns {{version: string, set: string, files: Record<string, string>}} */
export function makeBuild(files, swSource) {
  const set = setHash(files);
  const version = hashBytes(Buffer.from(`${set}\n${hashBytes(Buffer.from(swTemplate(swSource)))}`));
  return { version, set, files };
}

export function injectBuild(swSource, build) {
  const { before, after } = splitBlock(swSource);
  const sorted = Object.fromEntries(Object.keys(build.files).sort().map((k) => [k, build.files[k]]));
  return before + JSON.stringify({ version: build.version, set: build.set, files: sorted }, null, 2) + after;
}

export function extractBuild(swSource) {
  return JSON.parse(splitBlock(swSource).block);
}

/** List root-level files and the files under SITE_DIRS (dot entries skipped). */
export async function listFiles(root) {
  const out = [];
  async function walk(dir) {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const full = join(dir, ent.name);
      const rel = relative(root, full).split(sep).join('/');
      if (ent.isDirectory()) {
        if (dir === root && !SITE_DIRS.includes(ent.name)) continue;
        await walk(full);
      } else if (ent.isFile()) out.push(rel);
    }
  }
  await walk(root);
  return out;
}

/** Scan `root`, hash the deployable files and return the new sw.js source + build info. */
export async function computeBuild(root) {
  const swPath = join(root, 'sw.js');
  const swSource = await readFile(swPath, 'utf8');
  const files = {};
  for (const p of selectPrecacheFiles(await listFiles(root))) {
    files[p] = hashBytes(await readFile(join(root, ...p.split('/'))));
  }
  const build = makeBuild(files, swSource);
  return { swPath, swSource, build, output: injectBuild(swSource, build) };
}

async function main(argv) {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const check = argv.includes('--check');
  const { swPath, swSource, build, output } = await computeBuild(root);
  const count = Object.keys(build.files).length;
  if (!build.files['index.html']) console.warn('warning: index.html not found — the worker will refuse to install');
  if (check) {
    if (output === swSource) {
      console.log(`sw.js is up to date (version ${build.version}, ${count} files)`);
      return 0;
    }
    const old = (() => {
      try {
        return extractBuild(swSource).files || {};
      } catch {
        return {};
      }
    })();
    const changed = Object.keys({ ...old, ...build.files }).filter((k) => old[k] !== build.files[k]);
    console.error(`sw.js is STALE — run: node tools/build-precache.mjs\nchanged: ${changed.join(', ') || '(worker code)'}`);
    return 1;
  }
  if (output !== swSource) await writeFile(swPath, output);
  console.log(`sw.js ${output === swSource ? 'unchanged' : 'updated'}: version ${build.version}, ${count} files precached`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
