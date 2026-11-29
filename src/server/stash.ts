// Stashes: leave uncommitted changes on a branch and bring them back later. A stash is applied
// when it can't conflict, or, when asked, with conflicts to resolve in the conflict view (see
// sync.ts). Before an entry leaves the stash list (pop or drop) its commit is saved under
// refs/legit/stashes, so a dropped stash can always be applied again.

import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { CommitDiff, DroppedStash, OpResult, StashEntry, Stashes } from '../shared/types.ts';
import { DIFF_ARGS, parseDiff, sortFiles } from './diff.ts';
import { type Git, GitError, toUtf8 } from './git.ts';
import type { Repo } from './repo.ts';
import { mergeIntoWork } from './carry.ts';
import { type StashNote, changedPaths, removeStashNote, unmergedPaths, writeStashNote } from './sync.ts';

export const DROPPED = 'refs/legit/stashes';
/** Our stash message is `legit: on <branch>`; git puts `On <branch>: ` in front. */
const OURS = /: legit: on ([^:]+)$/;

let lastTime = 0;
const uniqueTime = () => (lastTime = Math.max(Date.now(), lastTime + 1));

/** The stash list, newest first. */
async function list(git: Git): Promise<{ sha: string; message: string; time: number }[]> {
  const read = async () =>
    (await git.text(['stash', 'list', '--format=%H%x00%gs%x00%ct'], { allowFail: true }))
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, message, time] = line.split('\0');
        return { sha, message, time: Number(time) * 1000 };
      });
  // The list is refs/stash's reflog: the state asks for it on every refresh, and it's read again only once that changes.
  const [stamp, top] = await Promise.all([git.reflogStamp('refs/stash'), git.readRef('refs/stash')]);
  return stamp && top !== undefined ? git.memo(`stash-list ${stamp} ${top}`, read, true) : read();
}

type Paths = { tracked: string[]; untracked: string[] };

/** Stashes whose paths are wanted, by git: those asked for together (listing hundreds) are read by one git. */
const wanted = new WeakMap<Git, Map<string, PromiseWithResolvers<Paths>>>();

/** Paths a stash touches (byte strings): tracked changes from its base, and its untracked files. */
function stashPaths(git: Git, sha: string): Promise<Paths> {
  return git.memo(`stash-paths ${sha}`, () => {
    let batch = wanted.get(git);
    if (!batch) {
      const b = (batch = new Map());
      wanted.set(git, b);
      setImmediate(() => {
        wanted.delete(git);
        readStashPaths(git, b);
      });
    }
    let w = batch.get(sha);
    if (!w) batch.set(sha, (w = Promise.withResolvers<Paths>()));
    return w.promise;
  });
}

/**
 * Read the paths of the stashes in `batch` with one `diff-tree --stdin`: for each, its working
 * tree's and its index's changes from its base, and its untracked files (a commit without parents,
 * so `--root` lists them all). Each diff starts with the commit it's of (`--always`, even when
 * empty), which says where the one before it ends.
 */
async function readStashPaths(git: Git, batch: Map<string, PromiseWithResolvers<Paths>>) {
  const lines: { line: string; head: string; sha: string; kind: 'tracked' | 'untracked' }[] = [];
  try {
    const commits = await git.loadCommits([...batch.keys()]);
    for (const [k, sha] of [...batch.keys()].entries()) {
      const [base, index, untracked] = commits[k].parents;
      if (!index) {
        batch.get(sha)!.reject(new GitError(`${sha.slice(0, 7)} is not a stash.`));
        batch.delete(sha);
        continue;
      }
      lines.push({ line: `${sha} ${base}`, head: sha, sha, kind: 'tracked' }, { line: `${index} ${base}`, head: index, sha, kind: 'tracked' });
      if (untracked) lines.push({ line: untracked, head: untracked, sha, kind: 'untracked' });
    }
    if (!lines.length) return;
    const out = (
      await git.run(['diff-tree', '--stdin', '--root', '--always', '-r', '-z', '--name-only', '--no-renames'], {
        input: lines.map((l) => l.line).join('\n') + '\n',
      })
    ).out.toString('latin1').split('\0');
    const got = new Map([...batch.keys()].map((sha) => [sha, { tracked: new Set<string>(), untracked: [] as string[] }]));
    let at = 0;
    for (const [k, l] of lines.entries()) {
      if (out[at] !== l.head) throw new Error(`diff-tree listed ${out[at]} for ${l.head}`);
      const next = lines[k + 1]?.head;
      for (at++; at < out.length && out[at] !== next && out[at] !== ''; at++) {
        if (l.kind === 'tracked') got.get(l.sha)!.tracked.add(out[at]);
        else got.get(l.sha)!.untracked.push(out[at]);
      }
    }
    for (const [sha, p] of got) batch.get(sha)!.resolve({ tracked: [...p.tracked], untracked: p.untracked });
  } catch {
    // Each one alone, failing on its own.
    for (const [sha, w] of batch) readOneStash(git, sha).then(w.resolve, w.reject);
  }
}

