// Branches: switch (optionally leaving uncommitted changes in a stash), create, rename, delete
// (one or several) and bring back, change what they track, and check out remote branches. A
// deleted branch's tip is first saved under refs/legit/deleted/<branch>/<time> (outside
// refs/legit/backups, which restores move HEAD to), and every ref change is a compare-and-swap.

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { BranchInfo, CreateBranchRequest, DeleteBranchesResult, DeletedBranch, OpResult, RemoteBranchInfo } from '../shared/types.ts';
import { type Git, GitError } from './git.ts';
import type { Repo } from './repo.ts';
import { baseBranch } from './base.ts';
import { pushTracked, reapply } from './carry.ts';
import { restoreStash, stashPush, unstash } from './stash.ts';

export const DELETED = 'refs/legit/deleted';

let lastTime = 0;
const uniqueTime = () => (lastTime = Math.max(Date.now(), lastTime + 1));

const done = async (repo: Repo): Promise<OpResult> => ({ state: await repo.state(), renamed: {}, focus: [], note: repo.takeNote() });

function guarded(repo: Repo, fn: () => Promise<void>): Promise<OpResult> {
  return repo.exclusive(async () => {
    const why = repo.blocked();
    if (why) throw new GitError(why);
    await fn();
    return done(repo);
  });
}

/** `name` if git accepts it as a new branch name (and doesn't expand it, like `@{-1}`). */
async function validName(repo: Repo, name: string): Promise<string> {
  name = name?.trim() ?? '';
  if (!name) throw new GitError('A branch needs a name.');
  const r = await repo.git.run(['check-ref-format', '--branch', name], { allowFail: true });
  if (r.code !== 0 || r.out.toString('utf8').trim() !== name) throw new GitError(`"${name}" is not a valid branch name.`);
  return name;
}

const sha = (repo: Repo, ref: string): Promise<string | null> => repo.git.resolve(ref);

const localExists = async (repo: Repo, name: string) => !!(await sha(repo, `refs/heads/${name}`));

/**
 * `git switch <args>`. With `stash`, the uncommitted changes are stashed first (left on the branch
 * they were made on), and put back if the switch fails. Without, they come along: when git won't
 * switch with them in the way, they're put aside, and brought back on the new branch (with the
 * conflicts to resolve, if they conflict with it).
 */
export async function switchTo(repo: Repo, args: string[], target: string, stash = false) {
  const where = async () => JSON.stringify(await repo.git.headState());
  const before = await where();
  const stashed = stash ? await stashPush(repo.git, await repo.currentBranch()) : null;
  let r = await repo.git.run(['switch', '--no-guess', ...args], { allowFail: true });
  if (r.code === 0) return;
  // A failing post-checkout hook fails the command after the switch happened.
  if ((await where()) !== before) throw new GitError(`Switched to ${target}, but git reported an error:\n${r.err.trim()}`);
  if (!stash && /would be overwritten|commit your changes or stash them/i.test(r.err)) {
    const aside = await pushTracked(repo, `switching to ${target}`);
    r = await repo.git.run(['switch', '--no-guess', ...args], { allowFail: true });
    if (r.code === 0 || (await where()) !== before) {
      repo.notes.push(await reapply(repo, aside, 'Your uncommitted changes came along.'));
      if (r.code !== 0) throw new GitError(`Switched to ${target}, but git reported an error:\n${r.err.trim()}`);
      return;
    }
    await restoreStash(repo.git, aside, true, false).catch(() => {});
  }
  let back = '';
  if (stashed) {
    try {
      await unstash(repo.git, stashed);
      back = ' Your changes were put back.';
    } catch (e) {
      back = ` Your changes are in the stash list (${stashed.slice(0, 7)}); ${e instanceof Error ? e.message : e}`;
    }
  }
  throw new GitError(`Couldn't switch to ${target}; nothing was changed.${back}\n${r.err.trim()}`);
}

