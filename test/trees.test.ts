import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Git } from '../src/server/git.ts';
import { treeWithRecords } from '../src/server/trees.ts';
import { env, setup } from './util.ts';

const t = setup();

/** What git makes of `records` on an index read from `base`: the tree `treeWithRecords` must match. */
function indexed(base: string, records: string[]): string {
  const index = join(t.dir, '.git', 'test-index');
  // Paths are byte strings.
  const run = (args: string[], input?: string) =>
    execFileSync('git', args, { cwd: t.dir, env: { ...env, GIT_INDEX_FILE: index }, input: input && Buffer.from(input, 'latin1'), encoding: 'latin1' }).trim();
  try {
    run(['read-tree', base]);
    if (records.length) run(['update-index', '-z', '--index-info'], records.map((r) => r + '\0').join(''));
    return run(['write-tree']);
  } finally {
    rmSync(index, { force: true });
  }
}

/** A small deterministic random generator, so a failure can be run again. */
function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

test('a tree with paths set and removed in memory is the one a throwaway index makes, byte for byte', async () => {
  const git = await Git.open(t.dir);
  const blobs = [0, 1, 2, 3].map((i) => execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: t.dir, env, input: `blob ${i}\n`, encoding: 'utf8' }).trim());
  const gitlink = 'a'.repeat(40);
  // Names that sort differently as files and folders (`a` vs `a.b`, `a-b`), and some git treats specially.
  const names = ['a', 'a.b', 'a-b', 'b', 'a0', '.github', 'é', 'z'];
  const modes = ['100644', '100644', '100755', '120000', '160000'];
  const rnd = random(7);
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
  const path = () => Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(names)).join('/');
  const record = (p: string) => {
    const mode = pick(modes);
    return `${mode} ${mode === '160000' ? gitlink : pick(blobs)}\t${p}`;
  };
  let inMemory = 0;
  let total = 0;
  for (let round = 0; round < 80; round++) {
    // A base tree from random files; a path that's a folder of another one already there is skipped.
    const files = new Map<string, string>();
    for (let i = 0; i < 12; i++) {
      const p = path();
      if ([...files.keys()].some((q) => q === p || q.startsWith(p + '/') || p.startsWith(q + '/'))) continue;
      files.set(p, record(p));
    }
    const base = indexed(git.emptyTree, [...files.values()]);
    const existing = [...files.keys()];
    const records: string[] = [];
    const used = new Set<string>();
    for (let i = 0; i < 1 + Math.floor(rnd() * 4); i++) {
      const p = rnd() < 0.6 && existing.length ? pick(existing) : path();
      if (used.has(p)) continue;
      used.add(p);
      records.push(rnd() < 0.3 ? `0 ${'0'.repeat(40)}\t${p}` : record(p));
    }
    const want = indexed(base, records);
    const got = await treeWithRecords(git, base, records);
    await git.flush();
    total++;
    if (got === null) continue;
    inMemory++;
    assert.equal(got, want, `base ${base}, records:\n${records.join('\n')}`);
    // And it's a tree git reads as such.
    assert.equal(t.git('cat-file', '-t', got), 'tree');
  }
  // Most are made in memory: only the cases git could make differently are left to it.
  assert.ok(inMemory > total * 0.6, `${inMemory} of ${total} in memory`);
});

test("paths git refuses, or treats as its own, are left to git's index", async () => {
  const git = await Git.open(t.dir);
  t.commit('one', { f: '1\n' });
  const base = t.git('rev-parse', 'HEAD^{tree}');
  const blob = t.git('rev-parse', 'HEAD:f');
  for (const p of ['.git/config', 'a/.GIT/x', 'a/../b', 'git~1/x', '.git ', 'a//b']) {
    assert.equal(await treeWithRecords(git, base, [`100644 ${blob}\t${p}`]), null, p);
  }
  assert.equal(await treeWithRecords(git, base, [`120000 ${blob}\t.gitmodules`]), null);
  // Ones that only start like it are fine.
  assert.ok(await treeWithRecords(git, base, [`100644 ${blob}\t.github/x`, `100644 ${blob}\t.gitignore`]));
  // A file replacing a folder, or the other way round, is left to git too.
  const nested = indexed(git.emptyTree, [`100644 ${blob}\td/x`, `100644 ${blob}\tf`]);
  assert.equal(await treeWithRecords(git, nested, [`100644 ${blob}\td`]), null);
  assert.equal(await treeWithRecords(git, nested, [`0 ${'0'.repeat(40)}\td`]), null);
  assert.equal(await treeWithRecords(git, nested, [`100644 ${blob}\tf/y`]), null);
  // Removing everything leaves the empty tree.
  assert.equal(await treeWithRecords(git, nested, [`0 ${'0'.repeat(40)}\td/x`, `0 ${'0'.repeat(40)}\tf`]), git.emptyTree);
});
