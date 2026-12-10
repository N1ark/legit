import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { Repo } from '../src/server/repo.ts';
import { abortOp, conflictDiff, continueOp, fetchRemote, markResolved, mergeBranch, pull, rebaseBranch } from '../src/server/sync.ts';

// The engine's own git processes see this too.
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 'Ann', GIT_AUTHOR_EMAIL: 'ann@x.org', GIT_COMMITTER_NAME: 'Ann', GIT_COMMITTER_EMAIL: 'ann@x.org',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
});

let dir = '';
let remote = '';
let other = '';
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const git = (...args: string[]) => run(dir, ...args);
const og = (...args: string[]) => run(other, ...args);
const write = (f: string, s: string, root = dir) => writeFileSync(join(root, f), s);
const read = (f: string) => readFileSync(join(dir, f), 'utf8');
const commit = (msg: string, files: Record<string, string>, root = dir) => {
  for (const [f, s] of Object.entries(files)) write(f, s, root);
  run(root, 'add', '-A');
  run(root, 'commit', '-qm', msg);
  return run(root, 'rev-parse', 'HEAD');
};
const log = (rev = 'HEAD') => git('log', '--format=%s', rev).split('\n');
const tmp = (name: string) => {
  const d = mkdtempSync(join(tmpdir(), `legit-${name}-`));
  dirs.push(d);
  return d;
};
/** Someone else pushes `files` to the remote's main. */
const theyPush = (msg: string, files: Record<string, string>) => {
  og('pull', '-q', '--ff-only');
  const sha = commit(msg, files, other);
  og('push', '-q', 'origin', 'main');
  return sha;
};

beforeEach(() => {
  dir = tmp('test');
  remote = tmp('remote');
  other = tmp('other');
  git('init', '-q', '-b', 'main');
  run(remote, 'init', '-q', '--bare', '-b', 'main');
  commit('base', { f: '1\n2\n3\n', g: 'g\n' });
  git('remote', 'add', 'origin', remote);
  git('push', '-q', '-u', 'origin', 'main');
  execFileSync('git', ['clone', '-q', remote, other]);
});

