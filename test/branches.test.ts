import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { test } from 'node:test';
import {
  checkoutRemote, createBranch, deleteBranch, deleteBranches, deleteRemoteBranch, deleteRemoteBranches, deletedBranches, localBranches,
  remoteBranches, renameBranch, restoreBranch, setUpstream, unsetUpstream,
} from '../src/server/branches.ts';
import { Repo } from '../src/server/repo.ts';
import type { BranchInfo } from '../src/shared/types.ts';
import { abortOp } from '../src/server/sync.ts';
import { setup } from './util.ts';

const t = setup();
const { git, commit, write, read } = t;
const A = { name: 'Ann', email: 'ann@x.org' };
const dir = () => t.dir;

test('create a branch from HEAD or an older commit, switching to it or not', async () => {
  const base = commit('base', { f: '1\n2\n3\n' });
  commit('a', { f: '1\n2\nthree\n' });
  const repo = await Repo.open(dir());
  let st = (await createBranch(repo, { name: 'feature' })).state;
  assert.equal(st.branch, 'feature');
  assert.equal(git('rev-parse', 'feature'), git('rev-parse', 'main'));

  st = (await createBranch(repo, { name: 'old', from: base, checkout: false })).state;
  assert.equal(st.branch, 'feature');
  assert.equal(git('rev-parse', 'old'), base);

  await assert.rejects(createBranch(repo, { name: 'old' }), /already exists/);
  await assert.rejects(createBranch(repo, { name: 'bad name' }), /not a valid branch name/);
  await assert.rejects(createBranch(repo, { name: '@{-1}' }), /not a valid branch name/);
  await assert.rejects(createBranch(repo, { name: '-x' }), /not a valid branch name/);
  await assert.rejects(createBranch(repo, { name: ' ' }), /needs a name/);
  assert.equal(git('rev-parse', 'old'), base);

  // From an older commit with another version of a changed file: the changes come along, merged onto it, staged ones staged.
  write('f', 'one\n2\nthree\n');
  git('add', 'f');
  const r = await createBranch(repo, { name: 'older', from: base });
  assert.equal(r.state.branch, 'older');
  assert.match(r.note ?? '', /came along/);
  assert.equal(read('f'), 'one\n2\n3\n');
  assert.equal(git('diff', '--cached', '--name-only'), 'f');
  assert.equal(git('diff', '--name-only'), '');
  assert.equal(git('stash', 'list'), '');

  // Leaving them on the current branch stashes them first.
  st = (await createBranch(repo, { name: 'older2', from: base, stash: true })).state;
  assert.equal(st.branch, 'older2');
  assert.equal(read('f'), '1\n2\n3\n');
  assert.match(git('stash', 'list', '--format=%gs'), /legit: on older$/);
});

test('rename a branch: undo history and backups follow it', async () => {
  commit('base', { f: '1\n' });
  const a = commit('a', { f: '2\n' });
  git('branch', 'taken');
  const repo = await Repo.open(dir());
  await repo.edit({ sha: a, subject: 'A', body: '', author: A, coauthors: [] });
  assert.equal((await repo.backups()).length, 1);

  await assert.rejects(renameBranch(repo, { from: 'main', to: 'taken' }), /already exists/);
  await assert.rejects(renameBranch(repo, { from: 'main', to: 'no..dots' }), /not a valid/);
  await assert.rejects(renameBranch(repo, { from: 'nope', to: 'x' }), /No local branch/);
  const st = (await renameBranch(repo, { from: 'main', to: 'trunk' })).state;
  assert.equal(st.branch, 'trunk');
  assert.equal(st.canUndo, true);
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/legit/backups/main'), '');
  const backups = await repo.backups();
  assert.equal(backups.length, 1);
  assert.equal(backups[0].sha, a);
  await repo.undo();
  assert.equal(git('rev-parse', 'trunk'), a);
});

