import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Git } from '../src/server/git.ts';
import { logText } from '../src/server/log.ts';
import { profiled, watch } from '../src/server/profile.ts';
import { Repo } from '../src/server/repo.ts';
import { serve } from '../src/server/server.ts';
import { setup } from './util.ts';

const t = setup();

const since = (before: string) => logText().slice(before.length);

test('a slow request is noted with the git it ran; a quick one is not', async () => {
  t.commit('one', { f: '1\n' });
  const git = await Git.open(t.dir);
  let before = logText();
  await profiled('GET /api/quick', () => git.run(['-c', 'core.quotePath=false', 'rev-parse', 'HEAD']));
  assert.doesNotMatch(since(before), /quick/);

  before = logText();
  await profiled('GET /api/slow', async () => {
    await git.run(['-c', 'core.quotePath=false', 'rev-parse', 'HEAD']);
    await git.readObjects([t.git('rev-parse', 'HEAD')]);
    await sleep(1050);
  });
  const line = since(before);
  assert.match(line, /slow: GET \/api\/slow took 1\.\ds — /);
  assert.match(line, /git rev-parse \d+ms/);
  assert.match(line, /git cat-file --batch \d+ms/);
});

test('the server being kept busy is noted, with what it was answering', async () => {
  watch();
  const before = logText();
  await profiled('POST /api/busy', async () => {
    await sleep(150);
    const until = Date.now() + 500;
    while (Date.now() < until);
    await sleep(300);
  });
  assert.match(since(before), /slow: the server stalled \d+ms, busy with its own work .*; answering POST \/api\/busy; heap \d+ MB/);
});

test('responses say how long the server took over them', async () => {
  t.commit('one', { f: '1\n' });
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    const res = await fetch(new URL('/api/state', s.url));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('server-timing') ?? '', /^total;dur=[\d.]+/);
    await res.arrayBuffer();
  } finally {
    s.close();
  }
});
