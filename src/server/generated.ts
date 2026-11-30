// Which files of a commit are generated, so the UI collapses them by default:
// built-in patterns, `linguist-generated` in .gitattributes (as of that commit), and
// the user's own patterns (from the settings).

import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import type { Git, RunResult } from './git.ts';

/** Patterns without a slash match the file name at any depth. */
export const DEFAULT_HIDDEN = [
  // Lockfiles
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'deno.lock',
  'Cargo.lock', 'poetry.lock', 'Pipfile.lock', 'uv.lock', 'pdm.lock', 'composer.lock', 'Gemfile.lock',
  'go.sum', 'go.work.sum', 'flake.lock', 'mix.lock', 'pubspec.lock', 'Podfile.lock', 'Package.resolved',
  'packages.lock.json', 'gradle.lockfile', '*.opam.locked',
  // Minified bundles and source maps
  '*.min.js', '*.min.mjs', '*.min.css', '*.js.map', '*.css.map',
  // Snapshots and generated code
  '**/__snapshots__/**', '*.snap', '*.pb.go', '*_pb2.py', '*_pb2_grpc.py', '*.pb.h', '*.pb.cc', '*.g.dart',
  '*.freezed.dart', '*.generated.*',
  // Yarn PnP
  '.pnp.cjs', '.pnp.loader.mjs', '.yarn/releases/**', '.yarn/plugins/**',
];

/** A pattern as a glob over repo paths: without a slash it matches the file name at any depth. */
export const normalize = (p: string) => (p.includes('/') ? p.replace(/^\//, '') : `**/${p}`);

/**
 * `matchesGlob` for one pattern over many paths, skipping the (slow, it compiles the pattern each
 * time) call when a path lacks one of the pattern's literal parts, which any match must contain.
 */
export function globMatcher(glob: string): (path: string) => boolean {
  // No shortcut where a literal needn't appear (classes, braces, extglobs, escapes) or folds case oddly (non-ASCII).
  const parts = /[[{(\\]|[^\0-\x7f]/.test(glob) ? [] : glob.toLowerCase().split(/[*?/]+/).filter(Boolean);
  return (path) => {
    const lower = parts.length ? lowerAscii(path) : null;
    if (lower !== null) for (const p of parts) if (!lower.includes(p)) return false;
    return matchesGlob(path, glob);
  };
}

// Every pattern is asked about a path in turn: its lower case is worked out once, not once per pattern.
let lastPath = '';
let lastLower: string | null = '';
/** `path` in lower case; null when it isn't ASCII. */
function lowerAscii(path: string): string | null {
  if (path !== lastPath) [lastPath, lastLower] = [path, /[^\0-\x7f]/.test(path) ? null : path.toLowerCase()];
  return lastLower;
}

/**
 * Past this many paths, `check-attr --source` can take seconds: it finds each folder's .gitattributes by
 * walking the commit's tree from its root again, reading a folder of thousands of entries each time (3s
 * for opam-repository's 12k changed packages). An index holding only the commit's .gitattributes files
 * gives the same answers (from the same files) in a time that grows with the tree instead, 0.15s there,
 * but a little more than `--source` in a deep, narrow tree (rust's): both are asked, the first answer taken.
 */
export const MANY_PATHS = 1000;

const ATTR = ['check-attr', '-z', '--stdin'];

/** check-attr's `linguist-generated` for each path, as of commit `sha` (null: the working tree). */
async function linguistGenerated(git: Git, sha: string | null, paths: string[], many: number): Promise<RunResult> {
  const input = Buffer.from(paths.map((p) => p + '\0').join(''), 'latin1');
  const source = sha ? [`--source=${sha}`] : [];
  if (!sha || paths.length < many) return git.run([...ATTR, ...source, 'linguist-generated'], { input, allowFail: true });
  const stop = new AbortController();
  const direct = git.run([...ATTR, ...source, 'linguist-generated'], { input, allowFail: true, signal: stop.signal });
  const indexed = indexedAttr(git, sha, input, 'linguist-generated', stop.signal);
  const first = await Promise.race([direct, indexed.then((r) => r ?? direct)]);
  stop.abort();
  return first;
}

/**
 * `check-attr -z --stdin --source=<sha> <attr>` for the NUL-terminated paths of `input`, asked of an
 * index of the commit's .gitattributes files alone (see `MANY_PATHS`); null when that couldn't be done.
 */
export async function indexedAttr(git: Git, sha: string, input: Buffer, attr: string, signal?: AbortSignal): Promise<RunResult | null> {
  const tree = await git.run(['ls-tree', '-r', '-z', '--full-tree', sha], { allowFail: true, signal });
  if (tree.code !== 0) return null;
  // ls-tree's "<mode> <type> <oid>\t<path>" entries are what --index-info takes.
  const attrs = tree.out.toString('latin1').split('\0').filter((e) => /[\t/]\.gitattributes$/.test(e));
  const env = { GIT_INDEX_FILE: join(tmpdir(), `legit-index-${randomBytes(6).toString('hex')}`) };
  try {
    const entries = Buffer.from(attrs.map((e) => e + '\0').join(''), 'latin1');
    if ((await git.run(['update-index', '-z', '--index-info'], { input: entries, env, allowFail: true, signal })).code !== 0) return null;
    const r = await git.run([...ATTR, '--cached', attr], { input, env, allowFail: true, signal });
    return r.code === 0 ? r : null;
  } finally {
    await rm(env.GIT_INDEX_FILE, { force: true });
  }
}

/** `sha`: the commit whose .gitattributes apply; null for the working tree. `extra`: the user's patterns. */
export async function generatedPaths(git: Git, sha: string | null, paths: string[], extra: string[] = [], many = MANY_PATHS): Promise<Set<string>> {
  const out = new Set<string>();
  if (!paths.length) return out;
  const attrs = await linguistGenerated(git, sha, paths, many);
  const patterns = [...DEFAULT_HIDDEN, ...extra].map((g) => globMatcher(normalize(g)));
  for (const p of paths) {
    const name = Buffer.from(p, 'latin1').toString('utf8');
    if (patterns.some((match) => match(name))) out.add(p);
  }
  // check-attr -z output: path\0attribute\0value\0 ...
  if (attrs.code === 0) {
    const f = attrs.out.toString('latin1').split('\0');
    for (let k = 0; k + 2 < f.length; k += 3) {
      if (f[k + 2] === 'set' || f[k + 2] === 'true') out.add(f[k]);
      else if (f[k + 2] === 'unset' || f[k + 2] === 'false') out.delete(f[k]);
    }
  }
  return out;
}
