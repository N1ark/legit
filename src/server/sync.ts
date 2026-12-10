// Syncing with other branches and remotes: fetch, pull (fast-forward, rebase or merge), merging
// another branch in or rebasing onto it (or rebuilding on it from some commits), and finishing or
// aborting a merge, rebase, cherry-pick or revert that stopped halfway, or a stash applied with conflicts.
//
// Fast-forwards and rebases happen in memory and move HEAD once, carrying uncommitted changes
// along like `git switch` (git refuses, changing nothing, if they'd be overwritten). A rebase
// that would conflict becomes a real `git rebase`, which stops at each conflict. A merge is a real `git merge`, which may stop on conflicts;
// it only starts from a clean working tree, so aborting it can always get back.

import { existsSync } from 'node:fs';
import { lstat, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { CommitDiff, Conflict, ConflictFile, EditStop, RebuildPlan, RepoState, ResolveSubmoduleRequest, SyncResult } from '../shared/types.ts';
import { DIFF_ARGS, GITLINK, parseDiff } from './diff.ts';
import { submoduleHead } from './submodules.ts';
import { type Git, GitError, type RawCommit, fromUtf8, toUtf8 } from './git.ts';
import type { Repo } from './repo.ts';
import { ASIDE, autostash, moveWork, withAutostash } from './carry.ts';
import { UPSTREAM } from './base.ts';
import { spliceLines } from './lines.ts';
import { runWithProgress } from './progress.ts';
import { pruneRefs } from './retention.ts';

type Kind = Conflict['kind'];

/** Reads without taking the index lock, so they never get in the way of the user's git. */
const NO_LOCKS = { GIT_OPTIONAL_LOCKS: '0' };
/** Most commits a rebase replays. */
const MAX_REPLAY = 1000;
/** Where the working tree is saved before an abort: refs/legit/aborted/<branch>/<time>-<kind>. */
const ABORTED = 'refs/legit/aborted';
/** Conflict markers at a line start: <<<<<<< ours, ||||||| base, =======, >>>>>>> theirs. */
const MARKERS = /^(?:<{7}|>{7}|\|{7})(?: |\r?$)|^={7}\r?$/m;
const STATUS: Record<string, string> = {
  '123': 'both modified', '23': 'both added', '12': 'deleted by them', '13': 'deleted by us',
  '2': 'added by us', '3': 'added by them', '1': 'both deleted',
};

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const nul = (paths: string[]) => Buffer.from(paths.map((p) => p + '\0').join(''), 'latin1');

export async function done(repo: Repo, message: string, focus: string[] = [], renamed: Record<string, string> = {}): Promise<SyncResult> {
  const note = repo.takeNote();
  return { state: await repo.state(), renamed, focus, message: note ? `${message} ${note}` : message };
}

// ---- state ----

/** The fetch time and any merge/rebase/cherry-pick/revert in progress, for RepoState. */
/** `status`: what status says (see work.ts), if it's being asked: whether any file is conflicted, and which differ from the index. */
export async function syncState(repo: Repo, status?: Promise<Status>): Promise<Pick<RepoState, 'fetchedAt' | 'conflict'>> {
  const [fetchedAt, conflict] = await Promise.all([lastFetch(repo.git), conflictState(repo.git, status)]);
  return { fetchedAt, conflict };
}

/** Of `workCounts`: whether any file is conflicted, the tracked files that differ from the index, and those staged (null: status couldn't say). */
type Status = { unmerged: boolean | null; changed: string[] | null; staged: string[] | null };

/** FETCH_HEAD is rewritten by every fetch, whoever runs it. */
async function lastFetch(git: Git): Promise<number | null> {
  const dirs = [...new Set([git.gitDir, git.commonDir])];
  const times = await Promise.all(dirs.map((d) => stat(join(d, 'FETCH_HEAD')).then((s) => s.mtimeMs, () => 0)));
  const t = Math.max(...times);
  return t ? Math.round(t) : null;
}

export function inProgress(git: Git): Kind | null {
  const has = (f: string) => existsSync(join(git.gitDir, f));
  if (has('rebase-merge')) return 'rebase';
  if (has('rebase-apply')) return has('rebase-apply/applying') ? 'am' : 'rebase';
  if (has('MERGE_HEAD')) return 'merge';
  if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (has('REVERT_HEAD')) return 'revert';
  if (has(STASH_NOTE)) return 'stash';
  return null;
}

/** `inProgress`, or 'stash' for unmerged files with nothing in progress (a `git stash pop` that conflicted in a terminal, say). */
async function currentKind(git: Git): Promise<Kind | null> {
  return inProgress(git) ?? ((await unmergedPaths(git)).size ? 'stash' : null);
}

/** What legit notes about a stash it applied with conflicts (see stash.ts): while it's there, that's in progress. */
export const STASH_NOTE = 'legit-stash';

export interface StashNote {
  sha: string;
  /** The stash's message, e.g. "On main: legit: on main". */
  message: string;
  /** Restored: it was removed from the stash list (and saved as `kept`), so aborting puts it back. */
  pop: boolean;
  kept: string | null;
  /** Paths (byte strings) applying it changed, and the untracked files it created. */
  tracked: string[];
  untracked: string[];
}

export const readStashNote = (git: Git): Promise<StashNote | null> =>
  readFile(join(git.gitDir, STASH_NOTE), 'utf8').then((s) => JSON.parse(s) as StashNote, () => null);
export const writeStashNote = (git: Git, note: StashNote) => writeFile(join(git.gitDir, STASH_NOTE), JSON.stringify(note));
export const removeStashNote = (git: Git) => unlink(join(git.gitDir, STASH_NOTE)).catch(() => {});

/** A stash as messages name it: "the changes left on main", or its own message. */
const stashName = (message: string) => {
  const branch = /: legit: on ([^:]+)$/.exec(message)?.[1];
  return branch ? `the changes left on ${branch}` : `the stash "${message.replace(/^(WIP on|On) [^:]+: /, '')}"`;
};

export const readGitFile = (git: Git, f: string) => readFile(join(git.gitDir, f), 'utf8').then((s) => s.trim(), () => '');
const rebaseDir = (git: Git) => (existsSync(join(git.gitDir, 'rebase-merge')) ? 'rebase-merge' : 'rebase-apply');

async function describe(git: Git, kind: Kind): Promise<string> {
  if (kind === 'stash') {
    const note = await readStashNote(git);
    return note ? `${note.pop ? 'Restoring' : 'Applying'} ${stashName(note.message)}` : 'Files git left conflicted, with no merge or rebase in progress (a git stash pop, say)';
  }
  if (kind === 'merge') return (await readGitFile(git, 'MERGE_MSG')).split('\n')[0] || 'Merge';
  if (kind === 'am') return 'Applying patches (git am)';
  if (kind === 'rebase') {
    const dir = rebaseDir(git);
    const [name, onto, n, of] = await Promise.all(
      ['head-name', 'onto', dir === 'rebase-merge' ? 'msgnum' : 'next', dir === 'rebase-merge' ? 'end' : 'last'].map((f) =>
        readGitFile(git, `${dir}/${f}`),
      ),
    );
    return `Rebasing ${name.replace(/^refs\/heads\//, '') || 'HEAD'} onto ${onto.slice(0, 7)}${n && of ? ` (${n} of ${of})` : ''}`;
  }
  const sha = await readGitFile(git, kind === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : 'REVERT_HEAD');
  const subject = await git.text(['log', '-1', '--format=%s', sha, '--'], { allowFail: true });
  return `${kind === 'cherry-pick' ? 'Cherry-picking' : 'Reverting'} ${sha.slice(0, 7)} "${subject}"`;
}

/** The branch an operation is on: a rebase detaches HEAD, so it's the one being rebased. */
async function opBranch(repo: Repo, kind: Kind): Promise<string | null> {
  if (kind !== 'rebase') return repo.currentBranch();
  const name = await readGitFile(repo.git, `${rebaseDir(repo.git)}/head-name`);
  return name.startsWith('refs/heads/') ? name.slice('refs/heads/'.length) : null;
}

/** Unmerged paths (byte strings) and which index stages they have, e.g. "123". */
export async function unmergedPaths(git: Git): Promise<Map<string, string>> {
  return (await unmergedEntries(git)).stages;
}

/** `unmergedPaths`, and the commits of the conflicted submodules' stages (gitlinks), by path. */
async function unmergedEntries(git: Git): Promise<{ stages: Map<string, string>; links: Map<string, { base?: string; ours?: string; theirs?: string }> }> {
  const r = await git.run(['ls-files', '-u', '-z'], { env: NO_LOCKS, allowFail: true });
  const stages = new Map<string, string>();
  const links = new Map<string, { base?: string; ours?: string; theirs?: string }>();
  for (const e of r.out.toString('latin1').split('\0')) {
    const tab = e.indexOf('\t');
    if (tab < 0) continue;
    const path = e.slice(tab + 1);
    const [mode, sha, stage] = e.slice(0, tab).split(' ');
    stages.set(path, (stages.get(path) ?? '') + stage);
    if (mode === GITLINK) {
      const l = links.get(path) ?? {};
      l[stage === '1' ? 'base' : stage === '2' ? 'ours' : 'theirs'] = sha;
      links.set(path, l);
    }
  }
  return { stages, links };
}

/**
 * Tracked files (byte strings) changed since they were staged, outside the unmerged ones. A
 * rebase won't continue with any (git says to "edit all merge conflicts"), unlike a merge.
 */
async function unstagedPaths(git: Git, unmerged: Map<string, string>): Promise<string[]> {
  const r = await git.run(['diff', '--no-ext-diff', '--ignore-submodules', '--name-only', '-z'], { env: NO_LOCKS, allowFail: true });
  return [...new Set(r.out.toString('latin1').split('\0'))].filter((p) => p && !unmerged.has(p));
}

async function inspect(git: Git, path: string): Promise<Pick<ConflictFile, 'exists' | 'markers' | 'line' | 'sides'>> {
  try {
    const file = join(git.root, toUtf8(path));
    const st = await lstat(file);
    if (!st.isFile() || st.size > 50 * 1024 * 1024) return { exists: true, markers: false, line: null, sides: null };
    const text = (await readFile(file)).toString('latin1');
    const m = MARKERS.exec(text);
    if (!m) return { exists: true, markers: false, line: null, sides: null };
    let line = 1;
    for (let i = text.indexOf('\n'); i >= 0 && i < m.index; i = text.indexOf('\n', i + 1)) line++;
    return { exists: true, markers: true, line, sides: conflictSides(text.split('\n')) };
  } catch {
    return { exists: false, markers: false, line: null, sides: null };
  }
}

async function conflictState(git: Git, status?: Promise<Status>): Promise<Conflict | null> {
  // Nothing in progress and no file conflicted: there's no conflict, without asking git again.
  if (!inProgress(git) && status && (await status).unmerged === false) return null;
  const { stages: unmerged, links } = await unmergedEntries(git);
  const kind = inProgress(git) ?? (unmerged.size ? 'stash' : null);
  if (!kind) return null;
  // A rebase's files changed since they were staged: from the status being asked anyway, else from git; alongside the rest.
  const changing =
    kind !== 'rebase'
      ? null
      : (status ?? Promise.resolve(null)).then(async (s) => (s?.changed ? s.changed.filter((p) => !unmerged.has(p)) : unstagedPaths(git, unmerged)));
  changing?.catch(() => {});
  const editing = kind === 'rebase' && !unmerged.size ? editStop(git) : null;
  editing?.catch(() => {});
  // What's staged: from the status too, when there is one.
  const [title, staged, note] = await Promise.all([
    describe(git, kind),
    (status ?? Promise.resolve(null)).then(
      async (s) => s?.staged ?? (await git.run(['diff-index', '--cached', '--name-only', '-z', 'HEAD'], { env: NO_LOCKS, allowFail: true })).out.toString('latin1').split('\0'),
    ),
    kind === 'stash' ? readStashNote(git) : null,
  ]);
  const files: ConflictFile[] = await Promise.all(
    [...unmerged].map(async ([path, stages]) => {
      const link = links.get(path);
      if (!link) return { path: toUtf8(path), status: STATUS[stages] ?? 'conflicted', ...(await inspect(git, path)) };
      // A submodule: resolved by picking a commit, never by markers.
      const checkedOut = await submoduleHead(git, path);
      return {
        path: toUtf8(path),
        status: STATUS[stages] ?? 'conflicted',
        exists: !!checkedOut,
        markers: false,
        line: null,
        sides: null,
        submodule: { ...link, ...(checkedOut ? { checkedOut } : {}) },
      };
    }),
  );
  // A stash's: only its own files, not the other changes staged before it was applied.
  const mine = note && new Set(note.tracked);
  const resolved = [...new Set(staged)].sort()
    .filter((p) => p && !unmerged.has(p) && (!mine || mine.has(p)))
    .map(toUtf8);
  const edit = await editing;
  const unstaged = changing && !edit ? [...new Set(await changing)].map(toUtf8) : [];
  return { kind, title, files, resolved, unstaged, edit, stash: note && { sha: note.sha, pop: note.pop } };
}

/** What legit notes about an edit it started (see edit.ts), inside git's rebase dir so it goes with it. */
export const EDIT_NOTE = 'rebase-merge/legit-edit';

/**
 * A rebase stopped to edit a commit (`edit` in its todo), with HEAD still that commit: not on a
 * conflict, and nothing committed on top of it since.
 */
export async function editStop(git: Git): Promise<EditStop | null> {
  if (!existsSync(join(git.gitDir, 'rebase-merge'))) return null;
  const [amend, head, todo] = await Promise.all([
    readGitFile(git, 'rebase-merge/amend'),
    git.headState().then((h) => h.head ?? ''),
    readGitFile(git, 'rebase-merge/git-rebase-todo'),
  ]);
  if (!amend || amend !== head) return null;
  const picks = todo
    .split('\n')
    .map((l) => /^(?:p|pick|e|edit|r|reword|s|squash|f|fixup)\s+([0-9a-f]{4,64})\b/.exec(l.trim())?.[1])
    .filter((x): x is string => !!x);
  const log = (shas: string[]) =>
    git
      .text(['log', '--no-walk=unsorted', '--format=%H%x00%s', ...shas, '--'], { allowFail: true })
      .then((o) => o.split('\n').filter(Boolean).map((l) => {
        const [sha, subject] = l.split('\0');
        return { sha, subject };
      }));
  const [[self], pending] = await Promise.all([log([head]), picks.length ? log(picks) : []]);
  return { sha: head, subject: self?.subject ?? '', pending, legit: existsSync(join(git.gitDir, EDIT_NOTE)) };
}

// ---- fetch ----

/** Network settings: never wait for a password or a host-key prompt nobody can answer. */
export async function networkEnv(git: Git): Promise<Record<string, string>> {
  // GIT_TERMINAL_PROMPT=0 (set for every git call) covers HTTPS; this covers SSH, unless
  // the user set up their own SSH command.
  if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH) return {};
  if (await git.text(['config', '--get', 'core.sshCommand'], { allowFail: true })) return {};
  return { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=30' };
}

/** The remote to fetch: the current branch's upstream remote, else origin, else the first one. */
export async function remoteFor(git: Git, branch: string | null): Promise<string | null> {
  const [up, { names }] = await Promise.all([
    branch ? git.text(['for-each-ref', '--format=%(upstream:remotename)', `refs/heads/${branch}`]) : '',
    git.remotes(),
  ]);
  if (up && names.includes(up)) return up;
  return names.includes('origin') ? 'origin' : (names[0] ?? null);
}

const maintaining = new WeakMap<Git, NodeJS.Timeout>();

/**
 * `git maintenance run --auto`, as a fetch runs it, a moment after the fetches asked together are over:
 * all of them (each remote's), not just the first done, which it would only slow down.
 */
function maintainSoon(git: Git) {
  clearTimeout(maintaining.get(git));
  const timer = setTimeout(() => {
    maintaining.delete(git);
    if ([...fetches.keys()].some((k) => k.startsWith(`${git.root}\0`))) return maintainSoon(git);
    void git.run(['maintenance', 'run', '--auto', '--quiet'], { allowFail: true, timeout: 600_000 }).catch(() => {});
  }, 1000);
  timer.unref();
  maintaining.set(git, timer);
}

/** `--prune`, so branches deleted on the remote stop being listed here, unless the user's config turns it off for this remote. */
async function pruneFlag(git: Git, remote: string): Promise<'--prune' | '--no-prune'> {
  for (const key of [`remote.${remote}.prune`, 'fetch.prune']) {
    const v = (await git.configRead(['config', '--type=bool', '--get', key])).out.toString().trim();
    if (v) return v === 'false' ? '--no-prune' : '--prune';
  }
  return '--prune';
}

/** Running fetches, so a second request for the same remote waits for the first. */
const fetches = new Map<string, Promise<void>>();

/**
 * `git fetch <remote>`. Not serialised with other operations: a fetch only updates
 * remote-tracking refs (each atomically, under git's ref locks) and FETCH_HEAD, never HEAD,
 * a local branch, the index or the working tree. Operations that use a remote-tracking ref
 * read it once, so a fetch landing midway can't make them act on a mix of old and new.
 */
export function fetchFrom(git: Git, remote: string): Promise<void> {
  const key = `${git.root}\0${remote}`;
  let p = fetches.get(key);
  if (!p) {
    p = (async () => {
      // Git's housekeeping after a fetch (`maintenance run --auto`, a process or two) runs once it's answered, not before.
      const [env, prune] = await Promise.all([networkEnv(git), pruneFlag(git, remote)]);
      const r = await runWithProgress(git, 'fetch', remote, ['fetch', '--no-auto-maintenance', prune, remote], { allowFail: true, timeout: 120_000, env });
      if (r.code === 0) return maintainSoon(git);
      const err = r.err.trim();
      const auth = /terminal prompts disabled|could not read Username|Authentication failed|Permission denied|Host key verification failed/i.test(err);
      throw new GitError(
        r.code < 0
          ? `Fetching from ${remote} timed out; nothing was changed.`
          : `Couldn't fetch from ${remote}; nothing was changed.${auth ? " Git needs credentials it can't ask for here: fetch once from a terminal, or set up a credential helper or ssh-agent." : ''}\n${err}`,
      );
    })().finally(() => fetches.delete(key));
    fetches.set(key, p);
  }
  return p;
}

/**
 * Every remote, at once; one that fails doesn't stop the others, and the error names it. With `base`, only the
 * remote that default branch is on (see base.ts), for "Rebase on main": another remote that's slow, or out of
 * reach until the timeout, doesn't hold it up.
 */
export async function fetchRemote(repo: Repo, req: { base?: unknown } = {}): Promise<FetchResult> {
  // What every ref points at, before and after: whether the fetch moved anything (read from their files where that's safe).
  const refs = async () => {
    const known = await repo.git.refsUnder('refs/');
    if (known) return [...known].join('\n');
    return repo.git.text(['for-each-ref', '--format=%(refname)\t%(objectname)'], { allowFail: true }).then((t) => t.replaceAll('\t', ','));
  };
  const [listed, before] = await Promise.all([repo.git.remotes(), refs()]);
  let remotes = listed.names;
  if (!remotes.length) throw new GitError('This repository has no remote to fetch from.');
  if (req.base === 'base' || req.base === 'upstreamBase') {
    const remote = req.base === 'upstreamBase' ? UPSTREAM : await remoteFor(repo.git, await repo.currentBranch());
    if (remote && remotes.includes(remote)) remotes = [remote];
  }
  const results = await Promise.allSettled(remotes.map((r) => fetchFrom(repo.git, r)));
  const fetched = remotes.filter((_, i) => results[i].status === 'fulfilled');
  const failed = results.flatMap((r) => (r.status === 'rejected' ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : []));
  if (failed.length) throw new GitError((fetched.length ? `Fetched ${list(fetched)}, but:\n` : '') + failed.join('\n'));
  // Without the state, which the page loads again when anything moved (an operation may have changed it meanwhile).
  const [after, fetchedAt] = await Promise.all([refs(), lastFetch(repo.git)]);
  return { message: `Fetched ${list(fetched)}.`, moved: after !== before, fetchedAt };
}

/** `fetchRemote`'s answer: whether any ref moved (else only `fetchedAt` changed in the state). */
export interface FetchResult {
  message: string;
  moved: boolean;
  fetchedAt: number | null;
}

const list = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

// ---- pull, merge, rebase ----

interface Target {
  /** Full ref name, e.g. refs/remotes/origin/main. */
  ref: string;
  /** Short name for messages, e.g. origin/main. */
  name: string;
  how: 'ff' | 'rebase' | 'merge' | 'reset';
  /** Backup and undo label. */
  label: string;
}

/**
 * Bring the current branch's upstream in: fetch it, then fast-forward when only behind. When
 * the branch has diverged, `how` says whether to rebase onto it, merge it, or reset the branch to it
 * (its own commits kept in a backup, and undoable).
 */
export async function pull(repo: Repo, req: { how?: 'rebase' | 'merge' | 'reset' }): Promise<SyncResult> {
  const why = repo.blocked();
  if (why) throw new GitError(why);
  const branch = await repo.currentBranch();
  if (!branch) throw new GitError('HEAD is detached; switch to a branch to pull.');
  const out = await repo.git.text([
    'for-each-ref', '--format=%(upstream)%00%(upstream:remotename)%00%(upstream:short)', `refs/heads/${branch}`,
  ]);
  const [ref, remote, name] = out.split('\0');
  if (!ref) throw new GitError(`${branch} doesn't track a remote branch, so there's nothing to pull.`);
  if (remote && remote !== '.') await fetchFrom(repo.git, remote);
  const how = req.how === 'rebase' || req.how === 'merge' || req.how === 'reset' ? req.how : 'ff';
  return repo.exclusive(() => integrate(repo, { ref, name, how, label: how === 'reset' ? 'reset' : 'pull' }));
}

/** `git merge <branch>` into the current branch (a fast-forward when it's only behind). */
export function mergeBranch(repo: Repo, req: { branch: string }): Promise<SyncResult> {
  return repo.exclusive(async () => integrate(repo, { ...(await branchRef(repo.git, req.branch)), how: 'merge', label: 'merge' }));
}

/** Replay the current branch's own commits onto `branch`: in memory, or as a `git rebase` that stops on conflicts. */
export function rebaseBranch(repo: Repo, req: { branch: string }): Promise<SyncResult> {
  return repo.exclusive(async () => integrate(repo, { ...(await branchRef(repo.git, req.branch)), how: 'rebase', label: 'rebase' }));
}

/** A local or remote-tracking branch by name. */
async function branchRef(git: Git, name: unknown): Promise<{ ref: string; name: string }> {
  if (typeof name !== 'string' || !name || name.startsWith('-')) throw new GitError('Pick a branch.');
  for (const ref of [`refs/heads/${name}`, `refs/remotes/${name}`]) {
    const r = await git.run(['show-ref', '--verify', '--quiet', ref], { allowFail: true });
    if (r.code === 0) return { ref, name };
  }
  throw new GitError(`No branch named ${name}.`);
}

async function integrate(repo: Repo, t: Target): Promise<SyncResult> {
  const git = repo.git;
  const why = repo.blocked();
  if (why) throw new GitError(why);
  const head = await repo.head();
  if (!head) throw new GitError('This branch has no commits yet.');
  const here = (await repo.currentBranch()) ?? 'HEAD';
  const r = await git.run(['rev-parse', '-q', '--verify', `${t.ref}^{commit}`], { allowFail: true });
  const target = r.out.toString('latin1').trim();
  if (r.code !== 0 || !target) throw new GitError(`${t.name} doesn't exist; nothing was changed.`);
  const [onlyHere, onlyThere] = (await git.text(['rev-list', '--left-right', '--count', `${head}...${target}`])).split(/\s+/).map(Number);

  if (!onlyThere) return done(repo, t.label === 'pull' ? 'Already up to date.' : `${here} already contains ${t.name}.`);
  if (!onlyHere) {
    await carry(repo, head, target, t.label);
    return done(repo, `Fast-forwarded ${here} to ${t.name} (${plural(onlyThere, 'new commit')}).`);
  }
  if (t.how === 'ff') {
    throw new GitError(
      `${here} and ${t.name} have diverged (${onlyHere} commit${onlyHere === 1 ? '' : 's'} only here, ${onlyThere} only there), ` +
        'so they need a rebase, a merge or a reset. Nothing was changed.',
    );
  }
  if (t.how === 'reset') {
    await carry(repo, head, target, t.label);
    return done(repo, `Reset ${here} to ${t.name}, setting aside its ${plural(onlyHere, 'commit')} only here (in Backups).`, [target]);
  }
  return t.how === 'rebase' ? rebase(repo, head, target, t, here) : merge(repo, head, t, here);
}

/**
 * Move HEAD from `from` to `to` like `git merge --ff-only` or `git switch` would, uncommitted changes
 * coming along (merged onto `to` when they're in files it changes; see carry.ts). The old tip is backed
 * up first, HEAD moves with a compare-and-swap, and the move can be undone.
 */
export async function carry(repo: Repo, from: string, to: string, label: string) {
  const git = repo.git;
  const note = await moveWork(repo, from, to, label, async () => {
    await repo.backup(from, label);
    const u = await git.run(['update-ref', '-m', `legit: ${label}`, 'HEAD', to, from], { allowFail: true });
    if (u.code !== 0) throw new GitError(`HEAD moved in the meantime; nothing was changed. ${u.err.trim()}`);
  });
  if (note) repo.notes.push(note);
  await repo.record({ label, before: from, after: to });
}

/**
 * Replay the commits only on HEAD onto `target`, like `git rebase`, but in memory through
 * merge-tree; if one conflicts, it's done again as a real `git rebase` that stops there. Commits whose changes are already in
 * `target` become empty and are dropped, as `git rebase` does.
 */
async function rebase(repo: Repo, head: string, target: string, t: Target, here: string): Promise<SyncResult> {
  const git = repo.git;
  const rows = (await git.text(['rev-list', '--reverse', '--topo-order', '--parents', head, '--not', target]))
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split(' '));
  if (rows.length > MAX_REPLAY) throw new GitError(`That would replay ${rows.length} commits, more than legit rebases at once. Nothing was changed.`);
  const merge = rows.find((r) => r.length > 2);
  if (merge) {
    throw new GitError(
      `The commits only on ${here} include a merge (${merge[0].slice(0, 7)}), which a rebase can't replay. Merge ${t.name} instead. Nothing was changed.`,
    );
  }
  const commits = await git.loadCommits(rows.map((r) => r[0]));
  if (commits.some((c, i) => i > 0 && c.parents[0] !== commits[i - 1].sha)) {
    throw new GitError(`The commits only on ${here} aren't a straight line; nothing was changed.`);
  }
  const words = { doing: `Rebasing ${here} onto ${t.name}`, done: `Rebased ${here} onto ${t.name}.` };
  const r = await replayOnto(repo, commits, target);
  if (r.conflict) return rebaseStopping(repo, head, target, t, words, r.conflict);
  await carry(repo, head, r.tip, t.label);
  const skipped = r.dropped ? ` (${plural(r.dropped, 'commit')} already there ${r.dropped === 1 ? 'was' : 'were'} dropped)` : '';
  return done(repo, `Rebased ${plural(r.out.length, 'commit')} of ${here} onto ${t.name}${skipped}.`, [r.tip], r.renamed);
}

