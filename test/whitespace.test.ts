import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitDiff, fileContent, summarize } from '../src/server/diff.ts';
import { Git } from '../src/server/git.ts';
import { bare, matchKeys, whitespacePairs } from '../src/shared/whitespace.ts';
import { ADDED, CONTEXT, SPACED, buildRows, changesIn, isHead, rowOfChange } from '../src/ui/lib/rows.ts';
import { setup } from './util.ts';

const t = setup();

test('matching keys: the longest run in order, or greedily when the lists are huge', () => {
  assert.deepEqual(matchKeys(['a', 'b'], ['x', 'a', 'b', 'y']), [[0, 1], [1, 2]]);
  assert.deepEqual(matchKeys(['x', 'a', 'b', 'c'], ['a', 'b', 'c', 'x']), [[1, 0], [2, 1], [3, 2]]);
  assert.deepEqual(matchKeys([], ['a']), []);
  const big = Array.from({ length: 1200 }, (_, k) => `l${k}`);
  const pairs = matchKeys(big, ['new', ...big]);
  assert.equal(pairs.length, 1200);
  assert.deepEqual(pairs[0], [0, 1]);
});

test('matching keys: skipping a common start pairs the same lines as the full table', () => {
  // The table walk without the shortcut, which the shortcut must agree with.
  const full = (a: string[], b: string[]) => {
    const w = b.length + 1;
    const len = new Uint32Array((a.length + 1) * w);
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) len[i * w + j] = a[i] === b[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
    }
    const out: [number, number][] = [];
    for (let i = 0, j = 0; i < a.length && j < b.length; ) {
      if (a[i] === b[j]) out.push([i++, j++]);
      else if (len[(i + 1) * w + j] >= len[i * w + j + 1]) i++;
      else j++;
    }
    return out;
  };
  let s = 7;
  const r = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const list = (n: number) => Array.from({ length: n }, () => 'abc'[Math.floor(r() * 3)]);
  for (let round = 0; round < 500; round++) {
    const start = list(Math.floor(r() * 5));
    const a = [...start, ...list(Math.floor(r() * 8))];
    const b = [...start, ...list(Math.floor(r() * 8))];
    assert.deepEqual(matchKeys(a, b), full(a, b), JSON.stringify([a, b]));
  }
});

test('whitespace pairs: only within a run of changes, never across a missing newline', () => {
  const types = '--++ -+-+';
  const text = ['  a', 'b', 'a', 'x', 'ctx', 'c', 'c ', 'd', 'd'];
  const pairs = whitespacePairs(types, text, (k) => k === 7);
  assert.deepEqual([...pairs], [[0, 2], [5, 6]]);
  // `a + b` and `a+b` are the same once whitespace is ignored, as `git diff -w` has it.
  assert.equal(whitespacePairs('-+', ['a + b', '\ta+b'], () => false).size, 1);
  // A UTF-8 byte that reads as a no-break space in latin1 isn't whitespace.
  assert.equal(whitespacePairs('-+', [' x', 'x'], () => false).size, 0);
});

