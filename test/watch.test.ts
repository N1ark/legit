import assert from 'node:assert/strict';
import fs, { type FSWatcher, mkdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Repo } from '../src/server/repo.ts';
import { serve } from '../src/server/server.ts';
import { setup } from './util.ts';

const t = setup();

/** The events the server sends while `fn` runs, and a moment after. */
async function eventsDuring(url: string, fn: () => void): Promise<string[]> {
  const res = await fetch(new URL('/api/events', url));
  const reader = res.body!.getReader();
  const events: string[] = [];
  const reading = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      events.push(...[...Buffer.from(value).toString().matchAll(/^data: (\w+)$/gm)].map((m) => m[1]));
    }
  })();
  await sleep(200);
  fn();
  await sleep(900);
  await reader.cancel();
  await reading.catch(() => {});
  return events;
}

test('changes to ignored files tell the page nothing; to a tracked file inside an ignored folder, they do', async () => {
  mkdirSync(join(t.dir, 'out'));
  t.commit('one', { f: '1\n', '.gitignore': 'out/\n' });
  t.write('out/kept', 'k\n');
  t.git('add', '-f', 'out/kept');
  t.git('commit', '-qm', 'kept');
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    await sleep(300);
    assert.deepEqual(await eventsDuring(s.url, () => t.write('out/build.js', 'x\n')), []);
    assert.deepEqual(await eventsDuring(s.url, () => t.write('f', '2\n')), ['work']);
    assert.deepEqual(await eventsDuring(s.url, () => t.write('out/kept', 'changed\n')), ['work']);
    assert.deepEqual(await eventsDuring(s.url, () => t.write('new', 'n\n')), ['work']);
  } finally {
    s.close();
  }
});

test('a build writing thousands of files into an ignored folder tells the page nothing; a tracked file among them does', async () => {
  mkdirSync(join(t.dir, 'out'));
  t.commit('one', { f: '1\n', '.gitignore': 'target/\nout/\n' });
  t.write('out/kept', 'k\n');
  t.git('add', '-f', 'out/kept');
  t.git('commit', '-qm', 'kept');
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    await sleep(300);
    const build = (n: number) => {
      for (let i = 0; i < n; i++) {
        if (i < 40) mkdirSync(join(t.dir, `target/debug/deps/d${i}`), { recursive: true });
        t.write(`target/debug/deps/d${i % 40}/f${i}.o`, String(i));
      }
    };
    assert.deepEqual(await eventsDuring(s.url, () => build(3000)), []);
    assert.deepEqual(await eventsDuring(s.url, () => (build(3000), t.write('out/kept', 'changed\n'))), ['work']);
  } finally {
    s.close();
  }
});

test('a build in a nested ignored folder, even one inside another, is learnt as ignored: git is asked once, not on every look', async () => {
  // As charon's: `charon/target` (no leading slash, not at the top), and a build of a copy inside it.
  mkdirSync(join(t.dir, 'charon/src'), { recursive: true });
  t.commit('one', { 'charon/src/lib.rs': 'fn main() {}\n', '.gitignore': 'charon/target\ncharon/*/target\n' });
  const repo = await Repo.open(t.dir);
  const asked: string[] = [];
  const run = repo.git.run.bind(repo.git);
  repo.git.run = (args, opts) => {
    if (args[0] === 'check-ignore' || args[0] === 'status') asked.push(args[0]);
    return run(args, opts);
  };
  const s = await serve(repo, { port: 0, dist: t.tmp() });
  try {
    await sleep(300);
    asked.length = 0;
    let n = 0;
    const build = (count: number) => {
      for (let i = 0; i < count; i++, n++) {
        const dir = `charon/target${n % 2 ? '/order-by-name/charon/target' : ''}/debug/build/c${n % 7}/out`;
        mkdirSync(join(t.dir, dir), { recursive: true });
        t.write(`${dir}/conftest-${n}.o.tmp`, String(n));
        fs.renameSync(join(t.dir, `${dir}/conftest-${n}.o.tmp`), join(t.dir, `${dir}/conftest-${n}.o`));
      }
    };
    // Bursts a look apart, as a build goes on.
    const events = await eventsDuring(s.url, () => {
      build(300);
      const more = setInterval(() => build(300), 150);
      setTimeout(() => clearInterval(more), 750);
    });
    assert.deepEqual(events, []);
    assert.ok(asked.length <= 3, `git asked ${asked.length} times: ${asked.join(' ')}`);
    // A change that counts still does.
    assert.deepEqual(await eventsDuring(s.url, () => t.write('charon/src/lib.rs', 'fn main() { }\n')), ['work']);
    // A file in the ignored folder made tracked: its changes count from then on.
    t.git('add', '-f', 'charon/target/debug/build/c0/out/conftest-0.o');
    await sleep(300);
    assert.deepEqual(await eventsDuring(s.url, () => t.write('charon/target/debug/build/c0/out/conftest-0.o', 'changed')), ['work']);
  } finally {
    s.close();
  }
});

