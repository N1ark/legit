// Commit diffs: parsing git's patch output, and rebuilding files from a subset of changed lines.

import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CONTEXT_LINES, expandable, moreAfter } from '../shared/context.ts';
import { comparePaths } from '../shared/paths.ts';
import type { CommitDiff, DiffLine, DiffSummary, FileDiff, FileLines, HunkData, Hunk } from '../shared/types.ts';
import { imageType } from '../shared/files.ts';
import { pairedRows } from '../shared/side-by-side.ts';
import { whitespacePairs } from '../shared/whitespace.ts';
import { type Git, GitError, MAX_RUNNING, toUtf8 } from './git.ts';

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const TEXT_MODES = new Set(['100644', '100755', '000000']);
/** A gitlink: a submodule's commit, not a file. */
export const GITLINK = '160000';

/** Options shared by every diff we parse: raw records + patch, no renames, no external tools. */
export const DIFF_ARGS = ['-r', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--full-index', '--patch-with-raw', `-U${CONTEXT_LINES}`];
/** The same, with renamed files found (as `git diff` does): commits, squashes and what's staged. */
export const RENAME_ARGS = DIFF_ARGS.map((a) => (a === '--no-renames' ? '-M' : a));

/** Diff of a commit against its first parent. All strings are byte strings. */
export async function commitDiff(git: Git, sha: string): Promise<CommitDiff> {
  const c = await git.commit(sha);
  return parseDiff((await diffTree(git, [c.parents[0] ?? git.emptyTree, sha])).toString('latin1'), sha);
}

/**
 * Past this many files, a diff's patches are made by several git processes at once, `PER_PROCESS` files
 * or more each (up to `MAX_RUNNING` of them): one makes them one file after another, which for a commit
 * changing thousands of files is seconds of git (rust's 2a66355, 16k files: 1.6s, against 0.3s so).
 * Below it, starting them takes about what they save.
 */
export const PARALLEL_FILES = 1000;
const PER_PROCESS = 100;
/** `git diff-pairs` (git 2.50) failed here once: diffs are made whole from then on. */
let noPairs = false;

/** A path git writes in a patch's header as it is (no quoting): printable ASCII, without `"` or `\`. */
const PLAIN = /^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/;

/**
 * `git <pre> diff-tree <args> <rest>`'s output (by default `args` is `RENAME_ARGS`, and `--patch-with-raw -z`
 * either way). Its raw records come first, all of them before any patch: when they're past `parallel`,
 * that git is stopped, and `git diff-pairs` makes the same records' patches (the same bytes) in a few
 * processes at once, each for a run of them. Files moved as they are (a folder moved, say) need no git:
 * their patch is the header alone, which git still reads both sides to write (seconds, for 27k files).
 * They're written here, as git does, and come first (records and patches both), the others in order.
 */
export async function diffTree(git: Git, rest: string[], args = RENAME_ARGS, pre: string[] = [], parallel = PARALLEL_FILES, per = PER_PROCESS): Promise<Buffer> {
  const stop = new AbortController();
  const raw = new RawRecords();
  const whole = await git.run([...pre, 'diff-tree', ...args, ...rest], {
    ...(noPairs ? {} : { onOut: (d: Buffer) => raw.end < 0 && raw.feed(d) && raw.starts.length >= parallel && stop.abort() }),
    signal: stop.signal,
  });
  if (!stop.signal.aborted) return whole.out;
  const { starts, end } = raw;
  const moved: Buffer[] = [];
  const headers: string[] = [];
  const others: Buffer[] = [];
  starts.forEach((at, k) => {
    const record = whole.out.subarray(at, starts[k + 1] ?? end);
    const [meta, from, to] = record.toString('latin1').split('\0');
    const [oldMode, newMode, oldSha, newSha, status] = meta.slice(1).split(' ');
    if (status === 'R100' && oldSha === newSha && oldMode === newMode && (oldMode === '100644' || oldMode === '100755') && PLAIN.test(from) && PLAIN.test(to)) {
      moved.push(record);
      headers.push(`diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`);
    } else others.push(record);
  });
  const n = Math.min(MAX_RUNNING, Math.ceil(others.length / per));
  const runs = Array.from({ length: n }, (_, k) => Buffer.concat(others.slice(Math.floor((k * others.length) / n), Math.floor(((k + 1) * others.length) / n))));
  const pairArgs = args.filter((a) => a !== '-r' && a !== '-M' && a !== '--no-renames' && a !== '--patch-with-raw');
  const patches = await Promise.all(runs.map((input) => git.run(['diff-pairs', ...pairArgs, '-p'], { input, allowFail: true })));
  if (patches.every((p) => p.code === 0)) {
    return Buffer.concat([...moved, ...others, Buffer.from([0]), Buffer.from(headers.join(''), 'latin1'), ...patches.map((p) => p.out)]);
  }
  noPairs = true;
  return (await git.run([...pre, 'diff-tree', ...args, ...rest])).out;
}

/** Finds where `--raw -z` output's records start, and where they end, as it comes. */
class RawRecords {
  /** Offset of each record's ":". */
  starts: number[] = [];
  /** Offset just past the last record, once it's known to be the last; -1 until then. */
  end = -1;
  private at = 0;
  /** NULs to the end of the current record (its metadata's, then its paths': 2 or 3), 0 between records. */
  private nuls = 0;
  /** Spaces seen in the current record's metadata: its status letter follows the fourth. */
  private spaces = 0;

  /** Take the next chunk; true once the end is known. */
  feed(d: Buffer): boolean {
    for (let k = 0; k < d.length; k++, this.at++) {
      const c = d[k];
      if (this.nuls === 0) {
        if (c !== 0x3a) {
          this.end = this.at;
          return true;
        }
        this.starts.push(this.at);
        this.nuls = 2;
        this.spaces = 0;
      } else if (c === 0) this.nuls--;
      else if (c === 0x20 && this.nuls === 2 && this.spaces < 5) this.spaces++;
      // A rename or copy names two paths.
      else if (this.spaces === 4 && this.nuls === 2 && (c === 0x52 || c === 0x43)) {
        this.nuls = 3;
        this.spaces = 5;
      } else if (this.spaces === 4) this.spaces = 5;
    }
    return false;
  }
}

/**
 * Parse `--patch-with-raw -z` output. Each file gets a token (hash of its raw record and
 * patch), so a later request can check that the file is still exactly what was shown.
 */
export function parseDiff(data: string, sha: string): CommitDiff {
  // Raw section: ":oldmode newmode oldsha newsha status\0path\0" records (a rename or copy has
  // the old path, then the new one), then "\0", then the patch.
  const files: FileDiff[] = [];
  let pos = 0;
  while (data[pos] === ':') {
    const metaEnd = data.indexOf('\0', pos);
    let pathEnd = data.indexOf('\0', metaEnd + 1);
    const [oldMode, newMode, oldSha, newSha, status] = data.slice(pos + 1, metaEnd).split(' ');
    let path = data.slice(metaEnd + 1, pathEnd);
    let oldPath: string | undefined;
    if (status[0] === 'R' || status[0] === 'C') {
      oldPath = path;
      const end = data.indexOf('\0', pathEnd + 1);
      path = data.slice(pathEnd + 1, end);
      pathEnd = end;
    }
    const f: FileDiff = {
      path,
      status: status[0] as FileDiff['status'],
      ...(oldPath === undefined ? {} : { oldPath }),
      oldMode, newMode, oldSha, newSha,
      binary: false, partial: false, hunks: [], added: 0, removed: 0,
    };
    if (oldMode === GITLINK || newMode === GITLINK) {
      f.submodule = {};
      if (oldMode === GITLINK && !absent(oldSha)) f.submodule.old = oldSha;
      if (newMode === GITLINK && !absent(newSha)) f.submodule.new = newSha;
    }
    files.push(f);
    pos = pathEnd + 1;
  }
  if (data[pos] === '\0') pos++;
  // Each patch starts a line with "diff --git ": chunk k is data[starts[k], starts[k + 1] - 1), read in
  // place (no copy of the patch, nor an array of its lines, which for a huge commit is most of the work).
  const starts = [pos];
  for (let k = data.indexOf('\ndiff --git ', pos); k >= 0; k = data.indexOf('\ndiff --git ', k + 1)) starts.push(k + 1);
  starts.push(data.length + 1);
  const chunks = starts.length - 1;

  // Patches come in the same order as the raw records; a type change produces two.
  let ci = 0;
  for (const f of files) {
    // A working-tree file listed (stat-dirty) but no different has a record and no patch.
    const at = starts[ci];
    const begins = (s: string) => ci < chunks && s.length < starts[ci + 1] - at && data.startsWith(s, at);
    const from = `a/${f.oldPath ?? f.path}`;
    // A quoted header (a path with a quote, backslash or control character, or not ASCII) is this file's only if it names it.
    const quoted = begins('diff --git "') ? unquote(data, at + 'diff --git '.length) : null;
    if (quoted !== from && !begins(`diff --git ${from} b/`)) {
      f.token = createHash('sha1').update(`${f.oldMode} ${f.newMode} ${f.oldSha} ${f.status}\0`).digest('hex');
      continue;
    }
    const upto = Math.min(ci + (f.status === 'T' ? 2 : 1), chunks);
    // Without the patch's final newline, so a file's token doesn't change with whether it comes last.
    const end = upto === chunks && data.endsWith('\n') ? data.length - 1 : starts[upto] - 1;
    f.token = createHash('sha1').update(`${f.oldMode} ${f.newMode} ${f.oldSha} ${f.status} ${f.oldPath ?? ''}\0`).update(data.slice(at, end), 'latin1').digest('hex');
    let idx = 0;
    for (; ci < upto; ci++) {
      const stop = starts[ci + 1] - 1;
      let hunk: Hunk | null = null;
      let o = 0;
      let n = 0;
      for (let p = starts[ci]; p < stop; ) {
        let e = data.indexOf('\n', p);
        if (e < 0 || e > stop) e = stop;
        const c = data[p];
        const m = c === '@' ? HUNK.exec(data.slice(p, e)) : null;
        if (m) {
          hunk = { header: m.input, oldStart: +m[1], oldCount: m[2] === undefined ? 1 : +m[2], newStart: +m[3], lines: [] };
          o = +m[1];
          n = +m[3];
          f.hunks.push(hunk);
        } else if (!hunk) {
          if (e - p >= 13 && data.startsWith('Binary files ', p)) f.binary = true;
        } else if (c === '\\') {
          const last = hunk.lines[hunk.lines.length - 1];
          if (last) last.eof = true;
        } else if (c === '+') {
          hunk.lines.push({ t: '+', s: data.slice(p + 1, e), i: idx++, n: n++ });
          f.added++;
        } else if (c === '-') {
          hunk.lines.push({ t: '-', s: data.slice(p + 1, e), i: idx++, o: o++ });
          f.removed++;
        } else if (c === ' ') {
          hunk.lines.push({ t: ' ', s: data.slice(p + 1, e), o: o++, n: n++ });
        }
        p = e + 1;
      }
    }
    f.partial = !f.binary && f.status !== 'T' && TEXT_MODES.has(f.oldMode) && TEXT_MODES.has(f.newMode);
  }
  return { sha, files: sortFiles(files) };
}

const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\' };

/** The C-quoted string (as git quotes paths) starting with the `"` at `at` of `data`, unquoted to a byte string; null if it isn't one. */
export function unquote(data: string, at: number): string | null {
  let out = '';
  for (let p = at + 1; p < data.length; p++) {
    const c = data[p];
    if (c === '"') return out;
    if (c === '\n') return null;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const e = data[++p];
    if (e >= '0' && e <= '3' && /^[0-7]{3}$/.test(data.slice(p, p + 3))) {
      out += String.fromCharCode(parseInt(data.slice(p, p + 3), 8));
      p += 2;
    } else if (e in ESCAPES) out += ESCAPES[e];
    else return null;
  }
  return null;
}

/** Files in the order the file tree lists them (folders first, as in Zed). */
export const sortFiles = (files: FileDiff[]) => files.sort((a, b) => comparePaths(a.path, b.path));

/** A file's rows and widths as `summarize` counts them, by its hunks (a snapshot shares an unchanged file's with the last one). */
const counted = new WeakMap<Hunk[], { rows: number; width: number; ws: number; paired: number; pairedWs: number }>();

function counts(hunks: Hunk[]) {
  let c = counted.get(hunks);
  if (c) return c;
  c = { rows: 0, width: 0, ws: 0, paired: 0, pairedWs: 0 };
  for (const h of hunks) {
    c.rows += h.lines.length + 1;
    let types = '';
    const text: string[] = [];
    for (const l of h.lines) {
      types += l.t;
      text.push(l.s);
      let w = l.s.length;
      for (let k = l.s.indexOf('\t'); k >= 0; k = l.s.indexOf('\t', k + 1)) w += 3;
      if (w > c.width) c.width = w;
    }
    const pairs = whitespacePairs(types, text, (k) => !!h.lines[k].eof);
    const paired = pairedRows(types, text);
    c.ws += pairs.size;
    c.paired += paired;
    c.pairedWs += pairs.size ? pairedRows(types, text, pairs) : paired;
  }
  counted.set(hunks, c);
  return c;
}

/**
 * Count `d`'s files' rows ahead of `summarize`, a few milliseconds at a time, so that the git processes
 * working out the rest of the summary meanwhile (which files are generated) aren't kept waiting for their
 * output to be read.
 */
export async function precount(d: CommitDiff): Promise<void> {
  let since = performance.now();
  for (const f of d.files) {
    counts(f.hunks);
    if (performance.now() - since < 8) continue;
    await new Promise(setImmediate);
    since = performance.now();
  }
}

/** File list with exact row counts and widths, but no content (utf8 for display). `syntax`: grammars by path. */
export function summarize(d: CommitDiff, generated: Set<string>, syntax = new Map<string, string>()): DiffSummary {
  return {
    sha: d.sha,
    files: d.files.map(({ hunks, ...f }) => {
      const { width, ws, paired, pairedWs, ...c } = counts(hunks);
      let rows = c.rows;
      if (hunks.length && expandable(f) && !f.submodule) {
        const last = hunks[hunks.length - 1].lines;
        if (moreAfter(last.map((l) => l.t).join(''), !!last[last.length - 1]?.eof)) rows++;
      }
      const { token: _, ...rest } = f;
      const grammar = syntax.get(f.path);
      return { ...rest, path: toUtf8(f.path), ...(f.oldPath === undefined ? {} : { oldPath: toUtf8(f.oldPath) }), rows, width, ws, paired, pairedWs, generated: generated.has(f.path), ...(grammar ? { syntax: grammar } : {}) };
    }),
  };
}

const absent = (sha: string) => !sha || /^0+$/.test(sha);
/** The file on disk, for a working-tree side (its byte-string path). */
const onDisk = (git: Git, path: string) => join(git.root, Buffer.from(path, 'latin1').toString('utf8'));

/** A file's bytes on one side of a diff: its blob, or the file on disk for working-tree changes; null where there's none. */
export async function fileBytes(git: Git, f: FileDiff, side: 'old' | 'new'): Promise<Buffer | null> {
  if (side === 'old' ? f.status === 'A' || absent(f.oldSha) : f.status === 'D') return null;
  // A submodule's side is a commit of another repository, not a file.
  if ((side === 'old' ? f.oldMode : f.newMode) === GITLINK || f.submodule?.nested) return null;
  const sha = side === 'old' ? f.oldSha : f.newSha;
  if (absent(sha)) return readFile(onDisk(git, f.path)).catch(() => null);
  return (await git.readObjects([sha])).get(sha)?.data ?? null;
}

/**
 * A working-tree file's size in bytes as it was listed (work.ts looks at each untracked file), so
 * `fileSizes` doesn't look again: 0.5s of lstat for 100k untracked files.
 */
export const sizeOnDisk = new WeakMap<FileDiff, number>();

/** Sizes in bytes of binary files and images, on each side that has one, by file index. */
export async function fileSizes(git: Git, d: CommitDiff): Promise<Map<number, { oldSize?: number; newSize?: number }>> {
  const out = new Map<number, { oldSize?: number; newSize?: number }>();
  const shas = new Set<string>();
  // A submodule has no size (a type change between it and a file has, on the file's side).
  const hasOld = (f: FileDiff) => f.status !== 'A' && f.oldMode !== GITLINK;
  const hasNew = (f: FileDiff) => f.status !== 'D' && f.newMode !== GITLINK && !f.submodule?.nested;
  const want = d.files.flatMap((f, k) => ((f.binary || imageType(f.path)) && (hasOld(f) || hasNew(f)) ? [k] : []));
  for (const k of want) {
    const f = d.files[k];
    if (hasOld(f) && !absent(f.oldSha)) shas.add(f.oldSha);
    if (hasNew(f) && !absent(f.newSha)) shas.add(f.newSha);
  }
  const sizes = new Map<string, number>();
  if (shas.size) {
    const { out: res } = await git.run(['cat-file', '--batch-check=%(objectname) %(objectsize)'], { input: [...shas].join('\n') + '\n' });
    for (const l of res.toString('latin1').split('\n')) {
      const [sha, n] = l.split(' ');
      if (/^\d+$/.test(n ?? '')) sizes.set(sha, +n);
    }
  }
  await Promise.all(
    want.map(async (k) => {
      const f = d.files[k];
      const s: { oldSize?: number; newSize?: number } = {};
      if (hasOld(f) && !absent(f.oldSha)) s.oldSize = sizes.get(f.oldSha);
      if (hasNew(f)) {
        if (!absent(f.newSha)) s.newSize = sizes.get(f.newSha);
        else s.newSize = sizeOnDisk.get(f) ?? (await lstat(onDisk(git, f.path)).then((st) => st.size, () => undefined));
      }
      out.set(k, s);
    }),
  );
  return out;
}

/** A modified file's old version (utf8 for display), for the lines between its hunks. */
export async function oldLines(git: Git, f: FileDiff): Promise<FileLines> {
  const blob = expandable(f) && !f.submodule && !/^0+$/.test(f.oldSha) ? (await git.readObjects([f.oldSha])).get(f.oldSha) : undefined;
  if (blob?.type !== 'blob') throw new GitError("That file's other lines can't be shown.");
  const lines = blob.data.toString('utf8').split('\n');
  const noNewline = lines[lines.length - 1] !== '';
  if (!noNewline) lines.pop();
  return { lines, noNewline };
}

/** `toUtf8`, without its two copies for ASCII (most lines), which reads the same either way. */
const utf8 = (s: string) => (/^[\0-\x7f]*$/.test(s) ? s : toUtf8(s));

/** A file's hunks in compact form, utf8 for display. */
export function fileContent(f: FileDiff): HunkData[] {
  return f.hunks.map((h) => {
    let types = '';
    const text: string[] = [];
    const eof: number[] = [];
    h.lines.forEach((l, k) => {
      types += l.t;
      text.push(utf8(l.s));
      if (l.eof) eof.push(k);
    });
    return { header: utf8(h.header), oldStart: h.oldStart, newStart: h.newStart, types, text, eof };
  });
}

/**
 * Rebuild a file from its old content, applying only the changed lines for which
 * `apply(i)` is true: an applied '-' removes the line, an applied '+' inserts it.
 *
 * Within each run of changed lines, removed lines are paired with the added lines they were
 * edited into (by similarity), and a kept old line stays in its partner's place. So picking
 * just the new `"""doc"""` line out of `-return x` / `+"""doc"""` / `+return y` gives
 * `"""doc"""` then `return x`, not the other way round. Applying everything still gives the
 * new file, and applying nothing the old one.
 */
export function applyLines(old: string, hunks: Hunk[], apply: (i: number) => boolean): string {
  const oldLines = old.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const out: string[] = [];
  let cur = 0;
  const added = (l: DiffLine) => (l.eof ? l.s : l.s + '\n');
  for (const h of hunks) {
    const start = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
    while (cur < start) out.push(oldLines[cur++]);
    for (let k = 0; k < h.lines.length; ) {
      if (h.lines[k].t === ' ') {
        out.push(oldLines[cur++]);
        k++;
        continue;
      }
      // A run of changes: its removed lines (old order) and added lines (new order).
      const dels: { l: DiffLine; text: string }[] = [];
      const adds: DiffLine[] = [];
      for (; k < h.lines.length && h.lines[k].t !== ' '; k++) {
        const l = h.lines[k];
        if (l.t === '-') dels.push({ l, text: oldLines[cur++] });
        else adds.push(l);
      }
      for (const slot of alignRun(dels.map((d) => d.l.s), adds.map((a) => a.s))) {
        const d = slot.del === undefined ? undefined : dels[slot.del];
        const a = slot.add === undefined ? undefined : adds[slot.add];
        const keepOld = d && !apply(d.l.i!);
        const addNew = a && apply(a.i!);
        if (keepOld) out.push(d.text);
        if (addNew) out.push(added(a));
      }
    }
  }
  while (cur < oldLines.length) out.push(oldLines[cur++]);
  // A line that lost its "no newline at end of file" position gets its newline back.
  for (let k = 0; k < out.length - 1; k++) if (!out[k].endsWith('\n')) out[k] += '\n';
  return out.join('');
}

/** Bigram (Dice) similarity of two lines, ignoring surrounding whitespace, in [0, 1]. */
function similarity(a: string, b: string): number {
  a = a.trim();
  b = b.trim();
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  let common = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const n = grams.get(g) ?? 0;
    if (n > 0) {
      grams.set(g, n - 1);
      common++;
    }
  }
  return (2 * common) / (a.length - 1 + b.length - 1);
}

