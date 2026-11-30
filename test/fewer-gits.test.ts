// What legit works out without a git (which, on a machine busy with something else, can take a second
// just to start) is what git would say: generated files when no attributes file mentions it, the
// first-parent history of commits git itself made, the conflict view's diff.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatedPaths } from '../src/server/generated.ts';
import { Git } from '../src/server/git.ts';
import { profiled } from '../src/server/profile.ts';
import { Repo } from '../src/server/repo.ts';
import { conflictDiff, continueOp, resolveBlock } from '../src/server/sync.ts';
import { env, setup } from './util.ts';

const t = setup();

/** `fn()`, and the gits it ran, by subcommand. */
async function counted<T>(fn: () => Promise<T>): Promise<[T, Map<string, number>]> {
  const gits = new Map<string, number>();
  const r = await profiled('test', async (timing) => {
    const r = await fn();
    for (const [k, p] of timing.parts) if (k.startsWith('git ') && !k.includes('--batch') && !k.includes('--stdin')) gits.set(k.slice(4), p.count);
    return r;
  });
  return [r, gits];
}

/** check-attr's own answer for `paths`, as generatedPaths reads it. */
function checkAttr(sha: string | null, paths: string[]): string[] {
  const out = spawnSync('git', ['check-attr', '-z', '--stdin', ...(sha ? [`--source=${sha}`] : []), 'linguist-generated'], { cwd: t.dir, env, input: paths.map((p) => p + '\0').join('') }).stdout.toString('latin1').split('\0');
  const set: string[] = [];
  for (let k = 0; k + 2 < out.length; k += 3) if (out[k + 2] === 'set' || out[k + 2] === 'true') set.push(out[k]);
  return set.sort();
}

test('generated files: with no attributes file mentioning linguist-generated, no check-attr runs, and the answer is the same', async () => {
  for (const d of ['a/b', 'c']) mkdirSync(join(t.dir, d), { recursive: true });
  const paths = ['x.rs', 'a/y.rs', 'a/b/z.rs', 'c/w.rs', 'Cargo.lock'];
  const plain = t.commit('plain', Object.fromEntries(paths.map((p) => [p, 'x\n'])));
  const others = t.commit('other attributes', { '.gitattributes': '*.rs text eol=lf\n[attr]bin -diff\n', 'a/b/.gitattributes': '*.rs -text\n' });
  const git = await Git.open(t.dir);
  for (const sha of [plain, others, null]) {
    const [got, gits] = await counted(() => generatedPaths(git, sha, paths));
    assert.deepEqual([...got].sort(), ['Cargo.lock'], `${sha}`);
    assert.equal(gits.get('check-attr'), undefined, `no check-attr for ${sha}`);
    assert.deepEqual(checkAttr(sha, paths), []);
  }
  // Mentioned deep down (in a commit, on disk, only in the index): git is asked, and says.
  const deep = t.commit('deep', { 'a/b/.gitattributes': 'z.rs linguist-generated\n' });
  for (const sha of [deep, null]) {
    const [got, gits] = await counted(() => generatedPaths(git, sha, paths));
    assert.deepEqual([...got].sort(), ['Cargo.lock', 'a/b/z.rs'], `${sha}`);
    assert.equal(gits.get('check-attr'), 1);
  }
  rmSync(join(t.dir, 'a/b/.gitattributes'));
  const [got] = await counted(() => generatedPaths(git, null, paths));
  assert.deepEqual([...got].sort(), ['Cargo.lock', ...checkAttr(null, paths)].sort(), 'read from the index when not on disk');
  assert.deepEqual(checkAttr(null, paths), ['a/b/z.rs']);
  // In a folder of no path asked about: nothing to say, nothing asked.
  t.git('rm', '-q', '--cached', 'a/b/.gitattributes');
  const [none, gits] = await counted(() => generatedPaths(git, null, ['x.rs', 'c/w.rs']));
  assert.deepEqual([...none], []);
  assert.equal(gits.get('check-attr'), undefined);
});