/** Switch to a local branch. */
export function switchBranch(repo: Repo, req: { branch: string; stash?: boolean }): Promise<OpResult> {
  return guarded(repo, async () => {
    if (!req.branch || !(await localExists(repo, req.branch))) throw new GitError(`No local branch named ${req.branch}.`);
    await switchTo(repo, [req.branch], req.branch, req.stash);
  });
}

/** Create a branch at HEAD or any commit, and by default switch to it (`git switch -c`). */
export function createBranch(repo: Repo, req: CreateBranchRequest): Promise<OpResult> {
  return guarded(repo, async () => {
    const name = await validName(repo, req.name);
    if (await localExists(repo, name)) throw new GitError(`A branch named ${name} already exists.`);
    const from = await sha(repo, `${req.from || 'HEAD'}^{commit}`);
    if (!from) throw new GitError(req.from ? `Unknown commit ${req.from.slice(0, 7)}.` : 'This branch has no commits yet.');
    if (req.checkout ?? true) await switchTo(repo, ['-c', name, from], name, req.stash);
    else {
      const r = await repo.git.run(['update-ref', '-m', 'legit: create branch', `refs/heads/${name}`, from, ''], { allowFail: true });
      if (r.code !== 0) throw new GitError(`Couldn't create ${name}; nothing was changed.\n${r.err.trim()}`);
    }
  });
}

/** Rename a branch (`git branch -m`); its undo history and backups follow it. */
export function renameBranch(repo: Repo, req: { from: string; to: string }): Promise<OpResult> {
  return guarded(repo, async () => {
    const to = await validName(repo, req.to);
    if (!req.from || !(await localExists(repo, req.from))) throw new GitError(`No local branch named ${req.from}.`);
    if (to === req.from) return;
    if (await localExists(repo, to)) throw new GitError(`A branch named ${to} already exists. Nothing was changed.`);
    const r = await repo.git.run(['branch', '-m', req.from, to], { allowFail: true });
    if (r.code !== 0) throw new GitError(`Couldn't rename ${req.from}; nothing was changed.\n${r.err.trim()}`);

    const h = repo.history.get(req.from);
    if (h) {
      repo.history.set(to, h);
      repo.history.delete(req.from);
    }
    // Move the backups in one transaction; if that fails they stay where they were.
    const from = repo.backupPrefix(req.from);
    const out = await repo.git.text(['for-each-ref', '--format=%(refname) %(objectname)', from]);
    const moves = out
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' '))
      .filter(([ref]) => /^\d+-[\w-]+$/.test(ref.slice(from.length)))
      .map(([ref, s]) => `create ${repo.backupPrefix(to)}${ref.slice(from.length)} ${s}\ndelete ${ref} ${s}\n`);
    if (moves.length) await repo.git.run(['update-ref', '--stdin'], { input: moves.join(''), allowFail: true });
  });
}

/** The worktree that has `branch` checked out, if any. */
async function checkedOutIn(repo: Repo, branch: string): Promise<string | null> {
  const out = await repo.git.text(['worktree', 'list', '--porcelain'], { allowFail: true });
  for (const block of out.split('\n\n')) {
    if (block.split('\n').includes(`branch refs/heads/${branch}`)) return /^worktree (.*)$/m.exec(block)?.[1] ?? '?';
  }
  return null;
}

/**
 * Delete a local branch, after saving its tip under refs/legit/deleted/<branch>/<time>. The one
 * you're on is left first (see `leave`).
 */
export function deleteBranch(repo: Repo, req: { branch: string }): Promise<OpResult> {
  return guarded(repo, async () => {
    if (req.branch && (await repo.currentBranch()) === req.branch && (await localExists(repo, req.branch))) {
      await leave(repo, req.branch, new Set([req.branch]));
    }
    await deleteOne(repo, req.branch, await repo.currentBranch());
    repo.pruneLater();
  });
}

/** Local branches checked out in any worktree. */
async function checkedOut(repo: Repo): Promise<Set<string>> {
  const out = await repo.git.text(['worktree', 'list', '--porcelain'], { allowFail: true });
  return new Set([...out.matchAll(/^branch refs\/heads\/(.+)$/gm)].map((m) => m[1]));
}

