import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { RENAME_ARGS, alignRun, applyLines, commitDiff, diffTree, fileContent, parseDiff } from '../src/server/diff.ts';
import { Git, MAX_RUNNING } from '../src/server/git.ts';

const dir = mkdtempSync(join(tmpdir(), 'legit-fuzz-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, env, encoding: 'latin1' }).trim();

// Deterministic PRNG so failures reproduce.
let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];

function randomFile(): string {
  const n = Math.floor(rand() * 30);
  const words = ['a', 'b', 'c', 'foo', 'bar', '', '  x', '\tindent', 'é', 'line\r'];
  const lines = Array.from({ length: n }, () => pick(words));
  const text = lines.join('\n');
  return rand() < 0.3 ? text : text + (n ? '\n' : '');
}

function mutate(s: string): string {
  const lines = s.split('\n');
  for (let k = Math.floor(rand() * 6); k >= 0; k--) {
    const i = Math.floor(rand() * (lines.length + 1));
    const r = rand();
    if (r < 0.35) lines.splice(i, 0, pick(['new', 'b', '', 'zz', 'ü']));
    else if (r < 0.7) lines.splice(i, 1);
    else lines[i] = 'changed' + i;
  }
  let out = lines.join('\n');
  if (rand() < 0.2) out = out.replace(/\n$/, '');
  else if (rand() < 0.2 && !out.endsWith('\n')) out += '\n';
  return out;
}

test('rebuilding from all/none/a subset of changed lines', async () => {
  git('init', '-q');
  const repo = await Git.open(dir);
  for (let round = 0; round < 100; round++) {
    const old = randomFile();
    const neu = rand() < 0.1 ? '' : mutate(old);
    writeFileSync(join(dir, 'f'), Buffer.from(old, 'latin1'));
    git('add', 'f');
    git('commit', '-q', '--allow-empty', '-m', 'old');
    writeFileSync(join(dir, 'f'), Buffer.from(neu, 'latin1'));
    git('add', 'f');
    git('commit', '-q', '--allow-empty', '-m', 'new');
    const d = await commitDiff(repo, git('rev-parse', 'HEAD'));
    const f = d.files[0];
    if (!f) continue;
    const ctx = `round ${round}: ${JSON.stringify(old)} -> ${JSON.stringify(neu)}`;
    assert.equal(applyLines(old, f.hunks, () => true), neu, ctx);
    assert.equal(applyLines(old, f.hunks, () => false), old, ctx);
    // A subset then its complement must end at the new content with git's own diff.
    const n = f.added + f.removed;
    const sel = new Set(Array.from({ length: n }, (_, i) => i).filter(() => rand() < 0.5));
    const mid = applyLines(old, f.hunks, (i) => sel.has(i));
    const midLines = mid.split('\n');
    const kept = f.hunks.flatMap((h) => h.lines).filter((l) => l.t === '+' && sel.has(l.i!)).length;
    const removed = f.hunks.flatMap((h) => h.lines).filter((l) => l.t === '-' && sel.has(l.i!)).length;
    const oldCount = old === '' ? 0 : old.split('\n').length - (old.endsWith('\n') ? 1 : 0);
    const midCount = mid === '' ? 0 : midLines.length - (mid.endsWith('\n') ? 1 : 0);
    assert.equal(midCount, oldCount + kept - removed, ctx);
  }
});

test("parsing: a type change's two patches, binary files, quoted paths, missing newlines, and a record without a patch", async () => {
  const repo = await Git.open(dir);
  for (const f of ['t', 'bin', 'nl', 'q "x"', 'é']) writeFileSync(join(dir, f), Buffer.from('one\ntwo\n'));
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  rmSync(join(dir, 't'));
  symlinkSync('nl', join(dir, 't'));
  writeFileSync(join(dir, 'bin'), Buffer.from([0, 1, 2]));
  writeFileSync(join(dir, 'nl'), 'one\ntwo\nthree');
  for (const f of ['q "x"', 'é']) writeFileSync(join(dir, f), 'one\n2\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  const d = await commitDiff(repo, git('rev-parse', 'HEAD'));
  const by = Object.fromEntries(d.files.map((f) => [Buffer.from(f.path, 'latin1').toString('utf8'), f]));
  assert.equal(by.t.status, 'T');
  assert.deepEqual(by.t.hunks.map((h) => h.lines.map((l) => l.t + l.s)), [['-one', '-two'], ['+nl']]);
  assert.deepEqual([by.t.added, by.t.removed, by.t.partial], [1, 2, false]);
  assert.deepEqual([by.bin.binary, by.bin.hunks.length], [true, 0]);
  assert.deepEqual(by.nl.hunks[0].lines.map((l) => [l.t + l.s, !!l.eof]), [[' one', false], [' two', false], ['+three', true]]);
  for (const f of ['q "x"', 'é']) assert.deepEqual(by[f].hunks[0].lines.map((l) => l.t + l.s), [' one', '-two', '+2'], f);
  assert.equal(new Set(d.files.map((f) => f.token)).size, 5);
  // A file listed but no different (stat-dirty, in the working tree) has no patch: the next one keeps its own.
  const z = '0'.repeat(40);
  const patch = `:100644 100644 ${z} ${z} M\0a\0:100644 100644 ${z} ${z} M\0b\0\0diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-x\n+y\n`;
  const [a, b] = parseDiff(patch, 'x').files;
  assert.deepEqual([a.hunks, b.hunks[0].lines.map((l) => l.t + l.s)], [[], ['-x', '+y']]);
  // Even when the next one's header is quoted (a path with a quote, a tab, or not ASCII).
  for (const [path, header] of [['b"q', '"a/b\\"q" "b/b\\"q"'], ['\xc3\xa9\tx', '"a/\\303\\251\\tx" "b/\\303\\251\\tx"']]) {
    const quoted = `:100644 100644 ${z} ${z} M\0a\0:100644 100644 ${z} ${z} M\0${path}\0\0diff --git ${header}\n--- x\n+++ y\n@@ -1 +1 @@\n-x\n+y\n`;
    const [qa, qb] = parseDiff(quoted, 'x').files;
    assert.deepEqual([qa.path, qa.hunks, qb.path, qb.hunks[0]?.lines.map((l) => l.t + l.s)], ['a', [], path, ['-x', '+y']], path);
  }
});

test("a file's token is the same whether its patch comes last or not", () => {
  const z = '0'.repeat(40);
  const rec = (p: string) => `:100644 100644 ${z} ${z} M\0${p}\0`;
  const patch = (p: string) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-x\n+y\n`;
  const both = parseDiff(`${rec('a')}${rec('b')}\0${patch('a')}${patch('b')}`, 'x').files;
  const alone = (p: string) => parseDiff(`${rec(p)}\0${patch(p)}`, 'x').files[0].token;
  assert.deepEqual(both.map((f) => f.token), [alone('a'), alone('b')]);
});

test('a kept old line stays in the place of the line it was edited into', () => {
  const h = (lines: [string, string][]) => [{
    header: '', oldStart: 1, oldCount: lines.filter(([t]) => t !== '+').length, newStart: 1,
    lines: (() => {
      let i = 0;
      return lines.map(([t, s]) => (t === ' ' ? { t, s } : { t, s, i: i++ })) as any;
    })(),
  }];
  // def greet / -return old / +docstring / +return new: pick only the docstring (index 1).
  const hunks = h([[' ', 'def greet(name):'], ['-', '    return f"hello {name}"'], ['+', '    """Say hello."""'], ['+', '    return f"hello {name}!"']]);
  const old = 'def greet(name):\n    return f"hello {name}"\n';
  assert.equal(applyLines(old, hunks, (i) => i === 1), 'def greet(name):\n    """Say hello."""\n    return f"hello {name}"\n');
  // Picking the edit of the return line but not the docstring.
  assert.equal(applyLines(old, hunks, (i) => i !== 1), 'def greet(name):\n    return f"hello {name}!"\n');
  // Everything / nothing are still exactly new / old.
  assert.equal(applyLines(old, hunks, () => true), 'def greet(name):\n    """Say hello."""\n    return f"hello {name}!"\n');
  assert.equal(applyLines(old, hunks, () => false), old);

  // Several edited lines with an insertion between: pairs follow similarity, not position.
  const dels = ['let a = 1;', 'let b = 2;', 'let c = 3;'];
  const adds = ['let a = 10;', '// new', 'let b = 20;', 'let c = 30;'];
  assert.deepEqual(alignRun(dels, adds), [{ del: 0, add: 0 }, { add: 1 }, { del: 1, add: 2 }, { del: 2, add: 3 }]);
  assert.deepEqual(alignRun(['x'], ['completely different']), [{ del: 0 }, { add: 0 }]);
});

test('file contents are utf8 for display, ASCII lines or not', () => {
  const latin1 = (s: string) => Buffer.from(s, 'utf8').toString('latin1');
  const z = '0'.repeat(40);
  const patch = `:100644 100644 ${z.replace(/0$/, '1')} ${z.replace(/0$/, '2')} M\0f\0\0diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@ ${latin1('é')}\n-plain\n+${latin1('été ✓')}\n ${latin1('ünïcode')}\n`;
  const [hunk] = fileContent(parseDiff(patch, 'x').files[0]);
  assert.equal(hunk.header, '@@ -1,2 +1,2 @@ é');
  assert.deepEqual(hunk.text, ['plain', 'été ✓', 'ünïcode']);
  assert.equal(hunk.types, '-+ ');
});

test("a big diff's patches, made by several git diff-pairs at once (or here, for files moved as they are), are diff-tree's", async () => {
  const d = mkdtempSync(join(tmpdir(), 'legit-pairs-'));
  after(() => rmSync(d, { recursive: true, force: true }));
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: d, env, encoding: 'latin1' }).trim();
  g('init', '-q', '-b', 'main');
  // Porcelain settings that would change a patch, were they read.
  for (const [k, v] of [['color.ui', 'always'], ['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['diff.algorithm', 'patience'], ['diff.context', '7'], ['core.quotePath', 'false']]) {
    g('config', k, v);
  }
  const files: Record<string, string> = {
    t: 'one\ntwo\n', bin: 'one\n', nl: 'one\ntwo\n', 'q "x"': 'a\nb\n', 'é\ttab': 'a\nb\n', gone: 'bye\n', mode: 'x\n',
    'moved/exact': 'same\ncontent\nhere\n', 'moved/edited': Array.from({ length: 20 }, (_, k) => `line ${k}\n`).join(''),
    'moved/a b': 'spaced\n', 'moved/ü': 'not ascii\n', 'moved/q"': 'quoted\n', 'moved/x.sh': 'run\n', 'moved/link': 'x',
  };
  for (let k = 0; k < 30; k++) files[`many/f${k}`] = `${k}\n`.repeat(k + 1);
  execFileSync('mkdir', ['-p', join(d, 'moved'), join(d, 'many'), join(d, 'to')]);
  for (const [f, s] of Object.entries(files)) writeFileSync(join(d, f), s);
  g('add', '-A');
  g('commit', '-q', '-m', 'base');
  rmSync(join(d, 't'));
  symlinkSync('nl', join(d, 't'));
  writeFileSync(join(d, 'bin'), Buffer.from([0, 1, 2]));
  writeFileSync(join(d, 'nl'), 'one\ntwo\nthree');
  for (const f of ['q "x"', 'é\ttab']) writeFileSync(join(d, f), 'a\n2\n');
  rmSync(join(d, 'gone'));
  for (const f of ['exact', 'a b', 'ü', 'q"', 'x.sh']) g('mv', `moved/${f}`, `to/${f}`);
  rmSync(join(d, 'moved/link'));
  symlinkSync('x', join(d, 'to/link'));
  g('mv', 'moved/edited', 'to/edited');
  writeFileSync(join(d, 'to/edited'), files['moved/edited'] + 'one more\n');
  writeFileSync(join(d, 'empty'), '');
  for (let k = 0; k < 30; k += 2) writeFileSync(join(d, `many/f${k}`), `${k}\nchanged\n`);
  g('add', '-A');
  g('update-index', '--chmod=+x', 'mode', 'to/x.sh');
  g('update-index', '--add', '--cacheinfo', `160000,${g('rev-parse', 'HEAD')},sub`);
  g('commit', '-q', '-m', 'change');
  const repo = await Git.open(d);
  const ran: string[] = [];
  const run = repo.run.bind(repo);
  repo.run = (args, opts) => (ran.push(args[0]), run(args, opts));
  const [base, head] = [g('rev-parse', 'HEAD~1'), g('rev-parse', 'HEAD')];
  for (const [from, to] of [[base, head], [repo.emptyTree, head], [head, base]]) {
    const whole = (await diffTree(repo, [from, to], RENAME_ARGS, [], Infinity)).toString('latin1');
    const [x, y] = from === base ? ['moved', 'to'] : ['to', 'moved'];
    const moves = from === repo.emptyTree ? [] : ['similarity index 100%', `rename to ${y}/exact`, `rename to ${y}/a b`, `rename to ${y}/\xc3\xbc`, `rename to "${y}/q\\""`, `rename to ${y}/x.sh`];
    for (const s of ['Subproject commit', 'Binary files', 'mode 100755', ...moves]) assert.ok(whole.includes(s), s);
    assert.deepEqual(ran.splice(0), ['diff-tree']);
    // In as many processes as can run at once, a few files each, or in two.
    for (const per of [1, 25]) {
      const pairs = (await diffTree(repo, [from, to], RENAME_ARGS, [], 0, per)).toString('latin1');
      // The same files, tokens and all (so the same patches): only those moved as they are come first.
      assert.deepEqual(parseDiff(pairs, 'x'), parseDiff(whole, 'x'));
      if (!moves.length) assert.equal(pairs, whole);
      else assert.ok(pairs.startsWith(`:100644 100644 ${g('rev-parse', 'HEAD:to/a b')}`) && pairs.includes(`\0\0diff --git a/${x}/a b b/${y}/a b\nsimilarity index 100%\nrename from ${x}/a b\nrename to ${y}/a b\ndiff --git a/${x}/exact`));
      const procs = ran.splice(0);
      assert.deepEqual([procs[0], procs.length], ['diff-tree', 1 + (per === 1 ? MAX_RUNNING : 2)]);
      assert.ok(procs.slice(1).every((p) => p === 'diff-pairs'));
    }
  }
});