test('fetch: updates remote-tracking refs and the fetch time, and fails cleanly', async () => {
  const repo = await Repo.open(dir);
  const theirs = theyPush('theirs', { t: '1\n' });
  const head = git('rev-parse', 'HEAD');
  const r = await fetchRemote(repo);
  assert.deepEqual([r.message, r.moved], ['Fetched origin.', true]);
  const s = await repo.state();
  assert.equal(git('rev-parse', 'origin/main'), theirs);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(s.push?.behind, 1);
  assert.ok(s.fetchedAt && Date.now() - s.fetchedAt < 60_000);
  // A fetch that brings nothing new still counts as a fetch.
  const first = s.fetchedAt;
  await new Promise((done) => setTimeout(done, 20));
  const again = await fetchRemote(repo);
  // Nothing moved: the page only takes the new fetch time, rather than loading the whole state again.
  assert.equal(again.moved, false);
  assert.ok(again.fetchedAt! >= first! && again.fetchedAt === (await repo.state()).fetchedAt);

  // Unreachable remotes fail (quickly, without prompting); no remote at all is refused.
  git('remote', 'set-url', 'origin', 'ssh://git@nonexistent.invalid/x.git');
  await assert.rejects(fetchRemote(repo), /Couldn't fetch from origin; nothing was changed/);
  git('remote', 'remove', 'origin');
  await assert.rejects(fetchRemote(repo), /no remote/);
});

test('fetch: branches deleted on the remote are dropped here, unless prune is turned off', async () => {
  const repo = await Repo.open(dir);
  og('push', '-q', 'origin', 'main:gone', 'main:kept');
  await fetchRemote(repo);
  assert.ok(git('branch', '-r').includes('origin/gone'));
  og('push', '-q', 'origin', ':gone');
  await fetchRemote(repo);
  assert.ok(!git('branch', '-r').includes('origin/gone'));
  git('config', 'fetch.prune', 'false');
  og('push', '-q', 'origin', ':kept');
  await fetchRemote(repo);
  assert.ok(git('branch', '-r').includes('origin/kept'));
});

test('fetch: every remote, and one that fails is named while the others still land', async () => {
  const repo = await Repo.open(dir);
  // An upstream the branch doesn't track, ahead of origin by one commit.
  const up = tmp('upstream');
  run(up, 'clone', '-q', '--bare', remote, '.');
  git('remote', 'add', 'upstream', up);
  const theirs = theyPush('theirs', { t: '1\n' });
  og('push', '-q', up, 'main');
  const r = await fetchRemote(repo);
  assert.equal(r.message, 'Fetched origin and upstream.');
  assert.equal(git('rev-parse', 'upstream/main'), theirs);

  const next = theyPush('next', { t: '2\n' });
  git('remote', 'set-url', 'upstream', 'ssh://git@nonexistent.invalid/x.git');
  await assert.rejects(fetchRemote(repo), /Fetched origin, but:\nCouldn't fetch from upstream/);
  assert.equal(git('rev-parse', 'origin/main'), next);

  // For "Rebase on main", only the default branch's remote: one out of reach elsewhere doesn't hold it up.
  const last = theyPush('last', { t: '3\n' });
  assert.equal((await fetchRemote(repo, { base: 'base' })).message, 'Fetched origin.');
  assert.equal(git('rev-parse', 'origin/main'), last);
  await assert.rejects(fetchRemote(repo, { base: 'upstreamBase' }), (e: Error) => /^Couldn't fetch from upstream/.test(e.message));
});

test('pull fast-forwards, carrying local changes along, and can be undone', async () => {
  const repo = await Repo.open(dir);
  const base = git('rev-parse', 'HEAD');
  const theirs = theyPush('theirs', { t: '1\n', f: '1\n2\n3\n4\n' });
  write('g', 'local\n');
  write('new', 'untracked\n');
  const r = await pull(repo, {});
  assert.match(r.message, /Fast-forwarded main to origin\/main \(1 new commit\)/);
  assert.equal(git('rev-parse', 'HEAD'), theirs);
  assert.equal(read('t'), '1\n');
  assert.equal(read('g'), 'local\n');
  assert.equal(read('new'), 'untracked\n');
  assert.ok((await repo.backups()).some((b) => b.label === 'pull' && b.sha === base));
  assert.match((await pull(repo, {})).message, /Already up to date/);

  // Undo puts the branch back, local changes still coming along.
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(existsSync(join(dir, 't')), false);
  assert.equal(read('g'), 'local\n');
});

test('pull with local changes to the same lines: they come back with the conflicts to resolve', async () => {
  const repo = await Repo.open(dir);
  const theirs = theyPush('theirs', { f: 'theirs\n' });
  write('f', 'mine\n');
  const r = await pull(repo, {});
  assert.match(r.message, /Fast-forwarded.*conflict with the result/s);
  assert.equal(git('rev-parse', 'HEAD'), theirs);
  assert.equal(r.state.conflict?.kind, 'stash');
  assert.match(read('f'), /<<<<<<<[\s\S]*mine[\s\S]*>>>>>>>/);
  // Done keeps the resolution as uncommitted changes.
  write('f', 'both\n');
  await markResolved(repo, { path: 'f' });
  await continueOp(repo);
  assert.equal(read('f'), 'both\n');
  assert.equal((await repo.state()).conflict, null);
});

test("pull refuses, changing nothing, when untracked files would be overwritten", async () => {
  const repo = await Repo.open(dir);
  const base = git('rev-parse', 'HEAD');
  theyPush('theirs', { f: 'theirs\n', t: 'theirs\n' });
  write('t', 'precious\n');
  await assert.rejects(pull(repo, {}), /in the way/);
  assert.equal(read('t'), 'precious\n');
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('status', '--porcelain'), '?? t');
  assert.deepEqual((await repo.backups()).length, 0);
});

test('diverged: pull refuses to guess; rebase replays in memory, dropping commits already upstream', async () => {
  const repo = await Repo.open(dir);
  theyPush('theirs', { t: '1\n' });
  theyPush('same fix', { g: 'fixed\n' });
  const a = commit('mine', { m: '1\n' });
  commit('same fix', { g: 'fixed\n' });
  const b = commit('mine too', { m: '1\n2\n' });
  const before = git('rev-parse', 'HEAD');
  write('f', 'wip\n');

  await assert.rejects(pull(repo, {}), /diverged \(3 commits only here, 2 only there\).*Nothing was changed/s);
  assert.equal(git('rev-parse', 'HEAD'), before);

  const r = await pull(repo, { how: 'rebase' });
  assert.match(r.message, /Rebased 2 commits of main onto origin\/main \(1 commit already there was dropped\)/);
  assert.deepEqual(log(), ['mine too', 'mine', 'same fix', 'theirs', 'base']);
  assert.equal(git('rev-parse', 'HEAD~2'), git('rev-parse', 'origin/main'));
  assert.equal(r.renamed[a], git('rev-parse', 'HEAD~1'));
  assert.equal(r.renamed[b], git('rev-parse', 'HEAD'));
  assert.equal(git('log', '-1', '--format=%an %ae', 'HEAD'), 'Ann ann@x.org');
  assert.equal(read('f'), 'wip\n');
  assert.equal(read('t'), '1\n');
  assert.ok((await repo.backups()).some((x) => x.label === 'pull' && x.sha === before));
  git('checkout', '-q', '--', 'f');
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), before);
});