/**
 * `commits` replayed onto `target` in memory, through merge-tree, and checked. Commits that become
 * empty are dropped, as `git rebase` does; at the first that conflicts, `conflict` says why.
 */
async function replayOnto(repo: Repo, commits: RawCommit[], target: string) {
  const git = repo.git;
  const committer = await git.committerIdent();
  const merger = git.merger(true);
  let parent = target;
  let parentTree = await git.treeOf(target);
  const out: string[] = [];
  const renamed: Record<string, string> = {};
  let dropped = 0;
  let conflict: string | null = null;
  try {
    for (const c of commits) {
      const base = await git.treeOf(c.parents[0] ?? null);
      let tree: string;
      try {
        tree = await repo.pickOrThrow(merger, base, parentTree, c);
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        conflict = e.message.replace(/ Nothing was changed\.$/, '');
        break;
      }
      if (tree === parentTree && c.tree !== base) {
        dropped++;
        continue;
      }
      const sha = git.writeCommit({ tree, parents: [parent], author: c.author, committer, extra: c.extra, message: c.message });
      out.push(sha);
      renamed[c.sha] = sha;
      parent = sha;
      parentTree = tree;
    }
    await git.flush();
  } finally {
    merger.close();
  }
  if (!conflict && out.length) await repo.verify(target, parent, out);
  return { tip: parent, out, renamed, dropped, conflict };
}