test('whitespace pairs: the same as matching every line by its text without whitespace', () => {
  const reference = (types: string, text: string[], noNewline: (k: number) => boolean) => {
    const out = new Map<number, number>();
    for (let k = 0; k < types.length; ) {
      if (types[k] === ' ') {
        k++;
        continue;
      }
      const removed: number[] = [];
      const added: number[] = [];
      for (; k < types.length && types[k] !== ' '; k++) (types[k] === '-' ? removed : added).push(k);
      const key = (j: number) => bare(text[j]) + (noNewline(j) ? '\n' : '');
      for (const [a, b] of matchKeys(removed.map(key), added.map(key))) out.set(removed[a], added[b]);
    }
    return out;
  };
  let s = 11;
  const r = (n: number) => Math.floor(((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * n);
  const word = () => ['a', 'b', 'x y', '\tb', 'a ', ' \xa0', ''][r(7)];
  for (let round = 0; round < 500; round++) {
    const n = 1 + r(14);
    const types = Array.from({ length: n }, () => ' -+'[r(3)]).join('');
    const text = Array.from({ length: n }, () => word() + word());
    const eof = r(n + 3);
    assert.deepEqual([...whitespacePairs(types, text, (k) => k === eof)], [...reference(types, text, (k) => k === eof)], JSON.stringify([types, text, eof]));
  }
  // Reindented runs (each added line the removed one in its place, respaced), some with a line changed, or a missing newline.
  const respace = (l: string) => l.replace(/ /g, () => [' ', '\t', '  ', ''][r(4)]).replace(/^/, ['', '\t', '    '][r(3)]);
  for (let round = 0; round < 500; round++) {
    const n = 1 + r(8);
    const removed = Array.from({ length: n }, () => word() + word() + word());
    const added = removed.map(respace);
    if (r(3) === 0) added[r(n)] += 'z';
    if (r(4) === 0) added.splice(r(n), 0, word());
    const types = ' ' + '-'.repeat(n) + '+'.repeat(added.length) + (r(2) ? ' ' : '');
    const text = ['ctx', ...removed, ...added, 'ctx'];
    const eof = r(3) ? -1 : types.length - 1 - r(2);
    assert.deepEqual([...whitespacePairs(types, text, (k) => k === eof)], [...reference(types, text, (k) => k === eof)], JSON.stringify([types, text, eof]));
  }
});

test('hiding whitespace shows each pair as one row carrying both changes', () => {
  const hunks = [{ header: '@@', oldStart: 1, newStart: 1, types: ' --++++ ', text: ['{', 'for', '  x', 'if', '  for', '    x', '}', '}'], eof: [] }];
  const plain = buildRows(hunks);
  const rows = buildRows(hunks, false, undefined, true);
  assert.equal(rows.kind.length, plain.kind.length - 2);
  assert.deepEqual([...rows.kind], [0, CONTEXT, ADDED, SPACED, SPACED, ADDED, CONTEXT]);
  assert.deepEqual(rows.text.slice(1), ['{', 'if', '  for', '    x', '}', '}']);
  assert.deepEqual([...rows.o], [0, 1, 0, 2, 3, 0, 4]);
  assert.deepEqual([...rows.n], [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...rows.ci], [-1, -1, 2, 0, 1, 5, -1]);
  assert.deepEqual([...rows.c2], [-1, -1, -1, 3, 4, -1, -1]);
  assert.deepEqual(changesIn(rows, 2, 3), [2, 0, 3]);
  assert.equal(rowOfChange(rows, 4), 4);
  assert.equal(rowOfChange(rows, 9), -1);
});

// Deterministic PRNG so failures reproduce.
let seed = 11;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

function reindent(lines: string[]): string[] {
  const out = [...lines];
  for (let k = Math.floor(rand() * 6); k >= 0; k--) {
    const i = Math.floor(rand() * (out.length + 1));
    const r = rand();
    if (r < 0.4) out[i] = '  ' + (out[i] ?? '');
    else if (r < 0.55) out[i] = (out[i] ?? '').replace(/ /g, '');
    else if (r < 0.7) out.splice(i, 0, 'new');
    else if (r < 0.85) out.splice(i, 1);
    else out[i] = 'changed';
  }
  return out;
}

test('with whitespace hidden, every change and line still shows exactly once, as the summary counted', async () => {
  const git = await Git.open(t.dir);
  let spaced = 0;
  for (let round = 0; round < 60; round++) {
    const old = Array.from({ length: 5 + Math.floor(rand() * 60) }, (_, k) => (k % 7 ? `line ${k % 9}` : `  block ${k}`));
    t.write('f', old.join('\n') + '\n');
    t.git('add', 'f');
    t.git('commit', '-q', '--allow-empty', '-m', 'a');
    t.write('f', reindent(old).join('\n') + '\n');
    t.git('add', 'f');
    t.git('commit', '-q', '--allow-empty', '-m', 'b');
    const d = await commitDiff(git, t.git('rev-parse', 'HEAD'));
    const f = d.files[0];
    if (!f) continue;
    const ctx = `round ${round}`;
    const s = summarize(d, new Set()).files[0];
    const rows = buildRows(fileContent(f), true, undefined, true);
    assert.equal(rows.kind.length, s.rows - s.ws, ctx);
    const seen = changesIn(rows, 0, rows.kind.length - 1).sort((a, b) => a - b);
    assert.deepEqual(seen, Array.from({ length: f.added + f.removed }, (_, k) => k), ctx);
    const olds: number[] = [];
    const news: number[] = [];
    for (let r = 0; r < rows.kind.length; r++) {
      if (isHead(rows.kind[r])) continue;
      if (rows.o[r]) olds.push(rows.o[r]);
      if (rows.n[r]) news.push(rows.n[r]);
      if (rows.kind[r] === SPACED) {
        spaced++;
        assert.equal(rows.text[r].replace(/\s/g, ''), f.hunks.flatMap((h) => h.lines).find((l) => l.o === rows.o[r])!.s.replace(/\s/g, ''), ctx);
      }
    }
    // Line numbers rise on each side, as in the file.
    assert.deepEqual(olds, [...olds].sort((a, b) => a - b), ctx);
    assert.deepEqual(news, [...news].sort((a, b) => a - b), ctx);
  }
  assert.ok(spaced > 20);
});