/** Similar enough to count as the same line, edited. */
const PAIR = 0.5;
/** Runs bigger than this (removed × added) aren't paired, to stay fast. */
const MAX_PAIRING = 40_000;

/**
 * Order a run of removed and added lines into slots: pairs (a removed line and the line it
 * became) in a monotonic best-similarity alignment, and unpaired lines around them. Removed
 * lines stay in old order and added lines in new order.
 */
export function alignRun(dels: string[], adds: string[]): { del?: number; add?: number }[] {
  const m = dels.length;
  const n = adds.length;
  const pairs: [number, number][] = [];
  if (m && n && m * n <= MAX_PAIRING) {
    // score[i][j]: best total similarity aligning dels[i..] with adds[j..].
    const score = Array.from({ length: m + 1 }, () => new Float64Array(n + 1));
    const sim = Array.from({ length: m }, (_, i) => Float64Array.from(adds, (a) => similarity(dels[i], a)));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        const pair = sim[i][j] >= PAIR ? sim[i][j] + score[i + 1][j + 1] : -1;
        score[i][j] = Math.max(pair, score[i + 1][j], score[i][j + 1]);
      }
    }
    for (let i = 0, j = 0; i < m && j < n; ) {
      if (sim[i][j] >= PAIR && score[i][j] === sim[i][j] + score[i + 1][j + 1]) pairs.push([i++, j++]);
      else if (score[i][j] === score[i + 1][j]) i++;
      else j++;
    }
  }
  const slots: { del?: number; add?: number }[] = [];
  let i = 0;
  let j = 0;
  for (const [pi, pj] of [...pairs, [m, n] as [number, number]]) {
    while (i < pi) slots.push({ del: i++ });
    while (j < pj) slots.push({ add: j++ });
    if (pi < m) slots.push({ del: i++, add: j++ });
  }
  return slots;
}