/**
 * A rebase that conflicts, as a real `git rebase`: it stops at each commit that conflicts for the
 * conflict view to resolve, then continues (or aborts, back to where it was). Like a merge, it only
 * starts from a working tree without changes to tracked files, so aborting gets back exactly.
 * With `todo`, it's a `git rebase -i` that picks only those commits.
 */
async function rebaseStopping(
  repo: Repo, head: string, target: string, t: Target, words: { doing: string; done: string }, conflict: string, todo?: RawCommit[],
): Promise<SyncResult> {
  const git = repo.git;
  const aside = await autostash(repo, t.label);
  await repo.backup(head, t.label);
  const file = todo ? join(tmpdir(), `legit-todo-${randomBytes(6).toString('hex')}`) : null;
  let r: Awaited<ReturnType<Git['run']>>;
  try {
    if (file) await writeFile(file, todo!.map((c) => `pick ${c.sha}\n`).join(''));
    r = await git.run(
      [
        '-c', 'rebase.autoStash=false', '-c', 'rebase.updateRefs=false',
        ...(file ? ['-c', 'rebase.missingCommitsCheck=ignore', 'rebase', '-i', '--empty=drop'] : ['rebase']),
        '--no-autosquash', '--no-fork-point', target,
      ],
      {
        allowFail: true,
        timeout: 600_000,
        // The todo git writes is replaced by the picks.
        env: { GIT_EDITOR: 'true', ...(file && { GIT_SEQUENCE_EDITOR: `cp '${file.replace(/'/g, "'\\''")}'` }) },
      },
    );
  } finally {
    if (file) await unlink(file).catch(() => {});
  }
  const output = (r.err + r.out.toString('utf8')).trim();
  if (inProgress(git) === 'rebase') {
    const n = (await unmergedPaths(git)).size;
    return done(
      repo,
      `${words.doing} stopped${n ? ` with conflicts in ${plural(n, 'file')}` : ''}. Resolve them, then continue: it stops again at each commit that conflicts. Abort puts everything back.${aside ? ` ${ASIDE}` : ''}`,
    );
  }
  const back = await withAutostash(repo, '');
  const after = await repo.head();
  if (r.code !== 0 || !after || after === head) {
    throw new GitError(after === head ? `Rebase failed; nothing was changed.\n${output}` : `Rebase failed.\n${output}`);
  }
  await repo.record({ label: t.label, before: head, after });
  return done(repo, words.done + back, [after]);
}

