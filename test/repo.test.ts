import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { fromUtf8, toUtf8 } from '../src/server/git.ts';
import { Repo } from '../src/server/repo.ts';
import { commitDiff } from '../src/server/diff.ts';
import { abortOp } from '../src/server/sync.ts';
import { autostash, restoreAutostash } from '../src/server/carry.ts';
import { MAX_AGE_MS, MAX_COUNT, pruneRefs } from '../src/server/retention.ts';
import { existsSync } from 'node:fs';

let dir = '';
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Ann', GIT_AUTHOR_EMAIL: 'ann@x.org', GIT_COMMITTER_NAME: 'Ann', GIT_COMMITTER_EMAIL: 'ann@x.org',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
const write = (f: string, s: string) => writeFileSync(join(dir, f), s);
const read = (f: string) => readFileSync(join(dir, f), 'utf8');
const commit = (msg: string, files: Record<string, string>) => {
  for (const [f, s] of Object.entries(files)) write(f, s);
  git('add', '-A');
  git('commit', '-qm', msg);
  return git('rev-parse', 'HEAD');
};
const log = () => git('log', '--format=%s').split('\n');
const show = (rev: string, f: string) => git('show', `${rev}:${f}`);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'legit-test-'));
  dirs.push(dir);
  git('init', '-q', '-b', 'main');
});

test("a rewritten commit's diff, kept from before (rewording, squashing what the squash view showed), is the one git gives", async () => {
  commit('one', { f: '1\n' });
  const b = commit('two', { f: '2\n', g: 'g\n' });
  const c = commit('three', { g: 'h\n', h: 'new\n' });
  const d = commit('four', { f: '4\n' });
  const repo = await Repo.open(dir);
  const files = (x: { files: unknown[] }) => JSON.stringify(x.files);
  await Promise.all([repo.diff(c), repo.diff(d), repo.diff(`q${c}-${b}`)]);
  // Rewording two: three and four keep their files and their parents' files.
  let r = await repo.edit({ sha: b, subject: 'two!', body: '', coauthors: [], author: { name: 'Ann', email: 'ann@x.org' } });
  for (const [old, now] of [[c, r.renamed[c]], [d, r.renamed[d]]]) {
    const got = await repo.diff(now);
    assert.equal(got.sha, now);
    assert.equal(files(got), files(await commitDiff(repo.git, now)));
    assert.equal(files(got), files(await repo.diff(old)));
  }
  await repo.undo();
  r = await repo.squash({ shas: [c, b], subject: 'two and three', body: '', coauthors: [] });
  const squashed = r.renamed[b];
  const got = await repo.diff(squashed);
  assert.equal(got.sha, squashed);
  assert.equal(files(got), files(await commitDiff(repo.git, squashed)));
});

test('edit message, author and co-authors of an old commit', async () => {
  const a = commit('one', { f: '1\n' });
  commit('two', { f: '1\n2\n' });
  const repo = await Repo.open(dir);
  const r = await repo.edit({
    sha: a, subject: 'first', body: 'details\n\nSigned-off-by: Ann <ann@x.org>',
    author: { name: 'Bob', email: 'bob@x.org' }, coauthors: [{ name: 'Cy', email: 'cy@x.org' }],
  });
  assert.deepEqual(log(), ['two', 'first']);
  assert.equal(git('log', '-1', '--format=%B', 'HEAD~1'), 'first\n\ndetails\n\nSigned-off-by: Ann <ann@x.org>\nCo-authored-by: Cy <cy@x.org>');
  assert.equal(git('log', '-1', '--format=%an <%ae>', 'HEAD~1'), 'Bob <bob@x.org>');
  assert.equal(r.renamed[a], git('rev-parse', 'HEAD~1'));
  const c = r.state.commits[1];
  assert.equal(c.subject, 'first');
  assert.equal(c.body, 'details\n\nSigned-off-by: Ann <ann@x.org>');
  assert.deepEqual(c.coauthors, [{ name: 'Cy', email: 'cy@x.org' }]);
});

