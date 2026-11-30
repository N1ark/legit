// The index's entries read from the file (indexfile.ts) are what `git ls-files` lists, in every
// index format git writes; indexes only git can read (split, sparse) are left to it.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Git } from '../src/server/git.ts';
import { IndexReader, lsFiles } from '../src/server/indexfile.ts';
import { profiled } from '../src/server/profile.ts';
import { env, setup } from './util.ts';

const t = setup();

const ASKED = [
  ['ls-files', '-s', '-z'],
  ['ls-files', '-u', '-z'],
  ['ls-files', '--stage', '-z', '--', 'dir'],
  ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', 'dir/sub', 'a', 'missing'],
  ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', 'd'],
  ['--literal-pathspecs', 'ls-files', '-u', '-z', '--', 'c', 'dir'],
  ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', 'é f'],
];

/** Each of `ASKED` read from the file is what git says, and no git ran for it. */
async function same(what: string) {
  const git = await Git.open(t.dir);
  const entries = await new IndexReader(join(t.dir, '.git', 'index'), 20).entries();
  assert.ok(entries, `${what}: read`);
  for (const args of ASKED) {
    const want = spawnSync('git', args, { cwd: t.dir, env }).stdout.toString('latin1');
    assert.equal(lsFiles(args, entries)?.toString('latin1'), want, `${what}: git ${args.join(' ')}`);
    let gits = 0;
    const got = await profiled('test', async (timing) => {
      const r = await git.run(args);
      for (const [k, p] of timing.parts) if (k.startsWith('git ')) gits += p.count;
      return r;
    });
    assert.equal(got.out.toString('latin1'), want, `${what}: Git.run ${args.join(' ')}`);
    assert.equal(gits, 0, `${what}: no git for ${args.join(' ')}`);
  }
}

function conflicted() {
  for (const d of ['dir/sub']) mkdirSync(join(t.dir, d), { recursive: true });
  t.commit('base', { a: '1\n', c: 'base\n', 'é f': 'x\n', 'dir/sub/x': '1\n', 'dir/y': '1\n', d: 'd\n' });
  t.git('checkout', '-q', '-b', 'other');
  t.commit('theirs', { c: 'theirs\n', 'dir/y': 'theirs\n' });
  t.git('checkout', '-q', 'main');
  t.commit('ours', { c: 'ours\n', 'dir/y': 'ours\n', 'd-e': 'x\n', 'dir-z': 'x\n' });
  spawnSync('git', ['merge', '-q', 'other'], { cwd: t.dir, env });
}

test('every index version reads as git lists it, conflicts, intent-to-add and skip-worktree included', async () => {
  conflicted();
  assert.match(t.git('ls-files', '-u'), /\tc\n.*\tc\n/s, 'conflicted');
  t.write('new', 'n\n');
  t.git('add', '-N', 'new');
  t.git('update-index', '--skip-worktree', 'a');
  for (const v of ['2', '3', '4']) {
    t.git('update-index', `--index-version=${v}`);
    await same(`version ${v}`);
  }
});

test('a long path, past what the entry header holds, reads in full', async () => {
  t.commit('one', { a: '1\n' });
  // 5000 bytes: no folder can be that deep on disk, but an index entry can name it.
  const deep = Array.from({ length: 50 }, (_, k) => `folder-${k}-`.padEnd(99, 'x')).join('/');
  const blob = t.git('rev-parse', 'HEAD:a');
  t.git('update-index', '--add', '--cacheinfo', `100644,${blob},${deep}/file`);
  for (const v of ['2', '4']) {
    t.git('update-index', `--index-version=${v}`);
    const entries = (await new IndexReader(join(t.dir, '.git', 'index'), 20).entries())!;
    const want = spawnSync('git', ['ls-files', '-s', '-z'], { cwd: t.dir, env }).stdout.toString('latin1');
    assert.equal(lsFiles(['ls-files', '-s', '-z'], entries)?.toString('latin1'), want, `version ${v}`);
  }
});

test('a split or sparse index, and other arguments, are left to git', async () => {
  for (const d of ['dir', 'other']) mkdirSync(join(t.dir, d));
  t.commit('one', { a: '1\n', 'dir/b': '1\n', 'other/c': '1\n' });
  const entries = (await new IndexReader(join(t.dir, '.git', 'index'), 20).entries())!;
  assert.equal(lsFiles(['ls-files', '-s'], entries), null, 'without -z');
  assert.equal(lsFiles(['ls-files', '-z'], entries), null, 'names only');
  assert.equal(lsFiles(['ls-files', '-s', '-z', '--', 'd*'], entries), null, 'a glob');
  assert.equal(lsFiles(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', 'dir/'], entries), null, 'a trailing slash');
  assert.equal(lsFiles(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', '.'], entries), null, 'the root');
  t.git('update-index', '--split-index');
  assert.equal(await new IndexReader(join(t.dir, '.git', 'index'), 20).entries(), null, 'split');
  const git = await Git.open(t.dir);
  const want = spawnSync('git', ['ls-files', '-s', '-z'], { cwd: t.dir, env }).stdout.toString('latin1');
  assert.equal((await git.run(['ls-files', '-s', '-z'])).out.toString('latin1'), want, 'split, by git');
  t.git('update-index', '--no-split-index');
  t.git('sparse-checkout', 'set', '--sparse-index', 'dir');
  assert.equal(await new IndexReader(join(t.dir, '.git', 'index'), 20).entries(), null, 'sparse');
});