// ---- rebuild ----

const isAncestor = async (git: Git, a: string, b: string) => (await git.run(['merge-base', '--is-ancestor', a, b], { allowFail: true })).code === 0;

/**
 * Rebuilding the current branch on `branch` from some of its commits: the commits picked that
 * `branch` doesn't have, oldest first, and how many of the branch's own commits are dropped.
 */
async function planRebuild(repo: Repo, req: { shas: unknown; branch: unknown }) {
  const git = repo.git;
  const why = repo.blocked();
  if (why) throw new GitError(why);
  const here = await repo.currentBranch();
  if (!here) throw new GitError('HEAD is detached; switch to a branch to rebuild it.');
  const head = await repo.head();
  if (!head) throw new GitError('This branch has no commits yet.');
  const t: Target = { ...(await branchRef(git, req.branch)), how: 'rebase', label: 'rebuild' };
  if (t.ref === `refs/heads/${here}`) throw new GitError(`Pick another branch than ${here} to rebuild it on.`);
  const target = await git.text(['rev-parse', '-q', '--verify', `${t.ref}^{commit}`], { allowFail: true });
  if (!target) throw new GitError(`${t.name} doesn't exist; nothing was changed.`);
  const shas = req.shas;
  if (!Array.isArray(shas) || !shas.length || !shas.every((s) => typeof s === 'string' && /^[0-9a-f]{4,64}$/.test(s))) {
    throw new GitError('Pick the commits to keep first.');
  }
  const full = await Promise.all(shas.map((s: string) => git.text(['rev-parse', '-q', '--verify', `${s}^{commit}`], { allowFail: true })));
  if (full.some((s) => !s)) throw new GitError("Some of those commits don't exist (any more); refresh. Nothing was changed.");
  const want = new Set(full);
  const own = (await git.text(['rev-list', '--reverse', '--topo-order', '--parents', head, '--not', target]))
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split(' '));
  if (own.length > MAX_REPLAY) {
    throw new GitError(`${here} has ${own.length} commits ${t.name} doesn't, more than legit rebuilds at once. Nothing was changed.`);
  }
  const picked = own.filter((r) => want.has(r[0]));
  const merge = picked.find((r) => r.length > 2);
  if (merge) throw new GitError(`${merge[0].slice(0, 7)} is a merge, which can't be replayed onto ${t.name}. Nothing was changed.`);
  // Picked commits that aren't the branch's own are on `branch` already, or not on this branch at all.
  const ownShas = new Set(own.map((r) => r[0]));
  const there = [...want].filter((s) => !ownShas.has(s));
  for (const s of there) {
    if (!(await isAncestor(git, s, head))) throw new GitError(`${s.slice(0, 7)} isn't on ${here}; refresh. Nothing was changed.`);
  }
  if (!picked.length) {
    throw new GitError(
      `${there.length === 1 ? 'That commit is' : 'Those commits are'} already on ${t.name}, so there's nothing to rebuild with. Nothing was changed.`,
    );
  }
  const dropped = own.length - picked.length;
  return {
    head, here, target, t, there: there.length, dropped,
    picks: await git.loadCommits(picked.map((r) => r[0])),
    unchanged: !dropped && (await isAncestor(git, target, head)),
  };
}

