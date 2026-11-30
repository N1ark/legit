// The index's entries, read from the file itself rather than by a `git ls-files` (a process, which on
// a machine busy with something else can take a second just to get the CPU): what `ls-files -s` and
// `ls-files -u` list. Only for an index git can be trusted to keep in that one file: a split index
// (most entries in another file) or a sparse one (folders standing for what they hold) is left to git.
//
// Git writes the index by renaming a new file over it, so a file read whole is one git wrote whole.

import { open } from 'node:fs/promises';

export interface IndexEntry {
  /** As `ls-files -s` prints it: `100644`, `160000`… */
  mode: string;
  sha: string;
  stage: number;
  /** A byte string. */
  path: string;
}

/** Git's offset varint (varint.c), as v4 indexes prefix their paths with. */
function varint(buf: Buffer, at: number): [number, number] {
  let c = buf[at++];
  let val = c & 127;
  while (c & 128) {
    val += 1;
    c = buf[at++];
    val = val * 128 + (c & 127);
  }
  return [val, at];
}

/** The entries of an index file's bytes, in its order (by path, then stage); null when it's one this can't read as git would. */
export function parseIndex(buf: Buffer, hashLen: number): IndexEntry[] | null {
  if (buf.length < 12 + hashLen || buf.toString('latin1', 0, 4) !== 'DIRC') return null;
  const version = buf.readUInt32BE(4);
  if (version < 2 || version > 4) return null;
  const count = buf.readUInt32BE(8);
  const end = buf.length - hashLen;
  const entries: IndexEntry[] = [];
  let at = 12;
  let prev = '';
  for (let k = 0; k < count; k++) {
    const start = at;
    if (at + 40 + hashLen + 2 > end) return null;
    const mode = buf.readUInt32BE(at + 24);
    const sha = buf.toString('hex', at + 40, at + 40 + hashLen);
    const flags = buf.readUInt16BE(at + 40 + hashLen);
    at += 40 + hashLen + 2;
    if (flags & 0x4000) {
      if (version < 3) return null;
      at += 2;
    }
    let path: string;
    if (version === 4) {
      const [strip, next] = varint(buf, at);
      const nul = buf.indexOf(0, next);
      if (nul < 0 || nul >= end || strip > prev.length) return null;
      path = prev.slice(0, prev.length - strip) + buf.toString('latin1', next, nul);
      at = nul + 1;
    } else {
      const nul = buf.indexOf(0, at);
      if (nul < 0 || nul >= end) return null;
      path = buf.toString('latin1', at, nul);
      // 1 to 8 NULs, so the entry's length is a multiple of 8.
      at = start + ((nul - start + 8) & ~7);
    }
    prev = path;
    // A folder standing for what it holds (a sparse index): only git knows what's in it.
    if ((mode & 0o170000) === 0o040000) return null;
    entries.push({ mode: mode.toString(8).padStart(6, '0'), sha, stage: (flags >> 12) & 3, path });
  }
  // Extensions: a split index's entries are mostly in another file; a sparse one's folders are entries.
  while (at + 8 <= end) {
    const sig = buf.toString('latin1', at, at + 4);
    if (sig === 'link' || sig === 'sdir') return null;
    at += 8 + buf.readUInt32BE(at + 4);
  }
  return entries;
}

/** `file`'s entries as `parseIndex` reads them, kept while its stat says it's the same file; null as there. */
export class IndexReader {
  private file: string;
  private hashLen: number;
  private known: { stamp: string; entries: IndexEntry[] | null } | null = null;

  constructor(file: string, hashLen: number) {
    this.file = file;
    this.hashLen = hashLen;
  }

  async entries(): Promise<IndexEntry[] | null> {
    let fd;
    try {
      fd = await open(this.file, 'r');
    } catch {
      return null;
    }
    try {
      // The open file is the one read, whatever replaces it meanwhile.
      const st = await fd.stat({ bigint: true });
      const stamp = `${st.ino} ${st.size} ${st.mtimeNs} ${st.ctimeNs}`;
      if (this.known?.stamp === stamp) return this.known.entries;
      const entries = parseIndex(await fd.readFile(), this.hashLen);
      this.known = { stamp, entries };
      return entries;
    } catch {
      return null;
    } finally {
      await fd.close();
    }
  }
}

/**
 * What `git [--literal-pathspecs] ls-files (-s|-u) -z [-- <paths>]` prints, from `entries`; null for
 * any other arguments (or pathspecs this doesn't match as git would: only plain paths, taken literally).
 */
export function lsFiles(args: string[], entries: IndexEntry[]): Buffer | null {
  let i = 0;
  let literal = false;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    if (args[i] === '--literal-pathspecs') literal = true;
    else if (args[i] !== '--no-optional-locks') return null;
  }
  if (args[i++] !== 'ls-files') return null;
  let z = false;
  let stage = false;
  let unmerged = false;
  for (; i < args.length && args[i] !== '--'; i++) {
    const a = args[i];
    if (a === '-z') z = true;
    else if (a === '-s' || a === '--stage') stage = true;
    else if (a === '-u' || a === '--unmerged') unmerged = true;
    else if (a !== '--full-name') return null;
  }
  if (!z || (!stage && !unmerged)) return null;
  // Arguments are UTF-8; paths in the index, byte strings.
  const specs = args.slice(i + 1).map((p) => Buffer.from(p, 'utf8').toString('latin1'));
  // Glob characters mean something without --literal-pathspecs; `.`, `..`, empty parts or a trailing slash, something else again.
  if (!specs.every((p) => (literal || !/[*?[\\:]/.test(p)) && p.split('/').every((part) => part && part !== '.' && part !== '..'))) return null;
  const matches = (path: string) => !specs.length || specs.some((p) => path === p || (path.startsWith(p) && path[p.length] === '/'));
  let out = '';
  for (const e of entries) {
    if ((unmerged && !e.stage) || !matches(e.path)) continue;
    out += `${e.mode} ${e.sha} ${e.stage}\t${e.path}\0`;
  }
  return Buffer.from(out, 'latin1');
}