test('delete a branch: saves the tip, and can bring it back', async () => {
  commit('base', { f: '1\n' });
  git('switch', '-q', '-c', 'feature');
  const tip = commit('feature work', { g: '1\n' });
  git('switch', '-q', 'main');
  git('config', 'branch.feature.remote', 'origin');
  const repo = await Repo.open(dir());

  await assert.rejects(deleteBranch(repo, { branch: 'nope' }), /No local branch/);
  await deleteBranch(repo, { branch: 'feature' });
  assert.equal(git('branch', '--list', 'feature'), '');
  assert.throws(() => git('config', '--get', 'branch.feature.remote'));
  const deleted = await deletedBranches(repo);
  assert.equal(deleted.length, 1);
  assert.deepEqual([deleted[0].name, deleted[0].sha, deleted[0].subject, deleted[0].remote], ['feature', tip, 'feature work', null]);
  assert.match(deleted[0].ref, /^refs\/legit\/deleted\/feature\/\d{13}$/);
  // The existing restore (which moves HEAD) can't be pointed at it.
  await assert.rejects(repo.restore({ ref: deleted[0].ref }), /Not a legit backup/);

  // A branch of the same name now exists: restoring refuses, or takes a new name.
  git('branch', 'feature');
  await assert.rejects(restoreBranch(repo, { ref: deleted[0].ref }), /already exists/);
  assert.equal(git('rev-parse', 'feature'), git('rev-parse', 'main'));
  await restoreBranch(repo, { ref: deleted[0].ref, name: 'feature-old' });
  assert.equal(git('rev-parse', 'feature-old'), tip);
  assert.deepEqual(await deletedBranches(repo), []);
  await assert.rejects(restoreBranch(repo, { ref: deleted[0].ref }), /no longer there/);

  // Branches checked out in another worktree are left alone.
  const wt = t.tmp('legit-wt-');
  git('worktree', 'add', '-q', wt, 'feature-old');
  await assert.rejects(deleteBranch(repo, { branch: 'feature-old' }), /checked out in/);
  assert.equal(git('rev-parse', 'feature-old'), tip);
});