test('a conflicting rebase stops at each conflict to resolve, continues and undoes in one step; uncommitted changes wait aside', async () => {
  const repo = await Repo.open(dir);
  theyPush('theirs', { f: 'theirs\n', g: 'theirs\n' });
  commit('mine', { f: 'mine\n' });
  commit('clean', { h: 'h\n' });
  commit('mine too', { g: 'mine\n' });
  const head = git('rev-parse', 'HEAD');

  write('h', 'dirty\n');
  let r = await pull(repo, { how: 'rebase' });
  assert.match(r.message, /Rebasing main onto origin\/main stopped with conflicts in 1 file.*put aside/s);
  assert.equal(r.state.conflict?.kind, 'rebase');
  assert.deepEqual(r.state.conflict?.files.map((f) => f.path), ['f']);
  write('f', 'both\n');
  await markResolved(repo, { path: 'f' });
  r = await continueOp(repo);
  assert.match(r.message, /stopped again with conflicts in 1 file/);
  assert.deepEqual(r.state.conflict?.files.map((f) => f.path), ['g']);
  write('g', 'both\n');
  await markResolved(repo, { path: 'g' });
  r = await continueOp(repo);
  assert.equal(r.state.conflict, null);
  assert.equal(r.state.branch, 'main');
  assert.deepEqual(log(), ['mine too', 'clean', 'mine', 'theirs', 'base']);
  assert.equal(read('f'), 'both\n');
  assert.match(r.message, /uncommitted changes are back/);
  assert.equal(read('h'), 'dirty\n');
  git('checkout', '-q', '--', 'h');
  assert.ok(r.state.canUndo);
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(read('f'), 'mine\n');

  // Aborting puts everything back; so does rebasing onto a branch the same way.
  r = await rebaseBranch(repo, { branch: 'origin/main' });
  assert.equal(r.state.conflict?.kind, 'rebase');
  await abortOp(repo);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(git('status', '--porcelain'), '');
  git('reset', '-q', '--hard', 'HEAD~2');

  git('reset', '-q', '--hard', 'HEAD~1');
  git('checkout', '-q', '-b', 'side');
  commit('side', { s: '1\n' });
  git('checkout', '-q', 'main');
  commit('main', { m: '1\n' });
  git('merge', '-q', '--no-edit', 'side');
  const merged = git('rev-parse', 'HEAD');
  await assert.rejects(pull(repo, { how: 'rebase' }), /include a merge .*Merge origin\/main instead\. Nothing was changed/);
  assert.equal(git('rev-parse', 'HEAD'), merged);
});

