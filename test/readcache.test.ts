// Reads kept until what they read changes (readcache.ts): never stale after a change made from
// outside (a terminal's git, an edited config), however soon after.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Git, toUtf8 } from '../src/server/git.ts';
import { profiled } from '../src/server/profile.ts';
import { readInputs } from '../src/server/readcache.ts';
import { env, setup } from './util.ts';

const t = setup();

/** What git says now, and what legit says, side by side, a few times over (the second from what it kept). */
async function same(git: Git, args: string[], what: string) {
  const fresh = spawnSync('git', args, { cwd: t.dir, env }).stdout.toString('latin1');
  for (let k = 0; k < 2; k++) assert.equal((await git.run(args, { allowFail: true })).out.toString('latin1'), fresh, `${what}: git ${args.join(' ')}`);
}

const CONFIG = ['config', '-z', '--get-regexp', '^(remote|branch|include)\\.'];
const REFS = ['for-each-ref', '--format=%(refname) %(objectname) %(upstream)'];

test('config and refs changed from outside show at once', async () => {
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  t.commit('one', { a: '1\n' });
  const git = await Git.open(t.dir);
  const steps: [string, () => void][] = [
    ['as it is', () => {}],
    ['a remote added', () => t.git('remote', 'add', 'origin', 'https://example.com/a.git')],
    ['its URL changed', () => t.git('remote', 'set-url', 'origin', 'https://example.com/b.git')],
    ['a branch made', () => t.git('branch', 'topic')],
    ['a branch in a folder', () => t.git('branch', 'feature/x')],
    ['an upstream set', () => t.git('config', 'branch.topic.remote', 'origin') && t.git('config', 'branch.topic.merge', 'refs/heads/topic')],
    ['refs packed', () => t.git('pack-refs', '--all')],
    ['a packed branch moved', () => t.commit('two', { a: '2\n' }) && t.git('update-ref', 'refs/heads/topic', 'HEAD')],
    ['a branch deleted', () => t.git('branch', '-D', 'feature/x')],
    ['a remote-tracking ref', () => t.git('update-ref', 'refs/remotes/origin/topic', 'HEAD~1')],
    ['committed', () => t.commit('three', { a: '3\n' })],
    ['config edited by hand, same size', () => {
      const file = join(t.dir, '.git', 'config');
      t.git('config', 'branch.topic.legit-head', 'aaa');
      const text = execFileSync('cat', [file]).toString();
      writeFileSync(file, text.replace('aaa', 'bbb'));
    }],
  ];
  for (const [what, change] of steps) {
    change();
    await same(git, CONFIG, what);
    await same(git, REFS, what);
    await same(git, ['rev-parse', '-q', '--verify', 'refs/heads/topic'], what);
    await same(git, ['rev-list', '--first-parent', '--max-count=5', 'HEAD', '--not', '--remotes'], what);
    await same(git, ['remote', '-v'], what);
  }
});

test('an included config file: its changes show, and so does one that is made after', async () => {
  t.commit('one', { a: '1\n' });
  const git = await Git.open(t.dir);
  const inc = join(t.tmp('legit-inc-'), 'extra.config');
  t.git('config', 'include.path', inc);
  await same(git, CONFIG, 'included file missing');
  writeFileSync(inc, '[remote "up"]\n\turl = https://example.com/up.git\n');
  await same(git, CONFIG, 'included file made');
  writeFileSync(inc, '[remote "up"]\n\turl = https://example.com/UP.git\n');
  await same(git, CONFIG, 'included file changed, same size');
});

test('worktrees and the index changed from outside show at once', async () => {
  t.commit('one', { a: '1\n', b: '1\n' });
  const git = await Git.open(t.dir);
  const wt = join(t.tmp('legit-wt-'), 'wt');
  const LIST = ['worktree', 'list', '--porcelain'];
  const STAGE = ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', 'a', 'c'];
  await same(git, LIST, 'one worktree');
  t.git('worktree', 'add', '-q', wt);
  await same(git, LIST, 'added');
  t.git('worktree', 'lock', wt);
  await same(git, LIST, 'locked');
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'there'], { cwd: wt, env });
  await same(git, LIST, 'its HEAD moved');
  t.git('worktree', 'unlock', wt);
  execFileSync('rm', ['-rf', wt]);
  await same(git, LIST, 'its folder deleted (prunable)');
  await same(git, STAGE, 'index');
  t.write('a', '2\n');
  t.git('add', 'a');
  await same(git, STAGE, 'a file staged');
  t.write('c', 'c\n');
  t.git('add', 'c');
  await same(git, STAGE, 'a file added');
  mkdirSync(join(t.dir, 'd'));
});

