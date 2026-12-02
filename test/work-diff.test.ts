import assert from 'node:assert/strict';
import { test } from 'node:test';
import { utimesSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CommitDiff } from '../src/shared/types.ts';
import { Git, type RunOpts } from '../src/server/git.ts';
import { shownWork, unwatchWork, watchWork, workChanged, workCounts, workDiff } from '../src/server/work.ts';
import { setup } from './util.ts';

const t = setup();

/** What a listing shows of each file. */
const shown = (d: CommitDiff) =>
  d.files.map((f) => ({ ...f, hunks: f.hunks.map((h) => ({ ...h, lines: h.lines.map((l) => ({ ...l })) })) }));

test("listing again asks git only for the patches of files that changed, and lists what a fresh look would", async () => {
  const { git, write, commit } = t;
  const body = (n: number, s: string) => Array.from({ length: n }, (_, k) => `${s} line ${k}\n`).join('');
  commit('base', { a: body(20, 'a'), b: body(20, 'b'), c: body(40, 'c'), x: 'x\n', 'é': 'e\n' });
  write('a', body(20, 'A'));
  write('b', body(10, 'b'));
  git('mv', 'c', 'd');
  write('d', body(40, 'c') + 'more\n');
  const repo = await Git.open(t.dir);
  const patches: string[][] = [];
  const run = repo.run.bind(repo);
  repo.run = (args: string[], opts?: RunOpts) => {
    if (args.includes('--patch-with-raw')) patches.push(args.slice(args.indexOf('HEAD') + 1));
    return run(args, opts);
  };
  const fresh = async () => shown((await workDiff(await Git.open(t.dir), '')).diff);
  // Only a file that changed a while ago can be told unchanged by its stat.
  await sleep(2100);
  const look = async () => shown((await workDiff(repo, '')).diff);
  assert.deepEqual(await look(), await fresh());
  // The first look names the files that changed (a rename by both its paths), so git looks at no other.
  assert.deepEqual(patches.splice(0), [['--', 'a', 'b', 'c', 'd']]);
  assert.deepEqual(await look(), await fresh());
  assert.deepEqual(patches.splice(0), []);

  write('b', body(5, 'b'));
  write('x', 'y\n');
  write('é', 'é\n');
  await sleep(2100);
  assert.deepEqual(await look(), await fresh());
  assert.deepEqual(patches.splice(0), [['--', 'b', 'x', 'é']]);

  // A changed .gitattributes can change any file's patch: all of them are asked for again (an untracked
  // one is only known once untracked files are listed, after the patches are asked for: so asked again).
  write('.gitattributes', 'a -diff\n');
  await sleep(2100);
  const binary = await look();
  assert.deepEqual(binary, await fresh());
  assert.equal(binary.find((f) => f.path === 'a')!.binary, true);
  assert.deepEqual(patches.splice(0), [[]]);
  // As does a new commit (each file that differs from it, by name).
  write('e', 'e\n');
  git('add', 'e');
  git('commit', '-qm', 'more', '--', 'e');
  assert.deepEqual(await look(), await fresh());
  assert.deepEqual(patches.splice(0), [['--', 'a', 'b', 'c', 'd', 'x', 'é']]);
  // A rename that no longer reads as one is a deletion and a file added.
  await sleep(2100);
  await look();
  patches.length = 0;
  write('d', 'something else\n');
  await sleep(2100);
  const split = await look();
  assert.deepEqual(split, await fresh());
  assert.deepEqual(split.filter((f) => f.path === 'c' || f.path === 'd').map((f) => f.status), ['D', 'A']);
  assert.deepEqual(patches.splice(0), [['--', 'c', 'd']]);
});

