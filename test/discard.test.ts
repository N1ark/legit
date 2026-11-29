import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { discard, discarded, restoreDiscarded, trashing } from '../src/server/discard.ts';
import { Repo } from '../src/server/repo.ts';

let dir = '';
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Ann', GIT_AUTHOR_EMAIL: 'ann@x.org', GIT_COMMITTER_NAME: 'Ann', GIT_COMMITTER_EMAIL: 'ann@x.org',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
const write = (f: string, s: string | Buffer) => writeFileSync(join(dir, f), s);
const read = (f: string) => readFileSync(join(dir, f), 'utf8');
const commit = (msg: string, files: Record<string, string>) => {
  for (const [f, s] of Object.entries(files)) write(f, s);
  git('add', '-A');
  git('commit', '-qm', msg);
  return git('rev-parse', 'HEAD');
};
const lines = (edit: (l: string[]) => void) => {
  const l = 'abcdefghijklmnopqrst'.split('');
  edit(l);
  return l.join('\n') + '\n';
};
/** The index and the legit backups, which a discard must leave alone. */
const untouched = () => [git('ls-files', '-s'), git('for-each-ref', 'refs/legit/backups')];
const changedFile = async (repo: Repo, path: string) => {
  const changes = await repo.work();
  return { key: changes.sha, f: changes.files.find((x) => x.path === path)! };
};
/** The changed lines of `f` that read one of `texts`. */
const linesOf = (f: { hunks: { lines: { s: string; i?: number }[] }[] }, ...texts: string[]) =>
  f.hunks.flatMap((h) => h.lines.filter((l) => l.i !== undefined && texts.includes(l.s)).map((l) => l.i!));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'legit-test-'));
  dirs.push(dir);
  git('init', '-q', '-b', 'main');
});

test('discard lines: the rest of the file stays; staged ones leave the index too, and come back', async () => {
  commit('base', { f: lines(() => {}) });
  write('f', lines((l) => { l[1] = 'B'; }));
  git('add', 'f');
  const staged = git('ls-files', '-s');
  write('f', lines((l) => { l[1] = 'B'; l[15] = 'P'; }));
  const repo = await Repo.open(dir);
  const was = untouched();
  let { key, f } = await changedFile(repo, 'f');
  // An unstaged change ("p" -> "P"): the index is untouched.
  const r = await discard(repo, { key, selection: { f: linesOf(f, 'p', 'P') } });
  assert.equal(read('f'), lines((l) => { l[1] = 'B'; }));
  assert.equal(git('ls-files', '-s'), staged);
  assert.deepEqual(untouched(), was);
  assert.match(r.ref!, /^refs\/legit\/discarded\/\d+$/);
  // The snapshot holds the file as it was; its second parent, as it was left.
  assert.equal(git('show', `${r.ref}:f`) + '\n', lines((l) => { l[1] = 'B'; l[15] = 'P'; }));
  assert.equal(git('show', `${r.ref}^2:f`) + '\n', lines((l) => { l[1] = 'B'; }));
  assert.equal(git('rev-parse', `${r.ref}^1`), git('rev-parse', 'HEAD'));

  // A staged one ("b" -> "B"): out of the file and the index, both saved.
  ({ key, f } = await changedFile(repo, 'f'));
  const r2 = await discard(repo, { key, selection: { f: linesOf(f, 'b', 'B') } });
  assert.equal(read('f'), lines(() => {}));
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-list', '--no-walk', '--parents', r2.ref!).split(' ').length, 5);
  assert.equal(git('show', `${r2.ref}^3:f`) + '\n', lines((l) => { l[1] = 'B'; }));
  await restoreDiscarded(repo, { ref: r2.ref! });
  assert.equal(read('f'), lines((l) => { l[1] = 'B'; }));
  assert.equal(git('ls-files', '-s'), staged);
});

test('discarded lines go through checkout filters (line endings)', async () => {
  git('config', 'core.autocrlf', 'true');
  commit('base', { f: 'a\r\nb\r\nc\r\n' });
  write('f', 'A\r\nb\r\nC\r\n');
  const repo = await Repo.open(dir);
  const { key, f } = await changedFile(repo, 'f');
  await discard(repo, { key, selection: { f: linesOf(f, 'c', 'C') } });
  assert.equal(read('f'), 'A\r\nb\r\nc\r\n');
});