test('pull with merge: a clean merge is one undoable step; uncommitted changes come along', async () => {
  const repo = await Repo.open(dir);
  theyPush('theirs', { t: '1\n' });
  commit('mine', { m: '1\n' });
  const head = git('rev-parse', 'HEAD');
  write('g', 'dirty\n');
  git('add', 'g');
  write('untracked', 'u\n');
  const r = await pull(repo, { how: 'merge' });
  assert.match(r.message, /Merged origin\/main into main.*uncommitted changes are back/);
  assert.equal(read('g'), 'dirty\n');
  assert.equal(git('diff', '--cached', '--name-only'), 'g');
  assert.equal(git('stash', 'list'), '');
  git('reset', '-q', '--hard');
  assert.equal(git('rev-list', '--parents', '-1', 'HEAD').split(' ').length, 3);
  assert.equal(git('log', '-1', '--format=%s'), "Merge remote-tracking branch 'origin/main'");
  assert.equal(read('t'), '1\n');
  assert.equal(read('untracked'), 'u\n');
  assert.equal(r.state.conflict, null);
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(existsSync(join(dir, 't')), false);
});

test('pull with reset: the branch takes the remote tip, its own commits backed up; undoable', async () => {
  const repo = await Repo.open(dir);
  const theirs = theyPush('theirs', { t: '1\n' });
  commit('mine', { m: '1\n' });
  const head = commit('mine 2', { m: '2\n' });
  write('g', 'dirty\n');
  write('untracked', 'u\n');
  const r = await pull(repo, { how: 'reset' });
  assert.match(r.message, /Reset main to origin\/main, setting aside its 2 commits only here/);
  assert.equal(git('rev-parse', 'HEAD'), theirs);
  assert.equal(read('t'), '1\n');
  assert.equal(existsSync(join(dir, 'm')), false);
  assert.equal(read('g'), 'dirty\n');
  assert.equal(read('untracked'), 'u\n');
  assert.ok((await repo.backups()).some((b) => b.label === 'reset' && b.sha === head));
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(read('m'), '2\n');
  assert.equal(read('g'), 'dirty\n');
});

