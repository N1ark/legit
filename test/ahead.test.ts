// The state a page asks for first is worked out ahead (see `ahead` in server.ts); it must never hide a change.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { RepoState } from '../src/shared/types.ts';
import { Repo } from '../src/server/repo.ts';
import { serve } from '../src/server/server.ts';
import { setup } from './util.ts';

const t = setup();

const state = async (url: string): Promise<RepoState> => (await fetch(new URL('/api/state', url))).json() as Promise<RepoState>;

/** Watch for changes, as the page does once it's loaded: what's said within `ms`, and a way to stop (leaving). */
async function watching(url: string) {
  const res = await fetch(new URL('/api/events', url));
  const reader = res.body!.getReader();
  const said: string[] = [];
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) return;
      said.push(...[...Buffer.from(value!).toString().matchAll(/^data: (\w+)$/gm)].map((m) => m[1]));
    }
  })();
  return { said, leave: () => reader.cancel().catch(() => {}) };
}

/** What a page loading now ends up showing: its first state, and again if it's told soon after there's more to look at. */
async function pageSees(url: string): Promise<RepoState> {
  const first = await state(url);
  // It watches once its code has loaded: a while later, past when changes heard of meanwhile are told.
  await sleep(400);
  const w = await watching(url);
  // Changes are told every 250ms at most (a burst, one look).
  await sleep(700);
  await w.leave();
  return w.said.includes('work') || w.said.includes('change') ? state(url) : first;
}

test('the first page gets the state worked out as the server started, and a change made meanwhile shows', async () => {
  t.commit('one', { f: '1\n' });
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    await sleep(400);
    assert.equal((await pageSees(s.url)).work.unstaged, 0);
  } finally {
    s.close();
  }
  for (const wait of [0, 20, 400]) {
    const again = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
    try {
      await sleep(wait);
      t.write('f', `changed ${wait}\n`);
      assert.equal((await pageSees(again.url)).work.unstaged, 1, `changed ${wait}ms after the start`);
    } finally {
      again.close();
      t.git('checkout', '-q', '--', 'f');
    }
  }
});

test('a page coming back after its pages left sees what changed since, and what changed just before', async () => {
  const first = t.commit('one', { f: '1\n' });
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    await state(s.url);
    const page = await watching(s.url);
    await sleep(100);
    await page.leave();
    // Worked out again a moment after the page left: then a commit from a terminal, and files changing.
    await sleep(1500);
    const second = t.commit('two', { f: '2\n' });
    t.write('g', 'new\n');
    const seen = await pageSees(s.url);
    assert.equal(seen.head, second);
    assert.equal(seen.work.untracked, 1);
    assert.notEqual(seen.head, first);
  } finally {
    s.close();
  }
});

test('an operation makes the state worked out ahead out of date', async () => {
  t.commit('one', { f: '1\n' });
  t.commit('two', { f: '2\n' });
  const s = await serve(await Repo.open(t.dir), { port: 0, dist: t.tmp() });
  try {
    await sleep(400);
    const before = await state(s.url);
    const page = await watching(s.url);
    await sleep(100);
    await page.leave();
    await sleep(1500);
    const r = await fetch(new URL('/api/uncommit', s.url), { method: 'POST', headers: { 'x-legit': '1' }, body: '{}' });
    assert.equal(r.status, 200);
    const after = await state(s.url);
    assert.notEqual(after.head, before.head);
    assert.equal(after.commits.length, 1);
  } finally {
    s.close();
  }
});