test('on a busy machine (each git slow), a build in an ignored folder has git asked one at a time, and staging meanwhile asks nothing more', async () => {
  mkdirSync(join(t.dir, 'src'), { recursive: true });
  t.commit('one', { 'src/a': '1\n', '.gitignore': 'target/\n' });
  const repo = await Repo.open(t.dir);
  let running = 0;
  let most = 0;
  let asked = 0;
  const run = repo.git.run.bind(repo.git);
  repo.git.run = async (args, opts) => {
    if (args[0] !== 'check-ignore') return run(args, opts);
    asked++;
    most = Math.max(most, ++running);
    try {
      await sleep(700);
      return await run(args, opts);
    } finally {
      running--;
    }
  };
  const s = await serve(repo, { port: 0, dist: t.tmp() });
  const res = await fetch(new URL('/api/events', s.url));
  try {
    await sleep(300);
    let n = 0;
    const build = setInterval(() => {
      for (let i = 0; i < 100; i++, n++) {
        mkdirSync(join(t.dir, `target/debug/c${n % 5}`), { recursive: true });
        t.write(`target/debug/c${n % 5}/f${n}.o`, String(n));
      }
    }, 100);
    await sleep(1500);
    const learnt = asked;
    t.write('src/a', '2\n');
    t.git('add', 'src/a');
    await sleep(1500);
    clearInterval(build);
    await sleep(800);
    assert.equal(most, 1, 'never more than one at once');
    assert.ok(learnt >= 1 && learnt <= 2, `git asked ${learnt} times to learn target/ is ignored`);
    // src/a's own change is asked about (once), target/ isn't again.
    assert.ok(asked - learnt <= 1, `git asked ${asked - learnt} more times after staging`);
  } finally {
    await res.body?.cancel();
    s.close();
  }
});

test('a folder said to change, with nothing shown in it changed, tells the page once, not each time', { skip: process.platform !== 'darwin' }, async () => {
  mkdirSync(join(t.dir, 'charon'));
  t.commit('one', { 'charon/a': 'a\n' });
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    await sleep(300);
    const touch = () => fs.utimesSync(join(t.dir, 'charon'), new Date(), new Date());
    assert.deepEqual(await eventsDuring(s.url, touch), ['work']);
    assert.deepEqual(await eventsDuring(s.url, touch), []);
    // A file in it changing is said as such.
    assert.deepEqual(await eventsDuring(s.url, () => (t.write('charon/a', 'b\n'), touch())), ['work']);
    assert.deepEqual(await eventsDuring(s.url, touch), []);
  } finally {
    s.close();
  }
});

test('folders made after the server started are watched too, and commits from a terminal are seen', async () => {
  t.commit('one', { f: '1\n' });
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    await sleep(300);
    assert.deepEqual(await eventsDuring(s.url, () => mkdirSync(join(t.dir, 'a/b'), { recursive: true })), ['work']);
    assert.deepEqual(await eventsDuring(s.url, () => t.write('a/b/c', 'c\n')), ['work']);
    assert.deepEqual(await eventsDuring(s.url, () => t.write('a/b/c', 'changed\n')), ['work']);
    assert.ok((await eventsDuring(s.url, () => t.commit('two', { f: '2\n' }))).includes('change'));
  } finally {
    s.close();
  }
});