test('merge conflicts: listed, marked resolved only without markers, then continued', async () => {
  const repo = await Repo.open(dir);
  theyPush('theirs', { f: '1\nTHEIRS\n3\n', g: 'theirs\n', t: '1\n', a: '1\n' });
  commit('mine', { f: '1\nMINE\n3\n', g: 'mine\n' });
  const head = git('rev-parse', 'HEAD');
  const r = await pull(repo, { how: 'merge' });
  assert.match(r.message, /stopped with conflicts in 2 files/);
  const c = r.state.conflict!;
  assert.equal(c.kind, 'merge');
  assert.equal(c.title, "Merge remote-tracking branch 'origin/main'");
  assert.deepEqual(c.files.map((f) => [f.path, f.status, f.markers]).sort(), [['f', 'both modified', true], ['g', 'both modified', true]]);
  assert.equal(c.files.find((f) => f.path === 'f')!.line, 2);
  assert.deepEqual(c.resolved, ['a', 't']);
  assert.match(r.state.blocked!, /merge is in progress/);
  assert.ok((await repo.backups()).some((b) => b.label === 'pull' && b.sha === head));

  // History rewriting stays blocked.
  await assert.rejects(repo.edit({ sha: head, subject: 'x', body: '', author: { name: 'a', email: 'b' }, coauthors: [] }), /merge is in progress/);

  // The diff shows what finishing would change, markers included.
  const d = await conflictDiff(repo);
  // Conflicted files first.
  assert.deepEqual(d.files.map((f) => [f.path, !!f.conflicted]), [['f', true], ['g', true], ['a', false], ['t', false]]);
  assert.ok(d.files.find((f) => f.path === 'f')!.hunks.some((h) => h.lines.some((l) => l.s.startsWith('<<<<<<<'))));

  await assert.rejects(continueOp(repo), /Still conflicted: .*Nothing was changed/);
  await assert.rejects(markResolved(repo, { path: 'f' }), /still has conflict markers.*Nothing was changed/);
  assert.equal((await repo.state()).conflict!.files.length, 2);
  await markResolved(repo, { path: 'g', force: true });
  write('f', '1\nBOTH\n3\n');
  const s = (await markResolved(repo, { path: 'f' })).state.conflict!;
  assert.deepEqual([s.files, s.resolved.sort()], [[], ['a', 'f', 'g', 't']]);
  assert.deepEqual((await conflictDiff(repo)).files.map((f) => [f.path, !!f.conflicted]), [['a', false], ['f', false], ['g', false], ['t', false]]);
  await assert.rejects(markResolved(repo, { path: 'f' }), /isn't conflicted/);

  const done = await continueOp(repo);
  assert.match(done.message, /Finished the merge/);
  assert.equal(done.state.conflict, null);
  assert.equal(done.state.blocked, null);
  assert.equal(git('log', '-1', '--format=%B'), "Merge remote-tracking branch 'origin/main'");
  assert.equal(git('show', 'HEAD:f'), '1\nBOTH\n3');
  assert.ok(git('show', 'HEAD:g').startsWith('<<<<<<<'));
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('mark all resolved: refused while any file has markers, unless forced; stages them all', async () => {
  const repo = await Repo.open(dir);
  theyPush('theirs', { f: '1\nTHEIRS\n3\n', g: 'theirs\n', h: 'theirs\n' });
  commit('mine', { f: '1\nMINE\n3\n', g: 'mine\n', h: 'mine\n' });
  await pull(repo, { how: 'merge' });
  write('f', '1\nBOTH\n3\n');
  write('h', 'both\n');
  const all = { paths: ['f', 'g', 'h'] };
  await assert.rejects(markResolved(repo, all), /^Error: g still has conflict markers.*Nothing was changed/);
  assert.equal((await repo.state()).conflict!.files.length, 3);
  const r = await markResolved(repo, { ...all, force: true });
  assert.match(r.message, /Marked 3 files as resolved/);
  assert.deepEqual(r.state.conflict!.files, []);
  assert.equal(git('show', ':h'), 'both');
  await assert.rejects(markResolved(repo, all), /isn't conflicted/);
});

test('abort saves what was resolved under refs/legit/aborted first', async () => {
  const repo = await Repo.open(dir);
  theyPush('theirs', { f: '1\nTHEIRS\n3\n', g: 'theirs\n', t: '1\n' });
  const head = commit('mine', { f: '1\nMINE\n3\n', g: 'mine\n' });
  await pull(repo, { how: 'merge' });
  write('f', '1\nRESOLVED\n3\n');
  await markResolved(repo, { path: 'f' });
  write('g', 'half done\n');
  const r = await abortOp(repo);
  assert.equal(r.state.conflict, null);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(read('f'), '1\nMINE\n3\n');

  const ref = /were saved first, as (refs\/legit\/aborted\/main\/\d+-merge);/.exec(r.message)?.[1];
  assert.ok(ref, r.message);
  assert.equal(git('rev-parse', `${ref}^`), head);
  assert.equal(git('show', `${ref}:f`), '1\nRESOLVED\n3');
  assert.equal(git('show', `${ref}:g`), 'half done');
  assert.equal(git('show', `${ref}:t`), '1');
  // The way back that the message suggests.
  git('restore', '-s', ref, '--', 'f');
  assert.equal(read('f'), '1\nRESOLVED\n3\n');

  await assert.rejects(abortOp(repo), /no merge, rebase, cherry-pick or revert to abort/);
  await assert.rejects(continueOp(repo), /no merge, rebase, cherry-pick or revert to continue/);
});

test('a conflicted rebase started from a terminal can be continued, or aborted keeping its progress', async () => {
  commit('two', { f: '1\n2\n3\nfour\n' });
  git('checkout', '-q', '-b', 'topic', 'HEAD~1');
  const a = commit('a', { a: '1\n' });
  commit('b', { f: '1\n2\n3\nFOUR\n' });
  const tip = git('rev-parse', 'HEAD');
  const repo = await Repo.open(dir);
  assert.throws(() => git('rebase', '-q', 'main'));
  let st = await repo.state();
  assert.equal(st.conflict?.kind, 'rebase');
  assert.match(st.conflict!.title, /^Rebasing topic onto [0-9a-f]{7} \(2 of 2\)$/);
  assert.deepEqual(st.conflict!.files.map((f) => f.path), ['f']);

  // Abort: the replayed commit and the resolution are kept under the branch's name.
  write('f', '1\n2\n3\nboth\n');
  const r = await abortOp(repo);
  assert.equal(git('rev-parse', 'HEAD'), tip);
  assert.equal(git('branch', '--show-current'), 'topic');
  const ref = /as (refs\/legit\/aborted\/topic\/\d+-rebase);/.exec(r.message)?.[1];
  assert.ok(ref, r.message);
  assert.equal(git('show', `${ref}:f`), '1\n2\n3\nboth');
  assert.equal(git('log', '-1', '--format=%s', `${ref}^`), 'a');
  assert.notEqual(git('rev-parse', `${ref}^`), a);

  // Again, this time resolved and continued: the old tip is backed up, and it can be undone.
  assert.throws(() => git('rebase', '-q', 'main'));
  write('f', '1\n2\n3\nboth\n');
  await markResolved(repo, { path: 'f' });
  st = (await continueOp(repo)).state;
  assert.equal(st.conflict, null);
  assert.equal(st.branch, 'topic');
  assert.deepEqual(log(), ['b', 'a', 'two', 'base']);
  assert.ok((await repo.backups()).some((b) => b.label === 'rebase' && b.sha === tip));
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), tip);
});

test("a rebase won't continue with a file changed since it was staged: it's listed, and staging it again lets it go on", async () => {
  commit('two', { f: '1\n2\n3\nfour\n', g: 'g\n' });
  git('checkout', '-q', '-b', 'topic', 'HEAD~1');
  commit('b', { f: '1\n2\n3\nFOUR\n' });
  const repo = await Repo.open(dir);
  assert.throws(() => git('rebase', '-q', 'main'));
  write('f', '1\n2\n3\nboth\n');
  await markResolved(repo, { path: 'f' });
  // Changed again after being marked resolved (a formatter, a test run...), and another file too.
  write('f', '1\n2\n3\nboth, again\n');
  write('g', 'g2\n');
  let st = (await repo.state()).conflict!;
  assert.deepEqual(st.files, []);
  assert.deepEqual(st.unstaged.sort(), ['f', 'g']);
  await assert.rejects(continueOp(repo), /Changed since staged: f, g\. .*Nothing was changed/);
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), 'MM f\n M g');

  // Staging refuses conflict markers, as marking resolved does.
  write('g', '<<<<<<< a\n=======\n>>>>>>> b\n');
  await assert.rejects(markResolved(repo, { path: 'g' }), /still has conflict markers/);
  write('g', 'g2\n');
  assert.match((await markResolved(repo, { path: 'f' })).message, /Staged f again/);
  st = (await markResolved(repo, { path: 'g' })).state.conflict!;
  assert.deepEqual(st.unstaged, []);
  await continueOp(repo);
  assert.equal(git('show', 'HEAD:f'), '1\n2\n3\nboth, again');
  assert.equal(git('show', 'HEAD:g'), 'g2');
  assert.equal((await repo.state()).conflict, null);
});

