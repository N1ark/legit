// A tree with some paths set or removed, made in memory: only the trees on the way to those paths
// are read and written again, where a throwaway index (`read-tree`, `update-index --index-info`,
// `write-tree`) reads the whole tree in and writes it out, which takes a while in a big repository.
// The result is the tree git would write from that index, byte for byte. Anything that could make
// git's differ (a path git refuses, a file replacing a folder, a tree it would rewrite in its own
// way) isn't done here: the caller then uses an index after all.

import { createHash } from 'node:crypto';
import type { Git } from './git.ts';

export interface Entry {
  mode: string;
  /** A byte string, as paths are. */
  name: string;
  sha: string;
}

const TREE = '40000';
/** The modes git writes; a tree with any other (written by something else) is left to git. */
const MODES = new Set(['100644', '100755', '120000', '160000', TREE]);

/** Tree order: names compared bytewise, a tree's as if it ended in `/`. */
const key = (e: Entry) => (e.mode === TREE ? e.name + '/' : e.name);
const byKey = (a: Entry, b: Entry) => {
  const x = key(a);
  const y = key(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

/** A tree object's entries, or null when it isn't as git writes one (modes, order, names). */
export function parseTree(data: Buffer, hashBytes: number): Entry[] | null {
  const out: Entry[] = [];
  let pos = 0;
  while (pos < data.length) {
    const sp = data.indexOf(32, pos);
    const nul = sp < 0 ? -1 : data.indexOf(0, sp + 1);
    if (nul < 0 || nul + 1 + hashBytes > data.length) return null;
    const e = { mode: data.toString('latin1', pos, sp), name: data.toString('latin1', sp + 1, nul), sha: data.toString('hex', nul + 1, nul + 1 + hashBytes) };
    if (!MODES.has(e.mode) || !e.name || e.name.includes('/')) return null;
    const last = out.at(-1);
    if (last && (byKey(last, e) >= 0 || last.name === e.name)) return null;
    out.push(e);
    pos = nul + 1 + hashBytes;
  }
  return out;
}

function serializeTree(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) parts.push(Buffer.from(`${e.mode} ${e.name}\0`, 'latin1'), Buffer.from(e.sha, 'hex'));
  return Buffer.concat(parts);
}

/** What changes under a folder: entries set (a mode and SHA) or removed (null), and folders below. */
interface Changes {
  set: Map<string, { mode: string; sha: string } | null>;
  below: Map<string, Changes>;
}

const changes = (): Changes => ({ set: new Map(), below: new Map() });

/**
 * A path component git surely accepts (`verify_path`): not empty, `.` or `..`, and nothing a
 * case-insensitive, HFS+ or NTFS file system could take for `.git` (or, for a symlink, `.gitmodules`).
 * Checked loosely, leaving more than that to git: characters HFS+ ignores are all past ASCII.
 */
function plainName(n: string, symlink: boolean): boolean {
  if (n === '' || n === '.' || n === '..' || /[\\:]/.test(n)) return false;
  const ascii = n.replace(/[^\x00-\x7f]/g, '').toLowerCase();
  if (/^\.git[ .]*$/.test(ascii) || /^git~\d/.test(ascii)) return false;
  return !symlink || !/^(\.git|gitmod)/.test(ascii);
}

/**
 * `base` with index records applied (`mode sha\tpath`, byte strings; mode 0 removes the path), as
 * `update-index --index-info` on an index read from `base`, then `write-tree`, would make it. New
 * trees are written with `git.writeObject` (call `flush()` before git reads them). Null when it's
 * left to git: see the top of this file.
 */
export async function treeWithRecords(git: Git, base: string, records: string[]): Promise<string | null> {
  const hexLen = git.emptyTree.length;
  const root = changes();
  const paths = new Set<string>();
  for (const r of records) {
    const sp = r.indexOf(' ');
    const tab = r.indexOf('\t', sp + 1);
    if (sp < 0 || tab < 0) return null;
    const mode = r.slice(0, sp);
    const sha = r.slice(sp + 1, tab);
    const path = r.slice(tab + 1);
    if (paths.has(path) || !/^[0-9a-f]+$/.test(sha) || sha.length !== hexLen) return null;
    if (mode !== '0' && (mode === TREE || !MODES.has(mode))) return null;
    const parts = path.split('/');
    if (!parts.every((p, i) => plainName(p, mode === '120000' && i === parts.length - 1))) return null;
    paths.add(path);
    let at = root;
    for (const p of parts.slice(0, -1)) {
      if (at.set.has(p)) return null;
      let next = at.below.get(p);
      if (!next) at.below.set(p, (next = changes()));
      at = next;
    }
    const name = parts.at(-1)!;
    // One record a folder of another's: which wins depends on their order. Left to git.
    if (at.below.has(name)) return null;
    at.set.set(name, mode === '0' ? null : { mode, sha });
  }

  const hashBytes = hexLen / 2;
  const read = async (sha: string): Promise<Entry[] | null> => {
    if (sha === git.emptyTree) return [];
    const o = (await git.readObjects([sha])).get(sha);
    return o?.type === 'tree' ? parseTree(o.data, hashBytes) : null;
  };
  // The tree at a folder with its changes made: its SHA, '' when nothing's left in it, or null when it's left to git.
  const build = async (sha: string | null, c: Changes): Promise<string | null> => {
    const entries = sha === null ? [] : await read(sha);
    if (!entries) return null;
    const by = new Map(entries.map((e) => [e.name, e]));
    for (const [name, to] of c.set) {
      const had = by.get(name);
      // A folder removed or replaced by a file: git's index goes by the files in it. Left to git.
      if (had?.mode === TREE) return null;
      if (to) by.set(name, { mode: to.mode, sha: to.sha, name });
      else by.delete(name);
    }
    const subs = await Promise.all(
      [...c.below].map(async ([name, below]) => {
        const had = by.get(name);
        // A file (or submodule) replaced by a folder: left to git.
        if (had && had.mode !== TREE) return null;
        return { name, sha: await build(had?.sha ?? null, below) };
      }),
    );
    for (const s of subs) {
      if (!s || s.sha === null) return null;
      if (s.sha) by.set(s.name, { mode: TREE, sha: s.sha, name: s.name });
      else by.delete(s.name);
    }
    const out = [...by.values()];
    // git leaves out an empty folder of a tree it writes again: rare enough to leave to git.
    if (out.some((e) => e.mode === TREE && e.sha === git.emptyTree)) return null;
    if (!out.length) return '';
    out.sort(byKey);
    if (sha !== null && out.length === entries.length && out.every((e, i) => e === entries[i])) return sha;
    return git.writeObject('tree', serializeTree(out));
  };
  const tree = await build(base, root);
  return tree === null ? null : tree || git.emptyTree;
}

/**
 * The change `base -> pick` made on top of `onto`, all three trees, as `git merge-tree` would make it,
 * when nothing (no file, link or submodule) is changed on both sides: each entry is the one of the side
 * that changed it, folders changed on both sides merged the same way. Null when anything is changed on
 * both sides, a folder ends up empty, or a tree isn't as git writes one: git's merge then decides
 * (contents merged, renames followed, a file against a folder), as it would anyway. Trees written are
 * kept in `made` (by SHA) until git can read them (`flush()`).
 */
export async function mergeTrees(git: Git, base: string, onto: string, pick: string, made: Map<string, Entry[]>): Promise<string | null> {
  const hashBytes = git.emptyTree.length / 2;
  // Written only once the whole merge is done here: one left to git leaves nothing behind.
  const merged = new Map<string, Entry[]>();
  const read = async (sha: string): Promise<Entry[] | null> => {
    if (sha === git.emptyTree) return [];
    const kept = merged.get(sha) ?? made.get(sha);
    if (kept) return kept;
    const o = (await git.readObjects([sha])).get(sha);
    return o?.type === 'tree' ? parseTree(o.data, hashBytes) : null;
  };
  const same = (x: Entry | undefined, y: Entry | undefined) => (!x && !y) || (!!x && !!y && x.mode === y.mode && x.sha === y.sha);
  const merge = async (b: string, o: string, p: string): Promise<string | null> => {
    if (o === b || o === p) return p;
    if (p === b) return o;
    const [eb, eo, ep] = await Promise.all([read(b), read(o), read(p)]);
    if (!eb || !eo || !ep) return null;
    const [mb, mo, mp] = [eb, eo, ep].map((es) => new Map(es.map((e) => [e.name, e])));
    const out: Entry[] = [];
    for (const name of new Set([...mb.keys(), ...mo.keys(), ...mp.keys()])) {
      const [x, y, z] = [mb.get(name), mo.get(name), mp.get(name)];
      let e = same(y, x) ? z : same(z, x) || same(y, z) ? y : undefined;
      if (!e && !(same(y, x) || same(z, x) || same(y, z))) {
        // Changed on both sides: only folders (on both, and before if there was one) are merged here.
        if (y?.mode !== TREE || z?.mode !== TREE || (x && x.mode !== TREE)) return null;
        const sha = await merge(x?.sha ?? git.emptyTree, y.sha, z.sha);
        if (!sha || sha === git.emptyTree) return null;
        e = { mode: TREE, name, sha };
      }
      if (e) out.push(e);
    }
    out.sort(byKey);
    const data = serializeTree(out);
    const sha = createHash(hashBytes === 32 ? 'sha256' : 'sha1').update(`tree ${data.length}\0`).update(data).digest('hex');
    merged.set(sha, out);
    return sha;
  };
  const tree = await merge(base, onto, pick);
  if (!tree) return null;
  for (const [sha, entries] of merged) {
    git.writeObject('tree', serializeTree(entries));
    made.set(sha, entries);
  }
  return tree;
}