async function readOneStash(git: Git, sha: string): Promise<Paths> {
  const c = await git.commit(sha);
  if (c.parents.length < 2) throw new GitError(`${sha.slice(0, 7)} is not a stash.`);
  const names = async (args: string[]) =>
    (await git.run(args)).out.toString('latin1').split('\0').filter(Boolean);
  const [worktree, index, untracked] = await Promise.all([
    names(['diff-tree', '-r', '-z', '--name-only', '--no-renames', c.parents[0], sha]),
    names(['diff-tree', '-r', '-z', '--name-only', '--no-renames', c.parents[0], c.parents[1]]),
    c.parents[2] ? names(['ls-tree', '-r', '-z', '--name-only', c.parents[2]]) : [],
  ]);
  return { tracked: [...new Set([...worktree, ...index])], untracked };
}

async function entry(git: Git, s: { sha: string; message: string; time: number }): Promise<StashEntry> {
  const { tracked, untracked } = await stashPaths(git, s.sha);
  const branch = OURS.exec(s.message)?.[1] ?? null;
  return { ...s, branch, legit: branch !== null, files: [...tracked, ...untracked].map(toUtf8) };
}

/** The newest stash legit made when leaving `branch`, if any. */
export async function stashFor(git: Git, branch: string | null): Promise<StashEntry | null> {
  if (!branch || (await git.readRef('refs/stash')) === null) return null;
  const s = (await list(git)).find((x) => OURS.exec(x.message)?.[1] === branch);
  return s ? entry(git, s) : null;
}

/** Every stash, plus the dropped ones that are kept under refs/legit/stashes. */
export async function stashes(git: Git): Promise<Stashes> {
  const entries = await Promise.all((await list(git)).map((s) => entry(git, s)));
  const out = await git.text(['for-each-ref', '--sort=-refname', '--format=%(refname)%00%(objectname)%00%(subject)', DROPPED]);
  const dropped = out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref, sha, message] = line.split('\0');
      const m = /^(\d+)-(\w+)$/.exec(ref.slice(DROPPED.length + 1));
      return m && { ref, sha, message, time: Number(m[1]), label: m[2] };
    })
    .filter((d): d is DroppedStash => !!d);
  return { entries, dropped };
}

/**
 * `git stash push --include-untracked`, labelled with the branch the changes were made on.
 * Returns the new stash's SHA, or null when there was nothing to stash.
 */
export async function stashPush(git: Git, branch: string | null): Promise<string | null> {
  const top = () => git.resolve('refs/stash');
  const before = await top();
  const label = branch ? `legit: on ${branch}` : 'legit: detached HEAD';
  const r = await git.run(['stash', 'push', '--include-untracked', '-m', label], { allowFail: true });
  if (r.code !== 0) throw new GitError(`Couldn't stash your changes; nothing was changed.\n${r.err.trim()}`);
  const after = await top();
  return after && after !== before ? after : null;
}

/**
 * Refuse unless stash `sha` can be applied: no unresolved conflicts, no uncommitted changes to
 * the files it touches, and none of its files already on disk where it would create them.
 * Returns the files where its changes would conflict with HEAD's (checked in memory with
 * `git merge-tree`).
 */
