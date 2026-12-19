// Old-Safari guard: one unparsable module blanks the whole page, so the modules owned by the core,
// AI, render and input code avoid syntax and built-ins newer than Safari 14 (private class members,
// class static blocks, regex lookbehind, Array.prototype.at, Object.hasOwn, structuredClone, ...).
// A text scan with comments and string/template contents removed (regex literals are kept, so a
// lookbehind is still seen). Not a parser; it guards against the constructs listed below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DIRS = ['js/core', 'js/ai', 'js/render', 'js/input'];

/** Remove comments and the contents of string and template literals (keeps the quotes). */
function strip(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const nx = src[i + 1];
    if (ch === '/' && nx === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (ch === '/' && nx === '*') {
      i = src.indexOf('*/', i + 2);
      i = i < 0 ? n : i + 2;
    } else if (ch === '\'' || ch === '"' || ch === '`') {
      out += ch;
      i++;
      while (i < n && src[i] !== ch) {
        if (src[i] === '\\') i++;
        else if (ch === '`' && src[i] === '$' && src[i + 1] === '{') {
          // Keep template expressions (they are code): copy up to the matching brace.
          let depth = 0;
          out += '$';
          i++;
          do {
            if (src[i] === '{') depth++;
            else if (src[i] === '}') depth--;
            out += src[i];
            i++;
          } while (i < n && depth > 0);
          continue;
        }
        i++;
      }
      out += ch;
      i++;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

const RULES = [
  [/(^|[^\w$&|'"\])])#[A-Za-z_$][\w$]*/m, 'private class member (#name): Safari 14.1/15'],
  [/\bstatic\s*\{/, 'class static block: Safari 16.4'],
  [/\(\?<[=!]/, 'regex lookbehind: Safari 16.4'],
  [/\.at\(/, 'Array/String.prototype.at: Safari 15.4'],
  [/\bObject\.hasOwn\b/, 'Object.hasOwn: Safari 15.4'],
  [/\bstructuredClone\b/, 'structuredClone: Safari 15.4'],
  [/\.findLast(Index)?\(/, 'findLast: Safari 15.4'],
  [/\.(toSorted|toReversed|toSpliced|with)\(/, 'change-array-by-copy: Safari 16'],
  [/^\s*await\b/m, 'top-level await: Safari 15'],
  [/\bWeakRef\b|\bFinalizationRegistry\b/, 'WeakRef: Safari 14.1'],
];

test('strip() keeps code and drops comments/strings', () => {
  assert.equal(strip("a = '#x'; // #y\nb /* #z */ = `#w${c.#d}`"), "a = ''; \nb  = `${c.#d}`");
});

for (const dir of DIRS) {
  for (const f of readdirSync(join(ROOT, dir)).filter((x) => x.endsWith('.js'))) {
    test(`${dir}/${f} has no syntax or built-ins newer than Safari 14`, () => {
      const code = strip(readFileSync(join(ROOT, dir, f), 'utf8'));
      const found = [];
      code.split('\n').forEach((line, k) => {
        for (const [re, why] of RULES) if (re.test(line)) found.push(`line ~${k + 1}: ${why}: ${line.trim().slice(0, 80)}`);
      });
      assert.deepEqual(found, []);
    });
  }
}