test('discard whole files, untracked files, and restore them all', async () => {
  commit('base', { f: '1\n', g: 'g\n', gone: 'x\n' });
  write('f', '2\n');
  write('g', 'staged\n');
  git('add', 'g');
  write('g', 'staged and more\n');
  rmSync(join(dir, 'gone'));
  mkdirSync(join(dir, 'new/deep'), { recursive: true });
  write('new/deep/n.txt', 'one\ntwo\n');
  const repo = await Repo.open(dir);
  const was = untouched();
  const changes = await repo.work();
  const r = await discard(repo, { key: changes.sha, selection: { f: 'all', g: 'all', gone: 'all', 'new/deep/n.txt': 'all' } });
  assert.equal(r.files, 4);
  assert.equal(read('f'), '1\n');
  assert.equal(read('g'), 'g\n');
  assert.equal(read('gone'), 'x\n');
  assert.equal(existsSync(join(dir, 'new')), false);
  assert.equal(git('status', '--porcelain'), '');

  const list = await discarded(repo.git);
  assert.equal(list.length, 1);
  assert.equal(list[0].label, 'discarded changes to 4 files');
  assert.deepEqual([...list[0].files].sort(), ['f', 'g', 'gone', 'new/deep/n.txt']);

  const back = await restoreDiscarded(repo, { ref: r.ref! });
  assert.deepEqual([back.restored, back.conflicts], [4, []]);
  assert.equal(read('f'), '2\n');
  assert.equal(read('g'), 'staged and more\n');
  assert.equal(existsSync(join(dir, 'gone')), false);
  assert.equal(read('new/deep/n.txt'), 'one\ntwo\n');
  assert.deepEqual(untouched(), was);
  // Restoring again finds everything already there.
  assert.equal((await restoreDiscarded(repo, { ref: r.ref! })).restored, 0);
  await assert.rejects(restoreDiscarded(repo, { ref: 'refs/legit/backups/main/1-edit' }), /Not a legit discard/);
});

test('discarding thousands of files (staged, unstaged, deleted, untracked, through filters) puts back every one', async () => {
  git('config', 'core.autocrlf', 'true');
  const n = 1200;
  const files: Record<string, string> = {};
  for (let i = 0; i < n; i++) files[`d${i % 30}/f${i}.txt`] = `line ${i}\r\nsame\r\n`;
  for (let i = 0; i < 30; i++) mkdirSync(join(dir, `d${i}`));
  commit('base', files);
  for (let i = 0; i < n; i++) write(`d${i % 30}/f${i}.txt`, `changed ${i}\r\nsame\r\n`);
  git('add', 'd0');
  for (let i = 0; i < n; i += 100) rmSync(join(dir, `d${i % 30}/f${i}.txt`));
  mkdirSync(join(dir, 'new'));
  for (let i = 0; i < 50; i++) write(`new/n${i}`, `${i}\n`);
  const repo = await Repo.open(dir);
  const changes = await repo.work();
  assert.equal(changes.files.length, n + 50);
  const r = await discard(repo, { key: changes.sha, selection: Object.fromEntries(changes.files.map((f) => [f.path, 'all'])) });
  assert.equal(r.files, n + 50);
  for (let i = 0; i < n; i++) assert.equal(read(`d${i % 30}/f${i}.txt`), `line ${i}\r\nsame\r\n`);
  assert.equal(existsSync(join(dir, 'new')), false);
  assert.equal(git('status', '--porcelain'), '');
  // All of it saved first, what was staged included.
  assert.equal(git('show', `${r.ref}:d1/f1.txt`), 'changed 1\r\nsame');
  assert.equal(git('show', `${r.ref}:new/n7`), '7');
  assert.equal(git('show', `${r.ref}^3:d0/f30.txt`), 'changed 30\nsame');
  const back = await restoreDiscarded(repo, { ref: r.ref! });
  assert.equal(back.restored, n + 50);
  assert.equal(read('d1/f1.txt'), 'changed 1\r\nsame\r\n');
  assert.equal(existsSync(join(dir, 'd0/f0.txt')), false);
});

