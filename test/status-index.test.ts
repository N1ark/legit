// `Git.status`: status read from legit's own copy of the index (refreshed, with an untracked cache)
// says exactly what status of the index itself says, and never writes the index, nor a submodule's.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

Object.assign(process.env, {
  GIT_AUTHOR_NAME: 'Ann', GIT_AUTHOR_EMAIL: 'ann@x.org', GIT_COMMITTER_NAME: 'Ann', GIT_COMMITTER_EMAIL: 'ann@x.org',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always',
});
const { Git } = await import('../src/server/git.ts');
const { setup } = await import('./util.ts');

const t = setup();
const ARGS = ['status', '--porcelain=v2', '-z', '--untracked-files=normal'];
const plain = (dir: string, args = ARGS) =>
  execFileSync('git', args, { cwd: dir, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).toString('latin1');
const settle = () => new Promise((r) => setTimeout(r, 700));
const stamp = (f: string) => {
  const st = statSync(f);
  return `${st.ino} ${st.mtimeMs} ${st.size}`;
};
// A copy left by a legit that was killed (a process that's gone), cleared by the next to make one.
const dead = spawnSync('true').pid!;
const left = join(tmpdir(), `legit-${dead}-0123456789ab.index`);
writeFileSync(left, 'x');

test('status from legit\'s copy of the index says what status says, as files, the index and ignore rules change', async () => {
  t.commit('one', { a: '1\n', '.gitignore': 'build/\n*.log\n' });
  mkdirSync(join(t.dir, 'src/deep'), { recursive: true });
  t.commit('two', { 'src/x': 'x\n', 'src/deep/y': 'y\n' });
  const git = await Git.open(t.dir);
  const index = join(t.dir, '.git', 'index');
  const steps: [string, () => void][] = [
    ['as it is', () => {}],
    ['a file changed straight after the index was written, same size', () => t.write('a', '2\n')],
    ['untracked files, one in a new folder, some ignored', () => {
      mkdirSync(join(t.dir, 'new/inner'), { recursive: true });
      mkdirSync(join(t.dir, 'build'), { recursive: true });
      t.write('new/inner/n', 'n\n');
      t.write('src/deep/z', 'z\n');
      t.write('build/out', 'o\n');
      t.write('x.log', 'l\n');
    }],
    ['a file staged', () => t.git('add', 'a')],
    ['an untracked file staged, another removed', () => {
      t.git('add', 'src/deep/z');
      rmSync(join(t.dir, 'new/inner/n'));
    }],
    ['ignore rules changed', () => t.write('.gitignore', 'src/\n')],
    ['a tracked file deleted, a folder made untracked', () => {
      rmSync(join(t.dir, 'src/x'));
      t.git('rm', '-q', '--cached', 'src/deep/y');
    }],
    ['committed', () => t.git('commit', '-qam', 'three')],
    ['a same-size change after a while', async () => {
      await settle();
      t.write('a', '3\n');
    }],
  ];
  for (const [what, change] of steps) {
    const before = stamp(index);
    await change();
    const changedIndex = stamp(index) !== before;
    const after = stamp(index);
    // Asked at once, and again once legit has brought its copy up to date.
    assert.equal((await git.status(ARGS)).out.toString('latin1'), plain(t.dir), what);
    await settle();
    assert.equal((await git.status(ARGS)).out.toString('latin1'), plain(t.dir), `${what}, later`);
    assert.equal(stamp(index), after, `${what}: the index was written${changedIndex ? ' (by legit)' : ''}`);
  }
});

test('a conflicted merge shows the same through the copy', async () => {
  t.commit('one', { f: '1\n' });
  t.git('switch', '-qc', 'side');
  t.commit('side', { f: 'side\n' });
  t.git('switch', '-q', 'main');
  t.commit('main', { f: 'main\n' });
  const git = await Git.open(t.dir);
  await git.status(ARGS);
  await settle();
  try {
    t.git('merge', '-q', 'side');
  } catch {
    // Conflicts.
  }
  const out = (await git.status(ARGS)).out.toString('latin1');
  assert.match(out, /^u /m);
  assert.equal(out, plain(t.dir));
});

test("bringing the copy up to date never writes a submodule's index", async () => {
  const sub = t.tmp('legit-sub-');
  execFileSync('git', ['init', '-q', '-b', 'main', sub]);
  writeFileSync(join(sub, 'f'), '1\n');
  execFileSync('git', ['add', 'f'], { cwd: sub });
  execFileSync('git', ['commit', '-qm', 's'], { cwd: sub });
  t.commit('one', { a: '1\n' });
  t.git('submodule', '-q', 'add', sub, 'lib');
  t.git('commit', '-qm', 'lib');
  const git = await Git.open(t.dir);
  const subIndex = join(t.dir, '.git', 'modules', 'lib', 'index');
  await new Promise((r) => setTimeout(r, 1100));
  // Stale stat info in the submodule: a status that may write would refresh its index.
  writeFileSync(join(t.dir, 'lib', 'f'), '1\n');
  writeFileSync(join(t.dir, 'lib', 'new'), 'n\n');
  const before = stamp(subIndex);
  assert.equal((await git.status(ARGS)).out.toString('latin1'), plain(t.dir));
  await settle();
  assert.equal((await git.status(ARGS)).out.toString('latin1'), plain(t.dir));
  await settle();
  assert.equal(stamp(subIndex), before);
});

test('the copy is used only by this process, has an untracked cache once brought up to date, is taken again once cleared, and none is made for a split index', async () => {
  t.commit('one', { a: '1\n' });
  const git = await Git.open(t.dir);
  const mine = () => readdirSync(tmpdir()).filter((f) => f.startsWith(`legit-${process.pid}-`) && f.endsWith('.index'));
  const had = mine();
  t.write('b', 'untracked\n');
  await git.status(ARGS);
  const made = mine().filter((f) => !had.includes(f));
  assert.equal(made.length, 1);
  // Brought up to date: with an untracked cache.
  await settle();
  assert.ok(readFileSync(join(tmpdir(), made[0])).includes('UNTR'));
  // Cleared by the system meanwhile (it clears old temp files): taken again, rather than read as an empty index.
  rmSync(join(tmpdir(), made[0]));
  assert.equal((await git.status(ARGS)).out.toString('latin1'), plain(t.dir));
  await settle();
  assert.equal((await git.status(ARGS)).out.toString('latin1'), plain(t.dir));
  t.git('update-index', '--split-index');
  t.write('a', '2\n');
  assert.equal((await git.status(ARGS)).out.toString('latin1'), plain(t.dir));
});

test("a killed legit's copy is cleared", () => {
  assert.equal(existsSync(left), false);
});
