// Low-level git access: process spawning, object reading, and direct loose-object writing.
//
// Strings holding git object content are "byte strings" (latin1-decoded) so they
// round-trip exactly; `toUtf8` / `fromUtf8` convert at the UI boundary.

import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { noteGit, notePart, subcommand } from './profile.ts';
import { type IndexEntry, IndexReader, lsFiles } from './indexfile.ts';
import { type Input, ReadCache, readInputs } from './readcache.ts';
import { type Entry as TreeEntry, mergeTrees } from './trees.ts';

export class GitError extends Error {
  /** Lets the UI offer a way out, e.g. 'not-integrated' for a force push it can retry. */
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

export const toUtf8 = (s: string) => Buffer.from(s, 'latin1').toString('utf8');
export const fromUtf8 = (s: string) => Buffer.from(s, 'utf8').toString('latin1');

export interface RunResult {
  code: number;
  out: Buffer;
  err: string;
}

export interface RunOpts {
  input?: string | Buffer;
  env?: Record<string, string>;
  /** Don't throw on a non-zero exit code. */
  allowFail?: boolean;
  /** Kill the process after this many ms (for network operations). */
  timeout?: number;
  /** Called with stderr as it arrives (for progress). */
  onErr?: (chunk: string) => void;
  /** Called with stdout as it arrives (it's in `out` all the same). */
  onOut?: (chunk: Buffer) => void;
  /** Aborting kills git (or keeps it from starting): it then resolves, with code -1 and what it wrote so far. */
  signal?: AbortSignal;
  /** Ask git itself, never an answer kept from before (see `Git.run`): reading back what was just written. */
  fresh?: boolean;
  /** For a read readcache.ts keeps: what its answer depends on, when that's less than its arguments say (see `Repo.refView`). */
  reads?: Input[];
  /** No hook can run (see `Git.hookless`): one that runs only hooks needn't go through the PATH's git. */
  hookless?: boolean;
}

/** A failed git's error, saying plainly when another git holds a lock, or the folder it ran in is gone. */
export function gitFailure(cwd: string, args: string[], err: string, code: number | string): GitError {
  if (!existsSync(cwd)) return new GitError(`${cwd} is gone: it was deleted or moved.`, 'repo-gone');
  const lock = /Unable to create '([^']+\.lock)': File exists/.exec(err)?.[1];
  if (lock) return new GitError(`Another git process is running in this repository (it holds ${lock}). Try again once it's done.`, 'locked');
  return new GitError(`git ${args[0]} failed: ${err.trim() || `exit ${code}`}`);
}

/**
 * Subcommands that may run the user's hooks (reference-transaction and post-index-change included) or reach the
 * network: always the `git` a terminal would run.
 */
const VIA_PATH = new Set([
  'add', 'am', 'apply', 'branch', 'checkout', 'checkout-index', 'cherry-pick', 'clone', 'commit', 'fetch', 'gc', 'hook',
  'ls-remote', 'maintenance', 'merge', 'mv', 'notes', 'pack-refs', 'pull', 'push', 'read-tree', 'rebase', 'remote', 'replace',
  'reset', 'restore', 'revert', 'rm', 'stash', 'submodule', 'switch', 'symbolic-ref', 'tag', 'update-index', 'update-ref',
  'worktree',
]);

/**
 * Of `VIA_PATH`, those that only start a hook (no network, editor or signing): run directly in a repository
 * that has none (see `Git.hookless`), as the stub's environment then reaches nothing (and the stub's own start,
 * on a busy machine, takes as long as the git's).
 */
const HOOKS_ONLY = new Set(['add', 'checkout-index', 'mv', 'read-tree', 'reset', 'restore', 'rm', 'symbolic-ref', 'update-index', 'update-ref']);

/**
 * The git run for everything else. On macOS the `git` on the PATH is often /usr/bin/git, a stub that asks
 * xcrun where the developer tools are on every run (8 ms a process, more than most reads take), so the git
 * it finds is run directly. The stub also gives git's environment compiler settings (SDKROOT, CPATH…),
 * which only what a hook runs could notice: hence `VIA_PATH`.
 */
let direct = 'git';
let locating = false;

function gitFor(args: string[], hookless = false): string {
  if (!locating) {
    locating = true;
    locateGit();
  }
  const sub = subcommand(args);
  return direct === 'git' || (VIA_PATH.has(sub) && !(hookless && HOOKS_ONLY.has(sub))) ? 'git' : direct;
}