test("listing uncommitted changes takes the index's lock only to refresh files that were merely touched", async () => {
  const { write, commit } = t;
  commit('base', { a: 'a\n', b: 'b\n', c: 'c\n' });
  write('a', 'A\n');
  const repo = await Git.open(t.dir);
  const refreshes: string[][] = [];
  const run = repo.run.bind(repo);
  repo.run = (args: string[], opts?: RunOpts) => {
    if (args[0] === 'update-index' || args.includes('--refresh')) refreshes.push(args);
    return run(args, opts);
  };
  await sleep(1100);
  const paths = async () => (await workDiff(repo, '')).diff.files.map((f) => [f.path, f.stage]);
  assert.deepEqual(await paths(), [['a', 'none']]);
  assert.equal(refreshes.length, 0);
  // Same content, new stat: not a change, and refreshed once, it alone.
  utimesSync(`${t.dir}/b`, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(await paths(), [['a', 'none']]);
  assert.deepEqual(refreshes, [['--literal-pathspecs', 'add', '--refresh', '--', 'b']]);
  assert.deepEqual(await paths(), [['a', 'none']]);
  assert.equal(refreshes.length, 1);
});

test("a touched file a refresh doesn't settle isn't refreshed again on every look, only once it's touched again", async () => {
  const { write, commit } = t;
  commit('base', { a: 'a\n', b: 'b\n' });
  write('a', 'A\n');
  const repo = await Git.open(t.dir);
  const refreshes: string[][] = [];
  const run = repo.run.bind(repo);
  // Each refresh writes the index (which wakes the watcher, and so another look) but leaves the file as it was.
  repo.run = (args: string[], opts?: RunOpts) => {
    if (args[0] === 'update-index' || args.includes('--refresh')) return (refreshes.push(args), Promise.resolve({ code: 0, out: Buffer.alloc(0), err: '' }));
    return run(args, opts);
  };
  await sleep(1100);
  const paths = async () => (await workDiff(repo, '')).diff.files.map((f) => [f.path, f.stage]);
  utimesSync(`${t.dir}/b`, new Date(), new Date(Date.now() - 5000));
  for (let k = 0; k < 3; k++) assert.deepEqual(await paths(), [['a', 'none']]);
  assert.equal(refreshes.length, 1);
  utimesSync(`${t.dir}/b`, new Date(), new Date(Date.now() - 4000));
  assert.deepEqual(await paths(), [['a', 'none']]);
  assert.equal(refreshes.length, 2);
});

test('listing uncommitted changes looks at only the staged files a second time, and says the same of them as a look at every file', async () => {
  const { git, write, commit } = t;
  commit('base', { a: 'a\n', b: 'b\n', c: 'c\n', d: 'd\n' });
  const repo = await Git.open(t.dir);
  const statuses: string[][] = [];
  const run = repo.run.bind(repo);
  repo.run = (args: string[], opts?: RunOpts) => {
    if (args.includes('status')) statuses.push(args.slice(args.indexOf('--') + 1 || args.length));
    return run(args, opts);
  };
  const stages = async () => (await workDiff(repo, '')).diff.files.map((f) => [f.path, f.stage]);
  // Nothing staged: the diff from HEAD says it all.
  write('a', 'A\n');
  assert.deepEqual(await stages(), [['a', 'none']]);
  assert.deepEqual(statuses.splice(0), []);
  // Staged wholly, staged and changed again, and staged then changed back.
  write('b', 'B\n');
  write('c', 'C\n');
  write('d', 'D\n');
  git('add', 'b', 'c', 'd');
  write('c', 'CC\n');
  write('d', 'd\n');
  assert.deepEqual(await stages(), [['a', 'none'], ['b', 'all'], ['c', 'some'], ['d', 'some']]);
  assert.deepEqual(statuses.splice(0), [['b', 'c', 'd']]);
});

test('watched, a look at uncommitted changes is given again until a change is seen, or the index or HEAD changes', async () => {
  const { git, write, commit } = t;
  commit('base', { a: 'a\n', b: 'b\n' });
  write('a', 'A\n');
  const repo = await Git.open(t.dir);
  let looks = 0;
  const run = repo.run.bind(repo);
  repo.run = (args: string[], opts?: RunOpts) => {
    if (args.includes('status') || args.includes('--others')) looks++;
    return run(args, opts);
  };
  const counts = async () => (await workCounts(repo)).counts;
  const listed = async () => (await shownWork(repo)).diff.files.map((f) => [f.path, f.stage]);
  const one = { staged: 0, unstaged: 1, untracked: 0 };
  // Unwatched, every look is a new one.
  await counts();
  await counts();
  assert.equal(looks, 2);
  watchWork(repo);
  try {
    looks = 0;
    // Asked together or one after the other: one look.
    assert.deepEqual(await Promise.all([counts(), counts()]), [one, one]);
    assert.deepEqual(await listed(), [['a', 'none']]);
    assert.deepEqual(await counts(), one);
    assert.deepEqual(await listed(), [['a', 'none']]);
    assert.equal(looks, 2);
    // A file changing, as the watcher says.
    write('n', 'n\n');
    workChanged(repo);
    assert.deepEqual(await counts(), { staged: 0, unstaged: 1, untracked: 1 });
    assert.deepEqual(await listed(), [['a', 'none'], ['n', 'none']]);
    // The index changing (staging), told or not.
    git('add', 'a');
    assert.deepEqual(await counts(), { staged: 1, unstaged: 0, untracked: 1 });
    assert.deepEqual(await listed(), [['a', 'all'], ['n', 'none']]);
    // HEAD moving.
    git('commit', '-qm', 'a');
    assert.deepEqual(await counts(), { staged: 0, unstaged: 0, untracked: 1 });
    assert.deepEqual(await listed(), [['n', 'none']]);
    // No longer watched: looked at again.
    unwatchWork(repo);
    looks = 0;
    await counts();
    await counts();
    assert.equal(looks, 2);
  } finally {
    unwatchWork(repo);
  }
});