test('binary files, modes and symlinks round-trip byte for byte', async () => {
  const bin = Buffer.from([0, 1, 2, 255, 254, 10, 0, 13]);
  commit('base', { 'b.bin': 'old\0bin', 'run.sh': '#!/bin/sh\n', t: 'target\n' });
  symlinkSync('t', join(dir, 'link'));
  git('add', 'link');
  git('commit', '-qm', 'link');
  write('b.bin', bin);
  chmodSync(join(dir, 'run.sh'), 0o755);
  rmSync(join(dir, 'link'));
  symlinkSync('elsewhere', join(dir, 'link'));
  const repo = await Repo.open(dir);
  const changes = await repo.work();
  assert.deepEqual(changes.files.map((f) => f.path).sort(), ['b.bin', 'link', 'run.sh']);
  const r = await discard(repo, { key: changes.sha, selection: { 'b.bin': 'all', 'run.sh': 'all', link: 'all' } });
  assert.equal(read('b.bin'), 'old\0bin');
  assert.equal(lstatSync(join(dir, 'run.sh')).mode & 0o111, 0);
  assert.equal(readlinkSync(join(dir, 'link')), 't');
  assert.equal(git('status', '--porcelain'), '');

  await restoreDiscarded(repo, { ref: r.ref! });
  assert.deepEqual(readFileSync(join(dir, 'b.bin')), bin);
  assert.notEqual(lstatSync(join(dir, 'run.sh')).mode & 0o100, 0);
  assert.equal(readlinkSync(join(dir, 'link')), 'elsewhere');
});

test('refuses files that changed since they were shown; untracked files lose lines too', async () => {
  commit('base', { f: '1\n' });
  write('f', '2\n');
  write('u', 'a\nb\n');
  const repo = await Repo.open(dir);
  const changes = await repo.work();
  write('f', '3\n');
  await assert.rejects(discard(repo, { key: changes.sha, selection: { f: 'all' } }), /changed since it was shown/);
  assert.equal(read('f'), '3\n');
  assert.deepEqual(await discarded(repo.git), []);
  await discard(repo, { key: changes.sha, selection: { u: [0] } });
  assert.equal(read('u'), 'b\n');
  assert.equal(git('ls-files', 'u'), '');
});

test('restore refuses files changed since the discard unless told to overwrite, saving them first', async () => {
  commit('base', { f: '1\n', g: '1\n' });
  write('f', 'mine\n');
  write('g', 'mine too\n');
  const repo = await Repo.open(dir);
  const changes = await repo.work();
  const r = await discard(repo, { key: changes.sha, selection: { f: 'all', g: 'all' } });
  write('f', 'newer\n');
  const refused = await restoreDiscarded(repo, { ref: r.ref! });
  assert.deepEqual([refused.restored, refused.conflicts], [0, ['f']]);
  assert.equal(read('f'), 'newer\n');
  assert.equal(read('g'), '1\n');

  const forced = await restoreDiscarded(repo, { ref: r.ref!, overwrite: true });
  assert.equal(forced.restored, 2);
  assert.equal(read('f'), 'mine\n');
  assert.equal(read('g'), 'mine too\n');
  // The overwritten content is a discard of its own, which brings it back.
  assert.ok(forced.saved);
  assert.equal(git('show', `${forced.saved}:f`), 'newer');
  assert.equal((await discarded(repo.git))[0].ref, forced.saved);
  await restoreDiscarded(repo, { ref: forced.saved! });
  assert.equal(read('f'), 'newer\n');
  assert.equal(read('g'), 'mine too\n');
});

