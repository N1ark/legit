import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubRepo, pickGithubRepo } from '../src/server/github.ts';

test('github remotes in every URL form', () => {
  for (const url of [
    'https://github.com/N1ark/legit.git',
    'https://github.com/N1ark/legit',
    'https://user@github.com/N1ark/legit/',
    'git@github.com:N1ark/legit.git',
    'github.com:N1ark/legit',
    'ssh://git@github.com/N1ark/legit.git',
    'ssh://git@github.com:22/N1ark/legit',
  ]) assert.equal(githubRepo(url), 'N1ark/legit', url);
  assert.equal(githubRepo('git@github.com:a/my.repo.git'), 'a/my.repo');
  assert.equal(githubRepo('https://gitlab.com/a/b.git'), null);
  assert.equal(githubRepo('https://github.com.evil.com/a/b'), null);
  assert.equal(githubRepo('/some/local/path'), null);
});

test('the push remote wins, then origin, then any github remote', () => {
  const remotes = new Map([
    ['backup', 'git@gitlab.com:a/b.git'],
    ['fork', 'git@github.com:me/b.git'],
    ['origin', 'https://github.com/up/b.git'],
  ]);
  assert.equal(pickGithubRepo(remotes, 'fork'), 'me/b');
  assert.equal(pickGithubRepo(remotes, 'backup'), 'up/b');
  assert.equal(pickGithubRepo(remotes), 'up/b');
  remotes.delete('origin');
  assert.equal(pickGithubRepo(remotes), 'me/b');
  assert.equal(pickGithubRepo(new Map()), null);
});

test("issue links go to the repository forked from: upstream's, ahead of the push remote", async () => {
  const { issueRepo } = await import('../src/server/gh/context.ts');
  const remotes = new Map([
    ['origin', 'git@github.com:me/b.git'],
    ['upstream', 'https://github.com/up/b.git'],
  ]);
  assert.equal(await issueRepo(remotes, 'origin'), 'up/b');
  assert.equal(await issueRepo(new Map([['origin', 'git@gitlab.com:me/b.git']])), null);
});

test("avatars: known ones are answered without waiting for GitHub's lookups, which come in when asked again", async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { Git } = await import('../src/server/git.ts');
  const { avatars } = await import('../src/server/avatars.ts');
  // With NODE_USE_SYSTEM_CA, lookups first wait for the system's certificates (see tlsReady): not what's timed here.
  await (await import('../src/server/gh/client.ts')).tlsReady();
  const dir = mkdtempSync(join(tmpdir(), 'legit-avatars-'));
  let asked = 0;
  const real = globalThis.fetch;
  // A lookup that fails isn't kept, so this leaves the cache on disk as it was.
  globalThis.fetch = (async () => {
    asked++;
    await new Promise((r) => setTimeout(r, 700));
    throw new Error('offline');
  }) as typeof fetch;
  try {
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'git@github.com:o/r.git']);
    const git = await Git.open(dir);
    const slow = `slow-${Date.now()}@example.com`;
    const start = Date.now();
    assert.deepEqual(await avatars(git, ['hubot@users.noreply.github.com', slow]), { 'hubot@users.noreply.github.com': 'https://github.com/hubot.png' });
    assert.ok(Date.now() - start < 300, 'the known one is answered at once');
    // Nothing known to show: the answer waits a little for the lookup, then leaves it out.
    assert.deepEqual(await avatars(git, [slow], 100), {});
    assert.deepEqual(await avatars(git, [slow], 2000), { [slow]: null });
    assert.equal(asked, 1, 'asked about once, however often it was asked for');
  } finally {
    globalThis.fetch = real;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("avatars: emails are only looked up for a repository on github.com, not a host that just ends like it", async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { Git } = await import('../src/server/git.ts');
  const { avatars } = await import('../src/server/avatars.ts');
  // With NODE_USE_SYSTEM_CA, lookups first wait for the system's certificates (see tlsReady): not what's timed here.
  await (await import('../src/server/gh/client.ts')).tlsReady();
  const dir = mkdtempSync(join(tmpdir(), 'legit-avatars-'));
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    asked.push(String(url));
    throw new Error('offline');
  }) as typeof fetch;
  try {
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://corp-github.com/o/r.git']);
    const email = `someone-${Date.now()}@corp.example`;
    assert.deepEqual(await avatars(await Git.open(dir), [email]), { [email]: null });
    assert.deepEqual(asked, []);
    execFileSync('git', ['-C', dir, 'remote', 'set-url', 'origin', 'git@github.com:o/r.git']);
    await avatars(await Git.open(dir), [email]);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /^https:\/\/api\.github\.com\/repos\/o\/r\/commits\?/);
  } finally {
    globalThis.fetch = real;
    rmSync(dir, { recursive: true, force: true });
  }
});