/** What rebuilding the current branch on `branch` from `shas` would keep and drop, for the confirmation. */
export async function rebuildPlan(repo: Repo, req: { shas: unknown; branch: unknown }): Promise<RebuildPlan> {
  await repo.idle();
  const p = await planRebuild(repo, req);
  return { base: p.t.name, kept: p.picks.length, there: p.there, dropped: p.dropped, unchanged: p.unchanged };
}

/**
 * Make the current branch `branch` plus some of its commits, oldest first, dropping its others:
 * a rebase onto `branch` of only those. In memory, carrying uncommitted changes along, or a
 * `git rebase -i` picking them, which stops at each conflict.
 */
export function rebuildBranch(repo: Repo, req: { shas: string[]; branch: string }): Promise<SyncResult> {
  return repo.exclusive(async () => {
    const p = await planRebuild(repo, req);
    const { here, t } = p;
    if (p.unchanged) return done(repo, `${here} already is ${t.name} plus those commits; nothing was changed.`);
    const words = { doing: `Rebuilding ${here} on ${t.name}`, done: `Rebuilt ${here} on ${t.name}.` };
    const r = await replayOnto(repo, p.picks, p.target);
    if (r.conflict) return rebaseStopping(repo, p.head, p.target, t, words, r.conflict, p.picks);
    await carry(repo, p.head, r.tip, t.label);
    const there = p.there + r.dropped;
    const skipped = there ? ` (${plural(there, 'picked commit')} already there ${there === 1 ? 'was' : 'were'} left out)` : '';
    const dropped = p.dropped ? `; ${plural(p.dropped, 'other commit')} dropped` : '';
    return done(repo, `Rebuilt ${here} on ${t.name} with ${plural(r.out.length, 'commit')}${dropped}${skipped}.`, [r.tip], r.renamed);
  });
}

/**
 * A real `git merge`, which may stop on conflicts for the conflict view to resolve. It only
 * starts from a working tree without changes to tracked files: git's own abort can't always
 * restore changes that were there before a merge.
 */