/** Files with uncommitted changes that stash `sha` changes too. */
async function overlapping(git: Git, sha: string): Promise<string[]> {
  const { tracked, untracked } = await stashPaths(git, sha);
  await git.run(['update-index', '-q', '--refresh'], { allowFail: true });
  const status = (await git.run(['status', '--porcelain', '-z', '--untracked-files=no', '--no-renames'])).out
    .toString('latin1')
    .split('\0')
    .filter(Boolean)
    .map((e) => e.slice(3));
  const mine = new Set([...tracked, ...untracked]);
  return status.filter((p) => mine.has(p));
}

async function checkApply(git: Git, sha: string): Promise<string[]> {
  const c = await git.commit(sha);
  const { tracked, untracked } = await stashPaths(git, sha);
  const unmerged = await git.text(['ls-files', '-u']);
  if (unmerged) throw new GitError('There are unresolved conflicts in the index. Nothing was changed.');

  const overlap = await overlapping(git, sha);
  if (overlap.length) {
    throw new GitError(
      `The stash and your uncommitted changes both change ${overlap.map(toUtf8).join(', ')}, in ways that can't be merged. Nothing was changed; the stash is kept. Commit yours, or put them aside with Stash all, then restore this one.`,
    );
  }
  const mine = new Set([...tracked, ...untracked]);

  // Files the stash would create must not exist yet (untracked, ignored, or tracked here).
  const head = (await git.headState()).head ?? '';
  const indexed = new Set<string>();
  const paths = [...mine];
  for (let i = 0; i < paths.length; i += 500) {
    const chunk = paths.slice(i, i + 500).map((p) => Buffer.from(p, 'latin1').toString('utf8'));
    const out = await git.run(['--literal-pathspecs', 'ls-files', '-z', '--cached', '--', ...chunk]);
    for (const p of out.out.toString('latin1').split('\0')) if (p) indexed.add(p);
  }
  const inTheWay = [
    ...untracked.filter((p) => indexed.has(p) || onDisk(git.root, p)),
    ...tracked.filter((p) => !indexed.has(p) && onDisk(git.root, p)),
  ];
  if (inTheWay.length) {
    throw new GitError(
      `The stash would create files that already exist: ${[...new Set(inTheWay)].map(toUtf8).join(', ')}. Move them away first. Nothing was changed.`,
    );
  }

  if (!head || head === c.parents[0]) return [];
  const r = await git.run(
    // -z: paths as they are, not quoted.
    ['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', `--merge-base=${c.parents[0]}`, head, sha],
    { allowFail: true },
  );
  if (r.code === 1) {
    const files = [...new Set(r.out.toString('latin1').split('\0').filter(Boolean).slice(1))];
    return files.length ? files : tracked;
  }
  if (r.code !== 0) throw new GitError(`Couldn't check the stash against this branch; nothing was changed.\n${r.err.trim()}`);
  return [];
}

/** The refusal for a stash that conflicts with HEAD in `files`; the UI offers to go ahead anyway. */
const conflicts = (files: string[], pop: boolean) =>
  new GitError(
    `The stash conflicts with this branch in: ${files.map(toUtf8).join(', ')}. Nothing was changed; the stash is kept. ` +
      `${pop ? 'Restore' : 'Apply'} it anyway to resolve the conflicts here?`,
    'stash-conflicts',
  );

function onDisk(root: string, path: string) {
  try {
    lstatSync(join(root, Buffer.from(path, 'latin1').toString('utf8')));
    return true;
  } catch {
    return false;
  }
}

/** Apply stash `sha` if it can't conflict (see `checkApply`). */
export async function applyStash(git: Git, sha: string) {
  const clashes = await checkApply(git, sha);
  if (clashes.length) throw conflicts(clashes, false);
  await applyClean(git, sha);
}

/**
 * Apply stash `sha`, which `checkApply` passed. The index is restored too when the stash was made
 * on the current commit (it then can't fail); otherwise everything comes back as changes.
 */