test('a conflicted cherry-pick from a terminal: continue commits it', async () => {
  git('checkout', '-q', '-b', 'side');
  const pick = commit('fix', { f: '1\nfix\n3\n' });
  git('checkout', '-q', 'main');
  const head = commit('other', { f: '1\nother\n3\n' });
  const repo = await Repo.open(dir);
  assert.throws(() => git('cherry-pick', pick));
  const st = await repo.state();
  assert.equal(st.conflict?.kind, 'cherry-pick');
  assert.equal(st.conflict?.title, `Cherry-picking ${pick.slice(0, 7)} "fix"`);
  write('f', '1\nboth\n3\n');
  await markResolved(repo, { path: 'f' });
  await continueOp(repo);
  assert.deepEqual(log(), ['fix', 'other', 'base']);
  assert.equal(git('rev-parse', 'HEAD~1'), head);
});

test('a file deleted on one side is resolved by deleting it too', async () => {
  git('checkout', '-q', '-b', 'side');
  git('rm', '-q', 'g');
  git('commit', '-qm', 'remove g');
  git('checkout', '-q', 'main');
  commit('change g', { g: 'changed\n' });
  const repo = await Repo.open(dir);
  const r = await mergeBranch(repo, { branch: 'side' });
  assert.deepEqual(r.state.conflict!.files.map((f) => [f.path, f.status, f.exists, f.markers]), [['g', 'deleted by them', true, false]]);
  unlinkSync(join(dir, 'g'));
  await markResolved(repo, { path: 'g' });
  await continueOp(repo);
  assert.equal(git('ls-files', 'g'), '');
  assert.equal(git('log', '-1', '--format=%s'), "Merge branch 'side'");
});