/**
 * Switch away from `name` to delete it, uncommitted changes coming along: to the default branch (made
 * from the remote's when there's no local one), else the most recently committed other branch, else a
 * detached HEAD. None of `avoid`, nor one checked out elsewhere.
 */
async function leave(repo: Repo, name: string, avoid: Set<string>) {
  const git = repo.git;
  const busy = await checkedOut(repo);
  const free = (b: string) => !avoid.has(b) && !busy.has(b);
  let to: { args: string[]; name: string } | null = null;
  const base = await baseBranch(git, name, await repo.head());
  if (base) {
    const remote = (await remotes(repo)).find((r) => base.name.startsWith(`${r}/`));
    const local = remote ? base.name.slice(remote.length + 1) : base.name;
    if (await localExists(repo, local)) to = free(local) ? { args: [local], name: local } : null;
    else if (remote && !avoid.has(local)) to = { args: ['--track', '-c', local, `refs/remotes/${remote}/${local}`], name: local };
  }
  if (!to) {
    const out = await git.text(['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads/']);
    const other = out.split('\n').map((r) => r.replace(/^refs\/heads\//, '')).find((b) => b && b !== name && free(b));
    to = other ? { args: [other], name: other } : { args: ['--detach'], name: 'a detached HEAD' };
  }
  await switchTo(repo, to.args, to.name);
  repo.notes.unshift(`You're on ${to.name} now.`);
}

/** A branch left alone: the message says why in full, `why` in a few words. */
class Refused extends GitError {
  why: string;
  constructor(message: string, why: string) {
    super(message);
    this.why = why;
  }
}

async function deleteOne(repo: Repo, name: string, current: string | null) {
  const ref = `refs/heads/${name}`;
  const tip = name && (await sha(repo, ref));
  if (!tip) throw new Refused(`No local branch named ${name}.`, 'no such branch');
  if (current === name) throw new Refused(`You're on ${name}; switch to another branch to delete it.`, "you're on it");
  const other = await checkedOutIn(repo, name);
  if (other) throw new Refused(`${name} is checked out in ${other}, so it can't be deleted. Nothing was changed.`, `checked out in ${other}`);

  const saved = `${DELETED}/${name}/${uniqueTime()}`;
  await repo.git.run(['update-ref', '-m', `legit: backup before deleting ${name}`, saved, tip, '']);
  const r = await repo.git.run(['update-ref', '-m', 'legit: delete branch', '-d', ref, tip], { allowFail: true });
  if (r.code !== 0) {
    await repo.git.run(['update-ref', '-d', saved, tip], { allowFail: true });
    throw new Refused(`${name} changed while deleting it; nothing was changed. ${r.err.trim()}`, 'it changed meanwhile');
  }
  // Like `git branch -D`: a later branch of the same name shouldn't inherit its upstream.
  await repo.git.run(['config', '--remove-section', `branch.${name}`], { allowFail: true });
  repo.history.delete(name);
}

/** Run `one` on each item, keeping those it refused with why; refused when it refuses them all. */
async function each(items: unknown, one: (item: string) => Promise<string>, what: string, label = (item: string) => item) {
  const list = Array.isArray(items) ? [...new Set(items.filter((x): x is string => typeof x === 'string' && !!x))] : [];
  if (!list.length) throw new GitError(`Pick the ${what} to delete.`);
  const deleted: string[] = [];
  const skipped: DeleteBranchesResult['skipped'] = [];
  for (const item of list) {
    try {
      deleted.push(await one(item));
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      skipped.push({ name: label(item), why: e.why });
    }
  }
  if (!deleted.length) throw new GitError(`Nothing was deleted: ${skipped.map((s) => `${s.name} (${s.why})`).join(', ')}.`);
  return { deleted, skipped };
}

/**
 * Delete several local branches, each as `deleteBranch` does (the current one is left first). Those
 * checked out in another worktree are skipped, saying why.
 */
export async function deleteBranches(repo: Repo, req: { branches: string[] }): Promise<DeleteBranchesResult> {
  let result: Pick<DeleteBranchesResult, 'deleted' | 'skipped'> = { deleted: [], skipped: [] };
  const done = await guarded(repo, async () => {
    const here = await repo.currentBranch();
    const names = Array.isArray(req.branches) ? req.branches.filter((x): x is string => typeof x === 'string') : [];
    if (here && names.includes(here) && (await localExists(repo, here))) await leave(repo, here, new Set(names));
    const current = await repo.currentBranch();
    result = await each(req.branches, async (name) => (await deleteOne(repo, name, current), name), 'branches');
    repo.pruneLater();
  });
  return { ...done, ...result };
}

/** Remote names, longest first (a remote's name can contain a slash). */
export async function remotes(repo: Repo): Promise<string[]> {
  return (await repo.git.text(['remote'])).split('\n').filter(Boolean).sort((a, b) => b.length - a.length);
}

/** `refs/remotes/<remote>/<branch>` split into its remote and branch, if it names a remote. */
async function parseRemoteRef(repo: Repo, ref: string) {
  const remote = (await remotes(repo)).find((r) => ref?.startsWith(`refs/remotes/${r}/`));
  return remote ? { remote, branch: ref.slice(`refs/remotes/${remote}/`.length) } : null;
}

/**
 * Delete a branch on a remote, given its remote-tracking branch. Only what this repo has seen
 * goes: the push is leased on the remote-tracking branch, whose tip is first saved under
 * refs/legit/deleted.
 */
export function deleteRemoteBranch(repo: Repo, req: { ref: string }): Promise<OpResult> {
  return guarded(repo, async () => {
    await deleteRemoteOne(repo, req.ref);
    repo.pruneLater();
  });
}

/** Delete several branches on their remotes, each as `deleteRemoteBranch` does; those refused are skipped, saying why. */
export async function deleteRemoteBranches(repo: Repo, req: { refs: string[] }): Promise<DeleteBranchesResult> {
  let result: Pick<DeleteBranchesResult, 'deleted' | 'skipped'> = { deleted: [], skipped: [] };
  const done = await guarded(repo, async () => {
    result = await each(req.refs, (ref) => deleteRemoteOne(repo, ref), 'remote branches', (ref) => ref.replace(/^refs\/remotes\//, ''));
    repo.pruneLater();
  });
  return { ...done, ...result };
}

/** The remote answers, and has no branch `branch`: a lease on it fails as stale, though nothing moved. */
async function goneOnRemote(repo: Repo, remote: string, branch: string): Promise<boolean> {
  const r = await repo.git.run(['ls-remote', '--heads', remote, `refs/heads/${branch}`], { allowFail: true, timeout: 60_000 });
  return r.code === 0 && !r.out.toString().trim();
}

/** Returns `<remote>/<branch>`. */
async function deleteRemoteOne(repo: Repo, ref: string): Promise<string> {
  const parsed = await parseRemoteRef(repo, ref);
  if (!parsed) throw new Refused(`${ref} is not a remote branch.`, 'not a remote branch');
  const { remote, branch } = parsed;
  const tip = await sha(repo, ref);
  if (!tip) throw new Refused(`There's no ${remote}/${branch} here; fetch first. Nothing was deleted.`, 'not fetched');
  const saved = `${DELETED}/${branch}/${uniqueTime()}-${remote.replace(/[^\w-]+/g, '-')}`;
  await repo.git.run(['update-ref', '-m', `legit: backup before deleting ${remote}/${branch}`, saved, tip, '']);
  const r = await repo.git.run(
    ['push', `--force-with-lease=refs/heads/${branch}:${tip}`, remote, `:refs/heads/${branch}`],
    { allowFail: true, timeout: 120_000 },
  );
  if (r.code !== 0 && /stale info/i.test(r.err) && (await goneOnRemote(repo, remote, branch))) {
    // Deleted there already (and not pruned here): what's left is to forget it here too.
    await repo.git.run(['update-ref', '-d', ref, tip], { allowFail: true });
    return `${remote}/${branch}`;
  }
  if (r.code !== 0) {
    await repo.git.run(['update-ref', '-d', saved, tip], { allowFail: true });
    throw /stale info/i.test(r.err)
      ? new Refused(
          `${remote}/${branch} has commits you haven't fetched, so it wasn't deleted. Fetch and look at them first.\n${r.err.trim()}`,
          "it has commits you haven't fetched",
        )
      : new Refused(`Couldn't delete ${remote}/${branch}; nothing was deleted.\n${r.err.trim()}`, 'the push failed');
  }
  return `${remote}/${branch}`;
}

/**
 * Make `branch` track `name` on `remote` (`git branch --set-upstream-to`). One not fetched, or
 * not on the remote yet, is set in config the same way, and pushing publishes the branch there.
 */
export function setUpstream(repo: Repo, req: { branch: string; remote: string; name: string }): Promise<OpResult> {
  return guarded(repo, async () => {
    if (!req.branch || !(await localExists(repo, req.branch))) throw new GitError(`No local branch named ${req.branch}.`);
    if (!req.remote || !(await remotes(repo)).includes(req.remote)) throw new GitError(`No remote named ${req.remote}.`);
    const name = await validName(repo, req.name);
    const tracking = `refs/remotes/${req.remote}/${name}`;
    const config = (key: string, value: string) => repo.git.run(['config', `branch.${req.branch}.${key}`, value], { allowFail: true });
    let r;
    if (await sha(repo, tracking)) r = await repo.git.run(['branch', `--set-upstream-to=${tracking}`, req.branch], { allowFail: true });
    else {
      r = await config('remote', req.remote);
      if (r.code === 0) r = await config('merge', `refs/heads/${name}`);
    }
    if (r.code !== 0) throw new GitError(`Couldn't set what ${req.branch} tracks.\n${r.err.trim()}`);
  });
}

/** Stop `branch` tracking anything (`git branch --unset-upstream`). */
export function unsetUpstream(repo: Repo, req: { branch: string }): Promise<OpResult> {
  return guarded(repo, async () => {
    if (!req.branch || !(await localExists(repo, req.branch))) throw new GitError(`No local branch named ${req.branch}.`);
    const r = await repo.git.run(['branch', '--unset-upstream', req.branch], { allowFail: true });
    if (r.code !== 0) throw new GitError(/no upstream/i.test(r.err) ? `${req.branch} doesn't track a branch.` : r.err.trim());
  });
}

/** How far branches were from their upstreams (`upstream:track`), by `<history> <sha> <upstream sha>`: it only depends on those. */
const tracks = new WeakMap<Git, Map<string, string>>();
const TRACKS_KEPT = 5000;

/** Changes when deepening a shallow clone (or grafts) changes what history a commit has. */
async function historyStamp(git: Git) {
  const files = ['shallow', 'info/grafts'].map((f) => stat(join(git.commonDir, f)).then((st) => `${st.size}:${st.mtimeMs}`, () => '-'));
  return (await Promise.all(files)).join(' ');
}

/** Every local and remote-tracking branch's tip, by full name, from one `for-each-ref`. */
async function branchTips(git: Git): Promise<Map<string, string>> {
  const out = await git.text(['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads', 'refs/remotes']);
  return new Map(out.split('\n').map((line) => line.split('\0') as [string, string]));
}

/** `upstream`'s tip, or null when it's gone; one outside refs/heads and refs/remotes (a fetch refspec of its own) is looked up alone. */
const tipOf = (git: Git, tips: Map<string, string>, upstream: string) =>
  tips.get(upstream) ?? (/^refs\/(heads|remotes)\//.test(upstream) ? null : git.resolve(upstream));

/**
 * Local branches, most recently committed first. Counting how far each is from its upstream is
 * most of the work, so git only counts the pairs of tips it hasn't counted before, all at once.
 */
export async function localBranches(repo: Repo): Promise<BranchInfo[]> {
  const git = repo.git;
  const [out, all, stamp] = await Promise.all([
    git.text([
      'for-each-ref', '--sort=-committerdate',
      '--format=%(refname)%00%(objectname)%00%(subject)%00%(committerdate:unix)%00%(upstream)%00%(upstream:short)%00%(worktreepath)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(HEAD)',
      'refs/heads',
    ]),
    branchTips(git),
    historyStamp(git),
  ]);
  const rows = await Promise.all(
    out.split('\n').filter(Boolean).map(async (line) => {
      const [ref, sha, subject, time, upstream, short, worktree, remote, remoteRef, head] = line.split('\0');
      const tip = upstream ? await tipOf(git, all, upstream) : null;
      return { ref, sha, subject, time, upstream, tip, short, worktree, remote, remoteRef, head };
    }),
  );
  let known = tracks.get(git);
  if (!known) tracks.set(git, (known = new Map()));
  const key = (sha: string, tip: string) => `${stamp} ${sha} ${tip}`;

  const track = new Map<string, string>();
  const missing = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const t = r.tip ? known.get(key(r.sha, r.tip)) : undefined;
    if (t !== undefined) track.set(r.ref, t);
    else if (r.tip) missing.set(r.ref, r);
  }
  if (missing.size) {
    const counted = await git.text([
      'for-each-ref', '--format=%(refname)%00%(objectname)%00%(upstream:track,nobracket)',
      ...(missing.size > rows.length / 2 ? ['refs/heads'] : missing.keys()),
    ]);
    // Git reads both tips again to count: a count is kept only if neither moved meanwhile, so it's theirs.
    const after = await branchTips(git);
    for (const line of counted.split('\n')) {
      const [ref, sha, t = ''] = line.split('\0');
      const r = missing.get(ref);
      if (!r) continue;
      track.set(ref, t);
      if (sha === r.sha && after.get(ref) === r.sha && (await tipOf(git, after, r.upstream)) === r.tip) {
        known.set(key(r.sha, r.tip!), t);
        if (known.size > TRACKS_KEPT) known.delete(known.keys().next().value!);
      }
    }
  }

  return rows.map((r) => {
    const here = r.head === '*';
    const tracking = r.remote && r.remote !== '.' && r.remoteRef.startsWith('refs/heads/') ? { remote: r.remote, branch: r.remoteRef.slice('refs/heads/'.length) } : null;
    const t = r.upstream && !r.tip ? 'gone' : track.get(r.ref);
    return {
      name: r.ref.slice('refs/heads/'.length), sha: r.sha, subject: r.subject, time: Number(r.time), upstream: r.short || null, tracking,
      track: t || null, current: here, worktree: !here && r.worktree ? r.worktree : null,
    };
  });
}

/** Commits' subjects and committer times (as `for-each-ref` gives them), by SHA: they never change. */
const details = new WeakMap<Git, Map<string, { subject: string; time: number }>>();
const DETAILS_KEPT = 200_000;

/**
 * Remote-tracking branches (not `<remote>/HEAD`) that no local branch tracks or shares a name with,
 * or all of them, most recently committed first. Reading tens of thousands of commits' subjects
 * takes most of the time, so only those not read before are.
 */
export async function remoteBranches(repo: Repo, all = false): Promise<RemoteBranchInfo[]> {
  const git = repo.git;
  const [out, locals, names] = await Promise.all([
    git.text(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/remotes']),
    git.text(['for-each-ref', '--format=%(refname:short)%00%(upstream)', 'refs/heads']),
    remotes(repo),
  ]);
  let known = details.get(git);
  if (!known) details.set(git, (known = new Map()));
  const refs = out
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\0'))
    .filter(([, , symref]) => !symref)
    .map(([ref, sha]) => ({ ref, sha }));
  const missing = refs.filter((r) => !known.has(r.sha));
  if (missing.length) {
    const read = await git.text([
      'for-each-ref', '--format=%(refname)%00%(objectname)%00%(subject)%00%(committerdate:unix)',
      ...(missing.length > 1000 ? ['refs/remotes'] : missing.map((r) => r.ref)),
    ]);
    const now = new Map<string, string>();
    for (const line of read.split('\n')) {
      const [ref, sha, subject, time] = line.split('\0');
      if (!sha) continue;
      known.set(sha, { subject, time: Number(time) });
      now.set(ref, sha);
    }
    // One that moved meanwhile is listed where it is now.
    for (const r of missing) if (!known.has(r.sha) && now.has(r.ref)) r.sha = now.get(r.ref)!;
  }
  const local = new Set<string>();
  for (const line of locals.split('\n').filter(Boolean)) {
    const [name, upstream] = line.split('\0');
    local.add(name);
    if (upstream) local.add(upstream);
  }
  const list: RemoteBranchInfo[] = [];
  for (const { ref, sha } of refs) {
    const remote = names.find((r) => ref.startsWith(`refs/remotes/${r}/`));
    const d = known.get(sha);
    if (!remote || !d) continue;
    const name = ref.slice(`refs/remotes/${remote}/`.length);
    if (name === 'HEAD' || (!all && (local.has(ref) || local.has(name)))) continue;
    list.push({ ref, remote, name, sha, subject: d.subject, time: d.time });
  }
  while (known.size > Math.max(DETAILS_KEPT, 2 * refs.length)) known.delete(known.keys().next().value!);
  // As `--sort=-committerdate` does: ties by name.
  return list.sort((a, b) => b.time - a.time || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

/** Create a local branch tracking a remote one and switch to it (`git switch --track`). */
export function checkoutRemote(repo: Repo, req: { ref: string; stash?: boolean }): Promise<OpResult> {
  return guarded(repo, async () => {
    const parsed = await parseRemoteRef(repo, req.ref);
    if (!parsed || !(await sha(repo, req.ref))) throw new GitError(`No remote branch ${req.ref}; fetch and try again.`);
    const name = await validName(repo, parsed.branch);
    if (await localExists(repo, name)) throw new GitError(`A local branch named ${name} already exists; switch to it instead.`);
    await switchTo(repo, ['-c', name, '--track', req.ref], name, req.stash);
  });
}

/** Branches deleted by legit, newest first. */
export async function deletedBranches(repo: Repo): Promise<DeletedBranch[]> {
  const out = await repo.git.text([
    'for-each-ref', '--format=%(refname)%00%(objectname)%00%(subject)', DELETED,
  ]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line): DeletedBranch | null => {
      const [ref, sha, subject] = line.split('\0');
      const slash = ref.lastIndexOf('/');
      const m = /^(\d+)(?:-([\w-]+))?$/.exec(ref.slice(slash + 1));
      const name = ref.slice(DELETED.length + 1, slash);
      return m && name ? { ref, name, sha, subject, time: Number(m[1]), remote: m[2] ?? null } : null;
    })
    .filter((d): d is DeletedBranch => !!d)
    .sort((a, b) => b.time - a.time);
}

/**
 * Recreate a deleted branch (as `name`, or its old name) at its saved tip. Creating the branch
 * and removing the saved ref is one transaction, and refuses if the branch exists.
 */
export function restoreBranch(repo: Repo, req: { ref: string; name?: string }): Promise<OpResult> {
  return guarded(repo, async () => {
    const d = (await deletedBranches(repo)).find((x) => x.ref === req.ref);
    if (!d) throw new GitError('That deleted branch is no longer there; refresh.');
    const name = await validName(repo, req.name || d.name);
    if (await localExists(repo, name)) throw new GitError(`A branch named ${name} already exists. Nothing was changed.`);
    const r = await repo.git.run(['update-ref', '-m', 'legit: restore deleted branch', '--stdin'], {
      input: `create refs/heads/${name} ${d.sha}\ndelete ${d.ref} ${d.sha}\n`,
      allowFail: true,
    });
    if (r.code !== 0) throw new GitError(`Couldn't restore ${name}; nothing was changed.\n${r.err.trim()}`);
  });
}