async function applyClean(git: Git, sha: string) {
  const c = await git.commit(sha);
  const head = (await git.headState()).head ?? '';
  const index = head === c.parents[0] ? ['--index'] : [];
  const r = await git.run(['stash', 'apply', ...index, sha], { allowFail: true });
  const unmerged = await git.text(['ls-files', '-u']);
  if (r.code !== 0 || unmerged) {
    throw new GitError(
      `Git couldn't apply the stash cleanly; it's kept, so nothing is lost. Look at your working tree.\n${(r.err + r.out.toString('utf8')).trim()}`,
    );
  }
}

/**
 * Apply stash `sha` and, with `pop`, remove it from the list. One that conflicts with HEAD is
 * refused unless `anyway`: then it's applied with `git stash apply` (no `--index`: it was made on
 * another commit), which leaves conflict markers and unmerged entries, and a note says so (see
 * sync.ts) for the conflict view to finish or abort. A popped one is removed from the list even
 * then, so it's kept under refs/legit/stashes, and aborting puts it back.
 */
export async function restoreStash(git: Git, sha: string, pop: boolean, anyway: boolean) {
  // Uncommitted changes to the same files: merged in, unless they conflict.
  if ((await overlapping(git, sha)).length && !(await git.text(['ls-files', '-u'])) && (await mergeIntoWork(git, sha))) {
    if (pop) await dropEntry(git, sha, 'pop');
    return;
  }
  const clashes = await checkApply(git, sha);
  if (clashes.length && !anyway) throw conflicts(clashes, pop);
  if (!clashes.length) {
    await applyClean(git, sha);
    if (pop) await dropEntry(git, sha, 'pop');
    return;
  }
  const { tracked, untracked } = await stashPaths(git, sha);
  const message = await git.text(['log', '-1', '--format=%s', sha, '--']);
  const before = new Set(await changedPaths(git));
  const note: StashNote = { sha, message, pop: false, kept: null, tracked, untracked };
  await writeStashNote(git, note);
  const r = await git.run(['stash', 'apply', sha], { allowFail: true });
  if (!(await unmergedPaths(git)).size) {
    await removeStashNote(git);
    if (r.code !== 0) {
      throw new GitError(`Git couldn't apply the stash; it's kept, so nothing is lost. Look at your working tree.\n${(r.err + r.out.toString('utf8')).trim()}`);
    }
    if (pop) await dropEntry(git, sha, 'pop');
    return;
  }
  // What git changed, renamed files included, for an abort to put back.
  const created = new Set(untracked);
  note.tracked = [...new Set([...tracked, ...(await changedPaths(git)).filter((p) => !before.has(p) && !created.has(p))])];
  await writeStashNote(git, note);
  if (pop) await writeStashNote(git, { ...note, pop, kept: await dropEntry(git, sha, 'pop') });
}

/** Save `sha` under refs/legit/stashes/<time>-<label>, kept for two weeks (see retention.ts; pruned after the operation). Returns the ref. */
async function keep(git: Git, sha: string, label: string) {
  const ref = `${DROPPED}/${uniqueTime()}-${label}`;
  await git.run(['update-ref', '-m', `legit: keep stash before ${label}`, ref, sha, '']);
  return ref;
}

/**
 * Remove stash `sha` from the stash list, after saving it under refs/legit/stashes. The stash
 * list is addressed by position, so anything else that left it meanwhile is saved too.
 */
export async function dropEntry(git: Git, sha: string, label: string) {
  const before = await list(git);
  const n = before.findIndex((s) => s.sha === sha);
  if (n < 0) throw new GitError('That stash is no longer in the stash list; refresh.');
  const kept = await keep(git, sha, label);
  const r = await git.run(['stash', 'drop', '-q', `stash@{${n}}`], { allowFail: true });
  const after = new Set((await list(git)).map((s) => s.sha));
  for (const s of before) if (s.sha !== sha && !after.has(s.sha)) await keep(git, s.sha, label);
  if (r.code !== 0 || after.has(sha)) throw new GitError(`Couldn't remove the stash from the list; it's still there.\n${r.err.trim()}`);
  return kept;
}

const done = async (repo: Repo): Promise<OpResult> => ({ state: await repo.state(), renamed: {}, focus: [] });