test("the committer is who git says, at the time it's asked", async () => {
  t.commit('one', { a: '1\n' });
  const git = await Git.open(t.dir);
  const ident = () => execFileSync('git', ['var', 'GIT_COMMITTER_IDENT'], { cwd: t.dir }).toString().trim();
  const name = (s: string) => s.replace(/ \d+ [+-]\d{4}$/, '');
  assert.equal(name(toUtf8(await git.committerIdent())), name(ident()));
  t.git('config', 'user.name', 'Someone Élse');
  const mine = toUtf8(await git.committerIdent());
  assert.equal(name(mine), name(ident()));
  assert.ok(Math.abs(Number(mine.split(' ').at(-2)) - Date.now() / 1000) < 5);
  assert.equal(mine.split(' ').at(-1), ident().split(' ').at(-1));
});

test('only reads are kept, and only those that read config, refs or the index', () => {
  assert.deepEqual(readInputs(['config', '--get', 'core.bare']), ['config']);
  assert.deepEqual(readInputs(['config', '-z', '--get-regexp', '^remote\\.']), ['config']);
  assert.equal(readInputs(['config', 'branch.x.remote', 'origin']), null);
  assert.equal(readInputs(['config', '--unset', 'branch.x.remote']), null);
  assert.equal(readInputs(['config', '--remove-section', 'branch.x']), null);
  assert.equal(readInputs(['config', '-f', '.gitmodules', '--get-regexp', 'x']), null);
  assert.deepEqual(readInputs(['for-each-ref', '--format=%(refname)']), ['config', 'refs']);
  assert.equal(readInputs(['for-each-ref', '--format=%(committerdate:relative)']), null);
  assert.equal(readInputs(['rev-list', '--since=2.weeks', 'HEAD']), null);
  assert.equal(readInputs(['rev-parse', 'HEAD@{1}']), null);
  assert.equal(readInputs(['rev-parse', ':a']), null);
  assert.equal(readInputs(['rev-parse', '--show-toplevel']), null);
  assert.equal(readInputs(['merge-base', '--fork-point', 'main']), null);
  assert.deepEqual(readInputs(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', 'a']), ['index']);
  assert.equal(readInputs(['ls-files', '--others']), null);
  assert.equal(readInputs(['ls-files', '-m']), null);
  assert.equal(readInputs(['-c', 'x=y', 'for-each-ref']), null);
  assert.equal(readInputs(['update-ref', 'refs/heads/x', 'HEAD']), null);
  assert.equal(readInputs(['remote', 'add', 'x', 'y']), null);
  assert.equal(readInputs(['worktree', 'add', 'x']), null);
});

test('a rewritten tip\'s first-parent history, worked out from the commits written, is what git says', async () => {
  for (let k = 0; k < 5; k++) t.commit(`c${k}`, { a: `${k}\n` });
  const git = await Git.open(t.dir);
  const head = t.git('rev-parse', 'HEAD');
  const before = await git.firstParent(head, 1000);
  // Rewrite the newest two, as an edit does.
  const c3 = await git.commit(t.git('rev-parse', 'HEAD~1'));
  const c4 = await git.commit(head);
  const n3 = git.writeCommit({ ...c3, message: 'c3 again\n' });
  const n4 = git.writeCommit({ ...c4, parents: [n3], message: 'c4 again\n' });
  await git.flush();
  for (const n of [1000, 3, 2, 1]) {
    const rev = execFileSync('git', ['rev-list', '--first-parent', `--max-count=${n}`, n4], { cwd: t.dir }).toString().trim().split('\n');
    assert.deepEqual(await git.firstParent(n4, n), rev, `--max-count=${n}`);
  }
  assert.equal(before.length, 5);
});

test('asked again with nothing changed, no git runs', async () => {
  t.commit('one', { a: '1\n' });
  t.git('branch', 'topic');
  const git = await Git.open(t.dir);
  const gits = async (fn: () => Promise<unknown>) => {
    let n = 0;
    await profiled('test', async (timing) => {
      await fn();
      for (const [k, p] of timing.parts) if (k.startsWith('git ')) n += p.count;
    });
    return n;
  };
  const ask = () => Promise.all([git.run(REFS), git.run(CONFIG, { allowFail: true }), git.run(['worktree', 'list', '--porcelain']), git.committerIdent()]);
  await ask();
  // Times kept in whole seconds (some filesystems) are trusted only once they're two seconds old.
  await new Promise((r) => setTimeout(r, 2100));
  await ask();
  assert.equal(await gits(ask), 0);
  t.git('branch', 'other');
  assert.equal(await gits(() => git.run(REFS)), 1);
});