test("delete the branch you're on: it switches to the default branch first, uncommitted changes coming along", async () => {
  const base = commit('base', { f: '1\n' });
  git('switch', '-q', '-c', 'feature');
  const tip = commit('feature work', { g: '1\n' });
  write('f', 'mine\n');
  write('new', 'untracked\n');
  const repo = await Repo.open(dir());

  const r = await deleteBranch(repo, { branch: 'feature' });
  assert.equal(r.state.branch, 'main');
  assert.match(r.note ?? '', /You're on main now/);
  assert.equal(git('branch', '--list', 'feature'), '');
  assert.equal(read('f'), 'mine\n');
  assert.equal(read('new'), 'untracked\n');
  assert.equal(t.exists('g'), false);
  assert.deepEqual((await deletedBranches(repo)).map((d) => [d.name, d.sha]), [['feature', tip]]);

  // The default branch itself, among others: it goes to a branch that isn't being deleted.
  git('branch', 'keep');
  git('branch', 'drop');
  const many = await deleteBranches(repo, { branches: ['main', 'drop'] });
  assert.deepEqual(many.deleted, ['main', 'drop']);
  assert.equal(many.state.branch, 'keep');
  assert.equal(read('f'), 'mine\n');

  // The only branch left: HEAD is detached at its commit.
  const last = await deleteBranch(repo, { branch: 'keep' });
  assert.equal(last.state.branch, null);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(read('f'), 'mine\n');
});

test('deleting the branch you are on, from a remote default branch with no local one: it checks that out', async () => {
  commit('base', { f: '1\n' });
  t.remote();
  git('push', '-q', '-u', 'origin', 'main');
  git('remote', 'set-head', 'origin', 'main');
  git('switch', '-q', '-c', 'feature');
  git('branch', '-D', 'main');
  const repo = await Repo.open(dir());
  const r = await deleteBranch(repo, { branch: 'feature' });
  assert.equal(r.state.branch, 'main');
  assert.equal(git('rev-parse', '--abbrev-ref', 'main@{upstream}'), 'origin/main');
});

test('delete several branches: worktrees are skipped, the rest kept under Recently deleted', async () => {
  commit('base', { f: '1\n' });
  const tips: Record<string, string> = {};
  for (const name of ['a', 'b', 'c', 'held']) {
    git('switch', '-q', '-c', name, 'main');
    tips[name] = commit(`work on ${name}`, { [name]: '1\n' });
  }
  git('switch', '-q', 'main');
  const wt = t.tmp('legit-wt-');
  git('worktree', 'add', '-q', wt, 'held');
  const repo = await Repo.open(dir());

  const r = await deleteBranches(repo, { branches: ['a', 'b', 'held', 'nope', 'a'] });
  assert.deepEqual(r.deleted, ['a', 'b']);
  assert.deepEqual(r.skipped, [
    { name: 'held', why: `checked out in ${t.gitIn(wt, 'rev-parse', '--show-toplevel')}` },
    { name: 'nope', why: 'no such branch' },
  ]);
  assert.equal(r.state.branch, 'main');
  assert.equal(git('branch', '--list', 'a', 'b'), '');
  assert.equal(git('rev-parse', 'c'), tips.c);
  assert.equal(git('rev-parse', 'held'), tips.held);
  const deleted = await deletedBranches(repo);
  assert.deepEqual(deleted.map((d) => [d.name, d.sha]).sort(), [['a', tips.a], ['b', tips.b]]);
  await restoreBranch(repo, { ref: deleted.find((d) => d.name === 'a')!.ref });
  assert.equal(git('rev-parse', 'a'), tips.a);

  // Nothing deletable: refused, saying why for each.
  await assert.rejects(deleteBranches(repo, { branches: ['held', 'nope'] }), /Nothing was deleted: held \(checked out in .*\), nope \(no such branch\)/);
  await assert.rejects(deleteBranches(repo, { branches: [] }), /Pick the branches/);
});

test("delete several branches at once: one that can't be deleted leaves the others to go, and their config goes too", async () => {
  commit('base', { f: '1\n' });
  for (const name of ['a', 'b', 'c']) git('branch', name);
  git('config', 'branch.b.remote', 'origin');
  git('config', 'branch.b.merge', 'refs/heads/b');
  git('config', 'branch.c.remote', 'origin');
  const repo = await Repo.open(dir());
  // As when another git holds it.
  write('.git/refs/heads/a.lock', '');
  const r = await deleteBranches(repo, { branches: ['a', 'b'] });
  assert.deepEqual([r.deleted, r.skipped.map((s) => [s.name, s.why])], [['b'], [['a', 'it changed meanwhile']]]);
  assert.equal(git('branch', '--list', 'a', 'b'), 'a');
  assert.deepEqual((await deletedBranches(repo)).map((d) => d.name), ['b']);
  assert.equal(git('config', '--get-regexp', '^branch\\.').split('\n').join(' '), 'branch.c.remote origin');
});

test('delete several branches on their remotes: one that moved since the fetch is skipped', async () => {
  commit('base', { f: '1\n' });
  const remote = t.remote();
  git('push', '-q', '-u', 'origin', 'main');
  git('push', '-q', 'origin', 'main:x', 'main:y', 'main:z');
  git('fetch', '-q');
  const other = t.tmp('legit-other-');
  t.gitIn(other, 'clone', '-q', remote, '.');
  t.gitIn(other, 'switch', '-q', 'z');
  t.gitIn(other, 'commit', '-q', '--allow-empty', '-m', 'their work');
  t.gitIn(other, 'push', '-q', 'origin', 'z');
  const repo = await Repo.open(dir());

  const r = await deleteRemoteBranches(repo, { refs: ['refs/remotes/origin/x', 'refs/remotes/origin/y', 'refs/remotes/origin/z'] });
  assert.deepEqual(r.deleted, ['origin/x', 'origin/y']);
  assert.deepEqual(r.skipped, [{ name: 'origin/z', why: "it has commits you haven't fetched" }]);
  assert.equal(t.gitIn(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'), 'main\nz');
  assert.deepEqual((await deletedBranches(repo)).map((d) => [d.name, d.remote]).sort(), [['x', 'origin'], ['y', 'origin']]);
});

test('a remote branch already deleted there is forgotten here, and kept under Recently deleted', async () => {
  commit('base', { f: '1\n' });
  const remote = t.remote();
  git('push', '-q', '-u', 'origin', 'main');
  git('push', '-q', 'origin', 'main:old', 'main:x');
  git('fetch', '-q');
  t.gitIn(remote, 'branch', '-D', 'old');
  const repo = await Repo.open(dir());

  const r = await deleteRemoteBranches(repo, { refs: ['refs/remotes/origin/old', 'refs/remotes/origin/x'] });
  assert.deepEqual(r.deleted, ['origin/old', 'origin/x']);
  assert.deepEqual(r.skipped, []);
  assert.equal(git('branch', '-r', '--list', 'origin/old'), '');
  assert.deepEqual((await deletedBranches(repo)).map((d) => d.name).sort(), ['old', 'x']);
});

test('remote branches: list the untracked ones, check one out, delete one only as last seen', async () => {
  commit('base', { f: '1\n' });
  const remote = t.remote();
  git('push', '-q', '-u', 'origin', 'main');
  git('push', '-q', 'origin', 'main:feature', 'main:other');
  git('fetch', '-q');
  git('remote', 'set-head', 'origin', 'main');
  const repo = await Repo.open(dir());

  assert.deepEqual((await remoteBranches(repo)).map((b) => [b.remote, b.name, b.ref]).sort(), [
    ['origin', 'feature', 'refs/remotes/origin/feature'],
    ['origin', 'other', 'refs/remotes/origin/other'],
  ]);
  let st = (await checkoutRemote(repo, { ref: 'refs/remotes/origin/feature' })).state;
  assert.equal(st.branch, 'feature');
  assert.equal(git('rev-parse', '--abbrev-ref', 'feature@{u}'), 'origin/feature');
  assert.deepEqual((await remoteBranches(repo)).map((b) => b.name), ['other']);
  await assert.rejects(checkoutRemote(repo, { ref: 'refs/remotes/origin/nope' }), /No remote branch/);
  git('branch', 'other');
  assert.deepEqual(await remoteBranches(repo), []);
  await assert.rejects(checkoutRemote(repo, { ref: 'refs/remotes/origin/other' }), /already exists/);

  // Someone pushes to "other": deleting it as last fetched refuses, and nothing is deleted.
  const other = t.tmp('legit-other-');
  t.gitIn(other, 'clone', '-q', remote, '.');
  t.gitIn(other, 'switch', '-q', 'other');
  t.gitIn(other, 'commit', '-q', '--allow-empty', '-m', 'their work');
  t.gitIn(other, 'push', '-q', 'origin', 'other');
  const theirs = t.gitIn(other, 'rev-parse', 'HEAD');
  await assert.rejects(deleteRemoteBranch(repo, { ref: 'refs/remotes/origin/other' }), /haven't fetched/);
  assert.equal(t.gitIn(remote, 'rev-parse', 'other'), theirs);
  assert.deepEqual(await deletedBranches(repo), []);

  await assert.rejects(deleteRemoteBranch(repo, { ref: 'refs/remotes/nope/other' }), /not a remote branch/);
  await assert.rejects(deleteRemoteBranch(repo, { ref: 'refs/remotes/origin/gone' }), /fetch first/);
  git('fetch', '-q');
  st = (await deleteRemoteBranch(repo, { ref: 'refs/remotes/origin/other' })).state;
  assert.equal(t.gitIn(remote, 'branch', '--list', 'other'), '');
  assert.equal(git('branch', '-r', '--list', 'origin/other'), '');
  const deleted = await deletedBranches(repo);
  assert.deepEqual(deleted.map((d) => [d.name, d.sha, d.remote]), [['other', theirs, 'origin']]);
  assert.equal(git('rev-parse', 'other'), git('rev-parse', 'main'));
  void st;
});

test('remote branches are listed as git sorts them, newest commit first, and follow a fetch', async () => {
  commit('base', { f: '1\n' });
  t.remote();
  git('push', '-q', '-u', 'origin', 'main');
  // The same commit (so the same time) under several names, and newer ones.
  git('push', '-q', 'origin', 'main:z', 'main:a', 'main:m');
  commit('newer', { f: '2\n' });
  git('push', '-q', 'origin', 'HEAD:n2', 'HEAD:n1');
  git('fetch', '-q');
  git('remote', 'set-head', 'origin', 'main');
  const repo = await Repo.open(dir());
  const asGit = () =>
    git('for-each-ref', '--sort=-committerdate', '--format=%(refname)|%(subject)', 'refs/remotes').split('\n').filter((l) => !/\/(HEAD|main)\|/.test(l));
  const listed = async () => (await remoteBranches(repo)).map((b) => `${b.ref}|${b.subject}`);
  assert.deepEqual(await listed(), asGit());
  commit('newest', { f: '3\n' });
  git('push', '-q', 'origin', 'HEAD:a');
  git('fetch', '-q');
  assert.deepEqual(await listed(), asGit());
  assert.equal((await listed())[0], 'refs/remotes/origin/a|newest');
});

test('change what a branch tracks: the push info follows, and pushes go there under its name', async () => {
  commit('base', { f: '1\n' });
  const origin = t.remote();
  const up = t.tmp('legit-up-');
  t.gitIn(up, 'init', '-q', '--bare', '-b', 'main');
  git('remote', 'add', 'upstream', up);
  git('push', '-q', '-u', 'origin', 'main');
  git('push', '-q', 'origin', 'main:shared');
  git('fetch', '-q', 'origin');
  git('switch', '-q', '-c', 'feature');
  const tip = commit('feature work', { g: '1\n' });
  const repo = await Repo.open(dir());
  assert.equal((await repo.state()).push?.publish, true);

  // An existing remote branch of another name.
  let st = (await setUpstream(repo, { branch: 'feature', remote: 'origin', name: 'shared' })).state;
  assert.deepEqual([st.push?.remote, st.push?.branch, st.push?.publish, st.push?.ahead], ['origin', 'shared', false, 1]);
  const b = (await repo.branches()).find((x) => x.name === 'feature');
  assert.deepEqual([b?.upstream, b?.tracking], ['origin/shared', { remote: 'origin', branch: 'shared' }]);
  await repo.push({});
  assert.equal(t.gitIn(origin, 'rev-parse', 'shared'), tip);
  assert.equal(t.gitIn(origin, 'branch', '--list', 'feature'), '');

  // One that isn't on the remote yet: pushing publishes it there, under that name.
  st = (await setUpstream(repo, { branch: 'feature', remote: 'upstream', name: 'fresh' })).state;
  assert.deepEqual([st.push?.remote, st.push?.branch, st.push?.publish], ['upstream', 'fresh', true]);
  await repo.push({});
  assert.equal(t.gitIn(up, 'rev-parse', 'fresh'), tip);
  assert.equal(git('rev-parse', '--abbrev-ref', 'feature@{u}'), 'upstream/fresh');

  // Another branch than the current one; then back to tracking nothing.
  await setUpstream(repo, { branch: 'main', remote: 'upstream', name: 'main' });
  assert.equal(git('config', 'branch.main.merge'), 'refs/heads/main');
  st = (await unsetUpstream(repo, { branch: 'feature' })).state;
  assert.deepEqual([st.push?.remote, st.push?.branch, st.push?.publish], ['origin', 'feature', true]);
  assert.throws(() => git('config', '--get', 'branch.feature.remote'));
  await assert.rejects(unsetUpstream(repo, { branch: 'feature' }), /doesn't track/);

  await assert.rejects(setUpstream(repo, { branch: 'feature', remote: 'nope', name: 'x' }), /No remote named nope/);
  await assert.rejects(setUpstream(repo, { branch: 'feature', remote: 'origin', name: 'a b' }), /not a valid branch name/);
  await assert.rejects(setUpstream(repo, { branch: 'nope', remote: 'origin', name: 'x' }), /No local branch/);
  await assert.rejects(unsetUpstream(repo, { branch: 'nope' }), /No local branch/);
});

test('the branch list says how far each branch is from its upstream, as git does, following either tip', async () => {
  commit('base', { f: '1\n' });
  t.remote();
  git('push', '-q', '-u', 'origin', 'main');
  git('branch', '--track', 'feature', 'origin/main');
  git('branch', '--track', 'local', 'main');
  const repo = await Repo.open(dir());
  const tracks = async () => Object.fromEntries((await repo.branches()).map((b) => [b.name, b.track]));
  const asGit = () =>
    Object.fromEntries(
      git('for-each-ref', '--format=%(refname:short)|%(upstream:track,nobracket)', 'refs/heads').split('\n').map((l) => [l.split('|')[0], l.split('|')[1] || null]),
    );
  assert.deepEqual(await tracks(), { main: null, feature: null, local: null });

  commit('a', { f: '2\n' });
  assert.deepEqual(await tracks(), { main: 'ahead 1', feature: null, local: 'behind 1' });
  git('push', '-q', 'origin', 'main');
  assert.deepEqual(await tracks(), { main: null, feature: 'behind 1', local: 'behind 1' });
  git('switch', '-q', 'feature');
  commit('b', { g: '1\n' });
  commit('c', { g: '2\n' });
  assert.deepEqual(await tracks(), { main: null, feature: 'ahead 2, behind 1', local: 'behind 1' });
  assert.deepEqual(await tracks(), asGit());
  // Back where it was: counted before, and still right.
  git('update-ref', 'refs/heads/feature', 'main~1');
  assert.deepEqual(await tracks(), { main: null, feature: 'behind 1', local: 'behind 1' });
  git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.deepEqual(await tracks(), { main: 'gone', feature: 'gone', local: 'behind 1' });
  assert.deepEqual(await tracks(), asGit());
});

test("the branch list doesn't wait for counts that take long, and the next one has them", async () => {
  commit('base', { f: '1\n' });
  t.remote();
  git('push', '-q', '-u', 'origin', 'main');
  for (const b of ['a', 'b', 'c']) git('branch', '--track', b, 'origin/main');
  git('switch', '-q', 'b');
  commit('b1', { g: '1\n' });
  git('switch', '-q', 'main');
  commit('m1', { f: '2\n' });
  const repo = await Repo.open(dir());
  const tracks = (list: BranchInfo[]) => Object.fromEntries(list.map((b) => [b.name, [b.track, !!b.counting]]));
  const quick = localBranches(repo, 0);
  // Asked for again meanwhile: counted once, for both.
  const full = localBranches(repo);
  assert.deepEqual(tracks(await quick), { main: [null, true], a: [null, true], b: [null, true], c: [null, true] });
  const asGit = { main: ['ahead 1', false], a: [null, false], b: ['ahead 1', false], c: [null, false] };
  assert.deepEqual(tracks(await full), asGit);
  assert.deepEqual(tracks(await localBranches(repo, 0)), asGit);
});

test('many branches tracking the same one are counted as git counts them', async () => {
  commit('base', { f: '1\n' });
  t.remote();
  git('push', '-q', '-u', 'origin', 'main');
  for (let k = 0; k < 40; k++) git('branch', '--track', `t${k}`, 'origin/main');
  commit('m1', { f: '2\n' });
  git('push', '-q', 'origin', 'main');
  commit('m2', { f: '3\n' });
  for (let k = 0; k < 40; k += 3) git('update-ref', `refs/heads/t${k}`, k % 2 ? 'main' : 'main~2');
  git('switch', '-q', '-c', 'side', 'main~1');
  commit('s1', { g: '1\n' });
  git('switch', '-q', 'main');
  git('update-ref', 'refs/heads/t1', 'side');
  git('branch', '--set-upstream-to=origin/main', 'side');
  const repo = await Repo.open(dir());
  const asGit = Object.fromEntries(
    git('for-each-ref', '--format=%(refname:short)|%(upstream:track,nobracket)', 'refs/heads').split('\n').map((l) => [l.split('|')[0], l.split('|')[1] || null]),
  );
  assert.deepEqual(Object.fromEntries((await repo.branches()).map((b) => [b.name, b.track])), asGit);
  assert.equal(asGit.t1, 'ahead 1');
  assert.equal(asGit.t3, 'ahead 1');
  assert.equal(asGit.t0, 'behind 1');
});

test('switching with "leave my changes" stashes them, and puts them back if the switch fails', async () => {
  commit('base', { f: '1\n' });
  git('branch', 'other');
  commit('a', { f: '2\n' });
  write('f', 'mine\n');
  write('new', 'untracked\n');
  const repo = await Repo.open(dir());

  let st = (await repo.switchBranch({ branch: 'other', stash: true })).state;
  assert.equal(st.branch, 'other');
  assert.equal(read('f'), '1\n');
  assert.equal(t.exists('new'), false);
  assert.equal(st.stashed, null);
  st = (await repo.switchBranch({ branch: 'main' })).state;
  assert.equal(st.stashed?.branch, 'main');
  assert.deepEqual(st.stashed?.files.sort(), ['f', 'new']);

  // A switch that fails after stashing (here: "other" is checked out in another worktree) puts
  // the changes back exactly as they were, staged ones included.
  git('stash', 'pop', '-q', '--index');
  git('add', 'new');
  git('worktree', 'add', '-q', t.tmp('legit-wt-'), 'other');
  await assert.rejects(repo.switchBranch({ branch: 'other', stash: true }), /nothing was changed. Your changes were put back/);
  assert.equal(git('branch', '--show-current'), 'main');
  assert.equal(read('f'), 'mine\n');
  assert.equal(git('diff', '--cached', '--name-only'), 'new');
  assert.equal(git('stash', 'list'), '');
});

test('bringing changes that conflict with the branch switches anyway, with the conflicts to resolve', async () => {
  commit('base', { f: '1\n' });
  git('branch', 'other');
  commit('a', { f: '2\n' });
  write('f', 'mine\n');
  const repo = await Repo.open(dir());
  const r = await repo.switchBranch({ branch: 'other' });
  assert.equal(r.state.branch, 'other');
  assert.equal(r.state.conflict?.kind, 'stash');
  assert.match(r.note ?? '', /conflict/);
  assert.match(read('f'), /<<<<<<<[\s\S]*mine[\s\S]*>>>>>>>/);
  // Aborting puts other's version back, and the changes in the stash list.
  await abortOp(repo);
  assert.equal(read('f'), '1\n');
  assert.match(git('stash', 'list', '--format=%gs'), /your changes before switching to other on main/);
});

test('a switch that a hook fails after it happened says so and leaves the changes stashed', async () => {
  commit('base', { f: '1\n' });
  git('branch', 'other');
  write('f', 'mine\n');
  write('.git/hooks/post-checkout', '#!/bin/sh\nexit 1\n');
  chmodSync(`${t.dir}/.git/hooks/post-checkout`, 0o755);
  const repo = await Repo.open(dir());
  await assert.rejects(repo.switchBranch({ branch: 'other', stash: true }), /Switched to other, but/);
  assert.equal(git('branch', '--show-current'), 'other');
  assert.equal(read('f'), '1\n');
  assert.match(git('stash', 'list', '--format=%gs'), /legit: on main$/);
});
