import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Git, MAX_RUNNING, type RunOpts, run } from '../src/server/git.ts';
import { env, setup } from './util.ts';

const t = setup();

test('objects are read through one process, in order, concurrently, large or missing', async () => {
  const a = t.commit('one', { f: '1\n' });
  const big = 'x'.repeat(3_000_000) + '\n';
  t.commit('two', { big });
  const blob = t.git('rev-parse', 'HEAD:big');
  const git = await Git.open(t.dir);
  const [r1, r2, r3] = await Promise.all([
    git.readObjects([blob, '0'.repeat(40), a]),
    git.readObjects([a]),
    git.readObjects(['HEAD:f', 'nope\nmore']),
  ]);
  assert.equal(r1.get(blob)?.data.toString(), big);
  assert.equal(r1.has('0'.repeat(40)), false);
  assert.equal(r1.get(a)?.type, 'commit');
  assert.equal(r2.get(a)?.type, 'commit');
  assert.equal(r3.get('HEAD:f')?.data.toString(), '1\n');
  assert.equal(r3.size, 1);
  // Objects written since are found.
  const c = t.commit('three', { f: '3\n' });
  assert.equal((await git.commit(c)).parents[0], t.git('rev-parse', 'HEAD~1'));
});

test('git processes past a few at once take turns, the newest first; one with a timeout never waits', async () => {
  const done: string[] = [];
  const go = (name: string, args: string[], opts?: RunOpts) => run(t.dir, args, opts).then(() => done.push(name));
  const slow = ['-c', 'alias.slow=!sleep 0.4', 'slow'];
  const all = Array.from({ length: MAX_RUNNING }, (_, k) => go(`slow${k}`, slow));
  all.push(go('older', ['--version']), go('newer', ['--version']), go('timed', ['--version'], { timeout: 10_000 }));
  await Promise.all(all);
  assert.equal(done[0], 'timed');
  assert.ok(done.indexOf('newer') < done.indexOf('older'));
  assert.ok(done.indexOf('newer') > done.findIndex((d) => d.startsWith('slow')));
});

test('a git that times out ends then, its own processes too (a remote helper or hook that hangs)', async () => {
  t.commit('one', { f: '1\n' });
  const bin = t.tmp('legit-bin-');
  writeFileSync(join(bin, 'git-remote-stuck'), '#!/bin/sh\nexec sleep 20\n', { mode: 0o755 });
  const started = Date.now();
  const r = await run(t.dir, ['fetch', 'stuck::x'], { allowFail: true, timeout: 500, env: { PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.code, -1);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});

test("reads run git directly, past macOS's /usr/bin/git stub; what may run a hook runs the PATH's git, as a terminal would", async () => {
  t.commit('one', { f: '1\n' });
  // Long enough for it to have found the git the stub runs.
  await run(t.dir, ['rev-parse', 'HEAD']);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await run(t.dir, ['rev-parse', 'HEAD'])).out.toString().trim(), t.git('rev-parse', 'HEAD'));
  // A hook sees the environment it would from a terminal (the stub adds SDKROOT and the like).
  const seen = join(t.dir, '.git', 'seen');
  writeFileSync(join(t.dir, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\nenv | grep -E '^(SDKROOT|CPATH|LIBRARY_PATH)=' | sort > '${seen}'\n`, { mode: 0o755 });
  t.write('f', '2\n');
  t.git('commit', '-qam', 'from a terminal');
  const terminal = readFileSync(seen, 'utf8');
  t.write('f', '3\n');
  await run(t.dir, ['commit', '-qam', 'from legit'], { env });
  assert.equal(readFileSync(seen, 'utf8'), terminal);
});

test('what may run only a hook runs git directly while there is no hook; once there is, the PATH\'s git, as a terminal would', async () => {
  // Without the user's config (which may set core.hooksPath).
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  t.commit('one', { f: '1\n' });
  const git = await Git.open(t.dir);
  await run(t.dir, ['rev-parse', 'HEAD']);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await git.hookless(), true);
  await git.run(['update-ref', 'refs/heads/a', 'HEAD']);
  assert.equal(t.git('rev-parse', 'a'), t.git('rev-parse', 'HEAD'));
  const seen = join(t.dir, '.git', 'seen');
  const hook = join(t.dir, '.git', 'hooks', 'reference-transaction');
  writeFileSync(hook, `#!/bin/sh\ncat > /dev/null\nenv | grep -E '^(SDKROOT|CPATH|LIBRARY_PATH)=' | sort > '${seen}'\n`, { mode: 0o755 });
  assert.equal(await git.hookless(), false);
  t.git('update-ref', 'refs/heads/b', 'HEAD');
  const terminal = readFileSync(seen, 'utf8');
  rmSync(seen);
  await git.run(['update-ref', 'refs/heads/c', 'HEAD']);
  assert.equal(readFileSync(seen, 'utf8'), terminal);
  rmSync(hook);
  assert.equal(await git.hookless(), true);
  t.git('config', 'core.hooksPath', t.tmp('legit-hooks-'));
  assert.equal(await git.hookless(), false, 'hooks elsewhere');
});

test('many objects written together go into one pack that git reads; a few are written loose', async () => {
  t.commit('one', { f: '1\n' });
  const git = await Git.open(t.dir);
  const tree = t.git('rev-parse', 'HEAD^{tree}');
  let parent = t.git('rev-parse', 'HEAD');
  const inPack = () => t.git('count-objects', '-v').match(/^in-pack: (\d+)/m)?.[1];
  const big = Buffer.from('y'.repeat(70_000) + '\n');
  git.packNext();
  const blobs = [git.writeObject('blob', big), git.writeObject('blob', Buffer.alloc(0))];
  for (let i = 0; i < 300; i++) {
    const ident = 'Ann <ann@x.org> 1700000000 +0000';
    parent = git.writeCommit({ tree, parents: [parent], author: ident, committer: ident, extra: [], message: `c${i}\n` });
  }
  await git.flush();
  assert.equal(t.git('rev-list', '--count', parent), '301');
  assert.equal(t.git('cat-file', '-s', blobs[0]), String(big.length));
  assert.equal(t.git('cat-file', '-s', blobs[1]), '0');
  assert.equal(inPack(), '302');
  t.git('fsck', '--no-dangling');
  // A few, asked for the same way, are files of their own.
  git.packNext();
  const few = git.writeObject('blob', Buffer.from('few\n'));
  await git.flush();
  assert.equal(t.git('cat-file', 'blob', few), 'few');
  assert.equal(inPack(), '302');
});