/** A SHA from the stash list, or a dropped stash kept by legit. */
async function known(git: Git, sha: string, dropped = false) {
  if ((await list(git)).some((s) => s.sha === sha)) return;
  if (dropped) {
    const kept = await git.text(['for-each-ref', '--format=%(objectname)', DROPPED]);
    if (kept.split('\n').includes(sha)) return;
  }
  throw new GitError('That stash is no longer there; refresh.');
}

function guarded(repo: Repo, fn: () => Promise<void>, opts?: { follow?: boolean }): Promise<OpResult> {
  return repo.exclusive(async () => {
    const why = repo.blocked();
    if (why) throw new GitError(why);
    await fn();
    // What left the stash list is kept under refs/legit/stashes: old ones go once things are quiet.
    repo.pruneLater();
    return done(repo);
  }, opts);
}

/**
 * Stash all uncommitted changes (untracked files included). Git leaves submodules as they are
 * (what's checked out in one isn't stashed), and so does this: they don't follow the index back.
 */
export function stash(repo: Repo): Promise<OpResult> {
  return guarded(
    repo,
    async () => {
      if (await stashPush(repo.git, await repo.currentBranch())) return;
      if (await submodulesChanged(repo.git)) {
        throw new GitError("Only submodules have changes, and git doesn't stash those: commit or stash them in the submodule.");
      }
      throw new GitError('There are no changes to stash.');
    },
    { follow: false },
  );
}

/** Some submodule has changes (another commit checked out, or changes inside it), as `git status` says. */
async function submodulesChanged(git: Git): Promise<boolean> {
  const r = await git.run(['status', '--porcelain=v2', '-z', '--untracked-files=no'], { allowFail: true, env: { GIT_OPTIONAL_LOCKS: '0' } });
  // `1 XY S<c><m><u> …`: a submodule's entry.
  return r.out.toString('latin1').split('\0').some((e) => /^[12] .. S/.test(e));
}

/** Apply a stash and keep it (also works for a dropped one). With `conflicts`, even one that conflicts. */
export function stashApply(repo: Repo, req: { sha: string; conflicts?: boolean }): Promise<OpResult> {
  return guarded(repo, async () => {
    await known(repo.git, req.sha, true);
    await restoreStash(repo.git, req.sha, false, req.conflicts === true);
  });
}

/** Apply a stash, then remove it from the list. With `conflicts`, even one that conflicts. */
export function stashPop(repo: Repo, req: { sha: string; conflicts?: boolean }): Promise<OpResult> {
  return guarded(repo, async () => {
    await known(repo.git, req.sha);
    await restoreStash(repo.git, req.sha, true, req.conflicts === true);
  });
}

/** Remove a stash from the list; it stays under refs/legit/stashes. */
export function stashDrop(repo: Repo, req: { sha: string }): Promise<OpResult> {
  return guarded(repo, async () => {
    await known(repo.git, req.sha);
    await dropEntry(repo.git, req.sha, 'drop');
  });
}

/** Put back changes stashed by a switch that then failed (HEAD hasn't moved, so this is clean). */
export async function unstash(git: Git, sha: string) {
  await applyStash(git, sha);
  await dropEntry(git, sha, 'pop');
}

/**
 * What a stash holds, as one diff keyed `key`: its tracked changes (the stash commit against
 * the commit it was made on, so staged and unstaged together) followed by its untracked files.
 */
export async function stashDiff(git: Git, sha: string, key: string): Promise<CommitDiff> {
  const c = await git.commit(sha);
  if (c.parents.length < 2) throw new GitError(`${sha.slice(0, 7)} is not a stash.`);
  const [tracked, untracked] = await Promise.all([
    git.run(['diff-tree', ...DIFF_ARGS, c.parents[0], sha]),
    c.parents[2] ? git.run(['diff-tree', ...DIFF_ARGS, git.emptyTree, c.parents[2]]) : null,
  ]);
  const d = parseDiff(tracked.out.toString('latin1'), key);
  if (untracked) d.files.push(...parseDiff(untracked.out.toString('latin1'), key).files.map((f) => ({ ...f, untracked: true })));
  sortFiles(d.files);
  return d;
}