async function merge(repo: Repo, head: string, t: Target, here: string): Promise<SyncResult> {
  const git = repo.git;
  const aside = await autostash(repo, t.label);
  await repo.backup(head, t.label);
  // The short name gives the usual message ("Merge branch 'x'"), unless it means something else.
  const short = await git.text(['rev-parse', '-q', '--verify', `${t.name}^{commit}`], { allowFail: true });
  const target = await git.text(['rev-parse', '--verify', `${t.ref}^{commit}`]);
  const r = await git.run(['merge', '--no-edit', short === target ? t.name : t.ref], {
    allowFail: true,
    timeout: 600_000,
    env: { GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' },
  });
  const output = (r.err + r.out.toString('utf8')).trim();
  if (inProgress(git) === 'merge') {
    const n = (await unmergedPaths(git)).size;
    const aside2 = aside ? ` ${ASIDE}` : '';
    return done(
      repo,
      n
        ? `Merging ${t.name} stopped with conflicts in ${plural(n, 'file')}. Resolve them, then continue (or abort).${aside2}`
        : `Merging ${t.name} stopped before committing; continue to commit it (or abort).${aside2}\n${output}`,
    );
  }
  const back = await withAutostash(repo, '');
  const after = await repo.head();
  if (r.code !== 0 || !after || after === head) {
    throw new GitError(after === head ? `Merge failed; nothing was changed.\n${output}` : `Merge failed.\n${output}`);
  }
  await repo.record({ label: t.label, before: head, after });
  return done(repo, `Merged ${t.name} into ${here}.${back}`, [after]);
}

// ---- resolving conflicts ----

/** `git add` a conflicted file. Refused while it still has conflict markers, unless `force`. */
export function markResolved(repo: Repo, req: { path?: string; paths?: string[]; force?: boolean }): Promise<SyncResult> {
  return repo.exclusive(async () => {
    const list = (Array.isArray(req.paths) ? req.paths : [req.path]).map((p) => String(p ?? ''));
    if (!list.length) throw new GitError('Nothing to mark resolved.');
    const unmerged = await unmergedPaths(repo.git);
    const rebasing = inProgress(repo.git) === 'rebase';
    const unstaged = rebasing ? await unstagedPaths(repo.git, unmerged) : [];
    const paths = list.map(fromUtf8);
    let again = 0;
    const marked: string[] = [];
    for (const [k, path] of paths.entries()) {
      // A file changed again after it was staged (in a rebase, which won't continue so) is staged again.
      const restage = !unmerged.has(path) && unstaged.includes(path);
      if (!unmerged.has(path) && !restage) throw new GitError(`${list[k]} isn't conflicted (any more); nothing was changed.`);
      if (restage) again++;
      if ((await inspect(repo.git, path)).markers) marked.push(list[k]);
    }
    if (marked.length && !req.force) {
      const which = marked.length === 1 ? `${marked[0]} still has` : `${marked.join(', ')} still have`;
      throw new GitError(`${which} conflict markers (<<<<<<<, =======, >>>>>>>). Nothing was changed.`);
    }
    // -A stages a deletion too, when deleting the file was the resolution.
    await repo.git.run(['--literal-pathspecs', 'add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      input: nul(paths),
    });
    if (list.length > 1) return done(repo, `Marked ${list.length} files as resolved.`);
    return done(repo, again ? `Staged ${list[0]} again.` : `Marked ${list[0]} as resolved.`);
  });
}

/**
 * Resolve a conflicted submodule to a commit: one side's, or the one checked out in it. The
 * submodule then follows (see follow.ts): checked out at the commit its conflict started from,
 * it's checked out at the one picked. A side without the submodule takes it out of the index.
 */
export function resolveSubmodule(repo: Repo, req: ResolveSubmoduleRequest): Promise<SyncResult> {
  return repo.exclusive(async () => {
    const git = repo.git;
    const pathU = String(req.path ?? '');
    const path = fromUtf8(pathU);
    const side = req.side ?? 'checkedOut';
    if (side !== 'ours' && side !== 'theirs' && side !== 'checkedOut') throw new GitError(`Keep which side of ${pathU}?`);
    const link = (await unmergedEntries(git)).links.get(path);
    if (!link) throw new GitError(`${pathU} isn't a conflicted submodule (any more); nothing was changed.`);
    const sha = side === 'checkedOut' ? await submoduleHead(git, path) : link[side];
    if (side === 'checkedOut' && !sha) throw new GitError(`Submodule ${pathU} isn't checked out; pick a side. Nothing was changed.`);
    if (sha) await git.run(['--literal-pathspecs', 'update-index', '--cacheinfo', `${GITLINK},${sha},${pathU}`]);
    else await git.run(['--literal-pathspecs', 'update-index', '--force-remove', '--', pathU]);
    return done(repo, sha ? `Resolved ${pathU} to ${sha.slice(0, 7)}.` : `Resolved ${pathU} by taking it out.`);
  });
}

/** Which side of a conflict to keep: HEAD's (ours, above `=======`), the other one (theirs, below it), or both, ours first. */
export type Side = 'ours' | 'theirs' | 'both';
const OPEN = /^<{7}(?: |\r?$)/;
const BASE = /^\|{7}(?: |\r?$)/;
const MID = /^={7}\r?$/;
const CLOSE = /^>{7}(?: |\r?$)/;

/** What a click on a conflict replaced, per file, so its toast can undo it (one step). */
/** `conflicted`: the file was unmerged before the change (an edit can change a merged file too). */
const keptBlocks = new Map<string, { before: Buffer; staged: boolean; id: string; conflicted: boolean }>();
const MAX_KEPT_BLOCKS = 20;

/** A conflicted file of the repo's working tree, as a byte path and a file path, refused unless unmerged. */
async function conflictedFile(git: Git, path: string): Promise<{ raw: string; file: string }> {
  const raw = fromUtf8(path);
  if (!path || path.split('/').some((p) => p === '..' || p === '')) throw new GitError(`${path} isn't a path in the repository.`);
  if (!(await unmergedPaths(git)).has(raw)) throw new GitError(`${path} isn't conflicted (any more); nothing was changed.`);
  return { raw, file: join(git.root, path) };
}

/** A conflict's lines: its `<<<<<<<`, `|||||||` (-1 without a base section), `=======` and `>>>>>>>`. */
export interface ConflictBlock {
  at: number;
  base: number;
  mid: number;
  end: number;
}

/** The complete conflict starting on line `at` (0-based), or null when there's none there. */
function blockAt(lines: string[], at: number): ConflictBlock | null {
  if (!OPEN.test(lines[at] ?? '')) return null;
  let base = -1;
  let mid = -1;
  for (let k = at + 1; k < lines.length; k++) {
    if (OPEN.test(lines[k])) return null;
    if (mid < 0 && base < 0 && BASE.test(lines[k])) base = k;
    else if (mid < 0 && MID.test(lines[k])) mid = k;
    else if (mid >= 0 && CLOSE.test(lines[k])) return { at, base, mid, end: k };
  }
  return null;
}

/** Every complete conflict of a file's lines, in order. */
export function conflictBlocks(lines: string[]): ConflictBlock[] {
  const out: ConflictBlock[] = [];
  for (let k = 0; k < lines.length; k++) {
    const b = OPEN.test(lines[k]) ? blockAt(lines, k) : null;
    if (b) {
      out.push(b);
      k = b.end;
    }
  }
  return out;
}

/** The name a marker line gives its side ("HEAD", "feature"), or `or`. */
const sideLabel = (line: string, or: string) => toUtf8(line.slice(8).replace(/\r$/, '').trim()) || or;

/** How the first conflict of a file's lines names its sides, and how many conflicts there are; null with none. */
export function conflictSides(lines: string[]): { ours: string; theirs: string; blocks: number } | null {
  const all = conflictBlocks(lines);
  if (!all.length) return null;
  return { ours: sideLabel(lines[all[0].at], 'ours'), theirs: sideLabel(lines[all[0].end], 'theirs'), blocks: all.length };
}

/** `lines` with conflict `b` replaced by the side kept. */
export function keepSide(lines: string[], b: ConflictBlock, side: Side): string[] {
  const ours = lines.slice(b.at + 1, b.base >= 0 ? b.base : b.mid);
  const theirs = lines.slice(b.mid + 1, b.end);
  const kept = side === 'ours' ? ours : side === 'theirs' ? theirs : [...ours, ...theirs];
  return [...lines.slice(0, b.at), ...kept, ...lines.slice(b.end + 1)];
}

/**
 * Settle the conflict whose `<<<<<<<` is on line `line` of `path` (every conflict in it, without a
 * line): keep one side of it, or both. The file is rewritten in place; once it has no conflict left,
 * it's marked resolved (`git add`).
 */
export function resolveBlock(repo: Repo, req: { path?: string; line?: number; side?: Side; id?: string }): Promise<SyncResult> {
  return repo.exclusive(async () => {
    const git = repo.git;
    const path = String(req.path ?? '');
    const side = req.side;
    if (side !== 'ours' && side !== 'theirs' && side !== 'both') throw new GitError('Keep which side?');
    const { raw, file } = await conflictedFile(git, path);
    const before = await readFile(file);
    let lines = before.toString('latin1').split('\n');
    let blocks: ConflictBlock[];
    if (req.line === undefined || req.line === null) {
      blocks = conflictBlocks(lines);
      if (!blocks.length) throw new GitError(`${path} has no complete conflict (<<<<<<<, ======= and >>>>>>>) left. Nothing was changed.`);
    } else {
      const at = Number(req.line) - 1;
      if (!OPEN.test(lines[at] ?? '')) {
        throw new GitError(`${path} changed since it was shown: line ${req.line} doesn't start a conflict any more. Nothing was changed.`);
      }
      const b = blockAt(lines, at);
      if (!b) throw new GitError(`The conflict at line ${req.line} of ${path} isn't complete (no ======= and >>>>>>> after it). Nothing was changed.`);
      blocks = [b];
    }
    const first = blocks[0];
    const label = side === 'both' ? '' : sideLabel(lines[side === 'ours' ? first.at : first.end], side);
    const name = side === 'both' ? 'both sides' : `${label}${label.endsWith('s') ? "'" : "'s"} side`;
    const what = blocks.length > 1 ? `${name} of ${blocks.length} conflicts` : name;
    for (const b of blocks.toReversed()) lines = keepSide(lines, b, side);
    const after = lines.join('\n');
    await writeFile(file, Buffer.from(after, 'latin1'));
    const staged = !MARKERS.test(after);
    if (staged) await git.run(['--literal-pathspecs', 'add', '-A', '-f', '--', path]);
    const key = `${git.root}\0${raw}`;
    keep(key, { before, staged, id: String(req.id ?? ''), conflicted: true });
    return done(repo, `Kept ${what} in ${path}${staged ? "; no conflicts are left in it, so it's marked resolved" : ''}.`);
  });
}

function keep(key: string, kept: typeof keptBlocks extends Map<string, infer V> ? V : never) {
  keptBlocks.delete(key);
  keptBlocks.set(key, kept);
  // Each holds a whole file, for a toast's undo: the last few files' are plenty.
  if (keptBlocks.size > MAX_KEPT_BLOCKS) keptBlocks.delete(keptBlocks.keys().next().value!);
}

/**
 * Replace `count` lines from `line` of `path` in the working tree, as the conflict view shows it (markers
 * included), with `text` (null deletes them). A conflicted file whose last markers the edit takes out is marked
 * resolved, as keeping a side does; a merged file the index had as it was is staged again, so it stays merged.
 */
export function editConflictLine(
  repo: Repo,
  req: { path?: string; line?: number; count?: number; text?: string | null; id?: string },
): Promise<SyncResult> {
  return repo.exclusive(async () => {
    const git = repo.git;
    const path = String(req.path ?? '');
    const raw = fromUtf8(path);
    if (!path || path.split('/').some((p) => p === '..' || p === '' || p === '.git')) throw new GitError(`${path} isn't a path in the repository.`);
    if (!(await currentKind(git))) throw new GitError('Nothing is being merged any more; nothing was changed.');
    const file = join(git.root, path);
    const st = await lstat(file).catch(() => null);
    if (!st?.isFile()) throw new GitError(`${path} isn't a file in the working tree; nothing was changed.`);
    const conflicted = (await unmergedPaths(git)).has(raw);
    // In step with the index before, so staged again after.
    const synced = !conflicted && (await git.run(['--literal-pathspecs', 'diff', '--quiet', '--', path], { allowFail: true })).code === 0;
    const before = await readFile(file);
    const was = before.toString('latin1');
    const after = spliceLines(was, path, Number(req.line), req.count === undefined ? 1 : Number(req.count), req.text ?? null, '');
    await writeFile(file, Buffer.from(after, 'latin1'));
    const resolved = conflicted && MARKERS.test(was) && !MARKERS.test(after);
    const staged = resolved || synced;
    if (staged) await git.run(['--literal-pathspecs', 'add', '-A', '-f', '--', path]);
    keep(`${git.root}\0${raw}`, { before, staged, id: String(req.id ?? ''), conflicted });
    const n = req.count && req.count > 1 ? `${req.count} lines` : `line ${req.line}`;
    return done(repo, `${req.text == null ? 'Deleted' : 'Edited'} ${n} of ${path}${resolved ? "; no conflicts are left in it, so it's marked resolved" : ''}.`);
  });
}

/** Undo the `resolveBlock` or `editConflictLine` `id` in `path`, if it's the last one there: the file as it was, and conflicted again if it was marked resolved. */
export function unresolveBlock(repo: Repo, req: { path?: string; id?: string }): Promise<SyncResult> {
  return repo.exclusive(async () => {
    const git = repo.git;
    const path = String(req.path ?? '');
    const key = `${git.root}\0${fromUtf8(path)}`;
    const kept = keptBlocks.get(key);
    if (!kept) throw new GitError(`There's nothing to undo in ${path}.`);
    if (kept.id !== String(req.id ?? '')) throw new GitError(`Only the last choice made in ${path} can be undone; nothing was changed.`);
    if (kept.conflicted) {
      // The index remembers the conflict that `git add` resolved (its resolve-undo record).
      if (kept.staged) await git.run(['update-index', '--unresolve', '--', path], { allowFail: true });
      await conflictedFile(git, path).catch(() => {
        throw new GitError(`Couldn't make ${path} conflicted again; nothing was changed.`);
      });
    }
    await writeFile(join(git.root, path), kept.before);
    // A merged file staged with the edit: staged again as it was.
    if (!kept.conflicted && kept.staged) await git.run(['--literal-pathspecs', 'add', '-A', '-f', '--', path]);
    keptBlocks.delete(key);
    return done(repo, `Put ${path} back as it was.`);
  });
}

const CONTINUE: Record<Exclude<Kind, 'stash'>, string[]> = {
  merge: ['merge', '--continue'],
  rebase: ['rebase', '--continue'],
  'cherry-pick': ['cherry-pick', '--continue'],
  revert: ['revert', '--continue'],
  am: ['am', '--continue'],
};

/**
 * Commit the resolution and carry on (`git merge --continue`, `git rebase --continue`...),
 * with the prepared message. Only once nothing is unmerged. The tip that's about to be
 * replaced is backed up first, and a finished merge, rebase, cherry-pick or revert can be undone.
 */
export function continueOp(repo: Repo): Promise<SyncResult> {
  return repo.exclusive(() => continueNow(repo));
}

/** `continueOp`, for a caller already holding the repo's lock. `label` names the undo step. */
export async function continueNow(repo: Repo, label?: string): Promise<SyncResult> {
    const git = repo.git;
    const kind = await currentKind(git);
    if (!kind) throw new GitError('There is no merge, rebase, cherry-pick or revert to continue.');
    const unmerged = [...(await unmergedPaths(git)).keys()].map(toUtf8);
    if (unmerged.length) {
      throw new GitError(`Still conflicted: ${unmerged.join(', ')}. Resolve and mark them resolved first. Nothing was changed.`);
    }
    if (kind === 'stash') return finishStash(repo);
    const refuseUnstaged = async () => {
      const unstaged = (await unstagedPaths(git, new Map())).map(toUtf8);
      if (unstaged.length) {
        throw new GitError(
          `Changed since staged: ${unstaged.join(', ')}. Stage ${unstaged.length === 1 ? 'it' : 'them'} to keep the change in the commit, or undo it; a rebase won't continue otherwise. Nothing was changed.`,
        );
      }
    };
    // git rebase --continue (the merge backend's) refuses itself, changing nothing, while a file differs from the
    // index: why is asked only then, rather than before every continue (a git, which on a busy machine counts).
    const refusesItself = kind === 'rebase' && existsSync(join(git.gitDir, 'rebase-merge'));
    if (kind === 'rebase' && !refusesItself) await refuseUnstaged();
    const head = await repo.head();
    const branch = await opBranch(repo, kind);
    // A rebase moves the branch from where it was before it started; so does a series of cherry-picks or reverts.
    const start = kind === 'rebase' ? `${rebaseDir(git)}/orig-head` : kind === 'cherry-pick' || kind === 'revert' ? 'sequencer/head' : '';
    const before = (start && (await readGitFile(git, start))) || head;
    if (before) await backupOnce(repo, before, kind, branch);

    const r = await git.run(CONTINUE[kind], { allowFail: true, timeout: 600_000, env: { GIT_EDITOR: 'true' } });
    const still = inProgress(git);
    const after = await repo.head();
    const output = (r.err + r.out.toString('utf8')).trim();
    if (still) {
      // Nothing was unmerged before, so unmerged files now are a new conflict (maybe in the very next commit).
      if (r.code === 0 || after !== head || (await unmergedPaths(git)).size) {
        const n = (await unmergedPaths(git)).size;
        return done(repo, `Continued; the ${kind} stopped again${n ? ` with conflicts in ${plural(n, 'file')}` : ''}.`);
      }
      if (refusesItself) await refuseUnstaged();
      throw new GitError(`Couldn't continue the ${kind}; it's still in progress and nothing was lost.\n${output}`);
    }
    const back = await withAutostash(repo, '');
    if (r.code !== 0) throw new GitError(`The ${kind} ended with an error.${back}\n${output}`);
    if (before && after && after !== before && (await repo.currentBranch()) === branch) {
      await repo.record({ label: label ?? kind, before, after });
    }
    return done(repo, `Finished the ${kind}.${back}`, after ? [after] : []);
}

/** Back up `sha` unless it's already the newest backup of `branch`. */
async function backupOnce(repo: Repo, sha: string, label: string, branch: string | null) {
  const prefix = `refs/legit/backups/${branch ?? '_detached'}/`;
  const known = await repo.git.refsUnder(prefix);
  const newest = known ? ([...known.values()].at(-1) ?? '') : await repo.git.text(['for-each-ref', '--sort=-refname', '--count=1', '--format=%(objectname)', prefix]);
  if (newest !== sha) await repo.backup(sha, label, branch);
}

/**
 * Abort a merge, rebase, cherry-pick or revert. Aborting throws away what was resolved so
 * far, so first the working tree's version of every changed file is committed (on top of
 * HEAD, in a throwaway index) and kept as refs/legit/aborted/<branch>/<time>-<kind>.
 */
export function abortOp(repo: Repo): Promise<SyncResult> {
  return repo.exclusive(() => abortNow(repo));
}

/** `abortOp`, for a caller already holding the repo's lock. `untracked`: new files to save too. */
export async function abortNow(repo: Repo, untracked: string[] = []): Promise<SyncResult> {
    const git = repo.git;
    const kind = await currentKind(git);
    if (!kind) throw new GitError('There is no merge, rebase, cherry-pick or revert to abort.');
    if (kind === 'stash') return abortStash(repo);
    const { saved, changed } = await saveWork(repo, kind, untracked);
    const r = await git.run([kind, '--abort'], { allowFail: true, timeout: 120_000 });
    if (r.code !== 0) {
      throw new GitError(`Couldn't abort the ${kind}.${saved ? ` (Your work in progress is saved as ${saved}.)` : ''}\n${r.err.trim()}`);
    }
    const back = await withAutostash(repo, '');
    return done(
      repo,
      (changed
        ? `Aborted the ${kind}. Your files as they were (resolutions included) were saved first, as ${saved}; \`git restore -s ${saved} -- <file>\` brings one back.`
        : `Aborted the ${kind}.`) + back,
    );
}

/**
 * Before an abort: the working tree's version of every changed file (and of `untracked`), committed
 * on top of HEAD in a throwaway index, kept as refs/legit/aborted/<branch>/<time>-<kind>.
 */
async function saveWork(repo: Repo, kind: Kind, untracked: string[]): Promise<{ saved: string | null; changed: boolean }> {
  const git = repo.git;
  const head = await repo.head();
  if (!head) return { saved: null, changed: false };
  const tree = await worktreeTree(git, head, [...new Set([...(await changedPaths(git)), ...untracked])]);
  const changed = tree !== (await git.treeOf(head));
  let sha = head;
  if (changed) {
    const ident = await git.committerIdent().catch(() => `legit <legit@localhost> ${Math.floor(Date.now() / 1000)} +0000`);
    const title = await describe(git, kind);
    sha = git.writeCommit({
      tree, parents: [head], author: ident, committer: ident, extra: [],
      message: fromUtf8(`Work in progress before aborting the ${kind}\n\n${title}\n`),
    });
    await git.flush();
  }
  // HEAD itself is kept too (it's the parent): an aborted rebase or cherry-pick moves it back.
  const saved = `${ABORTED}/${(await opBranch(repo, kind)) ?? '_detached'}/${Date.now()}-${kind}`;
  await git.run(['update-ref', '-m', `legit: before aborting the ${kind}`, saved, sha, '']);
  await pruneRefs(git);
  return { saved, changed };
}

// ---- a stash applied with conflicts ----

/**
 * Done resolving a stash applied with conflicts: its changes stay as uncommitted changes, unstaged
 * as a clean apply leaves them (new files stay added), and the note goes.
 */
async function finishStash(repo: Repo): Promise<SyncResult> {
  const git = repo.git;
  const note = await readStashNote(git);
  if (!note) return done(repo, 'Nothing is conflicted any more.');
  const out = (await git.run(['diff-index', '--cached', '--name-status', '-z', 'HEAD'], { allowFail: true })).out.toString('latin1').split('\0');
  const staged = new Map<string, string>();
  for (let i = 0; i + 1 < out.length; i += 2) staged.set(out[i + 1], out[i]);
  const unstage = note.tracked.filter((p) => staged.has(p) && staged.get(p) !== 'A');
  if (unstage.length) {
    await git.run(['--literal-pathspecs', 'reset', '-q', 'HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: nul(unstage), allowFail: true });
  }
  await removeStashNote(git);
  return done(
    repo,
    note.pop
      ? `Restored ${stashName(note.message)}; the stash stays under "Dropped or restored" for two weeks.`
      : `Applied ${stashName(note.message)}; the stash is still in the list.`,
  );
}

/**
 * Undo a stash applied with conflicts: its files go back to HEAD's version (those it created are
 * removed), after the working tree is saved as for any abort. Other uncommitted changes are on
 * other files (the apply checked), so they stay. A restored stash goes back in the stash list.
 */
async function abortStash(repo: Repo): Promise<SyncResult> {
  const git = repo.git;
  const note = await readStashNote(git);
  if (!note) {
    throw new GitError(
      "These conflicts weren't left by legit, so it can't tell what to put back. Resolve them, or put a file back with `git checkout HEAD -- <file>`. Nothing was changed.",
    );
  }
  const head = await repo.head();
  if (!head) throw new GitError('This branch has no commits yet; nothing was changed.');
  const { saved, changed } = await saveWork(repo, 'stash', note.untracked);
  const paths = [...new Set([...note.tracked, ...note.untracked])];
  const inHead = new Set<string>();
  for (let i = 0; i < paths.length; i += 500) {
    const out = await git.run(['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', head, '--', ...paths.slice(i, i + 500).map(toUtf8)]);
    for (const p of out.out.toString('latin1').split('\0')) if (p) inHead.add(p);
  }
  const back = paths.filter((p) => inHead.has(p));
  const created = paths.filter((p) => !inHead.has(p));
  if (back.length) {
    await git.run(['--literal-pathspecs', 'checkout', head, '--pathspec-from-file=-', '--pathspec-file-nul'], { input: nul(back) });
  }
  if (created.length) {
    await git.run(['--literal-pathspecs', 'rm', '--cached', '-q', '-f', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: nul(created) });
    for (const p of created) {
      const file = join(git.root, toUtf8(p));
      await unlink(file).catch(() => {});
      // Folders it created, once empty.
      for (let d = dirname(file); d.length > git.root.length && d.startsWith(git.root); d = dirname(d)) {
        if (!(await rmdir(d).then(() => true, () => false))) break;
      }
    }
  }
  let where = 'The stash is still in the list.';
  if (note.pop) {
    const r = await git.run(['stash', 'store', '-m', note.message, note.sha], { allowFail: true });
    if (r.code === 0 && note.kept) await git.run(['update-ref', '-d', note.kept, note.sha], { allowFail: true });
    where = r.code === 0 ? 'The stash is back in the list.' : `The stash is kept as ${note.kept ?? note.sha}; it couldn't go back in the list.`;
  }
  await removeStashNote(git);
  return done(
    repo,
    `Undid ${note.pop ? 'restoring' : 'applying'} ${stashName(note.message)}: the files it changed are as they were. ${where}` +
      (changed ? ` Your files as they were (resolutions included) were saved first, as ${saved}.` : ''),
  );
}

/** Paths (byte strings) whose index or working-tree version differs from HEAD, or that are unmerged. */
export async function changedPaths(git: Git): Promise<string[]> {
  const lists = await Promise.all([
    git.run(['diff-index', '--name-only', '-z', 'HEAD'], { env: NO_LOCKS }),
    git.run(['diff-index', '--cached', '--name-only', '-z', 'HEAD'], { env: NO_LOCKS }),
    git.run(['ls-files', '-u', '-z'], { env: NO_LOCKS }),
  ]);
  const paths = new Set<string>();
  for (const p of lists[0].out.toString('latin1').split('\0')) if (p) paths.add(p);
  for (const p of lists[1].out.toString('latin1').split('\0')) if (p) paths.add(p);
  for (const e of lists[2].out.toString('latin1').split('\0')) if (e.includes('\t')) paths.add(e.slice(e.indexOf('\t') + 1));
  return [...paths];
}

/** HEAD's tree with `paths` as they are in the working tree, built in a throwaway index. */
export async function worktreeTree(git: Git, head: string, paths: string[]): Promise<string> {
  if (!paths.length) return git.treeOf(head);
  const index = join(tmpdir(), `legit-index-${randomBytes(6).toString('hex')}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    await git.run(['read-tree', head], { env });
    const exists = await Promise.all(paths.map((p) => lstat(join(git.root, toUtf8(p))).then(() => true, () => false)));
    const present = paths.filter((_, i) => exists[i]);
    const gone = paths.filter((_, i) => !exists[i]);
    if (present.length) {
      await git.run(['--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: nul(present) });
    }
    if (gone.length) await git.run(['update-index', '--force-remove', '-z', '--stdin'], { env, input: nul(gone) });
    return await git.text(['write-tree'], { env });
  } finally {
    await unlink(index).catch(() => {});
  }
}

/**
 * The diff from HEAD to the tracked files as they are (resolved or not), as `worktreeTree` of `changedPaths`
 * and a diff-tree would make it, in two gits rather than five: in a copy of the index (which has every
 * other path as HEAD has it, or as staged: the same as the working tree's, or changed and so staged here),
 * every tracked file is staged, and that's diffed with HEAD. Null when the index can't be copied.
 */
async function trackedDiff(git: Git, head: string): Promise<Buffer | null> {
  const index = join(tmpdir(), `legit-index-${randomBytes(6).toString('hex')}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    if (!(await git.copyIndex(index).catch(() => false))) return null;
    await git.run(['add', '-u'], { env });
    return (await git.run(['diff-index', '--cached', ...DIFF_ARGS, head], { env })).out;
  } finally {
    await unlink(index).catch(() => {});
  }
}

/**
 * What finishing would change on top of HEAD, from the working tree (conflict markers
 * included), as a snapshot the diff view can page through.
 */
export async function conflictDiff(repo: Repo): Promise<CommitDiff> {
  await repo.idle();
  const git = repo.git;
  const head = await repo.head();
  if (!head || !(await currentKind(git))) throw new GitError('Nothing is being merged.');
  // A stash's: its own files, without the other changes that were there before it.
  const note = await readStashNote(git);
  const out =
    (!note && (await trackedDiff(git, head))) ||
    (await git.run(['diff-tree', ...DIFF_ARGS, await git.treeOf(head), await worktreeTree(git, head, note ? [...new Set([...note.tracked, ...note.untracked])] : await changedPaths(git))])).out;
  const d = parseDiff(out.toString('latin1'), '');
  // Conflicted files first, each group in the tree's order.
  const { stages: unmerged, links } = await unmergedEntries(git);
  for (const f of d.files) if (unmerged.has(f.path)) f.conflicted = true;
  // A conflicted submodule checked out at HEAD's commit changes nothing, but is still to resolve.
  for (const [path, l] of links) {
    if (!l.ours || d.files.some((f) => f.path === path)) continue;
    d.files.push({
      path, status: 'M', oldMode: GITLINK, newMode: GITLINK, oldSha: l.ours, newSha: l.ours,
      binary: false, partial: false, hunks: [], added: 0, removed: 0, conflicted: true, submodule: { old: l.ours, new: l.ours },
    });
  }
  d.files.sort((a, b) => +!!b.conflicted - +!!a.conflicted);
  return repo.snapshot('conflict', d);
}
