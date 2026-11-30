// History rewriting. Every operation replays the affected tail of the first-parent
// chain in memory (commit objects are written directly, cherry-picks go through
// `git merge-tree`), then moves HEAD once. Nothing touches the working tree unless
// the final tree differs from the old one.

import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type {
  Backup, BranchInfo, CommitDiff, CommitInfo, LocatedCommit, MergedCommits, OlderCommits, CommitRequest, DropRequest, EditLineRequest, FileDiff, PushInfo, StageRequest, EditRequest, OpResult, RemoveChangesRequest, RepoState, ReorderRequest, Selection, SplitRequest, SquashRequest,
} from '../shared/types.ts';
import { baseBranch, upstreamBase } from './base.ts';
import { localBranches, switchBranch } from './branches.ts';
import { GITLINK, RENAME_ARGS, applyLines, commitDiff, diffTree, parseDiff } from './diff.ts';
import { Git, GitError, type Merger, type RawCommit, formatIdent, fromUtf8, parseIdent, toUtf8 } from './git.ts';
import { pickGithubRepo } from './github.ts';
import { issueRepo } from './gh/context.ts';
import { knownPr } from './gh/pulls.ts';
import { BAD_IDENT, buildMessage, parseMessage } from './message.ts';
import { runWithProgress } from './progress.ts';
import { pruneRefs } from './retention.ts';
import { treeWithRecords } from './trees.ts';
import { STASH_NOTE, fetchFrom, networkEnv, syncState } from './sync.ts';
import { stashDiff, stashFor } from './stash.ts';
import { shownWork, stagingOf, workCounts, workDiff } from './work.ts';
import { emit, restage } from './staging.ts';
import { ASIDE, autostash, moveWork, restoreAutostash } from './carry.ts';
import { followSubmodules, submoduleSnapshot } from './follow.ts';

/** How many commits to show, and how many past the first merge (not editable). */
const LIMIT = 1000;
const PAST_MERGE = 20;
/** How many older commits each scroll loads (at most, when asked for more: going to one far down), and how many of a merge's commits are listed. */
const PAGE = 200;
const MAX_PAGE = 20_000;
const MERGED = 500;
const BACKUPS = 'refs/legit/backups';
/** Parsed diffs kept, and about how much memory they may take together. */
const MAX_DIFFS = 200;
const MAX_DIFF_BYTES = 128 * 1024 * 1024;
/** What `trim` leaves of them: about what coming back to the repository shows first. */
const IDLE_DIFFS = 20;
const IDLE_DIFF_BYTES = 16 * 1024 * 1024;
/** A file changed this recently (ms) may change again within its time's resolution (a second, on some file systems). */
const RACY = 2000;

/**
 * Working-tree snapshots kept, and about how much memory they may take (counting the files they share
 * for each), past the newest few, which a page may still be showing or staging from.
 */
const MAX_SNAPSHOTS = 20;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MIN_SNAPSHOTS = 4;
/** What `trim` leaves of them, past the newest. */
const IDLE_SNAPSHOT_BYTES = 16 * 1024 * 1024;

/** Roughly what a parsed diff takes in memory: its lines' text, and an object for each. */
const diffBytes = (d: CommitDiff) => {
  let n = 0;
  for (const f of d.files) for (const h of f.hunks) for (const l of h.lines) n += l.s.length + 64;
  return n;
};

/** A commit being replayed conflicts with what it's replayed onto, in `files` (UTF-8). */
export class ReplayConflict extends GitError {
  readonly files: string[];
  constructor(message: string, files: string[]) {
    super(message);
    this.files = files;
  }
}

interface Item {
  src: RawCommit;
  tree?: string;
  message?: string;
  author?: string;
  /** Commits whose changes get folded into this one, oldest first. */
  squash?: RawCommit[];
  /** The replayed commit is new (not a rewrite of `src`), e.g. the second half of a split. */
  fresh?: boolean;
}

interface Move {
  label: string;
  before: string;
  after: string;
  /** Only HEAD moves; the index and working tree are left as they are (commit, amend, uncommit). */
  soft?: boolean;
  /** Another branch moved (refs/heads/<name>), not HEAD: commits copied to it. */
  ref?: string;
}

/** What `state()` reads of the refs: the branch (its SHA and upstream) and every remote-tracking ref. */
interface RefView {
  sha: string | null;
  upstream: string;
  remote: string;
  remoteRef: string;
  /** refname → SHA. */
  remotes: Map<string, string>;
  /** Changes whenever a remote-tracking ref does. */
  fingerprint: string;
}

/** The remote a branch syncs with, as `remoteFor` (sync.ts) picks it. */
const remoteOf = (view: RefView, names: string[]) =>
  view.remote && names.includes(view.remote) ? view.remote : names.includes('origin') ? 'origin' : (names[0] ?? null);

/** For `exclusive`: the operation writes commits. */
const WRITES = { commits: true };
/**
 * And it only moves HEAD to a commit with the very same files (rewording, splitting: never handed
 * to git rebase), so the index, and the submodules it says, can't change.
 */
const KEEPS_FILES = { commits: true, follow: false };

/** What the commit list shows of a commit. `local`: SHAs not on any remote-tracking branch. */
export function info(c: RawCommit, local: Set<string>, editable: boolean): CommitInfo {
  let parsed = parsedCommits.get(c);
  if (!parsed) {
    const a = parseIdent(toUtf8(c.author));
    parsed = { ...parseMessage(toUtf8(c.message)), author: { name: a.name, email: a.email, time: a.time } };
    parsedCommits.set(c, parsed);
  }
  const { subject, body, coauthors, author } = parsed;
  return { sha: c.sha, subject, body, coauthors, author, pushed: !local.has(c.sha), editable, merge: c.parents.length > 1 };
}

/** Commits' messages and authors as `info` gives them, parsed once (commits never change). */
const parsedCommits = new WeakMap<RawCommit, Pick<CommitInfo, 'subject' | 'body' | 'coauthors' | 'author'>>();

export class Repo {
  readonly git: Git;
  /** Undo/redo history per branch (or detached HEAD). */
  history = new Map<string, { undo: Move[]; redo: Move[] }>();
  /** Parsed diffs by key (they never change), least recently used first; sizes as `diffBytes` guesses them. */
  private diffs = new Map<string, { diff: Promise<CommitDiff>; bytes: number }>();
  private diffsBytes = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private lastBackup = 0;
  notes: string[] = [];
  /** Working-tree diffs by snapshot key; a key is reused while its content is unchanged. */
  snapshots = new Map<string, CommitDiff>();
  snapshotIds = new Map<string, string>();
  private snapshotBytes = new Map<string, number>();
  private snapshotsBytes = 0;
  private nextSnapshot = 1;

  /** The worktree had a `.git` (a folder, or a file naming its git dir) when opened. */
  private dotGit: boolean;

  constructor(git: Git) {
    this.git = git;
    this.dotGit = existsSync(join(git.root, '.git'));
  }

  /**
   * The worktree is gone: its folder deleted or moved (`git worktree remove`, `rm -rf`), or its git
   * dir (a removed or pruned worktree's, or the whole repository's). Checked often, so only `stat`s.
   */
  gone(): boolean {
    const { root, gitDir, commonDir } = this.git;
    return !existsSync(root) || (this.dotGit && !existsSync(join(root, '.git'))) || !existsSync(join(gitDir, 'HEAD')) || !existsSync(commonDir);
  }

  static async open(path: string) {
    const git = await Git.open(path);
    // Whether hooks can run, asked once ahead of the first operation that needs to know (see `Git.hookless`).
    void git.hookless().catch(() => {});
    await pruneRefs(git);
    const repo = new Repo(git);
    // Changes put aside for an operation that was finished elsewhere (or before legit quit) come back.
    await restoreAutostash(repo).catch(() => null);
    return repo;
  }

  /** Resolves once no operation is running. */
  idle(): Promise<void> {
    return this.queue.then(() => {});
  }

  /**
   * Serialise mutating operations. Submodules then follow what the operation did to their commits
   * in the index (follow.ts); `follow: false` for those that only change the index on purpose (staging).
   */
  exclusive<T>(fn: () => Promise<T>, opts: { follow?: boolean; commits?: boolean } = {}): Promise<T> {
    const p = this.queue.then(async () => {
      // `commits`: it writes commits, whose committer is asked for now, alongside the look at submodules.
      if (opts.commits) {
        const ident = this.git.committerIdent();
        ident.catch(() => {});
        this.identAhead = ident;
      }
      try {
        return await this.following(fn, opts.follow !== false);
      } finally {
        this.identAhead = null;
      }
    });
    this.queue = p.catch(() => {});
    return p;
  }

  /** The committer of the commits the running operation writes, asked for as it started (see `exclusive`). */
  private identAhead: Promise<string> | null = null;

  committer(): Promise<string> {
    return this.identAhead ?? this.git.committerIdent();
  }

  /** `fn()`, then submodules follow what it did to their commits in the index (when `follow`). */
  private async following<T>(fn: () => Promise<T>, follow: boolean): Promise<T> {
    const before = !follow ? null : await submoduleSnapshot(this.git).catch(() => null);
    if (!before) return fn();
    let r: T;
    try {
      r = await fn();
    } catch (e) {
      const { notes } = await followSubmodules(before);
      this.notes.push(...notes);
      throw e;
    }
    const { notes, moved } = await followSubmodules(before);
    if (!notes.length && !moved) return r;
    // An operation's result says how things are, notes included: as they are now.
    if (r && typeof r === 'object' && 'state' in r) {
      const o = r as { state: unknown; note?: string };
      if (moved) o.state = await this.state().catch(() => o.state);
      if (notes.length) o.note = [o.note, ...notes].filter(Boolean).join(' ');
    } else this.notes.push(...notes);
    return r;
  }

  async head(): Promise<string | null> {
    return (await this.git.headState()).head;
  }

  blocked(): string | null {
    const d = this.git.gitDir;
    if (existsSync(join(d, 'rebase-merge')) || existsSync(join(d, 'rebase-apply'))) return 'A rebase is in progress.';
    if (existsSync(join(d, 'MERGE_HEAD'))) return 'A merge is in progress.';
    if (existsSync(join(d, 'CHERRY_PICK_HEAD'))) return 'A cherry-pick is in progress.';
    if (existsSync(join(d, 'REVERT_HEAD'))) return 'A revert is in progress.';
    if (existsSync(join(d, 'BISECT_LOG'))) return 'A bisect is in progress.';
    if (existsSync(join(d, STASH_NOTE))) return 'A stash is being restored, with conflicts.';
    return null;
  }

