// Which files of a commit are generated, so the UI collapses them by default:
// built-in patterns, `linguist-generated` in .gitattributes (as of that commit), and
// the user's own patterns (from the settings).

import { randomBytes } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import { type Git, type RunResult, toUtf8 } from './git.ts';
import { parseTree } from './trees.ts';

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
  // Nothing says it: what check-attr would answer (that it's unspecified everywhere) is known without it.
  if (await unmentioned(git, sha, paths).catch(() => false)) return { code: 0, out: Buffer.alloc(0), err: '' };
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

/** Folders whose .gitattributes `unmentioned` looks for, at most: past that, git is asked. */
const MAX_FOLDERS = 500;
const ATTRIBUTE = 'linguist-generated';

/**
 * True when no attributes file that applies to `paths` mentions `linguist-generated`: the .gitattributes of
 * their folders (as of commit `sha`, read through `cat-file --batch`; or in the working tree, else the index, as
 * check-attr reads them), the repository's info/attributes, the user's and the system's. A macro that sets it
 * names it too, where it's defined. Then it's unspecified for every path, without a check-attr (a process, which
 * on a busy machine takes as long as the diff itself). False whenever that can't be told.
 */
async function unmentioned(git: Git, sha: string | null, paths: string[]): Promise<boolean> {
  if (process.env.GIT_ATTR_SOURCE) return false;
  const folders = new Set(['']);
  for (const p of paths) {
    for (let at = p.indexOf('/'); at >= 0; at = p.indexOf('/', at + 1)) folders.add(p.slice(0, at));
    if (folders.size > MAX_FOLDERS) return false;
  }
  const [tree, system, global, files] = await Promise.all([
    git.configRead(['config', '--get', 'attr.tree']),
    git.configRead(['var', 'GIT_ATTR_SYSTEM']),
    git.configRead(['var', 'GIT_ATTR_GLOBAL']),
    sha ? committedAttrs(git, sha, folders) : workingAttrs(git, folders),
  ]);
  // Attributes read from another tree than the one asked about.
  if (tree.out.length || tree.code > 1 || !files) return false;
  const outside = [join(git.commonDir, 'info', 'attributes'), ...[system, global].map((r) => r.out.toString('utf8').trim()).filter(Boolean)];
  const texts = await Promise.all(outside.map((f) => readFile(f).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? Buffer.alloc(0) : null))));
  return [...texts, ...files].every((t) => t !== null && !t.includes(ATTRIBUTE));
}

/** The .gitattributes of `folders` in commit `sha`'s tree, a level of folders at a time; null if one can't be read. */
async function committedAttrs(git: Git, sha: string, folders: Set<string>): Promise<Buffer[] | null> {
  const hashBytes = git.emptyTree.length / 2;
  const blobs: string[] = [];
  let level = new Map([['', await git.treeOf(sha)]]);
  while (level.size) {
    const trees = await git.readObjects([...new Set(level.values())]);
    const next = new Map<string, string>();
    for (const [dir, tree] of level) {
      const o = trees.get(tree);
      const entries = o?.type === 'tree' ? parseTree(o.data, hashBytes) : null;
      if (!entries) return null;
      for (const e of entries) {
        const path = dir ? `${dir}/${e.name}` : e.name;
        if (e.name === '.gitattributes') {
          // A link, git doesn't follow: what it makes of one is its own.
          if (e.mode !== '100644' && e.mode !== '100755') return null;
          blobs.push(e.sha);
        } else if (e.mode === '40000' && folders.has(path)) next.set(path, e.sha);
      }
    }
    level = next;
  }
  const read = await git.readObjects(blobs);
  return blobs.every((b) => read.get(b)?.type === 'blob') ? blobs.map((b) => read.get(b)!.data) : null;
}

/** The .gitattributes of `folders` in the working tree, else in the index (as check-attr reads them); null if one can't be read. */
async function workingAttrs(git: Git, folders: Set<string>): Promise<Buffer[] | null> {
  const entries = await git.indexEntries();
  if (!entries) return null;
  const staged = new Map(entries.filter((e) => e.stage === 0 && /(?:^|\/)\.gitattributes$/.test(e.path)).map((e) => [e.path, e.sha]));
  const out: (Buffer | null | string)[] = await Promise.all(
    [...folders].map(async (dir) => {
      const path = dir ? `${dir}/.gitattributes` : '.gitattributes';
      const file = join(git.root, toUtf8(path));
      const st = await lstat(file).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? undefined : null));
      if (st === null || (st && !st.isFile())) return null;
      if (st) return readFile(file).catch(() => null);
      return staged.get(path) ?? Buffer.alloc(0);
    }),
  );
  const blobs = out.filter((x): x is string => typeof x === 'string');
  const read = await git.readObjects(blobs);
  const texts = out.map((x) => (typeof x === 'string' ? (read.get(x)?.type === 'blob' ? read.get(x)!.data : null) : x));
  return texts.every((t) => t !== null) ? (texts as Buffer[]) : null;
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