test("an author with <, > or a line break in its name or email is refused: it would make a malformed commit", async () => {
  const a = commit('one', { f: '1\n' });
  const head = commit('two', { f: '2\n' });
  const repo = await Repo.open(dir);
  for (const author of [{ name: 'Bob <b', email: 'bob@x.org' }, { name: 'Bob', email: 'bob@x.org> <x' }, { name: 'Bob\ncommitter Eve', email: 'e@x.org' }]) {
    await assert.rejects(repo.edit({ sha: a, subject: 'first', body: '', author, coauthors: [] }), /Name <email>/, author.name);
  }
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('co-authors with <, > or a line break are refused too: the trailer would be malformed', async () => {
  const a = commit('one', { f: '1\n' });
  const head = commit('two', { f: '2\n' });
  const repo = await Repo.open(dir);
  const author = { name: 'Ann', email: 'ann@x.org' };
  for (const c of [{ name: 'Cy\nSigned-off-by: Eve', email: 'cy@x.org' }, { name: 'Cy', email: 'cy@x.org> <e' }]) {
    await assert.rejects(repo.edit({ sha: a, subject: 'first', body: '', author, coauthors: [c] }), /co-author [\s\S]*Name <email>/);
  }
  write('g', 'staged\n');
  git('add', 'g');
  await assert.rejects(repo.commit({ subject: 'c', body: '', coauthors: [{ name: 'Cy <c', email: 'cy@x.org' }] }), /co-author/);
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test("uncommitted changes put aside are forgotten only once they're back: a failed restore tries again", async () => {
  commit('one', { f: '1\n' });
  write('f', 'mine\n');
  const repo = await Repo.open(dir);
  assert.equal(await autostash(repo, 'test'), true);
  const note = join(dir, '.git', 'legit-autostash');
  const head = repo.head.bind(repo);
  repo.head = async () => {
    throw new Error('interrupted');
  };
  await assert.rejects(restoreAutostash(repo), /interrupted/);
  assert.ok(existsSync(note));
  repo.head = head;
  // Gone from the stash list meanwhile (popped by hand): nothing to bring back, and forgotten.
  git('stash', 'pop', '-q');
  assert.equal(await restoreAutostash(repo), null);
  assert.ok(!existsSync(note));
  assert.equal(read('f'), 'mine\n');
});

test('a staging selection that names a line twice stages that line, not the whole file', async () => {
  commit('one', { f: '1\n2\n3\n' });
  write('f', 'one\n2\n3\n');
  const repo = await Repo.open(dir);
  const changes = await repo.work();
  assert.equal(changes.files[0].added + changes.files[0].removed, 2);
  // Removing "1" alone (line 0), sent twice.
  await repo.stage({ key: changes.sha, selection: { f: [0, 0] } });
  assert.equal(git('show', ':f'), '2\n3');
});

test('split lines of a commit into a following commit', async () => {
  const lines = (edit: (l: string[]) => void) => {
    const l = 'abcdefghijklmnopqrst'.split('');
    edit(l);
    return l.join('\n') + '\n';
  };
  commit('base', { f: lines(() => {}), keep: 'k\n' });
  const c = commit('change', { f: lines((l) => { l[1] = 'B'; l[15] = 'P'; l.push('u'); }), g: 'new\n', keep: 'K\n' });
  commit('later', { f: lines((l) => { l[1] = 'B'; l[15] = 'P'; l.push('u', 'v'); }) });
  const repo = await Repo.open(dir);
  const f = (await repo.diff(c)).files.find((x) => x.path === 'f')!;
  assert.equal(f.hunks.length, 2);
  // Lines of the second hunk ("-p", "+P", "+u").
  const second = f.hunks[1].lines.filter((l) => l.i !== undefined).map((l) => l.i!);
  await repo.split({ sha: c, selection: { f: second, g: 'all' }, message: 'moved', before: false });
  assert.deepEqual(log(), ['later', 'moved', 'change', 'base']);
  assert.equal(show('HEAD~2', 'f') + '\n', lines((l) => { l[1] = 'B'; }));
  assert.equal(show('HEAD~2', 'keep'), 'K');
  assert.throws(() => show('HEAD~2', 'g'));
  assert.equal(show('HEAD~1', 'f') + '\n', lines((l) => { l[1] = 'B'; l[15] = 'P'; l.push('u'); }));
  assert.equal(show('HEAD~1', 'g'), 'new');
  assert.equal(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', 'HEAD@{1}^{tree}'));
});

test('split into a preceding commit, with deletions and a missing final newline', async () => {
  commit('base', { f: 'x\ny\nz' });
  const c = commit('change', { f: 'x\nz\nw' });
  const repo = await Repo.open(dir);
  const f = (await repo.diff(c)).files[0];
  const minusY = f.hunks[0].lines.find((l) => l.t === '-' && l.s === 'y')!.i!;
  await repo.split({ sha: c, selection: { f: [minusY] }, message: 'drop y', before: true });
  assert.deepEqual(log(), ['change', 'drop y', 'base']);
  assert.equal(git('cat-file', '-p', 'HEAD~1:f'), 'x\nz');
  assert.equal(git('cat-file', '-p', 'HEAD:f'), 'x\nz\nw');
});

test('reorder commits, updating the working tree only when needed', async () => {
  const a = commit('a', { a: '1\n' });
  const b = commit('b', { b: '1\n' });
  const c = commit('c', { c: '1\n' });
  const repo = await Repo.open(dir);
  await repo.reorder({ order: [b, c, a] });
  assert.deepEqual(log(), ['b', 'c', 'a']);
  assert.equal(git('status', '--porcelain'), '');
});

test('squash non-adjacent commits, then undo and redo', async () => {
  commit('base', { f: '1\n' });
  const a = commit('a', { a: '1\n' });
  commit('mid', { m: '1\n' });
  const b = commit('b', { a: '1\n2\n' });
  const head = git('rev-parse', 'HEAD');
  const repo = await Repo.open(dir);
  await repo.squash({ shas: [b, a], subject: 'a+b', body: 'both', coauthors: [{ name: 'Cy', email: 'cy@x.org' }] });
  assert.equal(git('log', '-1', '--format=%B', 'HEAD~1'), 'a+b\n\nboth\n\nCo-authored-by: Cy <cy@x.org>');
  assert.deepEqual(log(), ['mid', 'a+b', 'base']);
  assert.equal(show('HEAD~1', 'a'), '1\n2');
  const undone = await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.ok(undone.state.canRedo);
  await repo.redo();
  assert.deepEqual(log(), ['mid', 'a+b', 'base']);
});

test('the diff of what squashing would make: consecutive runs, and commits with others between', async () => {
  commit('base', { f: '1\n' });
  const a = commit('a', { a: '1\n' });
  const b = commit('b', { a: '1\n2\n', b: 'b\n' });
  commit('mid', { m: '1\n' });
  const c = commit('c', { a: '1\n2\n3\n' });
  const head = git('rev-parse', 'HEAD');
  const repo = await Repo.open(dir);
  const files = (d: { files: { path: string; added: number; removed: number }[] }) =>
    d.files.map((f) => `${f.path} +${f.added} -${f.removed}`);
  assert.deepEqual(files(await repo.diff(`q${b}-${a}`)), ['a +2 -0', 'b +1 -0']);
  const key = `q${c}.${b}-${a}`;
  const d = await repo.diff(key);
  assert.equal(d.sha, key);
  assert.deepEqual(files(d), ['a +3 -0', 'b +1 -0']);
  await repo.squash({ shas: [c, b, a], subject: 'abc', body: '', coauthors: [] });
  assert.notEqual(git('rev-parse', 'HEAD'), head);
  assert.deepEqual(files(await repo.diff(git('rev-parse', 'HEAD~1'))), files(d));
});

test('the combined diff of merges below the editable history: each brings in its first-parent changes', async () => {
  commit('base', { f: '1\n' });
  git('checkout', '-qb', 'one');
  commit('pr one', { a: 'a\n' });
  git('checkout', '-q', '-');
  git('merge', '-q', '--no-ff', '-m', 'merge one', 'one');
  const m1 = git('rev-parse', 'HEAD');
  commit('direct', { d: 'd\n' });
  git('checkout', '-qb', 'two');
  commit('pr two', { b: 'b\n' });
  git('checkout', '-q', '-');
  git('merge', '-q', '--no-ff', '-m', 'merge two', 'two');
  const m2 = git('rev-parse', 'HEAD');
  commit('top', { t: 't\n' });
  const repo = await Repo.open(dir);
  const files = (d: { files: { path: string }[] }) => d.files.map((f) => f.path);
  // Both merges as one run, then just the two merges with the commit between them left out.
  assert.deepEqual(files(await repo.diff(`q${m2}-${m1}`)), ['a', 'b', 'd']);
  assert.deepEqual(files(await repo.diff(`q${m2}.${m1}`)), ['a', 'b']);
});

test("the whole branch's diff leaves out what merging the default branch in midway brought", async () => {
  const remote = mkdtempSync(join(tmpdir(), 'legit-remote-'));
  dirs.push(remote);
  git('init', '-q', '--bare', '-b', 'main', remote);
  git('remote', 'add', 'origin', remote);
  commit('base', { f: '1\n' });
  git('push', '-q', '-u', 'origin', 'main');
  git('switch', '-q', '-c', 'feature');
  const b1 = commit('one', { a: 'a\n' });
  git('switch', '-q', 'main');
  commit('on main', { m: 'm\n' });
  git('push', '-q', 'origin', 'main');
  git('switch', '-q', 'feature');
  git('merge', '-q', '--no-edit', 'origin/main');
  const merge = git('rev-parse', 'HEAD');
  const b2 = commit('two', { b: 'b\n' });
  const repo = await Repo.open(dir);
  const paths = (d: { files: { path: string }[] }) => d.files.map((f) => f.path).sort();
  assert.deepEqual(paths(await repo.diff(`q${b2}-${b1}`)), ['a', 'b']);
  assert.deepEqual(paths(await repo.diff(`q${b2}-${merge}`)), ['b']);
});

test('the diff of a squash that would conflict says so', async () => {
  commit('base', { f: '1\n' });
  const a = commit('a', { f: 'a\n' });
  commit('mid', { f: 'm\n' });
  const c = commit('c', { f: 'c\n' });
  const repo = await Repo.open(dir);
  await assert.rejects(repo.diff(`q${c}.${a}`), /conflict: .* "c" with the ones before it, in f. Squashing stops there/);
});

test('rewriting updates the working tree, merging uncommitted changes onto the result', async () => {
  commit('base', { f: '1\n' });
  const a = commit('a', { f: '1\n2\n' });
  const b = commit('b', { g: 'g\n' });
  const repo = await Repo.open(dir);
  await repo.drop({ shas: [a] });
  assert.equal(read('f'), '1\n');
  await repo.undo();
  assert.equal(read('f'), '1\n2\n');

  // A change to a file the drop changes too: merged, staged and unstaged kept apart.
  write('f', '0\n1\n2\n');
  git('add', 'f');
  write('f', '0\n1\n2\n');
  write('g', 'g\nmore\n');
  let r = await repo.drop({ shas: [git('rev-parse', 'HEAD~1')] });
  assert.equal(r.note, undefined);
  assert.deepEqual(log(), ['b', 'base']);
  assert.equal(read('f'), '0\n1\n');
  assert.equal(git('show', ':f'), '0\n1');
  assert.equal(read('g'), 'g\nmore\n');
  assert.equal(git('show', ':g'), 'g');
  assert.equal(git('stash', 'list'), '');

  // Undone, the same way back.
  await repo.undo();
  assert.equal(read('f'), '0\n1\n2\n');
  assert.equal(git('show', ':f'), '0\n1\n2');

  // One that conflicts: restored with the conflicts left to resolve; aborting puts it in the stash list.
  git('reset', '-q', '--hard');
  write('f', 'dirty\n');
  r = await repo.drop({ shas: [git('rev-parse', 'HEAD~1')] });
  assert.match(r.note ?? '', /conflict with the result/);
  assert.equal(r.state.conflict?.kind, 'stash');
  assert.deepEqual(log(), ['b', 'base']);
  assert.match(read('f'), /<<<<<<<[\s\S]*dirty[\s\S]*>>>>>>>/);
  await abortOp(repo);
  assert.equal(read('f'), '1\n');
  assert.match(git('stash', 'list', '--format=%gs'), /legit: your changes before drop on main/);
  void b;
});

test('edit the root commit', async () => {
  const a = commit('root', { f: '1\n' });
  commit('next', { f: '2\n' });
  const repo = await Repo.open(dir);
  await repo.edit({ sha: a, subject: 'Root', body: '', author: { name: 'Ann', email: 'ann@x.org' }, coauthors: [] });
  assert.deepEqual(log(), ['next', 'Root']);
  assert.equal(git('rev-list', '--max-parents=0', 'HEAD').split('\n').length, 1);
});

test('metadata edits and splits leave uncommitted work alone', async () => {
  commit('base', { f: '1\n', g: '1\n' });
  const a = commit('a', { f: '1\n2\n', g: '1\n2\n' });
  write('f', 'wip\n');
  write('new', 'untracked\n');
  git('add', 'g');
  const repo = await Repo.open(dir);
  await repo.edit({ sha: a, subject: 'A', body: '', author: { name: 'Ann', email: 'ann@x.org' }, coauthors: [] });
  await repo.split({ sha: git('rev-parse', 'HEAD'), selection: { g: 'all' }, message: 'g', before: false });
  assert.deepEqual(log(), ['g', 'A', 'base']);
  assert.equal(read('f'), 'wip\n');
  assert.equal(read('new'), 'untracked\n');
  assert.equal(git('status', '--porcelain'), 'M f\n?? new'); // (leading space trimmed by the helper)
});

test('never overwrites an untracked file', async () => {
  commit('base', { f: '1\n', x: 'tracked\n' });
  git('rm', '-q', 'x');
  git('commit', '-qm', 'remove x');
  write('x', 'precious\n');
  const repo = await Repo.open(dir);
  const head = git('rev-parse', 'HEAD');
  await assert.rejects(repo.drop({ shas: [head] }));
  assert.equal(read('x'), 'precious\n');
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('staged changes to other files stay staged when files change', async () => {
  commit('base', { f: '1\n', g: '1\n' });
  const a = commit('a', { f: '2\n' });
  write('g', 'staged\n');
  git('add', 'g');
  const repo = await Repo.open(dir);
  await repo.drop({ shas: [a] });
  assert.equal(read('f'), '1\n');
  assert.equal(git('diff', '--cached', '--name-only'), 'g');
  assert.equal(git('show', ':g'), 'staged');
});

test('every operation leaves a backup ref that can be restored', async () => {
  commit('base', { f: '1\n' });
  const a = commit('a', { f: '2\n' });
  const b = commit('b', { g: '1\n' });
  const repo = await Repo.open(dir);
  await repo.edit({ sha: a, subject: 'A', body: '', author: { name: 'Ann', email: 'ann@x.org' }, coauthors: [] });
  await repo.drop({ shas: [git('rev-parse', 'HEAD')] });
  const backups = await repo.backups();
  assert.deepEqual(backups.map((x) => [x.label, x.sha]), [['drop', git('rev-parse', 'HEAD@{1}')], ['edit', b]]);
  // A fresh process (no in-memory undo) can still get the original history back.
  const fresh = await Repo.open(dir);
  await fresh.restore({ ref: backups[1].ref });
  assert.equal(git('rev-parse', 'HEAD'), b);
  assert.equal(read('g'), '1\n');
  assert.equal((await fresh.backups())[0].label, 'restore');
  await assert.rejects(fresh.restore({ ref: 'refs/heads/main' }), /Not a legit backup/);
});

test('refuses to rewrite past a merge and keeps the merge intact', async () => {
  commit('base', { f: '1\n' });
  git('checkout', '-q', '-b', 'side');
  commit('side', { s: '1\n' });
  git('checkout', '-q', 'main');
  commit('main', { m: '1\n' });
  git('merge', '-q', '--no-edit', 'side');
  const c = commit('after merge', { m: '2\n' });
  const repo = await Repo.open(dir);
  const st = await repo.state();
  assert.deepEqual(st.commits.map((x) => [x.subject, x.editable]), [
    ['after merge', true], ["Merge branch 'side'", false], ['main', false], ['base', false],
  ]);
  // The list the page shows before the rest of the state is in: the same.
  assert.deepEqual(await repo.commitList(), { head: st.head, commits: st.commits, blocked: null });
  await assert.rejects(repo.edit({ sha: git('rev-parse', 'HEAD~2'), subject: 'x', body: '', author: { name: 'a', email: 'b' }, coauthors: [] }), /not editable/);
  await repo.edit({ sha: c, subject: 'After', body: '', author: { name: 'Ann', email: 'ann@x.org' }, coauthors: [] });
  assert.equal(git('rev-list', '--merges', '--count', 'HEAD'), '1');
});

test('older history loads in pages; a merge lists the commits it brought in', async () => {
  commit('base', { f: '1\n' });
  // 300 more commits, quickly.
  let stream = '';
  for (let i = 1; i <= 300; i++) stream += `commit refs/heads/main\ncommitter Ann <ann@x.org> ${1e9 + i} +0000\ndata ${`old ${i}`.length}\nold ${i}\n\n`;
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, env, input: stream.replace('\n\n', '\nfrom main^0\n\n') });
  git('reset', '-q', '--hard');
  git('checkout', '-q', '-b', 'side');
  commit('side 1', { s: '1\n' });
  commit('side 2', { s: '2\n' });
  git('checkout', '-q', 'main');
  commit('main', { m: '1\n' });
  git('merge', '-q', '--no-edit', 'side');
  commit('after merge', { m: '2\n' });
  const repo = await Repo.open(dir);

  const st = await repo.state();
  const all = git('rev-list', '--first-parent', 'HEAD').split('\n');
  assert.deepEqual(st.commits.map((c) => c.sha), all.slice(0, st.commits.length));
  const p1 = await repo.older(st.commits.at(-1)!.sha);
  assert.equal(p1.commits.length, 200);
  assert.ok(p1.more);
  const p2 = await repo.older(p1.commits.at(-1)!.sha);
  assert.ok(!p2.more);
  assert.deepEqual([...st.commits, ...p1.commits, ...p2.commits].map((c) => c.sha), all);
  assert.equal(p2.commits.at(-1)!.subject, 'base');
  assert.ok(p2.commits.every((c) => !c.editable));
  assert.deepEqual(await repo.older(p2.commits.at(-1)!.sha), { commits: [], more: false });
  // Going to a commit far down asks for all of what's above it at once.
  const some = await repo.older(st.commits.at(-1)!.sha, false, 5);
  assert.deepEqual(some.commits.map((c) => c.sha), p1.commits.slice(0, 5).map((c) => c.sha));
  assert.ok(some.more);
  assert.deepEqual(await repo.older(st.commits.at(-1)!.sha, false, 1000), { commits: [...p1.commits, ...p2.commits], more: false });

  const merge = st.commits[1];
  assert.ok(merge.merge);
  const m = await repo.merged(merge.sha);
  assert.equal(m.total, 2);
  assert.deepEqual(m.commits.map((c) => [c.subject, c.side, c.editable]), [['side 2', merge.sha, false], ['side 1', merge.sha, false]]);
  assert.deepEqual(await repo.merged(st.commits[0].sha), { commits: [], total: 0 });
});

test('switching branches brings local changes along; undo history is per branch', async () => {
  commit('base', { f: '1\n' });
  git('branch', 'other');
  const a = commit('a', { f: '2\n' });
  const repo = await Repo.open(dir);
  assert.deepEqual((await repo.branches()).map((b) => [b.name, b.current]).sort(), [['main', true], ['other', false]]);
  await repo.edit({ sha: a, subject: 'A', body: '', author: { name: 'Ann', email: 'ann@x.org' }, coauthors: [] });

  let st = (await repo.switchBranch({ branch: 'other' })).state;
  assert.equal(st.branch, 'other');
  assert.equal(st.canUndo, false);
  await repo.edit({ sha: git('rev-parse', 'HEAD'), subject: 'Base', body: '', author: { name: 'Ann', email: 'ann@x.org' }, coauthors: [] });
  st = (await repo.switchBranch({ branch: 'main' })).state;
  assert.equal(st.canUndo, true);
  await repo.undo();
  assert.deepEqual(log(), ['a', 'base']);
  assert.equal(git('log', '-1', '--format=%s', 'other'), 'Base');
  await assert.rejects(repo.switchBranch({ branch: 'nope' }), /No local branch/);
});

test("generated files: built-in patterns, linguist-generated as of the commit, the user's patterns", async () => {
  const { generatedPaths } = await import('../src/server/generated.ts');
  write('.gitattributes', 'gen/** linguist-generated\nyarn.lock -linguist-generated\n');
  const sha = commit('files', { 'package-lock.json': '{}\n', 'yarn.lock': 'x\n', 'app.min.js': 'x\n', 'app.js': 'x\n' });
  execFileSync('mkdir', ['-p', join(dir, 'gen'), join(dir, 'docs'), join(dir, 'sub')]);
  const sha2 = commit('more', { 'gen/api.ts': 'x\n', 'docs/index.html': 'x\n', 'sub/Cargo.lock': 'x\n', 'src.ts': 'x\n' });
  const repo = await Repo.open(dir);
  const paths = ['package-lock.json', 'yarn.lock', 'app.min.js', 'app.js', 'gen/api.ts', 'docs/index.html', 'sub/Cargo.lock', 'src.ts'];
  const hidden = await generatedPaths(repo.git, sha2, paths, ['docs/*.html']);
  assert.deepEqual([...hidden].sort(), ['app.min.js', 'docs/index.html', 'gen/api.ts', 'package-lock.json', 'sub/Cargo.lock']);
  void sha;
});

test('generated files: many paths are looked up in an index of the commit’s .gitattributes, with the same answers', async () => {
  const { generatedPaths, indexedAttr } = await import('../src/server/generated.ts');
  commit('before', { '.gitattributes': '* -linguist-generated\n' });
  execFileSync('mkdir', ['-p', join(dir, 'a/b'), join(dir, 'c'), join(dir, 'ünï')]);
  write('.gitattributes', '[attr]gen linguist-generated\n*.out gen\nc/** linguist-generated\n');
  write('a/.gitattributes', '*.txt linguist-generated\n');
  write('a/b/.gitattributes', 'keep.txt -linguist-generated\n');
  write('ünï/.gitattributes', '* linguist-generated=true\n');
  const files = { 'x.out': 'x\n', 'y.txt': 'y\n', 'a/y.txt': 'y\n', 'a/b/keep.txt': 'k\n', 'a/b/z.txt': 'z\n', 'c/d.rs': 'd\n', 'ünï/é.rs': 'e\n', 'src.ts': 's\n' };
  const sha = commit('attrs', files);
  // Neither what's on disk now, nor attr.tree, is the commit's.
  write('a/.gitattributes', '*.rs linguist-generated\n');
  git('config', 'attr.tree', 'HEAD~1');
  execFileSync('mkdir', ['-p', join(dir, '.git/info')]);
  write('.git/info/attributes', 'src.ts linguist-generated\n');
  const repo = await Repo.open(dir);
  const paths = Object.keys(files).map(fromUtf8);
  const input = Buffer.from(paths.map((p) => p + '\0').join(''), 'latin1');
  const direct = await repo.git.run(['check-attr', '-z', '--stdin', `--source=${sha}`, 'linguist-generated'], { input });
  const indexed = await indexedAttr(repo.git, sha, input, 'linguist-generated');
  assert.equal(indexed?.out.toString('latin1'), direct.out.toString('latin1'));
  const few = await generatedPaths(repo.git, sha, paths, [], Infinity);
  const many = await generatedPaths(repo.git, sha, paths, [], 0);
  assert.deepEqual([...many].sort(), [...few].sort());
  assert.deepEqual([...many].map(toUtf8).sort(), ['a/b/z.txt', 'a/y.txt', 'c/d.rs', 'src.ts', 'x.out', 'ünï/é.rs']);
});

test('push: publish, fast-forward, and force push only with consent and never over unseen work', async () => {
  const remote = mkdtempSync(join(tmpdir(), 'legit-remote-'));
  dirs.push(remote);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  commit('base', { f: '1\n' });
  const a = commit('a', { f: '2\n' });
  git('remote', 'add', 'origin', remote);
  const repo = await Repo.open(dir);
  const remoteHead = () => execFileSync('git', ['rev-parse', 'main'], { cwd: remote, env, encoding: 'utf8' }).trim();

  // Publish a branch with no upstream.
  let st = await repo.state();
  assert.deepEqual(st.push, { remote: 'origin', branch: 'main', publish: true, ahead: 2, behind: 0, rewritten: false, tip: null });
  st = (await repo.push({})).state;
  assert.equal(remoteHead(), a);
  assert.deepEqual(st.push, { remote: 'origin', branch: 'main', publish: false, ahead: 0, behind: 0, rewritten: false, tip: a });
  await assert.rejects(repo.push({}), /up to date/);

  // Fast-forward.
  const b = commit('b', { g: '1\n' });
  assert.equal((await repo.state()).push?.ahead, 1);
  await repo.push({});
  assert.equal(remoteHead(), b);

  // Rewriting pushed history needs an explicit force.
  await repo.edit({ sha: a, subject: 'A', body: '', author: { name: 'Ann', email: 'ann@x.org' }, coauthors: [] });
  st = await repo.state();
  assert.deepEqual([st.push?.ahead, st.push?.behind, st.push?.rewritten], [2, 2, true]);
  await assert.rejects(repo.push({}), /has 2 commits that aren't on your branch.*force push to replace them/);
  assert.equal(remoteHead(), b);
  await repo.push({ force: true });
  assert.equal(remoteHead(), git('rev-parse', 'HEAD'));

  // Someone else pushes; we rewrite without fetching: the lease refuses.
  const other = mkdtempSync(join(tmpdir(), 'legit-other-'));
  dirs.push(other);
  const og = (...args: string[]) => execFileSync('git', args, { cwd: other, env, encoding: 'utf8' }).trim();
  execFileSync('git', ['clone', '-q', remote, other], { env });
  writeFileSync(join(other, 'theirs'), 'precious\n');
  og('add', 'theirs');
  og('commit', '-qm', 'their work');
  og('push', '-q', 'origin', 'main');
  const theirs = og('rev-parse', 'HEAD');
  await repo.edit({ sha: git('rev-parse', 'HEAD'), subject: 'B2', body: '', author: { name: 'Ann', email: 'ann@x.org' }, coauthors: [] });

  // Fetching (without integrating) isn't enough either: --force-if-includes refuses.
  await assert.rejects(repo.push({ force: true }), (e: any) => e.code === 'not-fetched' && /haven't seen yet/.test(e.message));
  // Overwriting what was last fetched is leased on it, so it refuses too.
  await assert.rejects(repo.push({ force: 'overwrite' }), (e: any) => e.code === 'not-fetched');
  assert.equal(remoteHead(), theirs);

  // Fetching (without integrating) isn't enough for a safe force push: --force-if-includes refuses.
  git('fetch', '-q', 'origin');
  st = await repo.state();
  assert.deepEqual([st.push?.rewritten, st.push?.tip], [false, theirs]);
  await assert.rejects(repo.push({ force: true }), (e: any) => e.code === 'not-integrated' && /never on your branch/.test(e.message));
  assert.equal(remoteHead(), theirs);
  // Overwriting it needs the tip that was shown, and then replaces it.
  await assert.rejects(repo.push({ force: 'overwrite', expect: a }), /changed since this was shown/);
  await repo.push({ force: 'overwrite', expect: theirs });
  assert.equal(remoteHead(), git('rev-parse', 'HEAD'));

  // Someone pushes again; "fetch and force push" overwrites what it fetched.
  og('fetch', '-q');
  og('reset', '-q', '--hard', 'origin/main');
  writeFileSync(join(other, 'again'), 'x\n');
  og('add', 'again');
  og('commit', '-qm', 'again');
  og('push', '-q', 'origin', 'main');
  commit('mine', { h: '1\n' });
  await assert.rejects(repo.push({}), (e: any) => e.code === 'not-fetched' && /force push anyway/.test(e.message));
  await assert.rejects(repo.push({ force: 'overwrite' }), (e: any) => e.code === 'not-fetched');
  await repo.push({ force: 'fetch' });
  assert.equal(remoteHead(), git('rev-parse', 'HEAD'));

  // Only behind (commits dropped here after pushing): a force push takes the remote back.
  const head = git('rev-parse', 'HEAD');
  git('reset', '-q', '--hard', 'HEAD~1');
  st = await repo.state();
  assert.deepEqual([st.push?.ahead, st.push?.behind], [0, 1]);
  await assert.rejects(repo.push({}), /normal push would be refused/);
  await repo.push({ force: 'overwrite', expect: head });
  assert.equal(remoteHead(), git('rev-parse', 'HEAD'));
});

test('publishing over a branch of the same name already on the remote offers a force push, which replaces it', async () => {
  const remote = mkdtempSync(join(tmpdir(), 'legit-remote-'));
  dirs.push(remote);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  commit('base', { f: '1\n' });
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', 'main:feature');
  git('switch', '-q', '-c', 'feature', 'main');
  git('commit', '-q', '--amend', '-m', 'rewritten');
  const repo = await Repo.open(dir);
  const remoteHead = () => execFileSync('git', ['rev-parse', 'feature'], { cwd: remote, env, encoding: 'utf8' }).trim();
  assert.equal((await repo.state()).push?.publish, true);
  await assert.rejects(repo.push({}), (e: any) => e.code === 'not-fetched' && /force push anyway/.test(e.message));
  const st = (await repo.push({ force: 'fetch' })).state;
  assert.equal(remoteHead(), git('rev-parse', 'HEAD'));
  assert.equal(st.push?.publish, false);
  assert.equal(git('rev-parse', '--abbrev-ref', 'feature@{upstream}'), 'origin/feature');
});

test('pushing works while a merge is in progress: only the branch is sent', async () => {
  const remote = mkdtempSync(join(tmpdir(), 'legit-remote-'));
  dirs.push(remote);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env });
  commit('base', { f: '1\n' });
  git('remote', 'add', 'origin', remote);
  git('push', '-q', '-u', 'origin', 'main');
  git('switch', '-q', '-c', 'side');
  commit('side', { f: 'side\n' });
  git('switch', '-q', 'main');
  const mine = commit('mine', { f: 'mine\n' });
  try {
    git('merge', '-q', 'side');
  } catch {
    // Conflicts: the merge stays in progress.
  }
  const repo = await Repo.open(dir);
  assert.equal((await repo.state()).conflict?.kind, 'merge');
  await repo.push({});
  assert.equal(execFileSync('git', ['rev-parse', 'main'], { cwd: remote, env, encoding: 'utf8' }).trim(), mine);
});

test('stage/unstage lines and files touch only the index; commit runs hooks', async () => {
  const lines = (edit: (l: string[]) => void) => {
    const l = 'abcdefghijklmnopqrst'.split('');
    edit(l);
    return l.join('\n') + '\n';
  };
  commit('base', { f: lines(() => {}), g: 'g\n', gone: 'x\n' });
  const worktreeF = lines((l) => { l[1] = 'B'; l[15] = 'P'; });
  write('f', worktreeF);
  write('g', 'G\n');
  execFileSync('rm', [join(dir, 'gone')]);
  write('new.txt', 'one\ntwo\nthree\n');
  const repo = await Repo.open(dir);
  const show = (spec: string) => git('show', spec);

  let st = await repo.state();
  assert.deepEqual(st.work, { staged: 0, unstaged: 3, untracked: 1 });
  let changes = await repo.work();
  const f = changes.files.find((x) => x.path === 'f')!;
  const secondHunk = f.hunks[1].lines.filter((l) => l.i !== undefined).map((l) => l.i!);
  const n = changes.files.find((x) => x.path === 'new.txt')!;
  assert.equal(n.untracked, true);
  assert.deepEqual(changes.files.map((x) => x.stage), ['none', 'none', 'none', 'none']);
  // Stage: the second hunk of f, all of g and gone, and only "two" of the untracked file.
  await repo.stage({ key: changes.sha, selection: { f: secondHunk, g: 'all', gone: 'all', 'new.txt': [1] } });
  assert.equal(show(':f') + '\n', lines((l) => { l[15] = 'P'; }));
  assert.equal(show(':g'), 'G');
  assert.throws(() => show(':gone'));
  assert.equal(show(':new.txt'), 'two');
  // The working tree is untouched.
  assert.equal(read('f'), worktreeF);
  assert.equal(read('new.txt'), 'one\ntwo\nthree\n');
  changes = await repo.work();
  const stages = Object.fromEntries(changes.files.map((x) => [x.path, [x.stage, x.staged]]));
  assert.deepEqual(stages, { f: ['some', secondHunk], g: ['all', [0, 1]], gone: ['all', [0]], 'new.txt': ['some', [1]] });

  // Unstage the P line change again, and all of g.
  await repo.unstage({ key: changes.sha, selection: { f: secondHunk, g: 'all' } });
  assert.equal(show(':f') + '\n', lines(() => {}));
  assert.equal(show(':g'), 'g');
  assert.equal(read('g'), 'G\n');

  // A file that changes after it was shown is refused.
  changes = await repo.work();
  write('g', 'G2\n');
  await assert.rejects(repo.stage({ key: changes.sha, selection: { g: 'all' } }), /changed since it was shown/);
  assert.equal(show(':g'), 'g');

  // Commit what's staged; a failing hook refuses the commit.
  changes = await repo.work();
  assert.deepEqual(changes.files.filter((x) => x.stage !== 'none').map((x) => x.path).sort(), ['gone', 'new.txt']);
  write('.git/hooks/commit-msg', '#!/bin/sh\ngrep -q ok "$1" || { echo "needs ok" >&2; exit 1; }\n');
  execFileSync('chmod', ['+x', join(dir, '.git/hooks/commit-msg')]);
  await assert.rejects(repo.commit({ subject: 'nope', body: '', coauthors: [] }), /needs ok/);
  const r = await repo.commit({ subject: 'ok: partial', body: 'body', coauthors: [{ name: 'Cy', email: 'cy@x.org' }] });
  assert.equal(git('log', '-1', '--format=%B'), 'ok: partial\n\nbody\n\nCo-authored-by: Cy <cy@x.org>');
  assert.equal(r.focus[0], git('rev-parse', 'HEAD'));
  assert.equal(show('HEAD:new.txt'), 'two');
  await assert.rejects(repo.commit({ subject: 'ok', body: '', coauthors: [] }), /Nothing is staged/);
  st = r.state;
  assert.deepEqual(st.work, { staged: 0, unstaged: 3, untracked: 0 });
});

test('commit, amend and uncommit are undoable and never touch the index or working tree', async () => {
  commit('base', { f: '1\n' });
  const a = commit('a', { f: '2\n' });
  const repo = await Repo.open(dir);
  const staged = () => git('diff', '--cached', '--name-only');

  // Commit, then undo it: the change is staged again; redo brings the commit back.
  write('g', 'g\n');
  git('add', 'g');
  write('f', 'dirty\n');
  await repo.commit({ subject: 'add g', body: '', coauthors: [] });
  const c = git('rev-parse', 'HEAD');
  assert.equal(staged(), '');
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), a);
  assert.equal(staged(), 'g');
  assert.equal(read('f'), 'dirty\n');
  await repo.redo();
  assert.equal(git('rev-parse', 'HEAD'), c);

  // Amend: what's staged goes into HEAD with the new message; undo restores the old HEAD.
  write('h', 'h\n');
  git('add', 'h');
  await repo.commit({ subject: 'add g and h', body: '', coauthors: [], amend: true });
  assert.deepEqual(log(), ['add g and h', 'a', 'base']);
  assert.equal(git('show', 'HEAD:h'), 'h');
  assert.equal(git('rev-parse', 'HEAD~1'), a);
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), c);
  assert.equal(staged(), 'h');
  assert.equal(read('f'), 'dirty\n');
  assert.ok((await repo.backups()).some((b) => b.label === 'amend'));

  // Uncommit: the commit's changes (and what was already staged) end up staged.
  await repo.uncommit();
  assert.equal(git('rev-parse', 'HEAD'), a);
  assert.deepEqual(staged().split('\n').sort(), ['g', 'h']);
  assert.equal(read('f'), 'dirty\n');
  await repo.undo();
  assert.equal(git('rev-parse', 'HEAD'), c);

  // Refusals: the first commit, and merges.
  git('checkout', '-q', '--orphan', 'lonely');
  git('commit', '-qm', 'only');
  await assert.rejects(repo.uncommit(), /first commit/);
  assert.equal(git('log', '--format=%s'), 'only');
});

test('old safety refs are pruned, recent and unrelated ones are kept', async () => {
  const a = commit('one', { f: '1\n' });
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  git('update-ref', `refs/legit/backups/main/${now - 20 * day}-edit`, a);
  git('update-ref', `refs/legit/backups/gone/${now - 15 * day}-drop`, a);
  git('update-ref', `refs/legit/backups/main/${now - day}-edit`, a);
  git('update-ref', `refs/legit/discarded/${now - 30 * day}`, a);
  git('update-ref', 'refs/legit/backups/main/mine', a);
  await Repo.open(dir);
  assert.deepEqual(git('for-each-ref', '--format=%(refname)', 'refs/legit').split('\n').sort(), [
    `refs/legit/backups/main/${now - day}-edit`,
    'refs/legit/backups/main/mine',
  ]);
});

test('files only touched (their stat data out of date) count as unchanged: nothing is put aside, and HEAD moves over them', async () => {
  commit('one', { f: '1\n', g: 'g\n' });
  const two = commit('two', { f: '2\n' });
  // Touched since the index last looked, contents as they were.
  const touch = () => {
    const later = new Date(Date.now() + 60_000);
    for (const f of ['f', 'g']) utimesSync(join(dir, f), later, later);
  };
  touch();
  const repo = await Repo.open(dir);
  await repo.drop({ shas: [two] });
  assert.deepEqual(log(), ['one']);
  assert.equal(read('f'), '1\n');
  touch();
  assert.equal(await autostash(repo, 'test'), false);
  assert.equal(git('stash', 'list'), '');
  assert.equal(git('status', '--porcelain'), '');
});

test('a prune with nothing due skips looking, yet prunes each ref as soon as it would have', async () => {
  const a = commit('one', { f: '1\n' });
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const refs = () => git('for-each-ref', '--format=%(refname)', 'refs/legit').split('\n').filter(Boolean).sort();
  const dirOf = (n: number) => `refs/legit/backups/b${n}`;
  // A directory with room for two more, another one whose oldest is due in a day.
  const lines = [];
  for (let i = 0; i < MAX_COUNT - 2; i++) lines.push(`create ${dirOf(1)}/${now - 1000 + i}-edit ${a}`);
  lines.push(`create ${dirOf(2)}/${now - MAX_AGE_MS + day}-edit ${a}`);
  execFileSync('git', ['update-ref', '--stdin'], { cwd: dir, env, input: lines.join('\n') + '\n' });
  const repo = await Repo.open(dir);
  const before = refs();
  // Each prune is asked for after a ref is made: the third past the room in b1 is over the limit, and pruned.
  for (let i = 0; i < 3; i++) {
    git('update-ref', `${dirOf(1)}/${now + i}-edit`, a);
    await pruneRefs(repo.git, now + i);
  }
  assert.equal(git('for-each-ref', '--format=%(refname)', dirOf(1)).split('\n').length, MAX_COUNT);
  assert.ok(!refs().includes(before[0]), 'the oldest of b1 is pruned');
  // b2's goes once it's two weeks old.
  await pruneRefs(repo.git, now + day / 2);
  assert.ok(refs().some((r) => r.startsWith(dirOf(2))));
  await pruneRefs(repo.git, now + day + 1);
  assert.ok(!refs().some((r) => r.startsWith(dirOf(2))));
});

test('dropping nothing is refused, changing nothing', async () => {
  commit('one', { f: '1\n' });
  const head = commit('two', { f: '2\n' });
  const repo = await Repo.open(dir);
  await assert.rejects(repo.drop({ shas: [] }), /Select the commits to drop/);
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test("pruning is housekeeping: another git holding a lock doesn't stop opening the repo or an operation", async () => {
  commit('one', { f: '1\n' });
  const old = `refs/legit/backups/main/${Date.now() - 20 * 24 * 60 * 60 * 1000}-edit`;
  git('update-ref', old, 'HEAD');
  // As when a `git pack-refs` or `git gc` runs meanwhile.
  git('pack-refs', '--all');
  write('.git/packed-refs.lock', '');
  const repo = await Repo.open(dir);
  commit('two', { f: '2\n' });
  await repo.uncommit();
  assert.equal(git('log', '-1', '--format=%s'), 'one');
  rmSync(join(dir, '.git/packed-refs.lock'));
  await repo.undo();
  assert.equal(git('log', '-1', '--format=%s'), 'two');
  // Pruned once things are quiet, after the operation.
  assert.notEqual(git('for-each-ref', '--format=%(refname)', old), '');
  await repo.pruneNow();
  assert.equal(git('for-each-ref', '--format=%(refname)', old), '');
});

test("locate a commit by name: its place in HEAD's first-parent history, or why it isn't there", async () => {
  const a = commit('a', { 'f.txt': '1\n' });
  const b = commit('b', { 'f.txt': '2\n' });
  git('switch', '-qc', 'side');
  const s = commit('s', { 'g.txt': 's\n' });
  git('switch', '-q', 'main');
  commit('c', { 'f.txt': '3\n' });
  git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  git('switch', '-qc', 'elsewhere', a);
  const e = commit('e', { 'h.txt': 'e\n' });
  git('switch', '-q', 'main');
  git('tag', 'v1', b);
  const repo = await Repo.open(dir);
  assert.deepEqual(await repo.locate('HEAD'), { sha: git('rev-parse', 'HEAD'), index: 0, merged: false });
  assert.deepEqual(await repo.locate(b.slice(0, 7)), { sha: b, index: 2, merged: false });
  assert.deepEqual(await repo.locate('v1'), { sha: b, index: 2, merged: false });
  assert.deepEqual(await repo.locate('HEAD~3'), { sha: a, index: 3, merged: false });
  assert.deepEqual(await repo.locate(s), { sha: s, index: null, merged: true });
  assert.deepEqual(await repo.locate(e), { sha: e, index: null, merged: false });
  await assert.rejects(repo.locate('nope'), /There's no commit nope/);
  await assert.rejects(repo.locate('--all'), /There's no commit --all/);
});

test("a shallow clone's history ends at its boundary, without asking for the parent it doesn't have", async () => {
  for (let i = 0; i < 5; i++) commit(`c${i}`, { 'f.txt': `${i}\n` });
  const shallow = mkdtempSync(join(tmpdir(), 'legit-shallow-'));
  dirs.push(shallow);
  execFileSync('git', ['clone', '-q', '--depth', '2', `file://${dir}`, shallow], { env });
  const repo = await Repo.open(shallow);
  const oldest = execFileSync('git', ['rev-parse', 'HEAD~1'], { cwd: shallow, encoding: 'utf8' }).trim();
  assert.deepEqual(await repo.older(oldest, true), { commits: [], more: false });
  assert.deepEqual((await repo.older(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: shallow, encoding: 'utf8' }).trim())).commits.map((c) => c.sha), [oldest]);
});