  async state(): Promise<RepoState> {
    const { branch, head } = await this.git.headState();
    const stacks = this.stacksFor(branch);
    // Status says whether any file is conflicted, so with nothing in progress, the conflict needn't be looked for again.
    const counting = workCounts(this.git);
    // Each part starts as soon as what it needs is in, not once everything before it is (a big tree's status, say).
    const refs = Promise.all([this.refView(branch), this.git.remotes()]);
    const pushing = head && branch ? refs.then(([view, remotes]) => this.pushInfo(branch, view, remotes.names)) : Promise.resolve(null);
    const basing = refs.then(([view, remotes]) => baseBranch(this.git, branch, head, { remote: remoteOf(view, remotes.names), refs: view.remotes }));
    const [[, remotes], { counts: work }, sync, stashed, push, canUndo, canRedo, base, upstreamMain, commits, github] = await Promise.all([
      refs,
      counting,
      syncState(this, counting),
      stashFor(this.git, branch),
      pushing,
      this.applies(stacks.undo.at(-1), 'after', head),
      this.applies(stacks.redo.at(-1), 'before', head),
      basing,
      branch ? refs.then(([view, remotes]) => upstreamBase(this.git, head, basing, remoteOf(view, remotes.names), view.remotes)) : null,
      head ? refs.then(([view]) => this.listing(head, view)) : [],
      Promise.all([refs, pushing]).then(([[, r], p]) => issueRepo(r.urls, p?.remote)),
    ]);
    const state: RepoState = {
      root: this.git.root,
      name: basename(this.git.root),
      branch,
      head,
      commits: [...commits],
      blocked: head ? this.blocked() : 'This branch has no commits yet.',
      canUndo,
      canRedo,
      push,
      github,
      githubPush: pickGithubRepo(remotes.urls, push?.remote),
      work,
      ...sync,
      stashed,
      base,
      upstreamBase: upstreamMain,
    };
    return state;
  }

  /**
   * HEAD's commits as the list shows them, ahead of the rest of the state, which waits for git status
   * (seconds, in a big tree): the page shows them as soon as they're in.
   */
  async commitList(): Promise<Pick<RepoState, 'head' | 'commits' | 'blocked'>> {
    const { head } = await this.git.headState();
    if (!head) return { head, commits: [], blocked: 'This branch has no commits yet.' };
    return { head, commits: [...(await this.listing(head, await this.remoteRefs()))], blocked: this.blocked() };
  }

  /**
   * The commits `state()` lists, newest first: the first-parent history down to a little past its first
   * merge. Kept while HEAD and the remotes don't move, so the state and `commitList` asked together share it.
   */
  private listing(head: string, view: Pick<RefView, 'remotes' | 'fingerprint'>): Promise<CommitInfo[]> {
    return this.git.memo(
      `listing ${head} ${view.fingerprint}`,
      async () => {
        const [unpushed, commits] = await Promise.all([this.unpushed(head, LIMIT, view), this.git.firstParent(head, LIMIT).then((list) => this.git.loadCommits(list))]);
        const local = new Set(unpushed);
        const out: CommitInfo[] = [];
        let editable = true;
        let past = 0;
        for (const c of commits) {
          if (c.parents.length > 1) editable = false;
          if (!editable && past++ > PAST_MERGE) break;
          out.push(info(c, local, editable));
        }
        return out;
      },
      true,
    );
  }

  /** The branch's upstream, and every remote-tracking ref (read again only once they may have changed: see `remotesStamp`). */
  private async refView(branch: string | null): Promise<RefView> {
    const [own, remotes] = await Promise.all([branch ? this.branchView(branch) : '', this.remoteRefs()]);
    const [sha, upstream = '', remote = '', remoteRef = ''] = own ? own.split('\0') : [];
    return { sha: sha || null, upstream, remote, remoteRef, ...remotes };
  }

  /**
   * `for-each-ref --format=%(objectname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)` of the
   * branch. Its commit read from its file where that's safe, and its upstream (which follows from the config alone)
   * kept while the config is unchanged: a commit or a rewrite, which moves the branch, needs no git for it.
   */
  private async branchView(branch: string): Promise<string> {
    const ref = `refs/heads/${branch}`;
    const sha = await this.git.readRef(ref);
    if (sha === undefined) return this.git.text(['for-each-ref', '--format=%(objectname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)', ref]);
    if (!sha) return '';
    const upstream = await this.git.text(['for-each-ref', '--format=%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)', ref], { reads: ['config'] });
    return `${sha}\0${upstream || '\0\0'}`;
  }

  private remotesSeen: { stamp: string; refs: Pick<RefView, 'remotes' | 'fingerprint'> } | null = null;

  /** Every remote-tracking ref (refname → SHA), and a fingerprint that changes whenever one does. */
  private async remoteRefs(): Promise<Pick<RefView, 'remotes' | 'fingerprint'>> {
    const stamp = await this.remotesStamp().catch(() => null);
    if (stamp && this.remotesSeen?.stamp === stamp) return this.remotesSeen.refs;
    // Read from their files where that's safe, else as git lists them.
    const remotes =
      (await this.git.refsUnder('refs/remotes/')) ??
      new Map(
        (await this.git.text(['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/remotes/']))
          .split('\n')
          .map((line) => line.split('\0') as [string, string])
          .filter(([, sha]) => sha),
      );
    const hash = createHash('sha1');
    for (const [ref, sha] of remotes) hash.update(`${ref} ${sha}\n`);
    const refs = { remotes, fingerprint: hash.digest('hex') };
    if (stamp) this.remotesSeen = { stamp, refs };
    return refs;
  }

  /** Directories under refs/remotes as last listed, by path: listed again only when one's changed. */
  private remoteDirs = new Map<string, { mtime: number; dirs: string[] }>();

  /**
   * Changes whenever a remote-tracking ref may have: git writes a ref by renaming a file into its
   * directory, so packed-refs and those directories' times say. Null when they can't (a reftable,
   * or something changed too recently for its time to be trusted).
   */
  private async remotesStamp(): Promise<string | null> {
    const common = this.git.commonDir;
    if (existsSync(join(common, 'reftable'))) return null;
    const now = Date.now();
    const parts: string[] = [];
    const time = async (path: string) => {
      const st = await stat(path).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
      if (st && now - st.mtimeMs < RACY) throw new Error('racy');
      parts.push(st ? `${path} ${st.ino} ${st.size} ${st.mtimeMs}` : `${path} none`);
      return st;
    };
    const walk = async (dir: string): Promise<void> => {
      const st = await time(dir);
      if (!st) return void this.remoteDirs.delete(dir);
      let seen = this.remoteDirs.get(dir);
      if (seen?.mtime !== st.mtimeMs) {
        const dirs = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
        this.remoteDirs.set(dir, (seen = { mtime: st.mtimeMs, dirs }));
      }
      await Promise.all(seen.dirs.map(walk));
    };
    try {
      await time(join(common, 'packed-refs'));
      await walk(join(common, 'refs', 'remotes'));
    } catch (e) {
      if ((e as Error).message === 'racy') return null;
      throw e;
    }
    return parts.sort().join('\n');
  }

  /**
   * Of the first `n` commits of `sha`'s first-parent history, those on no remote-tracking branch
   * (`rev-list --first-parent --max-count=<n> <sha> --not --remotes`), cached while the remotes don't move.
   */
  private unpushed(sha: string, n: number, view: Pick<RefView, 'remotes' | 'fingerprint'>): Promise<string[]> {
    if (!view.remotes.size) return this.git.firstParent(sha, n);
    const key = (s: string) => `unpushed ${s} ${n} ${view.fingerprint}`;
    return this.git.memo(
      key(sha),
      async () => {
        // HEAD rewritten by legit from one whose list is known, with the remotes where they were: its new commits
        // are on no remote, and under them it's the old list without the commits replaced (none, if one was pushed).
        const r = this.git.rewriteOf(sha);
        const old = r && (await this.git.memoKept<string[]>(key(r.from), true)?.catch(() => undefined));
        if (r && old) {
          const under = old.length >= r.replaced ? old.slice(r.replaced) : [];
          // A list cut at `n` may lack some of what's under, if fewer commits came than went.
          if (old.length < n || r.added.length >= r.replaced) return [...r.added, ...under].slice(0, n);
        }
        return (await this.git.text(['rev-list', '--first-parent', `--max-count=${n}`, sha, '--not', '--remotes'])).split('\n').filter(Boolean);
      },
      true,
    );
  }

  /**
   * First-parent history older than `sha` (the oldest commit shown so far), newest first.
   * It's never editable: it's past what `state()` lists. `pushed`: `sha` is on a remote, so all of it is.
   * `n` commits, a page by default.
   */
  async older(sha: string, pushed = false, n = PAGE): Promise<OlderCommits> {
    const page = Math.max(1, Math.min(MAX_PAGE, Math.floor(n) || PAGE));
    // Walked from `sha` itself, so a shallow clone's boundary ends the history instead of naming a parent it doesn't have.
    const [walk, unpushed] = await Promise.all([
      this.git.firstParent(sha, page + 2),
      pushed ? '' : this.git.text(['rev-list', '--first-parent', `--max-count=${page + 2}`, sha, '--not', '--remotes']),
    ]);
    const list = walk.slice(1);
    if (!list.length) return { commits: [], more: false };
    const local = new Set(unpushed.split('\n'));
    const commits = await this.git.loadCommits(list);
    return { commits: commits.slice(0, page).map((c) => info(c, local, false)), more: commits.length > page };
  }