function locateGit() {
  if (process.platform !== 'darwin') return;
  const onPath = (process.env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((d) => join(d, 'git'))
    .find((f) => {
      try {
        accessSync(f, constants.X_OK);
        return statSync(f).isFile();
      } catch {
        return false;
      }
    });
  if (onPath !== '/usr/bin/git') return;
  execFile(onPath, ['--exec-path'], { timeout: 10_000 }, (e, out) => {
    try {
      if (e) return;
      const git = realpathSync(join(out.trim(), 'git'));
      accessSync(git, constants.X_OK);
      direct = git;
    } catch {
      // Not there: the stub it is.
    }
  });
}

/** `bin` isn't there anymore (the developer tools updated, say): back to the PATH's. */
function gitGone(bin: string, e: NodeJS.ErrnoException): boolean {
  if (bin === 'git' || e.code !== 'ENOENT' || direct !== bin || existsSync(bin)) return false;
  direct = 'git';
  locating = false;
  return true;
}

/** Git processes at once (one with a `timeout` aside: it may wait on the network or a hook); past it, they queue. */
export const MAX_RUNNING = Math.max(2, Math.min(8, availableParallelism()));
let running = 0;
const queued: (() => void)[] = [];

/**
 * Run git. A burst (diffs prefetched, a slow machine) takes turns, the newest first: it's what's
 * on screen, rather than waiting behind every request before it as dozens of processes share the CPU.
 */
export function run(cwd: string, args: string[], opts: RunOpts = {}): Promise<RunResult> {
  const asked = performance.now();
  let started = asked;
  const ran = opts.timeout
    ? spawnGit(cwd, args, opts)
    : new Promise<void>((go) => (running < MAX_RUNNING ? (running++, go()) : queued.push(go)))
        .then(() => {
          started = performance.now();
          return spawnGit(cwd, args, opts);
        })
        .finally(() => {
          const next = queued.pop();
          if (next) next();
          else running--;
        });
  return ran.finally(() => noteGit(args, started - asked, performance.now() - started));
}

function spawnGit(cwd: string, args: string[], opts: RunOpts): Promise<RunResult> {
  return new Promise((done, fail) => {
    const { signal } = opts;
    if (signal?.aborted) return done({ code: -1, out: Buffer.alloc(0), err: '' });
    // One that may time out gets a process group of its own, so its helpers (a remote helper, a hook), which
    // git leaves running when it's killed and which hold its output open, end with it.
    const group = !!opts.timeout && process.platform !== 'win32';
    const bin = gitFor(args, opts.hookless);
    const p = spawn(bin, args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env },
      detached: group,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on('data', (d: Buffer) => {
      out.push(d);
      opts.onOut?.(d);
    });
    p.stderr.on('data', (d: Buffer) => {
      err.push(d);
      opts.onErr?.(d.toString('utf8'));
    });
    p.stdin.on('error', () => {});
    const kill = () => {
      try {
        if (group && p.pid) return void process.kill(-p.pid, 'SIGTERM');
      } catch {
        // Already gone, or not a group: git alone.
      }
      p.kill('SIGTERM');
    };
    const timer = opts.timeout ? setTimeout(kill, opts.timeout) : undefined;
    signal?.addEventListener('abort', kill, { once: true });
    // Spawning in a folder that's gone fails as if git weren't installed.
    let failed = false;
    p.on('error', (e) => {
      failed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      if (gitGone(bin, e)) spawnGit(cwd, args, opts).then(done, fail);
      else fail(existsSync(cwd) ? e : gitFailure(cwd, args, '', 'ENOENT'));
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      if (failed) return;
      const res = { code: signal?.aborted ? -1 : (code ?? -1), out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8') };
      if (res.code !== 0 && !opts.allowFail && !signal?.aborted) {
        fail(gitFailure(cwd, args, res.err, res.code));
      } else done(res);
    });
    p.stdin.end(opts.input);
  });
}

export interface RawCommit {
  sha: string;
  tree: string;
  parents: string[];
  /** Raw ident line value: `Name <email> 1700000000 +0100`. */
  author: string;
  committer: string;
  /** Other headers (e.g. `encoding`), verbatim. Signatures are dropped. */
  extra: string[];
  message: string;
}

export interface Ident {
  name: string;
  email: string;
  time: number;
  tz: string;
}

export function parseIdent(raw: string): Ident {
  const m = /^(.*?) ?<([^>]*)> (\d+) ([+-]\d{4})$/.exec(raw);
  if (!m) return { name: raw, email: '', time: 0, tz: '+0000' };
  return { name: m[1], email: m[2], time: Number(m[3]), tz: m[4] };
}

export const formatIdent = (i: Ident) => `${i.name} <${i.email}> ${i.time} ${i.tz}`;

function parseCommit(sha: string, data: string): RawCommit {
  const split = data.indexOf('\n\n');
  const head = split < 0 ? data : data.slice(0, split);
  const message = split < 0 ? '' : data.slice(split + 2);
  const c: RawCommit = { sha, tree: '', parents: [], author: '', committer: '', extra: [], message };
  const headers: string[] = [];
  for (const line of head.split('\n')) {
    if (line.startsWith(' ') && headers.length) headers[headers.length - 1] += '\n' + line;
    else headers.push(line);
  }
  for (const h of headers) {
    const sp = h.indexOf(' ');
    const key = h.slice(0, sp);
    const val = h.slice(sp + 1);
    if (key === 'tree') c.tree = val;
    else if (key === 'parent') c.parents.push(val);
    else if (key === 'author') c.author = val;
    else if (key === 'committer') c.committer = val;
    else if (key !== 'gpgsig' && key !== 'gpgsig-sha256') c.extra.push(h);
  }
  return c;
}

function serializeCommit(c: Omit<RawCommit, 'sha'>): Buffer {
  let s = `tree ${c.tree}\n`;
  for (const p of c.parents) s += `parent ${p}\n`;
  s += `author ${c.author}\ncommitter ${c.committer}\n`;
  for (const h of c.extra) s += h + '\n';
  return Buffer.from(s + '\n' + c.message, 'latin1');
}

/** How often legit's copy of the index is brought up to date at most, while it's in use (see `Git.status`). */
const TEND_MS = 5000;
const statStamp = (st: { ino: number; size: number; mtimeMs: number; ctimeMs: number }) => `${st.ino} ${st.size} ${st.mtimeMs} ${st.ctimeMs}`;

/** Legit's copies of indexes, removed as it exits; those of a legit that couldn't (killed), by the next one. */
const privateIndexes = new Set<string>();
const PRIVATE_INDEX = /^legit-(\d+)-[0-9a-f]{12}\.index(?:\.new|\.lock)?$/;
function privateIndexFile(): string {
  if (!privateIndexes.size) {
    process.on('exit', () => {
      for (const f of privateIndexes) for (const g of [f, `${f}.new`, `${f}.lock`]) rmSync(g, { force: true });
    });
    void readdir(tmpdir()).then(
      (names) => {
        for (const name of names) {
          const pid = Number(PRIVATE_INDEX.exec(name)?.[1]);
          if (pid && pid !== process.pid && !alive(pid)) void rm(join(tmpdir(), name), { force: true }).catch(() => {});
        }
      },
      () => {},
    );
  }
  const file = join(tmpdir(), `legit-${process.pid}-${randomBytes(6).toString('hex')}.index`);
  privateIndexes.add(file);
  return file;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: someone else's.
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

type PackType = 'blob' | 'tree' | 'commit';
const PACK_TYPES: Record<PackType, number> = { commit: 1, tree: 2, blob: 3 };
/** Objects written together that go into a pack rather than a file each (see `packNext`). */
const PACK_MIN = 256;

const HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Commits not in memory `knownFirstParent` reads (one at a time) on its way to one whose list is known, at most. */
const MAX_READS = 8;
/** Parsed commits kept (a long history scrolled through would otherwise stay in memory); others are read again. */
const MAX_COMMITS = 10_000;
/** Refs kept in the common dir (shared by worktrees), which `readRef` reads from their files. */
const SHARED_REF = /^refs\/(?:heads|remotes|tags)\/|^refs\/stash$/;
/** A ref name `readRef` can look up as a file: one of those, and nothing git would read as more than a name. */
const fileRef = (ref: string) => SHARED_REF.test(ref) && fileName(ref);
/** A ref name git takes as it is, and finds as a file of that name. */
const fileName = (ref: string) => !/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\.lock$|\/$|\/\.|\/\//.test(ref);

/** How far one commit is from another (see `Git.apart`). */
export interface Apart {
  ahead: number;
  behind: number;
}

export class Git {
  readonly root: string;
  readonly gitDir: string;
  readonly commonDir: string;
  private objectsDir: string;
  private hashAlgo: string;
  readonly emptyTree: string;
  private commits = new Map<string, RawCommit>();
  private written = new Set<string>();
  /** Object writes under way, and ones that failed until a `flush()` says so. */
  private writing = new Set<Promise<void>>();
  /** Objects held for one pack at the next `flush()` (see `packNext`). */
  private packing: { sha: string; type: PackType; data: Buffer }[] | null = null;
  /** Refs live in a reftable rather than files: always ask git. */
  private reftable: boolean;
  private packed: { key: string; refs: Promise<Map<string, string>> } | null = null;
  private memos = new Map<string, Promise<unknown>>();
  private lists = new Map<string, Promise<unknown>>();
  private reader: ObjectReader;
  private reads: ReadCache;
  private index: IndexReader;

  private constructor(root: string, gitDir: string, commonDir: string, objectsDir: string, hashAlgo: string) {
    this.root = root;
    this.gitDir = gitDir;
    this.commonDir = commonDir;
    this.objectsDir = objectsDir;
    this.hashAlgo = hashAlgo;
    this.emptyTree =
      hashAlgo === 'sha256'
        ? '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321'
        : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
    this.reftable = existsSync(join(commonDir, 'reftable'));
    this.reader = new ObjectReader(root);
    this.reads = new ReadCache(root, gitDir, commonDir);
    this.index = new IndexReader(join(gitDir, 'index'), hashAlgo === 'sha256' ? 32 : 20);
  }

  static async open(path: string): Promise<Git> {
    const r = await run(path, [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
      '--git-path',
      'objects',
      '--show-object-format',
    ]).catch(() => {
      throw new GitError(`Not a git repository: ${resolve(path)}`);
    });
    const [root, gitDir, commonDir, objects, algo] = r.out.toString('utf8').trim().split('\n');
    return new Git(root, gitDir, commonDir, objects, algo);
  }

  /**
   * Run git in the repository. A read whose answer depends only on config, refs or the index's
   * entries (see readcache.ts) is answered as it last was when none of those changed since; the
   * index's entries themselves (`ls-files -s`, `-u`) are read from the index file (see indexfile.ts).
   */
  run(args: string[], opts: RunOpts = {}): Promise<RunResult> {
    // GIT_OPTIONAL_LOCKS changes nothing these reads say (none takes a lock).
    const plainEnv = !opts.env || Object.keys(opts.env).every((k) => k === 'GIT_OPTIONAL_LOCKS');
    const plain = opts.input === undefined && plainEnv && !opts.timeout && !opts.onErr && !opts.onOut && !opts.signal && !opts.fresh;
    const read = plain ? readInputs(args) : null;
    const inputs = read && (opts.reads ?? read);
    if (!inputs && HOOKS_ONLY.has(subcommand(args)) && opts.hookless === undefined) {
      return this.hookless().then((none) => run(this.root, args, { ...opts, hookless: none }));
    }
    if (!inputs) return run(this.root, args, opts);
    if (inputs[0] === 'index' && !process.env.GIT_INDEX_FILE) return this.indexRead(args, opts);
    return this.reads.read(args, inputs, () => run(this.root, args, { allowFail: true })).then((r) => {
      if (r.code !== 0 && !opts.allowFail) throw gitFailure(this.root, args, r.err, r.code);
      return r;
    });
  }

  /**
   * The repository has no hook git could run: none in its hooks folder (samples aside), and no `core.hooksPath`
   * or `hook.*` config pointing elsewhere. Asked of the config once while it's unchanged, of the folder each time.
   */
  async hookless(): Promise<boolean> {
    const [config, names] = await Promise.all([
      this.configRead(['config', '-z', '--get-regexp', '^(core\\.hookspath|hook\\..*)$']),
      readdir(join(this.commonDir, 'hooks')).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? [] : null)),
    ]);
    // 1: nothing set.
    return config.code === 1 && !!names && names.every((n) => n.endsWith('.sample'));
  }

  /** `ls-files` answered from the index file, when it can be (see `lsFiles`); else by git. */
  private async indexRead(args: string[], opts: RunOpts): Promise<RunResult> {
    const entries = await this.index.entries();
    const out = entries && lsFiles(args, entries);
    if (out) return { code: 0, out, err: '' };
    return this.reads.read(args, ['index'], () => run(this.root, args, { allowFail: true })).then((r) => {
      if (r.code !== 0 && !opts.allowFail) throw gitFailure(this.root, args, r.err, r.code);
      return r;
    });
  }

  /**
   * A copy of the index at `to`, for a git run on it (GIT_INDEX_FILE) to change in the repository's
   * stead; false when it isn't one that can be copied alone (a split index).
   */
  async copyIndex(to: string): Promise<boolean> {
    if (process.env.GIT_INDEX_FILE) return false;
    await copyFile(join(this.gitDir, 'index'), to);
    return !!(await new IndexReader(to, this.hashAlgo === 'sha256' ? 32 : 20).entries());
  }

  /** Run git and return trimmed utf8 stdout. */
  async text(args: string[], opts?: RunOpts): Promise<string> {
    return (await this.run(args, opts)).out.toString('utf8').trim();
  }

  private statusIndex: { file: string; stamp: string; copied: boolean; tended: number; tending: boolean } | null = null;
  private indexTurn: Promise<unknown> = Promise.resolve();

  /**
   * `git status <args>` (untracked files `normal` or `no`), which never writes the repository's index
   * (as with GIT_OPTIONAL_LOCKS=0), read from legit's own copy of it instead. The copy is taken
   * again whenever the index changes, and kept up to date now and then, writing only itself:
   * files' stat info refreshed and an untracked cache, which the index can't be given without
   * taking its lock (in the user's way). On a big tree that's several times faster.
   */
  async status(args: string[], opts: RunOpts = {}): Promise<RunResult> {
    const file = await this.privateIndex().catch(() => null);
    if (file) {
      const r = await this.run(['-c', 'core.untrackedCache=true', '-c', 'core.splitIndex=false', ...args], {
        ...opts,
        allowFail: true,
        env: { ...opts.env, GIT_INDEX_FILE: file, GIT_OPTIONAL_LOCKS: '0' },
      });
      if (r.code === 0) {
        this.tendIndex();
        return r;
      }
      // Whatever it was, the index itself says.
      this.statusIndex!.stamp = '';
    }
    return this.run(args, { ...opts, env: { ...opts.env, GIT_OPTIONAL_LOCKS: '0' } });
  }

  /** Turns at changing legit's copy of the index: copying it, tending it. */
  private indexChange<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.indexTurn.then(fn);
    this.indexTurn = p.catch(() => {});
    return p;
  }

  /** Legit's copy of the index as it is now; null where there's none to copy (or one couldn't be taken). */
  private async privateIndex(): Promise<string | null> {
    if (process.env.GIT_INDEX_FILE) return null;
    const real = join(this.gitDir, 'index');
    const s = (this.statusIndex ??= { file: privateIndexFile(), stamp: '', copied: false, tended: 0, tending: false });
    // Git reads a missing index as an empty one: the copy is checked to be there (the system clears old temp files).
    const there = () => stat(s.file).then(() => true, () => false);
    if (s.stamp && s.stamp === statStamp(await stat(real)) && (await there())) return s.file;
    return this.indexChange(async () => {
      const st = await stat(real);
      const stamp = statStamp(st);
      if (s.stamp === stamp && (await there())) return s.file;
      s.stamp = '';
      // A split index keeps most entries in another file, found next to it: a copy elsewhere would lose them.
      for (const dir of new Set([this.gitDir, this.commonDir])) {
        if ((await readdir(dir)).some((f) => f.startsWith('sharedindex.'))) return null;
      }
      const tmp = `${s.file}.new`;
      await copyFile(real, tmp);
      // Changed while copied: the next look copies it again.
      if (statStamp(await stat(real)) !== stamp) return null;
      // Git compares files by content rather than stat info when they changed as late as the index was written
      // (see "racy git"), going by the index file's time: dated a second earlier, the copy compares a few more.
      await utimes(tmp, st.atime, new Date(st.mtimeMs - 1000));
      await rename(tmp, s.file);
      s.stamp = stamp;
      s.copied = true;
      return s.file;
    });
  }

  /**
   * Bring legit's copy of the index up to date (once it's freshly copied, or every few seconds), in the
   * background: a status that may write it, leaving submodules out (whose own indexes it would write).
   */
  private tendIndex() {
    const s = this.statusIndex;
    if (!s || s.tending || (!s.copied && Date.now() - s.tended < TEND_MS)) return;
    s.tending = true;
    setTimeout(() => {
      void this.indexChange(async () => {
        // Gone, it would be written as an empty index: copied again instead.
        if (!s.stamp || !existsSync(s.file)) return void (s.stamp = '');
        s.copied = false;
        s.tended = Date.now();
        await this.run(
          ['-c', 'core.untrackedCache=true', '-c', 'core.splitIndex=false', 'status', '--porcelain=v2', '-z', '--untracked-files=normal', '--ignore-submodules=all'],
          { allowFail: true, env: { GIT_INDEX_FILE: s.file, GIT_OPTIONAL_LOCKS: '1' } },
        );
      })
        // The repository gone meanwhile, say: it is looked at again next time.
        .catch(() => {})
        .finally(() => (s.tending = false));
    }, 200).unref();
  }

  /** Read many objects at once (through one long-lived `cat-file --batch`). Missing objects are absent from the result. */
  readObjects(names: string[]): Promise<Map<string, { type: string; data: Buffer }>> {
    return this.reader.read(names.filter((n) => n && !n.includes('\n')));
  }

  /**
   * `fn()`'s result, kept under `key`, which must only name things that never change (object SHAs)
   * or stamps of what changes (see `reflogStamp`), so it can never go stale. A failure isn't kept. `list`: the result is a long list, of which fewer are kept.
   */
  async memo<T>(key: string, fn: () => Promise<T>, list = false): Promise<T> {
    const memos = list ? this.lists : this.memos;
    key += await this.historyStamp();
    let p = memos.get(key) as Promise<T> | undefined;
    if (p) memos.delete(key);
    else {
      p = fn();
      p.catch(() => memos.get(key) === p && memos.delete(key));
      if (memos.size >= (list ? 20 : 1000)) memos.delete(memos.keys().next().value!);
    }
    memos.set(key, p);
    return p;
  }

  /** Counts asked for by `apart` and not yet asked of git, by the commit they're counted against. */
  private apartWaiting = new Map<string, { ref: string; sha: string; done: (r: Promise<Apart>) => void }[]>();
  /** for-each-ref's ahead-behind isn't known to this git (before 2.41): each count is a rev-list of its own. */
  private noAheadBehind = false;

  /**
   * How far ref `ref`, at commit `sha`, is from commit `base`: `ahead`, the commits `sha` has that
   * `base` lacks, and `behind`, those `base` has that it lacks (`rev-list --left-right --count base...sha`).
   * Those asked about the same base together (the state asks how far the upstream, the default branch and
   * upstream's are from HEAD, at once) are counted by one git, for-each-ref's ahead-behind, a process instead of several.
   */
  async apart(ref: string, sha: string, base: string): Promise<Apart> {
    const stamp = await this.historyStamp();
    const key = (b: string) => `${sha} ${b}${stamp}`;
    let got = this.aparts.get(key(base));
    // HEAD rewritten by legit since it was counted against the old one: worked out from that (see `rewrote`).
    const r = this.rewrites.get(base);
    const old = r && !got && this.aparts.get(key(r.from));
    if (old) {
      // The replaced commits `sha` has: the oldest of them, those under the first `old.behind` of the old HEAD's.
      const had = Math.max(0, r.replaced - old.behind);
      got = { ahead: old.ahead + had, behind: old.behind - r.replaced + had + r.added.length };
    }
    got ??= await this.apartCounted(ref, sha, base);
    if (this.aparts.size >= 1000) this.aparts.delete(this.aparts.keys().next().value!);
    this.aparts.set(key(base), got);
    return got;
  }

  /** How far commits are from others (see `apart`), as counted or worked out, by `<sha> <base>` and the history stamp. */
  private aparts = new Map<string, Apart>();
  /**
   * HEADs legit made by rewriting the one before (see `rewrote`): the commit replaced, how many of its newest
   * first-parent commits were replaced, and the new commits that replaced them, newest first.
   */
  private rewrites = new Map<string, { from: string; replaced: number; added: string[] }>();

  /**
   * HEAD went from `from` to `to` by replacing `from`'s `replaced` newest first-parent commits (none a merge) by the
   * new commits `added` (newest first; none of them had existed), on the same parent. How far `to` is from any
   * commit then follows from how far `from` was, with no git asked: of the commits only `from` had, it has the
   * new ones instead; and the replaced ones a ref had (pushed ones, the upstream's) are now its alone.
   */
  rewrote(from: string, to: string, replaced: number, added: string[]) {
    if (this.rewrites.size >= 100) this.rewrites.delete(this.rewrites.keys().next().value!);
    this.rewrites.set(to, { from, replaced, added });
  }

  /** How far `sha` is from `base` (see `apart`), if that's known: never counts it. */
  async apartKnown(sha: string, base: string): Promise<Apart | undefined> {
    return this.aparts.get(`${sha} ${base}${await this.historyStamp()}`);
  }

  /** How `to` was made from the HEAD before it, if legit rewrote that (see `rewrote`). */
  rewriteOf(to: string): { from: string; replaced: number; added: string[] } | undefined {
    return this.rewrites.get(to);
  }

  /** The kept result of `memo(key, …)`, if there's one: never works it out. */
  async memoKept<T>(key: string, list = false): Promise<T | undefined> {
    return (list ? this.lists : this.memos).get(key + (await this.historyStamp())) as Promise<T> | undefined;
  }

  private apartCounted(ref: string, sha: string, base: string): Promise<Apart> {
    if (this.noAheadBehind || !ref.startsWith('refs/')) return this.apartAlone(sha, base);
    return new Promise((done) => {
      const waiting = this.apartWaiting.get(base);
      if (waiting) return void waiting.push({ ref, sha, done });
      this.apartWaiting.set(base, [{ ref, sha, done }]);
      // A moment for the others asked together to come (each a few file reads behind, at most).
      setTimeout(() => {
        const asked = this.apartWaiting.get(base)!;
        this.apartWaiting.delete(base);
        const counted = this.run(['for-each-ref', `--format=%(refname) %(objectname) %(ahead-behind:${base})`, ...new Set(asked.map((a) => a.ref))], {
          allowFail: true,
        }).then((r) => {
          if (r.code !== 0) {
            if (/ahead-behind/.test(r.err)) this.noAheadBehind = true;
            return null;
          }
          const out = new Map<string, Apart>();
          for (const l of r.out.toString('latin1').split('\n')) {
            const [name, at, ahead, behind] = l.split(' ');
            if (behind !== undefined) out.set(`${name} ${at}`, { ahead: Number(ahead), behind: Number(behind) });
          }
          return out;
        }, () => null);
        // A ref that moved since it was read (or wasn't there) is counted on its own, as it was read.
        for (const a of asked) a.done(counted.then((m) => m?.get(`${a.ref} ${a.sha}`) ?? this.apartAlone(a.sha, base)));
      }, 10);
    });
  }

  private async apartAlone(sha: string, base: string): Promise<Apart> {
    const [behind, ahead] = (await this.text(['rev-list', '--left-right', '--count', `${base}...${sha}`])).split(/\s+/).map(Number);
    return { ahead, behind };
  }

  private stamp: Promise<string> | null = null;

  /** Deepening a shallow clone (or grafts) changes what history a commit has. Shared by calls made together. */
  private historyStamp(): Promise<string> {
    return (this.stamp ??= Promise.all(
      ['shallow', 'info/grafts'].map((f) => stat(join(this.commonDir, f)).then((st) => ` ${st.size}:${st.mtimeMs}`, () => '')),
    )
      .then((s) => s.join(''))
      .finally(() => (this.stamp = null)));
  }

  /** First-parent lists given lately, by their first commit: `n` asked for (fewer means it reached the root), and the history stamp. */
  private lastLists = new Map<string, { list: string[]; n: number; stamp: string }>();

  /** `rev-list --first-parent --max-count=<n> <sha>`, newest first. */
  firstParent(sha: string, n: number): Promise<string[]> {
    const list = async () => {
      const known = await this.knownFirstParent(sha, n).catch(() => null);
      const out = known ?? (await this.text(['rev-list', '--first-parent', `--max-count=${n}`, sha])).split('\n').filter(Boolean);
      if (HEX.test(sha)) {
        this.lastLists.delete(sha);
        this.lastLists.set(sha, { list: out, n, stamp: await this.historyStamp() });
        if (this.lastLists.size > 20) this.lastLists.delete(this.lastLists.keys().next().value!);
      }
      return out;
    };
    return HEX.test(sha) ? this.memo(`first-parent ${sha} ${n}`, list, true) : list();
  }

  /**
   * The list from `sha`'s commits (read through `cat-file --batch`, no process: those written here, or by
   * a `git rebase --continue`) down to one whose list was given lately, without asking git: what a rewrite's
   * new tip needs. Null when that's not how it goes (none given lately is that near), or when git sees
   * parents otherwise than the commits say (replace refs, grafts, a shallow clone's edge).
   */
  private async knownFirstParent(sha: string, n: number): Promise<string[] | null> {
    if (!this.lastLists.size) return null;
    const stamp = await this.historyStamp();
    if (['info/grafts', 'shallow'].some((f) => existsSync(join(this.commonDir, f)))) return null;
    if (existsSync(join(this.commonDir, 'refs', 'replace')) || [...(await this.packedRefs()).keys()].some((r) => r.startsWith('refs/replace/'))) return null;
    const known = new Set<string>();
    for (const l of this.lastLists.values()) if (l.stamp === stamp) for (const c of l.list) known.add(c);
    const walk: string[] = [];
    let reads = 0;
    let at: string | undefined = sha;
    while (at && walk.length < n) {
      // A commit any list given lately has: the rest is that list's. Others are read (those not in memory, a few at most).
      const read: string | null = known.has(at) || (!this.commits.has(at) && reads++ >= MAX_READS) ? null : at;
      const c: RawCommit | undefined = read ? (await this.loadCommits([read]).catch(() => []))[0] : undefined;
      if (c) {
        walk.push(at);
        at = c.parents[0];
        continue;
      }
      // The rest of the list is that of a list given lately, from this commit on.
      for (const seen of [...this.lastLists.values()].reverse()) {
        const i = seen.stamp === stamp ? seen.list.indexOf(at) : -1;
        if (i < 0) continue;
        const rest = seen.list.slice(i);
        // Complete when that list reached the root, or goes on far enough.
        if (seen.list.length < seen.n || rest.length >= n - walk.length) return walk.concat(rest).slice(0, n);
      }
      return null;
    }
    return walk;
  }

  /** packed-refs (refname → SHA), read again only when the file changes. */
  private async packedRefs(): Promise<Map<string, string>> {
    const file = join(this.commonDir, 'packed-refs');
    const st = await stat(file).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (!st) return new Map();
    const key = `${st.ino} ${st.size} ${st.mtimeMs} ${st.ctimeMs}`;
    // Read once for the refs looked up meanwhile (thousands at once, listing branches), not once each.
    if (this.packed?.key !== key) {
      const refs = readFile(file, 'latin1').then((text) => {
        const refs = new Map<string, string>();
        for (const line of text.split('\n')) {
          if (!line || line[0] === '#' || line[0] === '^') continue;
          const sp = line.indexOf(' ');
          refs.set(line.slice(sp + 1).trimEnd(), line.slice(0, sp));
        }
        return refs;
      });
      const packed = (this.packed = { key, refs });
      refs.catch(() => this.packed === packed && (this.packed = null));
    }
    return this.packed.refs;
  }

  /**
   * A branch's, remote-tracking branch's, tag's or the stash's SHA, read from its file or
   * packed-refs as git does (no process); null when it doesn't exist, undefined when it can't be
   * read that way (another ref store, a symref out of these, an unexpected format).
   */
  async readRef(ref: string, depth = 0): Promise<string | null | undefined> {
    if (this.reftable || depth > 5 || !fileRef(ref)) return undefined;
    try {
      const text = (await readFile(join(this.commonDir, ref), 'latin1')).trim();
      if (HEX.test(text)) return text;
      if (text.startsWith('ref: ')) return this.readRef(text.slice(5), depth + 1);
      return undefined;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EISDIR') return undefined;
    }
    try {
      return (await this.packedRefs()).get(ref) ?? null;
    } catch {
      return undefined;
    }
  }

  /**
   * The refs under `prefix` (`refs/remotes/`, say) and their SHAs, in order, as `for-each-ref` lists
   * them: read from their files and packed-refs, no process. Undefined when only git can say (a
   * reftable, a file that isn't a SHA or a symref to one, a name git wouldn't take).
   */
  async refsUnder(prefix: string): Promise<Map<string, string> | undefined> {
    if (this.reftable || !/^refs\/(?:[^/]+\/)*$/.test(prefix)) return undefined;
    // A linked worktree's own refs (refs/bisect/…) are in its git dir, and the main one's aren't its.
    if (this.gitDir !== this.commonDir && /^refs\/(?:(?:worktree|bisect|rewritten)\/)?$/.test(prefix)) return undefined;
    const loose = new Map<string, string>();
    let odd = false;
    const walk = async (dir: string, ref: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') odd = true;
        return;
      }
      await Promise.all(
        entries.map(async (e) => {
          const name = ref + e.name;
          if (e.isDirectory()) return /[^\x21-\x7e]/.test(e.name) ? void (odd = true) : walk(join(dir, e.name), `${name}/`);
          // Git's own lock files, while it writes one.
          if (e.name.endsWith('.lock')) return;
          // Names read as UTF-8 here, and as bytes from packed-refs: only plain ones compare alike.
          if (!e.isFile() || !fileName(name) || /[^\x21-\x7e]/.test(name)) return void (odd = true);
          const text = (await readFile(join(dir, e.name), 'latin1').catch(() => '')).trim();
          if (HEX.test(text)) return void loose.set(name, text);
          // A symref (refs/remotes/origin/HEAD) lists as what it points at, unless that's gone (as git skips it).
          const to = text.startsWith('ref: ') ? await this.readRef(text.slice(5)) : undefined;
          if (to === undefined) odd = true;
          else if (to) loose.set(name, to);
        }),
      );
    };
    const [packed] = await Promise.all([this.packedRefs().catch(() => undefined), walk(join(this.commonDir, prefix), prefix)]);
    if (odd || !packed) return undefined;
    for (const [ref, sha] of packed) if (ref.startsWith(prefix) && !loose.has(ref)) loose.set(ref, sha);
    return new Map([...loose].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  /** Changes whenever `ref`'s reflog does (appending changes its size; rewriting, its inode); null when only git can say. */
  async reflogStamp(ref: string): Promise<string | null> {
    if (this.reftable || !fileRef(ref)) return null;
    try {
      const st = await stat(join(this.commonDir, 'logs', ref));
      return `${st.ino} ${st.size} ${st.mtimeMs} ${st.ctimeMs}`;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'none' : null;
    }
  }

  /** `ref`'s reflog file as it is ('' when there's none); null when only git can say. */
  async reflogText(ref: string): Promise<string | null> {
    if (this.reftable || !fileRef(ref)) return null;
    try {
      return await readFile(join(this.commonDir, 'logs', ref), 'latin1');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? '' : null;
    }
  }

  /** What `ref` pointed at, newest first, as `git reflog show --format=%H` lists it, read from its file; null when only git can say. */
  async reflogShas(ref: string, text?: string | null): Promise<string[] | null> {
    text ??= await this.reflogText(ref);
    if (text === null) return null;
    const shas: string[] = [];
    for (const line of text.split('\n')) {
      const sha = line.split(' ', 2)[1];
      if (sha && HEX.test(sha) && !/^0+$/.test(sha)) shas.push(sha);
    }
    return shas.reverse();
  }

  /** Where a symbolic ref such as `refs/remotes/origin/HEAD` points (null if it isn't one); undefined when only git can say. */
  async readSymref(ref: string): Promise<string | null | undefined> {
    if (this.reftable || !fileRef(ref)) return undefined;
    try {
      const text = (await readFile(join(this.commonDir, ref), 'latin1')).trim();
      return text.startsWith('ref: ') ? text.slice(5) : HEX.test(text) ? null : undefined;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' ? null : undefined;
    }
  }

  /** `git remote` (sorted, as it lists them) and each remote's URL, from one read of the config. */
  async remotes(): Promise<{ names: string[]; urls: Map<string, string> }> {
    const legacy = ['remotes', 'branches'].some((d) => {
      try {
        return readdirSync(join(this.commonDir, d)).length > 0;
      } catch {
        return false;
      }
    });
    const [config, listed] = await Promise.all([
      this.run(['config', '-z', '--get-regexp', '^remote\\.'], { allowFail: true }),
      // Remotes can also be files in the git dir, which only `git remote` knows how to read.
      legacy ? this.text(['remote'], { allowFail: true }) : null,
    ]);
    const names = new Set<string>();
    const urls = new Map<string, string>();
    for (const entry of config.out.toString('utf8').split('\0')) {
      const nl = entry.indexOf('\n');
      const key = nl < 0 ? entry : entry.slice(0, nl);
      const dot = key.lastIndexOf('.');
      if (!key.startsWith('remote.') || dot <= 'remote.'.length) continue;
      const name = key.slice('remote.'.length, dot);
      names.add(name);
      if (key.slice(dot + 1) === 'url' && nl >= 0) urls.set(name, entry.slice(nl + 1));
    }
    for (const n of listed?.split('\n') ?? []) if (n) names.add(n);
    return { names: [...names].sort(), urls };
  }

  /** `rev-parse -q --verify <ref>`, read from the ref's file where that's safe. */
  async resolve(ref: string): Promise<string | null> {
    const known = await this.readRef(ref);
    if (known !== undefined) return known;
    return (await this.text(['rev-parse', '-q', '--verify', ref], { allowFail: true })) || null;
  }

  /**
   * The branch HEAD is on (null when detached) and its commit (null when it has none yet), as
   * `symbolic-ref --short HEAD` and `rev-parse HEAD^{commit}` say; read from files where that's safe.
   */
  async headState(): Promise<{ branch: string | null; head: string | null }> {
    const text = this.reftable ? '' : await readFile(join(this.gitDir, 'HEAD'), 'latin1').catch(() => '');
    const m = /^ref: (refs\/heads\/(.+))\n?$/.exec(text);
    if (m && !m[2].startsWith('.')) {
      const head = await this.readRef(m[1]);
      if (head !== undefined) return { branch: m[2], head };
    } else if (HEX.test(text.trim())) {
      return { branch: null, head: text.trim() };
    }
    const [head, branch] = await Promise.all([
      this.run(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { allowFail: true }),
      this.text(['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true }),
    ]);
    return { branch: branch || null, head: head.code === 0 ? head.out.toString('latin1').trim() : null };
  }

  /** Load commits (cached: commits are immutable; the least recently used go past `MAX_COMMITS`). */
  async loadCommits(shas: string[]): Promise<RawCommit[]> {
    const missing = shas.filter((s) => !this.commits.has(s));
    if (missing.length) {
      const objs = await this.readObjects(missing);
      for (const [sha, o] of objs) {
        if (o.type === 'commit') this.commits.set(sha, parseCommit(sha, o.data.toString('latin1')));
      }
    }
    const out = shas.map((s) => {
      const c = this.commits.get(s);
      if (!c) throw new GitError(`Unknown commit ${s}`);
      this.commits.delete(s);
      this.commits.set(s, c);
      return c;
    });
    // Commits written here stay: git may not have them yet, and they're few.
    for (const sha of this.commits.keys()) {
      if (this.commits.size <= MAX_COMMITS) break;
      if (!this.written.has(sha)) this.commits.delete(sha);
    }
    return out;
  }

  async commit(sha: string): Promise<RawCommit> {
    return (await this.loadCommits([sha]))[0];
  }

  async treeOf(sha: string | null): Promise<string> {
    return sha ? (await this.commit(sha)).tree : this.emptyTree;
  }

  /**
   * Write an object straight into the object store, skipping a git process.
   * The SHA is returned immediately; call `flush()` before git needs to see the object.
   */
  writeObject(type: PackType, data: Buffer): string {
    const sha = createHash(this.hashAlgo).update(`${type} ${data.length}\0`).update(data).digest('hex');
    if (!this.written.has(sha) && !existsSync(this.loosePath(sha))) {
      this.written.add(sha);
      if (this.packing) this.packing.push({ sha, type, data });
      else this.track(this.writeLoose(sha, type, data));
    }
    return sha;
  }

  private loosePath(sha: string) {
    return join(this.objectsDir, sha.slice(0, 2), sha.slice(2));
  }

  private async writeLoose(sha: string, type: PackType, data: Buffer) {
    const file = this.loosePath(sha);
    await mkdir(dirname(file), { recursive: true });
    const tmp = join(dirname(file), `tmp_obj_legit_${randomBytes(6).toString('hex')}`);
    await writeFile(tmp, deflateSync(Buffer.concat([Buffer.from(`${type} ${data.length}\0`), data]), { level: 1 }), { mode: 0o444 });
    await rename(tmp, file);
  }

  /**
   * The objects written until the next `flush()` go into one pack, through `git index-pack` (which
   * checks each), rather than a file each: for hundreds of them at once (a long history rewritten),
   * which then also read back faster. Fewer than PACK_MIN are written loose anyway.
   */
  packNext() {
    this.packing ??= [];
  }

  private async writePack(objects: { type: PackType; data: Buffer }[]) {
    const head = Buffer.alloc(12);
    head.write('PACK', 'latin1');
    head.writeUInt32BE(2, 4);
    head.writeUInt32BE(objects.length, 8);
    const parts = [head];
    for (const { type, data } of objects) {
      // Type and size: 4 bits of size in the first byte, then 7 per byte, each but the last with its top bit set.
      let size = data.length;
      const bytes = [(PACK_TYPES[type] << 4) | (size & 15)];
      for (size = Math.floor(size / 16); size; size = Math.floor(size / 128)) {
        bytes[bytes.length - 1] |= 0x80;
        bytes.push(size & 0x7f);
      }
      parts.push(Buffer.from(bytes), deflateSync(data, { level: 1 }));
    }
    const pack = Buffer.concat(parts);
    await this.run(['index-pack', '--stdin'], { input: Buffer.concat([pack, createHash(this.hashAlgo).update(pack).digest()]) });
  }

  private track(p: Promise<void>) {
    this.writing.add(p);
    p.then(() => this.writing.delete(p), () => {});
  }

  /**
   * Wait for object writes: every one asked for so far, including those another `flush()` (of a
   * request running meanwhile) started, so one held for a pack isn't taken to be written already.
   */
  async flush() {
    const packing = this.packing;
    this.packing = null;
    if (packing && packing.length >= PACK_MIN) this.track(this.writePack(packing));
    else for (const { sha, type, data } of packing ?? []) this.track(this.writeLoose(sha, type, data));
    const writing = [...this.writing];
    try {
      await Promise.all(writing);
    } catch (e) {
      for (const p of writing) this.writing.delete(p);
      this.written.clear();
      throw e;
    }
  }

  writeCommit(c: Omit<RawCommit, 'sha'>): string {
    const sha = this.writeObject('commit', serializeCommit(c));
    this.commits.set(sha, { ...c, sha });
    return sha;
  }

  /**
   * Committer ident for new commits, honouring git config and GIT_COMMITTER_* env. Who it is is kept
   * while the config doesn't change; when is now, as git would say (unless GIT_COMMITTER_DATE says).
   */
  async committerIdent(): Promise<string> {
    const args = ['var', 'GIT_COMMITTER_IDENT'];
    if (process.env.GIT_COMMITTER_DATE) return fromUtf8(await this.text(args));
    const r = await this.reads.read(args, ['config'], () => run(this.root, args));
    const who = fromUtf8(r.out.toString('utf8').trim()).replace(/ \d+ [+-]\d{4}$/, '');
    const offset = -new Date().getTimezoneOffset();
    const tz = `${offset < 0 ? '-' : '+'}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}${String(Math.abs(offset) % 60).padStart(2, '0')}`;
    return `${who} ${Math.floor(Date.now() / 1000)} ${tz}`;
  }

  /** `git <args>`, a read whose answer follows from the config (and the environment) alone, kept while the config is unchanged. */
  configRead(args: string[]): Promise<RunResult> {
    return this.reads.read(args, ['config'], () => run(this.root, args, { allowFail: true }));
  }

  /** The index's entries, read from its file; null when only git can read it (see indexfile.ts). */
  indexEntries(): Promise<IndexEntry[] | null> {
    return process.env.GIT_INDEX_FILE ? Promise.resolve(null) : this.index.entries();
  }

  /**
   * Start a tree merger; call `close()` when done. `inMemory`: merges with nothing changed on both sides
   * are done here, their trees written as objects are (see `writeObject`), so `flush()` before git reads them.
   */
  merger(inMemory = false): Merger {
    return new Merger(this.root, inMemory ? this : null);
  }
}

interface ObjectRequest {
  names: string[];
  next: number;
  res: Map<string, { type: string; data: Buffer }>;
  done: (r: Map<string, { type: string; data: Buffer }>) => void;
  fail: (e: Error) => void;
}

type Handle = { ref(): void; unref(): void };

/** Ends an idle `cat-file --batch` after this long. */
const READER_IDLE_MS = 30_000;

/**
 * One long-lived `git cat-file --batch` answering object reads in turn (a process per read
 * costs a few ms). It only reads objects by name, which never change, and git looks for new
 * packs and loose objects whenever one isn't found, so it never answers out of date.
 */
class ObjectReader {
  private cwd: string;
  private proc: ChildProcess | null = null;
  private chunks: Buffer[] = [];
  private length = 0;
  /** Bytes needed before the next response can be parsed. */
  private need = 1;
  private waiting: ObjectRequest[] = [];
  private idle: NodeJS.Timeout | undefined;
  private err = '';

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  read(names: string[]): Promise<Map<string, { type: string; data: Buffer }>> {
    const res = new Map<string, { type: string; data: Buffer }>();
    if (!names.length) return Promise.resolve(res);
    clearTimeout(this.idle);
    const p = this.proc ?? this.start();
    p.ref();
    (p.stdout as unknown as Handle).ref();
    const start = performance.now();
    return new Promise<Map<string, { type: string; data: Buffer }>>((done, fail) => {
      this.waiting.push({ names, next: 0, res, done, fail });
      p.stdin!.write(names.join('\n') + '\n');
    }).finally(() => notePart('git cat-file --batch', performance.now() - start, `git cat-file --batch (${names.length} object${names.length === 1 ? '' : 's'})`));
  }

  private start() {
    const args = ['cat-file', '--batch'];
    const bin = gitFor(args);
    const p = spawn(bin, args, { cwd: this.cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    this.proc = p;
    this.chunks = [];
    this.length = 0;
    this.need = 1;
    this.err = '';
    p.stdout!.on('data', (d: Buffer) => this.data(d));
    p.stderr!.on('data', (d: Buffer) => (this.err += d.toString('utf8')));
    p.stdin!.on('error', () => {});
    const die = (e?: Error) => {
      if (this.proc !== p) return;
      this.proc = null;
      clearTimeout(this.idle);
      // It never started, so nothing was read: ask again.
      if (e && gitGone(bin, e) && this.waiting.length) {
        const again = this.start();
        again.stdin!.write(this.waiting.map((w) => w.names.join('\n') + '\n').join(''));
        return;
      }
      const err = new GitError(`git cat-file failed: ${this.err.trim() || e?.message || 'it exited'}`);
      for (const w of this.waiting.splice(0)) w.fail(err);
    };
    p.on('error', die);
    p.on('close', () => die());
    return p;
  }

  private data(d: Buffer) {
    this.chunks.push(d);
    this.length += d.length;
    if (this.length < this.need) return;
    const buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.length);
    let pos = 0;
    this.need = 1;
    while (this.waiting.length) {
      const w = this.waiting[0];
      const eol = buf.indexOf(10, pos);
      if (eol < 0) {
        this.need = buf.length - pos + 1;
        break;
      }
      const header = buf.toString('latin1', pos, eol);
      if (header.endsWith(' missing') || header.endsWith(' ambiguous')) pos = eol + 1;
      else {
        const [, type, size] = header.split(' ');
        const end = eol + 1 + Number(size);
        if (buf.length < end + 1) {
          this.need = end + 1 - pos;
          break;
        }
        w.res.set(w.names[w.next], { type, data: buf.subarray(eol + 1, end) });
        pos = end + 1;
      }
      if (++w.next === w.names.length) {
        this.waiting.shift();
        w.done(w.res);
      }
    }
    const rest = buf.subarray(pos);
    this.chunks = rest.length ? [rest] : [];
    this.length = rest.length;
    if (!this.waiting.length && this.proc) this.rest(this.proc);
  }

  /** Let node exit while nothing is being read, and end the process after a while. */
  private rest(p: ChildProcess) {
    p.unref();
    for (const s of [p.stdin, p.stdout, p.stderr]) (s as unknown as Handle).unref();
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.proc === p && !this.waiting.length) {
        this.proc = null;
        p.stdin!.end();
      }
    }, READER_IDLE_MS);
    this.idle.unref();
  }
}

export type PickResult = { tree: string } | { conflicts: string[] };

/**
 * Three-way tree merges without touching the index or working tree, served by one
 * long-lived `git merge-tree --stdin` process (a process per merge costs ~15ms).
 */
export class Merger {
  private cwd: string;
  private git: Git | null;
  /** Trees merged here (see `mergeTrees`), by SHA, which git can't read until they're flushed. */
  private made = new Map<string, TreeEntry[]>();
  private proc: ReturnType<typeof spawn> | null = null;
  private buf = '';
  private waiting: { line: string; done: (r: PickResult) => void; fail: (e: Error) => void }[] = [];
  private err = '';

  constructor(cwd: string, git: Git | null = null) {
    this.cwd = cwd;
    this.git = git;
  }

  private start() {
    const args = ['merge-tree', '--write-tree', '--stdin', '--name-only', '--no-messages'];
    const bin = gitFor(args);
    const p = spawn(bin, args, { cwd: this.cwd });
    p.stdout!.setEncoding('latin1');
    p.stdout!.on('data', (d: string) => {
      this.buf += d;
      this.drain();
    });
    p.stderr!.on('data', (d: Buffer) => (this.err += d.toString('utf8')));
    p.stdin!.on('error', () => {});
    const die = (e?: Error) => {
      if (this.proc !== p) return;
      this.proc = null;
      // It never started, so nothing was merged: ask again.
      if (e && gitGone(bin, e) && this.waiting.length) {
        this.start();
        this.proc!.stdin!.write(this.waiting.map((w) => w.line).join(''));
        return;
      }
      for (const w of this.waiting.splice(0)) w.fail(new GitError(`git merge-tree failed: ${this.err.trim()}`));
    };
    p.on('error', die);
    p.on('close', () => die());
    this.proc = p;
  }

  /** Responses are `status\0tree\0(conflicted path\0)*\0`. */
  private drain() {
    for (;;) {
      const parts = this.buf.split('\0');
      // The last part is whatever follows the final NUL, so it isn't a complete token yet.
      const end = parts.indexOf('', 2);
      if (end < 0 || end >= parts.length - 1 || !this.waiting.length) return;
      const [status, tree, ...conflicts] = parts.slice(0, end);
      this.buf = parts.slice(end + 1).join('\0');
      this.waiting.shift()!.done(status === '1' ? { tree } : { conflicts });
    }
  }

  /**
   * Apply the change `base -> pick` on top of `onto`. When nothing is changed on both sides (a line edited
   * in one commit, those after it touching other files), it's done here, with no git to start (see `mergeTrees`).
   */
  async pick(base: string, onto: string, pick: string): Promise<PickResult> {
    if (base === onto || onto === pick) return { tree: pick };
    if (base === pick) return { tree: onto };
    if (this.git) {
      const tree = await mergeTrees(this.git, base, onto, pick, this.made);
      if (tree) return { tree };
      // git's merge reads what was merged here.
      if (this.made.size) await this.git.flush();
    }
    if (!this.proc) this.start();
    const start = performance.now();
    return new Promise<PickResult>((done, fail) => {
      const line = `${base} -- ${onto} ${pick}\n`;
      this.waiting.push({ line, done, fail });
      this.proc!.stdin!.write(line);
    }).finally(() => notePart('git merge-tree --stdin', performance.now() - start));
  }

  close() {
    this.proc?.stdin!.end();
  }
}