test("when watching fails (out of watches), the server keeps going and tells the page it can't see changes", async () => {
  t.commit('one', { f: '1\n' });
  const made: FSWatcher[] = [];
  const real = fs.watch;
  mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => {
    const w = real(...args);
    made.push(w);
    return w;
  });
  syncBuiltinESMExports();
  try {
    const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
    try {
      await sleep(300);
      assert.ok(made.length);
      const fail = Object.assign(new Error('watch ENOSPC'), { code: 'ENOSPC' });
      assert.deepEqual(await eventsDuring(s.url, () => made.at(-1)!.emit('error', fail)), ['blind']);
      assert.equal((await fetch(new URL('/api/state', s.url))).status, 200);
      // A page that connects later is told too.
      assert.deepEqual(await eventsDuring(s.url, () => {}), ['blind']);
    } finally {
      s.close();
    }
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

const perFolder = process.platform !== 'darwin' && process.platform !== 'win32';

test('a folder deleted and made again is watched again; a nested repository\'s git dir tells nothing', { skip: !perFolder }, async () => {
  mkdirSync(join(t.dir, 'a'));
  t.commit('one', { 'a/f': '1\n' });
  mkdirSync(join(t.dir, 'vendor/x/.git'), { recursive: true });
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    await sleep(300);
    rmSync(join(t.dir, 'a'), { recursive: true });
    mkdirSync(join(t.dir, 'a'));
    await sleep(600);
    assert.deepEqual(await eventsDuring(s.url, () => t.write('a/f', 'again\n')), ['work']);
    assert.deepEqual(await eventsDuring(s.url, () => t.write('vendor/x/.git/index', 'x')), []);
  } finally {
    s.close();
  }
});

test('ignored folders are not watched, until the .gitignore stops ignoring them', { skip: !perFolder }, async () => {
  for (let i = 0; i < 50; i++) mkdirSync(join(t.dir, `node_modules/p${i}/lib`), { recursive: true });
  t.commit('one', { '.gitignore': 'node_modules/\n', f: '1\n' });
  const watched: string[] = [];
  const real = fs.watch;
  mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => (watched.push(String(args[0])), real(...args)));
  syncBuiltinESMExports();
  try {
    const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
    try {
      await sleep(300);
      assert.ok(watched.length);
      assert.ok(!watched.some((p) => p.includes('node_modules')));
      assert.deepEqual(await eventsDuring(s.url, () => t.write('node_modules/p1/lib/x.js', 'x')), []);
      t.write('.gitignore', '');
      await sleep(1000);
      assert.ok(watched.some((p) => p.endsWith(join('node_modules', 'p1', 'lib'))));
      assert.deepEqual(await eventsDuring(s.url, () => t.write('node_modules/p1/lib/y.js', 'y')), ['work']);
    } finally {
      s.close();
    }
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('folders newly ignored stop being watched', { skip: !perFolder }, async () => {
  for (let i = 0; i < 5; i++) mkdirSync(join(t.dir, `out/p${i}/lib`), { recursive: true });
  t.commit('one', { '.gitignore': '', f: '1\n' });
  const open = new Map<FSWatcher, string>();
  const real = fs.watch;
  mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => {
    const w = real(...args);
    open.set(w, String(args[0]));
    w.on('close', () => open.delete(w));
    return w;
  });
  syncBuiltinESMExports();
  try {
    const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
    try {
      await sleep(300);
      const watchingOut = () => [...open.values()].filter((p) => p.includes(join(t.dir, 'out'))).length;
      assert.equal(watchingOut(), 11);
      t.write('.gitignore', 'out/\n');
      await sleep(1000);
      assert.equal(watchingOut(), 0);
      assert.deepEqual(await eventsDuring(s.url, () => t.write('out/p1/lib/x.js', 'x')), []);
    } finally {
      s.close();
    }
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('files changing nonstop (a build) tell the page less and less often, not once per change', async () => {
  t.commit('one', { f: '1\n' });
  mkdirSync(join(t.dir, 'out'));
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    await sleep(300);
    let n = 0;
    let timer: NodeJS.Timeout | undefined;
    const events = await eventsDuring(s.url, () => {
      timer = setInterval(() => {
        if (++n === 30) clearInterval(timer);
        for (let i = 0; i < 20; i++) t.write(`out/f${i}`, String(n));
      }, 25);
    });
    clearInterval(timer);
    // 750 ms of changes, every 25 ms: a look after 60 ms, then 120, 240 and 480 (the last past the end).
    assert.ok(events.length >= 1 && events.length <= 4, `${events.length} events`);
  } finally {
    s.close();
  }
});

test("a commit or checkout in a submodule tells the page its changes changed", async () => {
  const up = t.tmp();
  t.gitIn(up, 'init', '-q', '-b', 'main');
  t.gitIn(up, 'commit', '-q', '--allow-empty', '-m', 'one');
  t.commit('one', { f: '1\n' });
  t.git('-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', up, 'lib');
  t.git('commit', '-qm', 'lib');
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    await sleep(300);
    const lib = join(t.dir, 'lib');
    assert.ok((await eventsDuring(s.url, () => t.gitIn(lib, 'commit', '-q', '--allow-empty', '-m', 'two'))).includes('work'));
    assert.ok((await eventsDuring(s.url, () => t.gitIn(lib, 'checkout', '-q', '--detach', 'HEAD~'))).includes('work'));
  } finally {
    s.close();
  }
});