  /** Commit `rev` (a SHA, a tag, `HEAD~3`…), and where it is in HEAD's first-parent history, if it's there. */
  async locate(rev: string): Promise<LocatedCommit> {
    const r = rev.startsWith('-') ? null : await this.git.run(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFail: true });
    if (r?.code !== 0) throw new GitError(`There's no commit ${rev}.`);
    const sha = r.out.toString('latin1').trim();
    const head = await this.head();
    if (!head || (await this.git.run(['merge-base', '--is-ancestor', sha, head], { allowFail: true })).code !== 0) {
      return { sha, index: null, merged: false };
    }
    const n = Number(await this.git.text(['rev-list', '--first-parent', '--count', `${sha}..${head}`]));
    const at = await this.git.text(['rev-list', '--first-parent', `--skip=${n}`, '--max-count=1', head]);
    return at === sha ? { sha, index: n, merged: false } : { sha, index: null, merged: true };
  }

  /** The commits a merge brought in: reachable from its other parents but not its first. Newest first. */
  async merged(sha: string): Promise<MergedCommits> {
    const [first, ...others] = (await this.git.commit(sha)).parents;
    if (!others.length) return { commits: [], total: 0 };
    const range = [...others, '--not', first];
    // Each walks all the merge brought in (thousands of commits, from a long-lived branch): kept, as only the remotes change them.
    const { fingerprint } = await this.remoteRefs();
    const [[list, total], unpushed] = await Promise.all([
      this.git.memo(
        `merged ${sha}`,
        () => Promise.all([this.git.text(['rev-list', '--topo-order', `--max-count=${MERGED}`, ...range]), this.git.text(['rev-list', '--count', ...range])]),
        true,
      ),
      this.git.memo(`merged-unpushed ${sha} ${fingerprint}`, () => this.git.text(['rev-list', '--topo-order', `--max-count=${MERGED}`, ...range, '--remotes']), true),
    ]);
    const local = new Set(unpushed.split('\n'));
    const commits = list ? await this.git.loadCommits(list.split('\n')) : [];
    return { commits: commits.map((c) => ({ ...info(c, local, false), side: sha })), total: Number(total) };
  }

  /** The editable part of the first-parent chain, newest first. */
  async chain(): Promise<RawCommit[]> {
    const why = this.blocked();
    if (why) throw new GitError(why);
    const head = await this.head();
    if (!head) throw new GitError('This branch has no commits yet.');
    const all = await this.git.loadCommits(await this.git.firstParent(head, LIMIT));
    const end = all.findIndex((c) => c.parents.length > 1);
    return end < 0 ? all : all.slice(0, end);
  }

  static indexOf(chain: RawCommit[], sha: string): number {
    const i = chain.findIndex((c) => c.sha === sha);
    if (i < 0) throw new GitError(`Commit ${sha.slice(0, 7)} is not editable (history may have changed; refresh).`);
    return i;
  }

  /**
   * A commit's diff, a stash's (`s<sha>`), a working-tree snapshot (`w<n>`, from `work()`), what
   * squashing some commits would make (`q…`, see `squashDiff`), or between two commits (`r…`, see `rangeDiff`).
   */
  async diff(sha: string): Promise<CommitDiff> {
    if (/^w\d+$/.test(sha)) {
      const snap = this.snapshots.get(sha);
      if (!snap) throw new GitError('Those changes are out of date; refresh.');
      return snap;
    }
    const cached = this.diffs.get(sha);
    if (cached) {
      // Used last, so the diff on screen outlives the ones prefetched around it.
      this.diffs.delete(sha);
      this.diffs.set(sha, cached);
      return cached.diff;
    }
    // `s<sha>`: a stash's changes, untracked files included. Cached while it's worked out, so it's worked out once.
    const diff =
      sha.startsWith('s') ? stashDiff(this.git, sha.slice(1), sha)
      : sha.startsWith('q') ? this.squashDiff(sha)
      : sha.startsWith('r') ? this.rangeDiff(sha)
      : commitDiff(this.git, sha);
    this.keepDiff(sha, diff);
    return diff;
  }

  private keepDiff(sha: string, diff: Promise<CommitDiff>) {
    const entry = { diff, bytes: 0 };
    this.diffs.set(sha, entry);
    diff.then(
      (d) => {
        if (this.diffs.get(sha) !== entry) return;
        entry.bytes = diffBytes(d);
        this.diffsBytes += entry.bytes;
        // A huge commit's parsed diff takes a few times its patch: keep this one, and as many others as fit.
        this.evictDiffs(MAX_DIFFS, MAX_DIFF_BYTES, entry);
      },
      () => this.diffs.get(sha) === entry && this.diffs.delete(sha),
    );
  }

  /**
   * A commit rewritten with its tree and its parent's kept (a new message, a commit below it
   * reworded) has the same diff: the one worked out for the old SHA is the new one's too, so the
   * view of it (opened at once after editing its message) needn't wait for git again.
   */
  private sameDiffs(pairs: [string, string][]) {
    for (const [from, to] of pairs) {
      const had = this.diffs.get(from);
      if (had && !this.diffs.has(to)) this.keepDiff(to, had.diff.then((d) => ({ ...d, sha: to })));
    }
  }

  /** Drop parsed diffs, least recently used first, down to `max` of them and about `budget` bytes, but never `keep`. */
  private evictDiffs(max: number, budget: number, keep: unknown) {
    for (const [k, e] of this.diffs) {
      if (this.diffs.size <= max && this.diffsBytes <= budget) break;
      if (e === keep) continue;
      this.diffs.delete(k);
      this.diffsBytes -= e.bytes;
    }
  }

  /**
   * Nothing has shown this repository for a while (the app's window went to another, and keeps this
   * server for coming back): keep only the diffs used last, the one that was on screen among them.
   */
  trim() {
    this.evictDiffs(IDLE_DIFFS, IDLE_DIFF_BYTES, [...this.diffs.values()].at(-1));
    // A page that comes back (or connects again) reads its changes again, getting the newest's key if they're the same.
    this.evictSnapshots(1, MIN_SNAPSHOTS, IDLE_SNAPSHOT_BYTES);
  }

  /**
   * The diff of the commit squashing would make, for key `q<run>.<run>…`: runs of consecutive commits
   * (`<newest>-<oldest>`, or one SHA), newest first. As in `squash`, the others' changes are picked onto
   * the oldest in order, and the result is diffed against its parent.
   */
  private async squashDiff(key: string): Promise<CommitDiff> {
    const list: RawCommit[] = [];
    const runs = key.slice(1).split('.').reverse();
    for (const run of runs) {
      const [newest, oldest = newest] = run.split('-');
      const after = newest === oldest ? [] : (await this.git.text(['rev-list', '--first-parent', '--reverse', newest, `^${oldest}`])).split('\n');
      const commits = await this.git.loadCommits([oldest, ...after]);
      if (commits.some((c, i) => i && c.parents[0] !== commits[i - 1].sha)) throw new GitError('History changed; refresh.');
      list.push(...commits);
    }
    // One run of consecutive commits squashes to its newest's tree, whatever merges it holds.
    if (runs.length === 1) {
      const from = (await this.mergedBaseSide(list)) ?? list[0].parents[0] ?? this.git.emptyTree;
      const out = await diffTree(this.git, [from, list.at(-1)!.sha]);
      return parseDiff(out.toString('latin1'), key);
    }
    let tree = list[0].tree;
    const merger = this.git.merger(true);
    try {
      for (const c of list.slice(1)) {
        const r = await merger.pick(await this.git.treeOf(c.parents[0] ?? null), tree, c.tree);
        if (!('tree' in r)) {
          const subject = parseMessage(toUtf8(c.message)).subject;
          throw new GitError(
            `These commits' changes conflict: ${c.sha.slice(0, 7)} "${subject}" with the ones before it, in ${r.conflicts.map(toUtf8).join(', ')}. Squashing stops there for you to resolve.`,
          );
        }
        tree = r.tree;
      }
    } finally {
      merger.close();
    }
    // git reads the trees merged here.
    await this.git.flush();
    const out = await diffTree(this.git, [list[0].parents[0] ?? this.git.emptyTree, tree]);
    return parseDiff(out.toString('latin1'), key);
  }

  /**
   * When `list` (consecutive commits, oldest first) merges its base in midway, what the diff of them
   * all starts from so that what those merges brought isn't shown as theirs: as on GitHub, from where
   * the branch last met its base. The base is the branch's pull request's (a stacked one's is the
   * branch below), as last looked up, else the default branch. Null when nothing was merged in so.
   */
  private async mergedBaseSide(list: RawCommit[]): Promise<string | null> {
    if (!list.some((c) => c.parents.length > 1)) return null;
    const { branch, head } = await this.git.headState();
    const sha = (name: string) => this.git.text(['rev-parse', '-q', '--verify', `${name}^{commit}`], { allowFail: true });
    const names: string[] = [];
    const pr = branch ? await knownPr(this, branch, true).catch(() => null) : null;
    if (pr?.base) {
      const { names: remotes } = await this.git.remotes();
      for (const r of ['upstream', 'origin', ...remotes]) if (remotes.includes(r)) names.push(`refs/remotes/${r}/${pr.base}`);
      names.push(`refs/heads/${pr.base}`);
    }
    const fallback = (await baseBranch(this.git, branch, head))?.name;
    if (fallback) names.push(fallback);
    for (const name of names) {
      const base = await sha(name);
      const from = base ? await this.metBase(list, base) : null;
      if (from) return from;
    }
    return null;
  }

  /** Where `list` last met `base`, when it merges `base` in midway (see `mergedBaseSide`); else null. */
  private async metBase(list: RawCommit[], base: string): Promise<string | null> {
    const on = (sha: string) => this.isAncestor(sha, base);
    let from = list[0].parents[0] ?? null;
    let merged = false;
    for (const c of list) {
      const [first, ...others] = c.parents;
      if (!others.length || (await on(c.sha)) || !(await Promise.all(others.map(on))).every(Boolean)) continue;
      merged = true;
      // Nothing of the branch's own came between: the merge is where it meets the base now.
      if (from === first) from = c.sha;
      else if (others.length === 1 && (!from || (await this.isAncestor(from, others[0])))) from = others[0];
      else return null;
    }
    return merged ? from : null;
  }

  private isAncestor(a: string, b: string): Promise<boolean> {
    return this.git.memo(`is-ancestor ${a} ${b}`, async () => (await this.git.run(['merge-base', '--is-ancestor', a, b], { allowFail: true })).code === 0);
  }

  /**
   * The diff between two commits, for key `r<to>-<from>`; with `-<toBase>-<fromBase>` after them,
   * only in the files either changes against its base (`from` was rebased into `to`: the files
   * only the base changed in between are left out).
   */
  private async rangeDiff(key: string): Promise<CommitDiff> {
    const [to, from, toBase, fromBase] = key.slice(1).split('-');
    let paths: string[] | null = null;
    if (toBase && fromBase) {
      const changed = async (a: string, b: string) =>
        (await this.git.run(['diff-tree', '-r', '-z', '--name-only', '--no-renames', a, b])).out.toString('latin1').split('\0').filter(Boolean);
      paths = [...new Set([...(await changed(fromBase, from)), ...(await changed(toBase, to))])];
      if (!paths.length) return parseDiff('', key);
    }
    // Many paths are filtered from the whole diff rather than passed to git, as are paths that aren't UTF-8 (arguments are).
    const few = paths && paths.length <= 1000 && paths.every((p) => fromUtf8(toUtf8(p)) === p) ? paths.map(toUtf8) : null;
    const out = await diffTree(this.git, [from, to, ...(few ? ['--', ...few] : [])], RENAME_ARGS, few ? ['--literal-pathspecs'] : []);
    const d = parseDiff(out.toString('latin1'), key);
    if (!paths || few) return d;
    const keep = new Set(paths);
    return { ...d, files: d.files.filter((f) => keep.has(f.path) || (f.oldPath !== undefined && keep.has(f.oldPath))) };
  }

  /**
   * Replace `chain[0..k]` with `items` (newest first) and move HEAD.
   * Returns the new SHA for each item, in the same order.
   *
   * `keepsTree`: the operation only restructures history, so the final snapshot must be
   * byte-identical to the current one; anything else aborts before HEAD moves.
   */
  private async rewrite(label: string, chain: RawCommit[], k: number, items: Item[], keepsTree: boolean): Promise<string[]> {
    const base = chain[k].parents[0] ?? null;
    const committer = await this.committer();
    let parent = base;
    let parentTree = await this.git.treeOf(base);
    const out: string[] = [];
    const same: [string, string][] = [];
    const merger = this.git.merger(true);
    // Many commits are written as one pack.
    this.git.packNext();
    try {
      for (const item of items.toReversed()) {
        const c = item.src;
        let tree = item.tree;
        if (!tree) {
          const origParentTree = await this.git.treeOf(c.parents[0] ?? null);
          tree = await this.pickOrThrow(merger, origParentTree, parentTree, c);
        }
        for (const s of item.squash ?? []) {
          tree = await this.pickOrThrow(merger, await this.git.treeOf(s.parents[0] ?? null), tree, s);
        }
        const unchanged =
          !item.fresh && !item.message && !item.author && !item.squash?.length &&
          tree === c.tree && (c.parents[0] ?? null) === parent;
        const sha = unchanged
          ? c.sha
          : this.git.writeCommit({
              tree,
              parents: parent ? [parent] : [],
              author: item.author ?? c.author,
              committer,
              // A new message is written as UTF-8, so a legacy encoding header would be wrong.
              extra: item.message ? c.extra.filter((h) => !h.startsWith('encoding ')) : c.extra,
              message: item.message ?? c.message,
            });
        if (sha !== c.sha && tree === c.tree && parentTree === (await this.git.treeOf(c.parents[0] ?? null))) same.push([c.sha, sha]);
        out.push(sha);
        parent = sha;
        parentTree = tree;
      }
      await this.git.flush();
    } finally {
      merger.close();
    }
    const tip = parent!;
    if (keepsTree && (await this.git.treeOf(tip)) !== chain[0].tree) {
      throw new GitError(`Safety check failed: ${label} would change the final content of your files. Nothing was changed.`);
    }
    await this.verify(base, tip, out);
    await this.moveHead(chain[0].sha, tip, label);
    // Of the commits replayed, the oldest may have come out the same (nothing under them changed): those weren't replaced.
    const oldest = items.toReversed();
    let kept = 0;
    while (kept < out.length && out[kept] === oldest[kept].src.sha) kept++;
    if (tip !== chain[0].sha) this.git.rewrote(chain[0].sha, tip, k + 1 - kept, out.slice(kept).reverse());
    await this.record({ label, before: chain[0].sha, after: tip });
    this.sameDiffs(same);
    return out.reverse();
  }

  /**
   * Have git itself re-read the new commits (through its cat-file, already running, not what legit keeps of
   * them) and check they are what we meant to write: each with its tree, on the one before (`base` the first),
   * `tip` the last.
   */
  async verify(base: string | null, tip: string, oldestFirst: string[]) {
    const [read, meant] = await Promise.all([this.git.readObjects(oldestFirst), this.git.loadCommits(oldestFirst)]);
    let parent = base;
    const ok =
      oldestFirst.length > 0 &&
      oldestFirst.at(-1) === tip &&
      meant.every((c, i) => {
        const o = read.get(oldestFirst[i]);
        if (o?.type !== 'commit' || c.sha !== oldestFirst[i]) return false;
        const text = o.data.toString('latin1');
        const header = text.slice(0, (text.indexOf('\n\n') + 1 || text.length + 1) - 1).split('\n');
        const trees = header.filter((l) => l.startsWith('tree ')).map((l) => l.slice(5));
        const parents = header.filter((l) => l.startsWith('parent ')).map((l) => l.slice(7));
        const good = trees.length === 1 && trees[0] === c.tree && parents.join(' ') === (parent ?? '');
        parent = c.sha;
        return good;
      });
    if (!ok) throw new GitError('Safety check failed: the rewritten commits did not read back correctly. Nothing was changed.');
  }

  async pickOrThrow(merger: Merger, base: string, onto: string, c: RawCommit): Promise<string> {
    const r = await merger.pick(base, onto, c.tree);
    if ('tree' in r) return r.tree;
    const subject = parseMessage(toUtf8(c.message)).subject;
    const files = r.conflicts.map(toUtf8);
    throw new ReplayConflict(`${c.sha.slice(0, 7)} "${subject}" conflicts in ${files.join(', ')}. Nothing was changed.`, files);
  }

  /**
   * Point HEAD at `to`. The old tip is first saved under refs/legit/backups. The index and working
   * tree follow when the snapshot changes, keeping uncommitted changes (see carry.ts).
   */
  private async moveHead(from: string, to: string, label: string) {
    if (from === to) return;
    const note = await moveWork(this, from, to, label, async () => {
      // The backup and the move in one transaction (one git): both happen, or neither.
      const backup = await this.backupRef(label);
      const r = await this.git.run(['update-ref', '-m', `legit: ${label}`, '--stdin'], {
        input: `create ${backup} ${from}\nupdate HEAD ${to} ${from}\n`,
        allowFail: true,
      });
      if (r.code !== 0) throw new GitError(`HEAD moved while rewriting; nothing was changed. ${r.err.trim()}`);
      this.pruneLater();
    });
    if (note) this.notes.push(note);
  }

  /** Notes for the user from the operation that just ran (uncommitted changes that came back with conflicts, say), once. */
  takeNote(): string | undefined {
    const note = this.notes.join(' ');
    this.notes = [];
    return note || undefined;
  }

  backupPrefix(branch: string | null) {
    return `${BACKUPS}/${branch ?? '_detached'}/`;
  }

  /**
   * Save `sha` under refs/legit/backups/<branch>/<time>-<label>, pruning old ones (see retention.ts).
   * `branch` defaults to the current one (e.g. a rebase in progress passes the branch being rebased).
   */
  async backup(sha: string, label: string, branch?: string | null) {
    await this.git.run(['update-ref', '-m', `legit: backup before ${label.replace(/[^\w]+/g, '-')}`, await this.backupRef(label, branch), sha, '']);
    this.pruneLater();
  }

  /** A new backup's ref: refs/legit/backups/<branch>/<time>-<label>. */
  private async backupRef(label: string, branch?: string | null) {
    if (branch === undefined) branch = await this.currentBranch();
    const time = Math.max(Date.now(), this.lastBackup + 1);
    this.lastBackup = time;
    return `${this.backupPrefix(branch)}${time}-${label.replace(/[^\w]+/g, '-')}`;
  }

  private pruning: NodeJS.Timeout | undefined;

  /** Prune old safety refs (see retention.ts) once things are quiet, rather than in the way of an operation. */
  pruneLater() {
    clearTimeout(this.pruning);
    this.pruning = setTimeout(() => this.pruneNow().catch(() => {}), 3000);
    this.pruning.unref();
  }

  /** Run the prune `pruneLater` is waiting to do, if any, now. */
  async pruneNow() {
    if (!this.pruning) return;
    clearTimeout(this.pruning);
    this.pruning = undefined;
    await this.exclusive(() => pruneRefs(this.git), { follow: false });
  }

  async backups(): Promise<Backup[]> {
    const branch = await this.currentBranch();
    const prefix = this.backupPrefix(branch);
    const out = await this.git.text([
      'for-each-ref', '--sort=-refname', '--format=%(refname)%00%(objectname)%00%(subject)', prefix,
    ]);
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [ref, sha, subject] = line.split('\0');
        const m = /^(\d+)-([\w-]+)$/.exec(ref.slice(prefix.length));
        return m && { ref, sha, subject, time: Number(m[1]), label: m[2] };
      })
      .filter((b): b is Backup => !!b);
  }

  restore(req: { ref: string }): Promise<OpResult> {
    return this.exclusive(async () => {
      const why = this.blocked();
      if (why) throw new GitError(why);
      if (!req.ref.startsWith(`${BACKUPS}/`)) throw new GitError('Not a legit backup.');
      const sha = await this.git.text(['rev-parse', '--verify', `${req.ref}^{commit}`]);
      const head = await this.head();
      if (!head) throw new GitError('This branch has no commits yet.');
      await this.moveHead(head, sha, 'restore');
      await this.record({ label: 'restore', before: head, after: sha });
      return { state: await this.state(), renamed: {}, focus: [], note: this.takeNote() };
    });
  }

  private result(state: RepoState, renamed: [RawCommit, string][], focus: string[]): OpResult {
    return {
      state,
      renamed: Object.fromEntries(renamed.filter(([c, s]) => c.sha !== s).map(([c, s]) => [c.sha, s])),
      focus,
      note: this.takeNote(),
    };
  }

  edit(req: EditRequest): Promise<OpResult> {
    return this.exclusive(async () => {
      if (!req.subject?.trim()) throw new GitError('A commit needs a title.');
      const chain = await this.chain();
      const k = Repo.indexOf(chain, req.sha);
      const name = String(req.author?.name ?? '').trim();
      const email = String(req.author?.email ?? '').trim();
      // Written into the commit's author line as they are: these would make it malformed (or another header).
      if (BAD_IDENT.test(name + email)) throw new GitError(`The author is "Name <email>": neither can have <, > or a line break. Nothing was changed.`);
      const orig = parseIdent(chain[k].author);
      const items: Item[] = chain.slice(0, k + 1).map((src) => ({ src }));
      items[k].message = fromUtf8(buildMessage(req.subject, req.body, req.coauthors));
      items[k].author = formatIdent({ ...orig, name: fromUtf8(name), email: fromUtf8(email) });
      const shas = await this.rewrite('edit', chain, k, items, true);
      return this.result(await this.state(), chain.slice(0, k + 1).map((c, i) => [c, shas[i]]), [shas[k]]);
    }, KEEPS_FILES);
  }

  split(req: SplitRequest): Promise<OpResult> {
    return this.exclusive(async () => {
      const chain = await this.chain();
      const k = Repo.indexOf(chain, req.sha);
      const c = chain[k];
      const diff = await this.diff(c.sha);
      const selected = Repo.picker(req.selection, 'split out', diff);

      // The first of the two commits applies the changes for which `first` is true.
      const first = req.before ? selected : (path: string, i: number) => !selected(path, i);
      const mid = await this.buildTree(c, diff, first);

      const splitMsg = fromUtf8(buildMessage(req.message, '', []));
      const orig: Item = { src: c, tree: req.before ? c.tree : mid };
      const fresh: Item = { src: c, tree: req.before ? mid : c.tree, message: splitMsg, fresh: true };
      // Force the original to be rewritten even if its tree happens to be unchanged.
      if (!req.before) orig.fresh = true;
      const items: Item[] = [
        ...chain.slice(0, k).map((src) => ({ src })),
        ...(req.before ? [orig, fresh] : [fresh, orig]),
      ];
      const shas = await this.rewrite('split', chain, k, items, true);
      const origSha = req.before ? shas[k] : shas[k + 1];
      const renamed: [RawCommit, string][] = chain.slice(0, k).map((x, i) => [x, shas[i]]);
      renamed.push([c, origSha]);
      return this.result(await this.state(), renamed, [origSha]);
    }, KEEPS_FILES);
  }

  /** A selection (paths in UTF-8) as a test of whether change `i` of `path` is picked; refuses an empty one. */
  private static picker(selection: Selection, what: string, diff?: CommitDiff): (path: string, i: number) => boolean {
    const sel = new Map(Object.entries(selection).map(([p, v]) => [fromUtf8(p), v]));
    // A submodule's change is picked whole, by any of its lines.
    for (const f of diff?.files ?? []) {
      const v = sel.get(f.path);
      if (f.submodule && v && v !== 'all' && v.length) sel.set(f.path, 'all');
    }
    if (![...sel.values()].some((v) => v === 'all' || v.length)) throw new GitError(`Select some changes to ${what} first.`);
    return (path, i) => {
      const v = sel.get(path);
      return v === 'all' || (v?.includes(i) ?? false);
    };
  }

  /**
   * Take changes out of a commit: picked added lines are no longer added, picked removed lines
   * are kept (a whole file goes back to how it was before the commit). The commits after it are
   * replayed on top, so the change is gone from them too, and from your files; a later commit
   * that conflicts with it refuses the whole operation.
   */
  removeChanges(req: RemoveChangesRequest): Promise<OpResult> {
    return this.exclusive(async () => {
      const chain = await this.chain();
      const k = Repo.indexOf(chain, req.sha);
      const c = chain[k];
      const diff = await this.diff(c.sha);
      const picked = Repo.picker(req.selection, 'remove', diff);
      const tree = await this.buildTree(c, diff, (path, i) => !picked(path, i));
      return this.retree('remove changes', chain, k, tree);
    }, WRITES);
  }

  /**
   * Replace lines of a commit's version of a file (added lines, or unchanged ones, which the commit
   * then changes): `count` of them from `line`, with new text, which may be more or fewer lines (or none: null). The
   * commits after it are replayed on top, as with `removeChanges`.
   */
  editLine(req: EditLineRequest): Promise<OpResult> {
    return this.exclusive(async () => {
      const chain = await this.chain();
      const k = Repo.indexOf(chain, req.sha);
      const c = chain[k];
      const path = fromUtf8(req.path);
      const f = (await this.diff(c.sha)).files.find((x) => x.path === path);
      if (!f) throw new GitError(`${req.path} isn't changed by this commit.`);
      if (!f.partial || f.status === 'D') throw new GitError(`${req.path} can't be edited line by line.`);
      const blob = (await this.git.readObjects([f.newSha])).get(f.newSha)!.data.toString('latin1');
      const lines = blob.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      const count = req.count ?? 1;
      if (!Number.isInteger(count) || count < 1) throw new GitError('Edit how many lines?');
      if (!Number.isInteger(req.line) || req.line < 1 || req.line + count - 1 > lines.length) {
        throw new GitError(`${req.path} has no line ${req.line + count - 1} in this commit; refresh.`);
      }
      const old = lines.slice(req.line - 1, req.line - 1 + count);
      // The text arrives as UTF-8: a line in another encoding would come back garbled.
      const bad = old.findIndex((l) => fromUtf8(toUtf8(l)) !== l);
      if (bad >= 0) throw new GitError(`Line ${req.line + bad} of ${req.path} isn't UTF-8 text, so it can't be edited here.`);
      if (req.text === null) {
        lines.splice(req.line - 1, count);
      } else {
        if (typeof req.text !== 'string') throw new GitError('Missing the new text.');
        // Keep the file's line endings: the last line's own, or (on a last line without one) the file's.
        const ending = /\r?\n$/.exec(old.at(-1)!)?.[0] ?? '';
        const eol = /\r?\n$/.exec(old[0])?.[0] || (lines.at(-2)?.endsWith('\r\n') ? '\r\n' : '\n');
        const text = fromUtf8(req.text).split('\n').map((l) => l.replace(/\r$/, '')).join(eol) + ending;
        if (text === old.join('')) throw new GitError(count > 1 ? 'Those lines are unchanged.' : 'That line is unchanged.');
        lines.splice(req.line - 1, count, text);
      }
      const sha = this.git.writeObject('blob', Buffer.from(lines.join(''), 'latin1'));
      await this.git.flush();
      const tree = await this.treeWith(c.tree, [`${f.newMode} ${sha}\t${f.path}`]);
      const what = req.text === null ? 'delete line' : 'edit line';
      return this.retree(count > 1 ? `${what}s` : what, chain, k, tree);
    }, WRITES);
  }

  /**
   * Give `chain[k]` a new tree and replay the commits after it on top. The final files change,
   * so this goes through the same checks as a drop (no uncommitted changes). The replay happens
   * in memory; if a later commit conflicts with the change, it's handed to `git rebase`, which
   * stops on the conflict for the conflict view to resolve (or abort, back to how it was).
   */
  private async retree(label: string, chain: RawCommit[], k: number, tree: string): Promise<OpResult> {
    const items: Item[] = chain.slice(0, k + 1).map((src) => ({ src }));
    items[k].tree = tree;
    try {
      const shas = await this.rewrite(label, chain, k, items, false);
      return this.result(await this.state(), chain.slice(0, k + 1).map((c, i) => [c, shas[i]]), [shas[k]]);
    } catch (e) {
      if (!(e instanceof ReplayConflict)) throw e;
      const c = chain[k];
      const base = c.parents[0] ?? null;
      const edited = this.git.writeCommit({
        tree,
        parents: base ? [base] : [],
        author: c.author,
        committer: await this.committer(),
        extra: c.extra,
        message: c.message,
      });
      await this.git.flush();
      await this.verify(base, edited, [edited]);
      const todo = [`pick ${edited}`, ...chain.slice(0, k).reverse().map((x) => `pick ${x.sha}`)];
      const finished = await this.rebaseTodo(label, chain, k, todo);
      return finished ? this.result(await this.state(), [[c, edited]], [edited]) : this.result(await this.state(), [], []);
    }
  }

  /**
   * `rewrite`; but if a commit conflicts, `todo()` (lines of a rebase todo, oldest first) is handed
   * to `git rebase -i` instead, which stops at the conflict for the conflict view (see `rebaseTodo`).
   * Null then: there are no new SHAs to tell yet.
   */
  private async rewriteOrStop(
    label: string, chain: RawCommit[], k: number, items: Item[], keepsTree: boolean, todo: () => Promise<string[]>,
  ): Promise<string[] | null> {
    try {
      return await this.rewrite(label, chain, k, items, keepsTree);
    } catch (e) {
      if (!(e instanceof ReplayConflict)) throw e;
      await this.rebaseTodo(label, chain, k, await todo());
      return null;
    }
  }

  /**
   * Replace `chain[0..k]` by a `git rebase -i` onto `chain[k]`'s parent doing `todo`: git replays
   * it and stops at each conflict like any rebase. Uncommitted changes are put aside first (see
   * carry.ts), so `git rebase --abort` gets back exactly, and come back once it's over. The tip is
   * backed up first. True if it finished without stopping.
   */
  private async rebaseTodo(label: string, chain: RawCommit[], k: number, todo: string[]): Promise<boolean> {
    const base = chain[k].parents[0] ?? null;
    const head = chain[0].sha;
    if ((await this.head()) !== head) throw new GitError('HEAD moved while rewriting; nothing was changed.');
    const aside = await autostash(this, label);
    await this.backup(head, label);
    const file = join(tmpdir(), `legit-todo-${randomBytes(6).toString('hex')}`);
    let r: Awaited<ReturnType<Git['run']>>;
    try {
      await writeFile(file, todo.map((l) => l + '\n').join(''));
      r = await this.git.run(
        [
          '-c', 'rebase.autoStash=false', '-c', 'rebase.updateRefs=false', '-c', 'rebase.missingCommitsCheck=ignore',
          // Keep every commit, as the in-memory replay would: none dropped as empty or as already applied.
          'rebase', '-i', '--no-autosquash', '--reapply-cherry-picks', '--empty=keep', ...(base ? [base] : ['--root']),
        ],
        {
          allowFail: true,
          timeout: 600_000,
          // The todo git writes is replaced by ours.
          env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: `cp '${file.replace(/'/g, "'\\''")}'` },
        },
      );
    } finally {
      await unlink(file).catch(() => {});
    }
    // Stopped on a conflict: the conflict view takes it from here.
    if (this.blocked()) {
      if (aside) this.notes.push(ASIDE);
      return false;
    }
    const back = await restoreAutostash(this);
    if (back) this.notes.push(back);
    const after = await this.head();
    if (r.code !== 0 || !after || after === head) {
      const output = (r.err + r.out.toString('utf8')).trim();
      throw new GitError(
        after === head ? `Replaying the commits failed; nothing was changed.\n${output}` : `Replaying the commits failed.\n${output}`,
      );
    }
    await this.record({ label, before: head, after });
    return true;
  }

  /** Tree of `c`'s parent plus the changed lines of `diff` for which `apply` is true. */
  private async buildTree(c: RawCommit, diff: CommitDiff, apply: (path: string, i: number) => boolean): Promise<string> {
    const zero = '0'.repeat(c.tree.length);
    const records: string[] = [];
    const partial: CommitDiff['files'] = [];
    for (const f of diff.files) {
      const n = f.added + f.removed;
      let count = 0;
      for (let i = 0; i < n; i++) if (apply(f.path, i)) count++;
      // Files without line changes (binary, mode-only) are all-or-nothing on index 0.
      const all = n === 0 ? apply(f.path, 0) : count === n;
      if (all) {
        records.push(f.status === 'D' ? `0 ${zero}\t${f.path}` : `${f.newMode} ${f.newSha}\t${f.path}`);
      } else if (count > 0) {
        if (!f.partial) throw new GitError(`${toUtf8(f.path)} can only be picked as a whole file.`);
        partial.push(f);
      }
      // A renamed file moves with any of its changes (alone, when it has none).
      if (f.status === 'R' && (all || count > 0)) records.push(`0 ${zero}\t${f.oldPath}`);
    }
    const oldBlobs = await this.git.readObjects(partial.filter((f) => f.status !== 'A').map((f) => f.oldSha));
    for (const f of partial) {
      const old = f.status === 'A' ? '' : oldBlobs.get(f.oldSha)!.data.toString('latin1');
      const content = applyLines(old, f.hunks, (i) => apply(f.path, i));
      const sha = this.git.writeObject('blob', Buffer.from(content, 'latin1'));
      records.push(`${f.status === 'D' ? f.oldMode : f.newMode} ${sha}\t${f.path}`);
    }
    await this.git.flush();
    return this.treeWith(await this.git.treeOf(c.parents[0] ?? null), records);
  }

  /**
   * `base` with index records ("mode sha\tpath"; mode 0 deletes) applied, as a throwaway index would
   * make it: in memory where that's sure to come out the same (see trees.ts), else through one.
   */
  private async treeWith(base: string, records: string[]): Promise<string> {
    const tree = await treeWithRecords(this.git, base, records);
    if (tree) {
      // Replayed through merge-tree next, which reads it.
      await this.git.flush();
      return tree;
    }
    const index = join(tmpdir(), `legit-index-${randomBytes(6).toString('hex')}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await this.git.run(['read-tree', base], { env });
      if (records.length) {
        await this.git.run(['update-index', '-z', '--index-info'], {
          env,
          input: Buffer.from(records.map((r) => r + '\0').join(''), 'latin1'),
        });
      }
      return (await this.git.text(['write-tree'], { env }));
    } finally {
      await unlink(index).catch(() => {});
    }
  }

  squash(req: SquashRequest): Promise<OpResult> {
    return this.exclusive(async () => {
      if (!req.subject?.trim()) throw new GitError('The squashed commit needs a title.');
      const chain = await this.chain();
      const idx = [...new Set(req.shas)].map((s) => Repo.indexOf(chain, s)).sort((a, b) => b - a);
      if (idx.length < 2) throw new GitError('Select at least two commits to squash.');
      const [k, ...rest] = idx;
      const target: Item = {
        src: chain[k],
        squash: rest.map((i) => chain[i]),
        message: fromUtf8(buildMessage(req.subject, req.body, req.coauthors)),
      };
      const kept = chain.slice(0, k).filter((_, i) => !rest.includes(i));
      // As a rebase: the others fixed up into the oldest, the last of them by a copy with the new message.
      const todo = async () => {
        const last = chain[rest.at(-1)!];
        const copy = this.git.writeCommit({
          tree: last.tree,
          parents: last.parents,
          author: chain[k].author,
          committer: await this.committer(),
          extra: chain[k].extra.filter((h) => !h.startsWith('encoding ')),
          message: target.message!,
        });
        await this.git.flush();
        return [
          `pick ${chain[k].sha}`,
          ...rest.slice(0, -1).map((i) => `fixup ${chain[i].sha}`),
          `fixup -C ${copy}`,
          ...kept.toReversed().map((c) => `pick ${c.sha}`),
        ];
      };
      const shas = await this.rewriteOrStop('squash', chain, k, [...kept.map((src) => ({ src })), target], true, todo);
      if (!shas) return this.result(await this.state(), [], []);
      // Commits next to each other squash to their newest's files on their oldest's parent: the diff the squash view showed (see `squashDiff`).
      const newest = chain[rest.at(-1)!];
      if (idx.every((i, j) => !j || i === idx[j - 1] - 1) && (await this.git.commit(shas.at(-1)!)).tree === newest.tree) {
        this.sameDiffs([[`q${newest.sha}-${chain[k].sha}`, shas.at(-1)!]]);
      }
      const renamed: [RawCommit, string][] = kept.map((c, i) => [c, shas[i]]);
      for (const i of idx) renamed.push([chain[i], shas.at(-1)!]);
      return this.result(await this.state(), renamed, [shas.at(-1)!]);
    }, WRITES);
  }

  reorder(req: ReorderRequest): Promise<OpResult> {
    return this.exclusive(async () => {
      const chain = await this.chain();
      const bySha = new Map(chain.map((c) => [c.sha, c]));
      if (req.order.length !== chain.length || new Set(req.order).size !== chain.length || !req.order.every((s) => bySha.has(s))) {
        throw new GitError('History changed since the list was loaded; refresh and try again.');
      }
      let k = chain.length - 1;
      while (k >= 0 && req.order[k] === chain[k].sha) k--;
      if (k < 0) return this.result(await this.state(), [], []);
      const moved = req.order.slice(0, k + 1).map((s) => bySha.get(s)!);
      const todo = async () => moved.toReversed().map((c) => `pick ${c.sha}`);
      const shas = await this.rewriteOrStop('reorder', chain, k, moved.map((src) => ({ src })), true, todo);
      if (!shas) return this.result(await this.state(), [], []);
      return this.result(await this.state(), moved.map((c, i) => [c, shas[i]]), []);
    }, WRITES);
  }

  drop(req: DropRequest): Promise<OpResult> {
    return this.exclusive(async () => {
      const chain = await this.chain();
      if (!Array.isArray(req.shas) || !req.shas.length) throw new GitError('Select the commits to drop first.');
      const idx = req.shas.map((s) => Repo.indexOf(chain, s));
      const k = Math.max(...idx);
      const kept = chain.slice(0, k + 1).filter((_, i) => !idx.includes(i));
      if (!kept.length) {
        if (!chain[k].parents[0]) throw new GitError("Can't drop every commit of the branch.");
        const base = chain[k].parents[0];
        await this.moveHead(chain[0].sha, base, 'drop');
        this.git.rewrote(chain[0].sha, base, k + 1, []);
        await this.record({ label: 'drop', before: chain[0].sha, after: base });
        return this.result(await this.state(), [], []);
      }
      const todo = async () => kept.toReversed().map((c) => `pick ${c.sha}`);
      const shas = await this.rewriteOrStop('drop', chain, k, kept.map((src) => ({ src })), false, todo);
      if (!shas) return this.result(await this.state(), [], []);
      return this.result(await this.state(), kept.map((c, i) => [c, shas[i]]), []);
    }, WRITES);
  }

  /** `m` can be undone (`side` 'after') or redone ('before'): what it moved is still where it left it. */
  private async applies(m: Move | undefined, side: 'before' | 'after', head: string | null): Promise<boolean> {
    if (!m) return false;
    if (!m.ref) return m[side] === head;
    return (await this.git.resolve(m.ref)) === m[side];
  }

  /** Move another branch from `from` to `to` (after a backup of `from`), with a compare-and-swap. */
  async moveRef(ref: string, from: string, to: string, label: string) {
    await this.backup(from, label, ref.replace(/^refs\/heads\//, ''));
    const r = await this.git.run(['update-ref', '-m', `legit: ${label}`, ref, to, from], { allowFail: true });
    if (r.code !== 0) throw new GitError(`${ref.replace(/^refs\/heads\//, '')} moved in the meantime; nothing was changed. ${r.err.trim()}`);
  }

  undo(): Promise<OpResult> {
    return this.exclusive(async () => {
      const h = await this.stacks();
      const m = h.undo.at(-1);
      const head = await this.head();
      if (!(await this.applies(m, 'after', head)) || !m) throw new GitError('Nothing to undo.');
      if (m.ref) await this.moveRef(m.ref, m.after, m.before, `undo ${m.label}`);
      else if (m.soft) await this.moveHeadSoft(m.after, m.before, `undo ${m.label}`);
      else await this.moveHead(m.after, m.before, `undo ${m.label}`);
      h.redo.push(h.undo.pop()!);
      return { state: await this.state(), renamed: {}, focus: [], note: this.takeNote() };
    });
  }

  redo(): Promise<OpResult> {
    return this.exclusive(async () => {
      const h = await this.stacks();
      const m = h.redo.at(-1);
      const head = await this.head();
      if (!(await this.applies(m, 'before', head)) || !m) throw new GitError('Nothing to redo.');
      if (m.ref) await this.moveRef(m.ref, m.before, m.after, `redo ${m.label}`);
      else if (m.soft) await this.moveHeadSoft(m.before, m.after, `redo ${m.label}`);
      else await this.moveHead(m.before, m.after, `redo ${m.label}`);
      h.undo.push(h.redo.pop()!);
      return { state: await this.state(), renamed: {}, focus: [], note: this.takeNote() };
    });
  }

  async currentBranch(): Promise<string | null> {
    return (await this.git.headState()).branch;
  }

  private stacksFor(branch: string | null) {
    const key = branch ?? '';
    let h = this.history.get(key);
    if (!h) this.history.set(key, (h = { undo: [], redo: [] }));
    return h;
  }

  private async stacks() {
    return this.stacksFor(await this.currentBranch());
  }

  async record(move: Move) {
    const h = await this.stacks();
    h.undo.push(move);
    h.redo = [];
  }

  private working: Promise<CommitDiff> | null = null;
  private workNext: Promise<CommitDiff> | null = null;

  /**
   * Uncommitted changes (what's staged included), as a snapshot the UI can page through and stage lines of.
   * Asked for while they're being read, they're read once more after, for all who asked meanwhile.
   */
  work(): Promise<CommitDiff> {
    if (this.workNext) return this.workNext;
    const start = () => {
      const p = this.readWork().finally(() => this.working === p && (this.working = null));
      return (this.working = p);
    };
    if (!this.working) return start();
    return (this.workNext = this.working.catch(() => {}).then(() => {
      this.workNext = null;
      return start();
    }));
  }

  private async readWork(): Promise<CommitDiff> {
    // Never read a half-applied stage/unstage/commit.
    await this.idle();
    const head = await this.head();
    if (!head) throw new GitError('This branch has no commits yet.');
    const { diff, index } = await shownWork(this.git);
    return this.snapshot(`work:${index}`, diff);
  }

  /** Give a working-tree diff a key, keeping the previous key if nothing changed. */
  snapshot(kind: string, d: CommitDiff): CommitDiff {
    const content = kind + '\0' + d.files.map((f) => f.path + '\0' + f.token + (f.conflicted ? '\0!' : '')).join('\0');
    let key = this.snapshotIds.get(content);
    const had = key && this.snapshots.get(key);
    if (key && had) {
      // Used last, so a view still on it outlives the snapshots made since for another (conflicts, say).
      this.snapshots.delete(key);
      this.snapshots.set(key, had);
    } else {
      key = `w${this.nextSnapshot++}`;
      this.snapshotIds.set(content, key);
      this.snapshots.set(key, d);
      const bytes = diffBytes(d);
      this.snapshotBytes.set(key, bytes);
      this.snapshotsBytes += bytes;
      this.evictSnapshots(MIN_SNAPSHOTS, MAX_SNAPSHOTS, MAX_SNAPSHOT_BYTES);
      while (this.snapshotIds.size > 40) this.snapshotIds.delete(this.snapshotIds.keys().next().value!);
    }
    d.sha = key;
    return this.snapshots.get(key)!;
  }

  /** Drop snapshots, least recently used first, down to `max` and about `budget` bytes, but never below `min`. */
  private evictSnapshots(min: number, max: number, budget: number) {
    for (const k of this.snapshots.keys()) {
      if (this.snapshots.size <= min || (this.snapshots.size <= max && this.snapshotsBytes <= budget)) break;
      this.snapshots.delete(k);
      this.snapshotsBytes -= this.snapshotBytes.get(k)!;
      this.snapshotBytes.delete(k);
    }
  }

  /**
   * Resolve a selection made on snapshot `key` against a fresh diff of the same kind, refusing
   * if any selected file changed since. Returns the whole files and partial selections.
   */
  async resolve(req: StageRequest, fresh: CommitDiff) {
    const snap = this.snapshots.get(req.key);
    if (!snap) throw new GitError('Those changes are out of date; refresh and select again.');
    const now = new Map(fresh.files.map((f) => [f.path, f]));
    const whole: FileDiff[] = [];
    const partial: { f: FileDiff; picked: Set<number> }[] = [];
    for (const [pathU, sel] of Object.entries(req.selection)) {
      const path = fromUtf8(pathU);
      const shown = snap.files.find((f) => f.path === path);
      const f = now.get(path);
      if (!shown || !f || shown.token !== f.token) {
        throw new GitError(`${pathU} changed since it was shown; nothing was changed. Look again and reselect.`);
      }
      const n = f.added + f.removed;
      // Each line once, and only lines the file has: a repeat can't make a part look like all of it.
      const picked = sel === 'all' ? null : new Set((Array.isArray(sel) ? sel : []).filter((i) => Number.isInteger(i) && i >= 0 && i < n));
      if (!picked || n === 0 || picked.size >= n || (f.submodule && picked.size)) whole.push(f);
      else if (picked.size) {
        if (!f.partial) throw new GitError(`${pathU} can only be staged as a whole file.`);
        partial.push({ f, picked });
      }
    }
    return { whole, partial };
  }

  /** Paths as NUL-separated pathspecs for --pathspec-from-file. */
  private static pathspecs(files: FileDiff[]) {
    return Buffer.from(files.map((f) => f.path + '\0').join(''), 'latin1');
  }

  /** Stage lines or files of the uncommitted changes. Only the index changes; working-tree files are never touched. */
  stage(req: StageRequest): Promise<OpResult> {
    return this.restage(req, true);
  }

  /** Unstage lines or files: the index goes back towards HEAD. The working tree isn't touched. */
  unstage(req: StageRequest): Promise<OpResult> {
    return this.restage(req, false);
  }

  /**
   * The index with the selected lines staged or not. Lines the file has changed since it was
   * shown can't be picked (refused); what's staged may have changed, and the change applies to
   * it as it is now. A line whose staged version is neither HEAD's nor the file's takes its
   * whole region along (see staging.ts).
   */
  private restage(req: StageRequest, on: boolean): Promise<OpResult> {
    return this.exclusive(async () => {
      const why = this.blocked();
      if (why) throw new GitError(why);
      const resolved = await this.resolve(req, (await workDiff(this.git, '')).diff);
      const { partial } = resolved;
      let { whole } = resolved;
      if (on) {
        // Submodules with nothing to stage are skipped among other files (staging a folder, say); alone, they refuse.
        const refused = whole.flatMap((f) => {
          try {
            Repo.stageable(f);
            return [];
          } catch (e) {
            return [{ f, why: (e as Error).message }];
          }
        });
        if (refused.length && refused.length === whole.length && !partial.length) throw new GitError(refused[0].why);
        if (refused.length) {
          whole = whole.filter((f) => !refused.some((r) => r.f === f));
          this.notes.push(`Not staged: ${refused.map((r) => toUtf8(r.f.path)).join(', ')} (${refused.length === 1 ? 'a submodule' : 'submodules'} with nothing to stage here).`);
        }
      }
      // A nested repository is added as a submodule, .gitmodules and all.
      const nested = on ? whole.filter((f) => f.submodule?.nested) : [];
      const add: FileDiff[] = on ? whole.filter((f) => !f.submodule?.nested) : [];
      const reset: FileDiff[] = on ? [] : whole.filter((f) => !f.untracked);
      const records: string[] = [];
      const heads = await this.git.readObjects(partial.filter(({ f }) => !f.untracked && !/^0+$/.test(f.oldSha)).map(({ f }) => f.oldSha));
      for (const { f, picked } of partial) {
        const head = heads.get(f.oldSha)?.data.toString('latin1') ?? '';
        const s = stagingOf(f, head);
        const next = restage(s.pos, s.index, s.staging, picked, on);
        if (next === s.index) continue;
        // All of it or none of it: as `git add` or `git restore --staged` would, mode included.
        if (next === emit(s.pos, () => true)) add.push(f);
        else if (next === head && !f.untracked) reset.push(f);
        else records.push(`${s.mode} ${this.git.writeObject('blob', Buffer.from(next, 'latin1'))}\t${f.path}`);
      }
      await this.git.flush();
      // A renamed file's old path goes with it: out of the index when it's staged, back when it's not.
      const olds = (list: FileDiff[]) => list.flatMap((f) => (f.oldPath === undefined ? [] : [{ ...f, path: f.oldPath }]));
      if (add.length) {
        await this.git.run(['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
          input: Repo.pathspecs(add),
        });
        const gone = olds(add);
        if (gone.length) {
          await this.git.run(['--literal-pathspecs', 'rm', '-q', '--cached', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], {
            input: Repo.pathspecs(gone),
          });
        }
      }
      if (reset.length) {
        await this.git.run(
          ['--literal-pathspecs', 'restore', '--staged', '--source=HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'],
          { input: Repo.pathspecs([...reset, ...olds(reset)]) },
        );
      }
      if (records.length) await this.updateIndex(records);
      for (const f of nested) {
        const r = await this.git.run(['submodule', 'add', '--quiet', '--', f.submodule!.url!, toUtf8(f.path)], { allowFail: true });
        if (r.code !== 0) throw new GitError(`Adding ${toUtf8(f.path)} as a submodule failed: ${r.err.trim()}`);
      }
      return { state: await this.state(), renamed: {}, focus: [], note: this.takeNote() };
    }, { follow: false });
  }

  /** Refuses to stage what of a submodule can't be: changes inside it, or a nested repository that can't be added as one. */
  private static stageable(f: FileDiff) {
    const sub = f.submodule;
    if (!sub) return;
    const name = toUtf8(f.path);
    if (sub.nested) {
      if (!sub.new) throw new GitError(`${name} is a git repository with no commit yet: commit in it first. Nothing was staged.`);
      if (!sub.url) throw new GitError(`${name} is a git repository with no remote, so it can't be added as a submodule others can clone: give it an \`origin\` first. Nothing was staged.`);
      if (fromUtf8(name) !== f.path) throw new GitError(`${name}'s name isn't UTF-8, so it can't be added as a submodule here. Nothing was staged.`);
    } else if (f.newMode === GITLINK && f.status !== 'D' && sub.new && sub.new === sub.old) {
      throw new GitError(`${name}'s changes are inside the submodule: commit them there, then stage the commit it moves to. Nothing was staged.`);
    } else if (sub.missing) {
      throw new GitError(`${name} isn't checked out, so there's no commit of it to stage. Nothing was staged.`);
    }
  }

  private async updateIndex(records: string[]) {
    await this.git.run(['update-index', '-z', '--index-info'], {
      input: Buffer.from(records.map((r) => r + '\0').join(''), 'latin1'),
    });
  }

  /** `git commit` of what's staged (hooks and signing config apply). */
  /**
   * `git commit` of what's staged (hooks and signing config apply), or with `amend`, `git commit
   * --amend` (what's staged is folded into HEAD, which gets the new message). Both can be
   * undone: HEAD goes back, and the index and working tree stay as they are.
   */
  commit(req: CommitRequest): Promise<OpResult> {
    return this.exclusive(async () => {
      const why = this.blocked();
      if (why) throw new GitError(why);
      if (!req.subject?.trim()) throw new GitError('A commit needs a title.');
      const before = await this.head();
      if (req.amend) {
        if (!before) throw new GitError('There is no commit to amend yet.');
        await this.backup(before, 'amend');
      } else {
        const staged = await this.git.run(['diff', '--cached', '--quiet'], { allowFail: true });
        if (staged.code === 0) throw new GitError('Nothing is staged.');
      }
      const r = await this.git.run(['commit', ...(req.amend ? ['--amend'] : []), '--cleanup=whitespace', '-F', '-'], {
        input: buildMessage(req.subject, req.body, req.coauthors),
        allowFail: true,
        timeout: 600_000,
      });
      if (r.code !== 0) {
        throw new GitError(`${req.amend ? 'Amend' : 'Commit'} failed.\n${(r.err + r.out.toString('utf8')).trim()}`);
      }
      const head = await this.head();
      if (before && head && head !== before) {
        await this.record({ label: req.amend ? 'amend' : 'commit', before, after: head, soft: true });
      }
      return { state: await this.state(), renamed: {}, focus: head ? [head] : [] };
    }, { follow: false });
  }

  /**
   * Undo the last commit, keeping its changes: HEAD moves to its parent, and the index and
   * working tree stay as they are, so the commit's changes show up as staged.
   */
  uncommit(): Promise<OpResult> {
    return this.exclusive(async () => {
      const why = this.blocked();
      if (why) throw new GitError(why);
      const head = await this.head();
      if (!head) throw new GitError('There is no commit to undo.');
      const c = await this.git.commit(head);
      if (c.parents.length === 0) throw new GitError("This is the branch's first commit, so it can't be undone this way.");
      if (c.parents.length > 1) throw new GitError("The last commit is a merge; it can't be undone this way.");
      await this.moveHeadSoft(head, c.parents[0], 'uncommit');
      await this.record({ label: 'uncommit', before: head, after: c.parents[0], soft: true });
      return { state: await this.state(), renamed: {}, focus: [], note: this.takeNote() };
    }, { follow: false });
  }

  /** Point HEAD at `to` without touching the index or working tree (after a backup of `from`). */
  private async moveHeadSoft(from: string, to: string, label: string) {
    if (from === to) return;
    await this.backup(from, label);
    const r = await this.git.run(['update-ref', '-m', `legit: ${label}`, 'HEAD', to, from], { allowFail: true });
    if (r.code !== 0) throw new GitError(`HEAD moved in the meantime; nothing was changed. ${r.err.trim()}`);
  }

  /** Upstream of `branch` and how far apart they are, or where publishing it would go. */
  private async pushInfo(branch: string, view?: RefView, remoteNames?: string[]): Promise<PushInfo | null> {
    view ??= await this.refView(branch);
    const names = remoteNames ?? (await this.git.remotes()).names;
    const { sha, upstream, remote, remoteRef } = view;
    const tip = !upstream ? null : upstream.startsWith('refs/remotes/') ? (view.remotes.get(upstream) ?? null) : await this.git.resolve(upstream);
    if (sha && upstream && remote && remoteRef && tip) {
      // Counted along with how far the default branch is (base.ts), by one git.
      const [ahead, behind] = await this.git.memo(`ahead-behind ${sha} ${tip}`, async () => {
        const a = await this.git.apart(upstream, tip, sha);
        return [a.behind, a.ahead];
      });
      // Asked only when the counts say it's needed (they've diverged): one git fewer otherwise, which counts on a busy machine.
      const rewritten = ahead > 0 && behind > 0 && (await this.hadTip(branch, tip, sha));
      return { remote, branch: remoteRef.replace(/^refs\/heads\//, ''), publish: false, ahead, behind, rewritten, tip };
    }
    // An upstream that isn't on the remote (yet, or any more) is where publishing goes.
    const set = !!remote && names.includes(remote) && remoteRef.startsWith('refs/heads/');
    const target = set ? remote : names.includes('origin') ? 'origin' : names[0];
    if (!target) return null;
    const count = sha
      ? await this.git.memo(`local-count ${sha} ${view.fingerprint}`, () =>
          this.git.text(['rev-list', '--count', sha, '--not', '--remotes'], { allowFail: true }),
        )
      : '';
    const name = set ? remoteRef.slice('refs/heads/'.length) : branch;
    // A fork's pull request (checkout.ts) whose fork takes no pushes: publishing would put it on your remote instead.
    const foreign = set ? '' : await this.git.text(['config', '--get', `branch.${branch}.legit-head`], { allowFail: true });
    return { remote: target, branch: name, publish: true, ahead: Number(count) || 0, behind: 0, rewritten: false, tip: null, ...(foreign ? { foreign } : {}) };
  }

  /**
   * Was commit `tip` ever part of `branch` (reachable from an entry of its reflog)? When a
   * diverged upstream was, the branch was rewritten after pushing; when it wasn't, the remote
   * has new commits. The same test git's --force-if-includes makes. Kept while the reflog is unchanged.
   */
  private async hadTip(branch: string, tip: string, head?: string): Promise<boolean> {
    // HEAD rewritten by legit from a commit that had `tip` (or rewritten from one that was, and so on): the branch was there.
    for (let at = head && this.git.rewriteOf(head), n = 0; at && n < 100; at = this.git.rewriteOf(at.from), n++) {
      if ((await this.git.apartKnown(tip, at.from))?.ahead === 0) return true;
    }
    const ref = `refs/heads/${branch}`;
    const text = await this.git.reflogText(ref);
    // Entries are only ever added to the end (a rewrite of the file, an expiry, makes it another): what an entry
    // reached, the reflog still has. A branch rewritten again after pushing (each edit) needs no git to say so.
    const had = this.hadTips.get(`${ref} ${tip}`);
    const prefix = (n: number) => createHash('sha1').update(text!.slice(0, n), 'latin1').digest('hex');
    // Only the newest 1000 entries are asked about: past that, an entry dropping out could change the answer.
    const few = text !== null && text.split('\n').length <= 1000;
    if (few && had && text.length >= had.length && prefix(had.length) === had.hash) return true;
    const read = async () => {
      const listed = (await this.git.reflogShas(ref, text)) ?? (await this.git.text(['reflog', 'show', '--format=%H', ref, '--'], { allowFail: true })).split('\n');
      const shas = [...new Set(listed.filter(Boolean))].slice(0, 1000);
      if (!shas.length) return false;
      const r = await this.git.run(['rev-list', '-1', '--stdin'], {
        input: `${tip}\n${shas.map((s) => `^${s}`).join('\n')}\n`,
        allowFail: true,
      });
      return r.code === 0 && r.out.toString('latin1').trim() === '';
    };
    const stamp = await this.git.reflogStamp(ref);
    const yes = await (stamp ? this.git.memo(`had-tip ${ref} ${stamp} ${tip}`, read) : read());
    if (yes && few) {
      this.hadTips.delete(`${ref} ${tip}`);
      this.hadTips.set(`${ref} ${tip}`, { length: text.length, hash: prefix(text.length) });
      if (this.hadTips.size > 100) this.hadTips.delete(this.hadTips.keys().next().value!);
    }
    return yes;
  }

  /** Reflogs (their start, as a length and a hash) from which a branch's upstream tip was found to be reachable (see `hadTip`). */
  private hadTips = new Map<string, { length: number; hash: string }>();

  /**
   * Push the current branch. When the remote has commits the branch doesn't, only a force push
   * goes through, and only with `force`:
   * - `true` (after rewriting pushed commits): --force-with-lease --force-if-includes, so git
   *   refuses if the remote has commits this branch never had, fetched or not.
   * - `'overwrite'`: replaces the remote branch as last fetched (`expect`, when given, must still
   *   be that tip), leased on it, so commits pushed since the fetch are never lost.
   * - `'fetch'`: fetches first, then overwrites whatever that brought, commits nobody here saw included.
   */
  push(req: { force?: boolean | 'overwrite' | 'fetch'; expect?: string }): Promise<OpResult> {
    return this.exclusive(async () => {
      // Only the branch's ref is sent, so a merge or rebase in progress doesn't matter.
      const branch = await this.currentBranch();
      if (!branch) throw new GitError("HEAD is detached; switch to a branch to push.");
      const force = req.force === true || req.force === 'overwrite' || req.force === 'fetch' ? req.force : false;
      let info = await this.pushInfo(branch);
      if (!info) throw new GitError('This repository has no remote to push to.');
      if (info.foreign) throw new GitError(`${branch} is ${info.foreign.replace(':', "'s ")}, a fork that doesn't take your pushes; nothing was pushed.`);
      if (force === 'fetch') {
        await fetchFrom(this.git, info.remote);
        info = (await this.pushInfo(branch))!;
      }
      const where = `${info.remote}/${info.branch}`;
      const refspec = `refs/heads/${branch}:refs/heads/${info.branch}`;
      const theirs = `${info.behind} commit${info.behind === 1 ? '' : 's'}`;
      let args: string[];
      if (info.publish) {
        // A branch of that name already there (not tracked here) is replaced only when forced, leased on what was fetched of it.
        const there = force ? await this.git.resolve(`refs/remotes/${info.remote}/${info.branch}`) : null;
        const lease = force ? [`--force-with-lease=refs/heads/${info.branch}:${there ?? ''}`] : [];
        args = ['push', '--set-upstream', ...lease, info.remote, refspec];
      } else if (info.behind === 0) {
        if (info.ahead === 0) throw new GitError('Already up to date.');
        args = ['push', info.remote, refspec];
      } else if (!force) {
        throw new GitError(
          `${where} has ${theirs} that ${info.behind === 1 ? "isn't" : "aren't"} on your branch, so a normal push would be refused. ` +
            'Pull to bring them in, or force push to replace them with your branch. Nothing was pushed.',
        );
      } else if (force === true) args = ['push', '--force-with-lease', '--force-if-includes', info.remote, refspec];
      else {
        if (req.expect && req.expect !== info.tip) {
          throw new GitError(`${where} changed since this was shown; nothing was pushed. Look at it again, then force push.`);
        }
        args = ['push', `--force-with-lease=refs/heads/${info.branch}:${info.tip}`, info.remote, refspec];
      }
      const r = await runWithProgress(this.git, 'push', info.remote, args, { allowFail: true, timeout: 120_000, env: await networkEnv(this.git) });
      if (r.code !== 0) {
        const err = r.err.trim();
        if (/updated since checkout/i.test(err)) {
          throw new GitError(
            `Nothing was pushed: ${where} has commits that were never on your branch (pushed by someone else, or by you from ` +
              "somewhere else). They're fetched, so you can look at them in the branch list. A safe force push only replaces " +
              "commits you've had; force push anyway to overwrite them too.",
            'not-integrated',
          );
        }
        if (/stale info|fetch first|non-fast-forward|rejected/i.test(err) && !/hook|protected|GH006|permission|denied/i.test(err)) {
          throw new GitError(
            `Nothing was pushed: ${where} has commits your branch doesn't, which you haven't seen yet. ` +
              'Fetch to look at them and pull them in, or force push anyway to replace them with your branch.',
            'not-fetched',
          );
        }
        throw new GitError(`Push failed.\n${err}`);
      }
      return { state: await this.state(), renamed: {}, focus: [], note: this.takeNote() };
    });
  }

  /** Local branches, most recently committed first. */
  branches(): Promise<BranchInfo[]> {
    return localBranches(this);
  }

  /**
   * `git switch`: refuses (rather than overwriting anything) if local changes are in the way.
   * With `stash`, they're stashed first and stay with the branch being left (see branches.ts).
   */
  switchBranch(req: { branch: string; stash?: boolean }): Promise<OpResult> {
    return switchBranch(this, req);
  }
}