test('big files go to the Trash instead of into git, and are refused if they cannot', async () => {
  const trash = mkdtempSync(join(tmpdir(), 'legit-trash-'));
  dirs.push(trash);
  const saved = { ...trashing };
  trashing.above = 10;
  let fail = false;
  trashing.trash = async (p) => {
    if (fail) throw new Error('no Trash here');
    renameSync(p, join(trash, 'big'));
  };
  try {
    commit('base', { small: '1\n' });
    write('big', 'x'.repeat(100));
    write('small', '2\n');
    const repo = await Repo.open(dir);
    let changes = await repo.work();
    fail = true;
    await assert.rejects(discard(repo, { key: changes.sha, selection: { big: 'all', small: 'all' } }), /Couldn't move big to the Trash.*Nothing was discarded/s);
    assert.equal(read('big'), 'x'.repeat(100));
    assert.equal(read('small'), '2\n');
    fail = false;
    changes = await repo.work();
    const r = await discard(repo, { key: changes.sha, selection: { big: 'all', small: 'all' } });
    assert.deepEqual(r.trashed, ['big']);
    assert.equal(existsSync(join(dir, 'big')), false);
    assert.equal(readFileSync(join(trash, 'big'), 'utf8'), 'x'.repeat(100));
    assert.equal(read('small'), '1\n');
    assert.equal(git('ls-tree', '--name-only', r.ref!), 'small');
    assert.deepEqual((await discarded(repo.git))[0].files.toSorted(), ['big (moved to the Trash)', 'small']);

    // An edit that lands mid-discard stops it before that file is touched.
    write('big', 'y'.repeat(100));
    write('small', '3\n');
    changes = await repo.work();
    trashing.trash = async (p) => {
      renameSync(p, join(trash, 'big2'));
      write('small', 'edited meanwhile\n');
    };
    await assert.rejects(
      discard(repo, { key: changes.sha, selection: { big: 'all', small: 'all' } }),
      /small changed in the meantime, so it was left as it is\. 1 of 2 files were discarded before that\. What was there before is saved in refs\/legit\/discarded\//,
    );
    assert.equal(read('small'), 'edited meanwhile\n');
  } finally {
    Object.assign(trashing, saved);
  }
});

test('discard staged lines: out of the index and the file, unstaged changes kept, and back', async () => {
  commit('base', { f: lines(() => {}) });
  write('f', lines((l) => { l[1] = 'B'; l[15] = 'P'; }));
  git('add', 'f');
  write('f', lines((l) => { l[1] = 'B'; l[8] = 'I'; l[15] = 'P'; }));
  const indexBefore = git('ls-files', '-s');
  const repo = await Repo.open(dir);
  const { key, f } = await changedFile(repo, 'f');
  assert.deepEqual([f.stage, f.staged!.length], ['some', 4]);
  const r = await discard(repo, { key, selection: { f: linesOf(f, 'p', 'P') } });
  assert.equal(git('show', ':f') + '\n', lines((l) => { l[1] = 'B'; }));
  assert.equal(read('f'), lines((l) => { l[1] = 'B'; l[8] = 'I'; }));
  assert.equal(git('for-each-ref', 'refs/legit/backups'), '');
  // HEAD, the files as left, and the index before and after.
  assert.equal(git('rev-list', '--no-walk', '--parents', r.ref!).split(' ').length, 5);
  assert.equal(git('show', `${r.ref}^3:f`) + '\n', lines((l) => { l[1] = 'B'; l[15] = 'P'; }));
  // Both the file and what was staged come back.
  const back = await restoreDiscarded(repo, { ref: r.ref! });
  assert.equal(back.restored, 1);
  assert.equal(read('f'), lines((l) => { l[1] = 'B'; l[8] = 'I'; l[15] = 'P'; }));
  assert.equal(git('ls-files', '-s'), indexBefore);
});

test('discard a staged new file and a staged deletion, then restore both', async () => {
  commit('base', { gone: 'x\n', keep: 'k\n' });
  write('new', 'n\n');
  git('add', 'new');
  git('rm', '-q', 'gone');
  const indexBefore = git('ls-files', '-s');
  const repo = await Repo.open(dir);
  const changes = await repo.work();
  const r = await discard(repo, { key: changes.sha, selection: { new: 'all', gone: 'all' } });
  assert.equal(existsSync(join(dir, 'new')), false);
  assert.equal(read('gone'), 'x\n');
  assert.equal(git('status', '--porcelain'), '');
  await restoreDiscarded(repo, { ref: r.ref! });
  assert.equal(read('new'), 'n\n');
  assert.equal(existsSync(join(dir, 'gone')), false);
  assert.equal(git('ls-files', '-s'), indexBefore);
});

test('a line edited again after staging is discarded from both; a file that changed is refused', async () => {
  commit('base', { f: lines(() => {}) });
  write('f', lines((l) => { l[1] = 'B'; }));
  git('add', 'f');
  write('f', lines((l) => { l[1] = 'B2'; }));
  const repo = await Repo.open(dir);
  let { key, f } = await changedFile(repo, 'f');
  assert.deepEqual([f.staged, f.mixed], [[], linesOf(f, 'b', 'B2')]);
  const r = await discard(repo, { key, selection: { f: linesOf(f, 'b', 'B2') } });
  assert.equal(git('status', '--porcelain'), '');
  await restoreDiscarded(repo, { ref: r.ref! });
  assert.equal(git('show', ':f') + '\n', lines((l) => { l[1] = 'B'; }));
  assert.equal(read('f'), lines((l) => { l[1] = 'B2'; }));

  ({ key, f } = await changedFile(repo, 'f'));
  write('f', lines((l) => { l[1] = 'B'; l[3] = 'D'; }));
  git('add', 'f');
  const state = () => [git('ls-files', '-s'), read('f'), git('for-each-ref', 'refs/legit')];
  const was = state();
  await assert.rejects(discard(repo, { key, selection: { f: 'all' } }), /changed since it was shown/);
  assert.deepEqual(state(), was);
});