test('the first-parent history of commits git made, from one given before, is what git says, read without it', async () => {
  for (let k = 0; k < 5; k++) t.commit(`c${k}`, { a: `${k}\n` });
  const git = await Git.open(t.dir);
  await git.firstParent(t.git('rev-parse', 'HEAD'), 1000);
  // As a terminal's commits, or a `git rebase --continue`.
  t.git('reset', '-q', '--hard', 'HEAD~2');
  for (let k = 0; k < 3; k++) t.commit(`d${k}`, { a: `d${k}\n` });
  const tip = t.git('rev-parse', 'HEAD');
  for (const n of [1000, 4, 1]) {
    const want = t.git('rev-list', '--first-parent', `--max-count=${n}`, tip).split('\n');
    const [got, gits] = await counted(() => git.firstParent(tip, n));
    assert.deepEqual(got, want, `--max-count=${n}`);
    if (n === 1000) assert.equal(gits.get('rev-list'), undefined, 'read without git');
  }
});

test("the conflict view's diff, a rebase's steps and the backups taken: as before, with fewer gits", async () => {
  t.commit('base', { f: '1\n2\n3\n', g: 'g\n', h: 'h\n' });
  t.git('checkout', '-q', '-b', 'topic');
  t.commit('mine', { f: '1\n2\nmine\n' });
  t.commit('more', { g: 'g2\n' });
  t.git('checkout', '-q', 'main');
  t.commit('theirs', { f: '1\n2\ntheirs\n' });
  t.git('checkout', '-q', 'topic');
  const tip = t.git('rev-parse', 'HEAD');
  const repo = await Repo.open(t.dir);
  assert.throws(() => execFileSync('git', ['rebase', '-q', 'main'], { cwd: t.dir, env, stdio: 'ignore' }));
  t.write('g', 'staged\n');
  t.git('add', 'g');
  t.write('h', 'not staged\n');
  const d = await conflictDiff(repo);
  // What `worktreeTree` of the changed paths and a diff-tree give.
  const index = join(t.tmp('legit-idx-'), 'index');
  const e = { ...env, GIT_INDEX_FILE: index };
  execFileSync('git', ['read-tree', 'HEAD'], { cwd: t.dir, env: e });
  execFileSync('git', ['add', 'f', 'g', 'h'], { cwd: t.dir, env: e });
  const tree = execFileSync('git', ['write-tree'], { cwd: t.dir, env: e, encoding: 'utf8' }).trim();
  const want = execFileSync('git', ['diff-tree', '-r', '--name-status', 'HEAD', tree], { cwd: t.dir, env, encoding: 'utf8' }).trim().split('\n').map((l) => l.split('\t').reverse().join(' '));
  assert.deepEqual(d.files.map((f) => `${f.path} ${f.status}`).sort(), want.sort());
  assert.ok(d.files.find((f) => f.path === 'f')?.conflicted);
  assert.equal(t.git('ls-files', '-u').split('\n').length, 3, 'the index untouched');
  const st = (await repo.state()).conflict!;
  assert.deepEqual(st.unstaged, ['h']);
  assert.deepEqual(st.resolved, ['g']);
  t.git('checkout', '-q', 'HEAD', '--', 'g', 'h');
  await resolveBlock(repo, { path: 'f', side: 'theirs' });
  const r = await continueOp(repo);
  assert.equal(r.state.conflict, null);
  assert.deepEqual(r.state.commits.map((c) => c.subject), ['more', 'mine', 'theirs', 'base']);
  assert.ok((await repo.backups()).some((b) => b.label === 'rebase' && b.sha === tip));
});