test('merge and rebase onto another local branch', async () => {
  git('checkout', '-q', '-b', 'feature');
  commit('feature', { x: '1\n' });
  git('checkout', '-q', 'main');
  const repo = await Repo.open(dir);
  await assert.rejects(mergeBranch(repo, { branch: 'nope' }), /No branch named nope/);
  await assert.rejects(mergeBranch(repo, { branch: '--help' }), /Pick a branch/);

  // Only behind: both fast-forward.
  let r = await rebaseBranch(repo, { branch: 'feature' });
  assert.match(r.message, /Fast-forwarded main to feature/);
  assert.equal(git('rev-parse', 'HEAD'), git('rev-parse', 'feature'));
  assert.match((await mergeBranch(repo, { branch: 'feature' })).message, /already contains feature/);
  await repo.undo();

  commit('main', { m: '1\n' });
  const head = git('rev-parse', 'HEAD');
  r = await rebaseBranch(repo, { branch: 'feature' });
  assert.match(r.message, /Rebased 1 commit of main onto feature/);
  assert.deepEqual(log(), ['main', 'feature', 'base']);
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), head);

  r = await mergeBranch(repo, { branch: 'feature' });
  assert.equal(git('log', '-1', '--format=%s'), "Merge branch 'feature'");
  assert.ok((await repo.backups()).some((b) => b.label === 'merge' && b.sha === head));
  void r;
});

test('the base to rebase on: the freshest of main and origin/main, with what a rebase would bring', async () => {
  const repo = await Repo.open(dir);
  assert.equal((await repo.state()).base, null);
  git('switch', '-q', '-c', 'feature');
  commit('mine', { m: '1\n' });
  assert.deepEqual((await repo.state()).base, { name: 'origin/main', behind: 0 });
  theyPush('theirs', { t: '1\n' });
  await fetchRemote(repo);
  assert.deepEqual((await repo.state()).base, { name: 'origin/main', behind: 1 });
  // A local main with commits of its own that origin/main doesn't have yet is the fresher one.
  git('switch', '-q', 'main');
  git('merge', '-q', '--ff-only', 'origin/main');
  commit('local', { l: '1\n' });
  git('switch', '-q', 'feature');
  assert.deepEqual((await repo.state()).base, { name: 'main', behind: 2 });
  await rebaseBranch(repo, { branch: 'main' });
  assert.deepEqual(log(), ['mine', 'local', 'theirs', 'base']);
  assert.deepEqual((await repo.state()).base, { name: 'main', behind: 0 });
});

test('diverged by rewriting pushed commits asks for a force push; by new remote commits, a pull', async () => {
  const pushed = commit('pushed', { m: '1\n' });
  git('push', '-q', 'origin', 'main');
  const repo = await Repo.open(dir);
  await repo.edit({ sha: pushed, subject: 'reworded', body: '', author: { name: 'Ann', email: 'ann@x.org' }, coauthors: [] });
  let p = (await repo.state()).push!;
  assert.deepEqual([p.ahead, p.behind, p.rewritten], [1, 1, true]);

  // Someone else pushes on top of what we had: now it's their new commit we're missing.
  git('reset', '-q', '--hard', pushed);
  theyPush('theirs', { t: '1\n' });
  commit('mine', { n: '1\n' });
  await fetchRemote(repo);
  p = (await repo.state()).push!;
  assert.deepEqual([p.ahead, p.behind, p.rewritten], [1, 1, false]);
});
