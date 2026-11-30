// Refs read from their files (Git.refsUnder) are what `git for-each-ref` lists: loose and packed,
// symrefs, folders; and anything odd is left to git.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Git } from '../src/server/git.ts';
import { setup } from './util.ts';

const t = setup();

async function same(git: Git, prefix: string, what: string) {
  const want = t.git('for-each-ref', '--format=%(refname) %(objectname)', prefix);
  const got = await git.refsUnder(prefix);
  assert.ok(got, `${what}: read`);
  assert.equal([...got].map(([r, s]) => `${r} ${s}`).join('\n'), want, what);
}

test('refs read from their files are what for-each-ref lists', async () => {
  const one = t.commit('one', { a: '1\n' });
  const two = t.commit('two', { a: '2\n' });
  const git = await Git.open(t.dir);
  t.git('update-ref', 'refs/remotes/origin/main', one);
  t.git('update-ref', 'refs/remotes/origin/feature/x', two);
  t.git('update-ref', 'refs/remotes/up/main', two);
  t.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  await same(git, 'refs/remotes/', 'loose');
  t.git('pack-refs', '--all');
  await same(git, 'refs/remotes/', 'packed');
  t.git('update-ref', 'refs/remotes/origin/main', two);
  t.git('update-ref', 'refs/remotes/origin/new', one);
  await same(git, 'refs/remotes/', 'loose over packed');
  t.git('update-ref', '-d', 'refs/remotes/up/main');
  await same(git, 'refs/remotes/', 'a packed one deleted');
  t.git('update-ref', 'refs/legit/backups/main/1-a', one);
  t.git('update-ref', 'refs/legit/backups/main/2-b', two);
  await same(git, 'refs/legit/backups/main/', 'backups');
  await same(git, 'refs/', 'all');
  assert.deepEqual(await git.refsUnder('refs/legit/backups/none/'), new Map(), 'none there');
  // A symref to nothing is skipped, as git does.
  t.git('symbolic-ref', 'refs/remotes/up/HEAD', 'refs/remotes/up/gone');
  assert.equal((await git.refsUnder('refs/remotes/'))?.has('refs/remotes/up/HEAD'), false);
  writeFileSync(join(t.dir, '.git/refs/remotes/origin/odd'), 'not a sha\n');
  assert.equal(await git.refsUnder('refs/remotes/'), undefined, 'a file that is no ref');
});