test('how far the upstream, the default branch and upstream\'s are from HEAD: counted by one git, as rev-list counts them', async () => {
  t.commit('one', { f: '1\n' });
  const one = t.git('rev-parse', 'HEAD').trim();
  t.commit('two', { f: '2\n' });
  t.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  t.git('reset', '-q', '--hard', one);
  t.commit('mine', { g: '1\n' });
  t.commit('mine too', { g: '2\n' });
  t.git('update-ref', 'refs/remotes/origin/topic', 'HEAD~1');
  t.git('update-ref', 'refs/remotes/upstream/main', 'refs/remotes/origin/main~1');
  const head = t.git('rev-parse', 'HEAD').trim();
  const git = await Git.open(t.dir);
  const refs = ['refs/remotes/origin/main', 'refs/remotes/origin/topic', 'refs/remotes/upstream/main'];
  const shas = refs.map((r) => t.git('rev-parse', r).trim());
  const [counts, gits] = await counted(() => Promise.all(refs.map((r, k) => git.apart(r, shas[k], head))));
  const want = shas.map((s) => {
    const [behind, ahead] = t.git('rev-list', '--left-right', '--count', `${head}...${s}`).trim().split(/\s+/).map(Number);
    return { ahead, behind };
  });
  assert.deepEqual(counts, want);
  assert.equal(gits.get('for-each-ref'), 1);
  assert.equal(gits.get('rev-list'), undefined);
  // A ref that moved since it was read is counted as it was read, on its own.
  const [moved] = await counted(() => git.apart('refs/remotes/origin/topic', shas[0], head));
  assert.deepEqual(moved, want[0]);
});

test('after an edit, a drop or an edit below where the branch left main, the counts and pushed commits are worked out without git, and are what git says', async () => {
  const c1 = t.commit('c1', { a: '1\n2\n3\n' });
  t.commit('c2', { b: '1\n2\n3\n' });
  t.commit('c3', { c: '1\n' });
  t.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  t.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  t.git('update-ref', 'refs/remotes/upstream/main', t.commit('u', { u: '1\n' }));
  t.git('checkout', '-q', '-b', 'topic', `${c1}`);
  for (let i = 1; i <= 5; i++) t.commit(`t${i}`, { [`t${i}`]: '1\n2\n3\n' });
  t.git('update-ref', 'refs/remotes/origin/topic', 'HEAD~2');
  t.git('remote', 'add', 'origin', '/nowhere/origin');
  t.git('remote', 'add', 'upstream', '/nowhere/upstream');
  t.git('config', 'branch.topic.remote', 'origin');
  t.git('config', 'branch.topic.merge', 'refs/heads/topic');
  t.git('branch', '-q', '-D', 'main');
  const repo = await Repo.open(t.dir);
  await repo.state();
  const git = (...args: string[]) => t.git(...args);
  const check = async (op: () => Promise<unknown>, what: string) => {
    const [, gits] = await counted(op);
    assert.equal(gits.get('for-each-ref'), undefined, `${what}: counted by git`);
    // At most one rev-list: git reading the new commits back (Repo.verify), when there are new ones.
    assert.ok((gits.get('rev-list') ?? 0) <= 1, `${what}: ${[...gits].join(' ')}`);
    const s = await repo.state();
    const [ahead, behind] = git('rev-list', '--left-right', '--count', 'HEAD...origin/topic').split(/\s+/).map(Number);
    assert.deepEqual([s.push?.ahead, s.push?.behind], [ahead, behind], `${what}: upstream`);
    assert.equal(s.base?.behind, Number(git('rev-list', '--count', 'origin/main', '--not', 'HEAD')), `${what}: main`);
    const upBehind = Number(git('rev-list', '--count', 'upstream/main', '--not', 'HEAD'));
    const upOnly = Number(git('rev-list', '--count', 'upstream/main', '--not', 'origin/main'));
    assert.equal(s.upstreamBase?.behind ?? 0, upBehind && upOnly && upBehind, `${what}: upstream's main`);
    const unpushed = new Set(git('rev-list', 'HEAD', '--not', '--remotes').split('\n').filter(Boolean));
    for (const c of s.commits) assert.equal(c.pushed, !unpushed.has(c.sha), `${what}: ${c.subject} pushed`);
  };
  const shaOf = async (subject: string) => (await repo.state()).commits.find((c) => c.subject === subject)!.sha;
  const edit = async (subject: string, file: string, text: string) =>
    repo.editLine({ sha: await shaOf(subject), path: file, line: 2, text });
  await check(() => edit('t5', 't5', 'x'), 'an unpushed commit edited');
  await check(() => edit('t2', 't2', 'y'), 'a pushed commit edited');
  await check(() => edit('t4', 't4', 'z'), 'edited again');
  await check(async () => repo.drop({ shas: [await shaOf('t5')] }), 'the newest dropped');
  await check(async () => repo.drop({ shas: [await shaOf('t3')] }), 'one in the middle dropped');
  await check(() => edit('c1', 'a', 'w'), "a commit main has edited");
});

