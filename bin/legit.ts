#!/usr/bin/env node
// legit [path] [--browser] [--port N] [--no-open] [--dev]

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ServeOpts } from '../src/server/server.ts';

// Node keeps what it made of legit's files (stripped of their types, compiled) for next time, in the temp dir:
// they're loaded after this, as they're needed.
enableCompileCache();

const here = dirname(fileURLToPath(import.meta.url));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string', short: 'p', default: '0' },
    'no-open': { type: 'boolean', default: false },
    dev: { type: 'boolean', default: false },
    browser: { type: 'boolean', short: 'b', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help) {
  console.log(`usage: legit [path] [--browser] [--port N] [--no-open]

Opens a UI to edit, split, squash and reorder the commits of the repository at
[path] (default: current directory): in Legit.app when it's installed, otherwise
(or with --browser) in the browser.`);
  process.exit(0);
}

const fail = (e: unknown): never => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
};

// 0 lets the system pick a free one.
const port = /^\d+$/.test(values.port.trim()) ? Number(values.port) : NaN;
if (!(port >= 0 && port <= 65535)) fail(`--port takes a port number from 0 to 65535, not "${values.port}".`);

const path = resolve(positionals[0] ?? '.');
const app = ['/Applications', join(homedir(), 'Applications')].map((d) => join(d, 'Legit.app')).find(existsSync);
if (app && !values.browser && !values.dev) {
  const { Git } = await import('../src/server/git.ts');
  const git = await Git.open(path).catch(fail);
  // -n starts a fresh process; the running app (if any) takes over its argument and it exits.
  spawn('open', ['-n', '-a', app, '--args', git.root], { stdio: 'ignore' }).on('exit', (code) => process.exit(code ?? 0));
  await new Promise(() => {});
}

// Only for serving here: handing the repo to the app (above) needs none of the engine, so it doesn't wait for it.
const [{ Repo }, { serve }, { survive }] = await Promise.all([
  import('../src/server/repo.ts'),
  import('../src/server/server.ts'),
  import('../src/server/log.ts'),
]);
survive();
const repo = await Repo.open(path).catch(fail);

const root = join(here, '..');
if (!values.dev && !existsSync(join(root, 'dist', 'index.html'))) {
  console.error(`The UI isn't built yet: run \`npm run build\` in ${root}`);
  process.exit(1);
}
let dev: ServeOpts['dev'];
if (values.dev) {
  const { createServer } = await import('vite');
  const vite = await createServer({ root, server: { middlewareMode: true } });
  dev = vite.middlewares;
}

// Another worktree gets its own server, on another port, started once; and stopped once it's gone and its pages left.
const servers = new Map<string, Promise<string>>();
const start = async (r: InstanceType<typeof Repo>, port: number) => {
  const s = await serve(r, { port, dist: join(root, 'dist'), dev, open, onGone: () => {
    for (const [k, p] of servers) void p.then((u) => u === s.url && servers.delete(k), () => {});
    s.close();
  } });
  return s.url;
};
const open = (path: string): Promise<string> => {
  if (!servers.has(path)) {
    const started = Repo.open(path).then((r) => start(r, 0));
    servers.set(path, started.catch((e) => (servers.delete(path), Promise.reject(e))));
  }
  return servers.get(path)!;
};
const url = await start(repo, port).catch((e: NodeJS.ErrnoException) =>
  fail(e.code === 'EADDRINUSE' ? `Port ${port} is in use; pick another with --port, or 0 for any free one.` : e),
);
servers.set(repo.git.root, Promise.resolve(url));
console.log(`legit · ${repo.git.root}\n${url}`);

if (!values['no-open']) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}