test('a merge done in-process, with nothing changed on both sides, makes the very tree git merge-tree does; else it is left to git', async () => {
  const { mergeTrees } = await import('../src/server/trees.ts');
  const { chmodSync } = await import('node:fs');
  let seed = 7;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  const files = ['a', 'b', 'd/x', 'd/y', 'd/e/z', 'f/w', 'g/h/i/j'];
  const tree = (state: Map<string, string>) => {
    rmSync(t.dir + '/w', { recursive: true, force: true });
    for (const [p, c] of state) {
      mkdirSync(join(t.dir, 'w', p, '..'), { recursive: true });
      t.write(`w/${p}`, c.replace(/!$/, ''));
      if (c.endsWith('!')) chmodSync(join(t.dir, 'w', p), 0o755);
    }
    t.git('add', '-A', 'w');
    return t.git('write-tree', '--prefix=w/');
  };
  const change = (from: Map<string, string>, tag: string, avoid: Set<string>) => {
    const to = new Map(from);
    const touched = new Set<string>();
    for (let n = 1 + rand(3); n > 0; n--) {
      const p = [...files, `new${rand(3)}`, `d/new${rand(2)}`, `n${rand(2)}/q`][rand(files.length + 3)];
      if (avoid.has(p) && rand(4)) continue;
      touched.add(p);
      const op = rand(4);
      if (op === 0) to.delete(p);
      else if (op === 1 && to.has(p)) to.set(p, to.get(p)!.endsWith('!') ? to.get(p)!.slice(0, -1) : `${to.get(p)}!`);
      else to.set(p, `${p} ${tag} ${rand(1000)}\n`);
    }
    if (rand(6) === 0) for (const p of [...to.keys()].filter((k) => k.startsWith('d/'))) (to.delete(p), touched.add(p));
    return [to, touched] as const;
  };
  t.commit('one', { k: '1\n' });
  const git = await Git.open(t.dir);
  let done = 0;
  let left = 0;
  for (let round = 0; round < 60; round++) {
    const base = new Map(files.map((p) => [p, `${p} base\n`] as [string, string]));
    const [ours, oursTouched] = change(base, 'ours', new Set());
    const [theirs] = change(base, 'theirs', oursTouched);
    const [b, o, p] = [tree(base), tree(ours), tree(theirs)];
    const mine = await mergeTrees(git, b, o, p, new Map());
    await git.flush();
    const r = spawnSync('git', ['merge-tree', '--write-tree', '--merge-base', b, o, p], { cwd: t.dir, env });
    const theirsSays = r.status === 0 ? r.stdout.toString().split('\n')[0] : null;
    if (mine === null) left++;
    else {
      done++;
      assert.equal(mine, theirsSays, `round ${round}`);
    }
  }
  assert.ok(done > 10 && left > 5, `${done} merged here, ${left} left to git`);
});
