// Where the time went, for Settings ▸ Logs, when legit was slow: only what was slow is noted, so a
// slowdown that can't be made to happen again still leaves a trace of its cause.
//
// - A request that took long, with what in it took the time: git processes by subcommand (the
//   slowest one in full), waiting for a turn to run one (see `MAX_RUNNING`), GitHub's API, and the
//   server being stalled meanwhile. Time spent waiting on the network (fetches, pushes, GitHub)
//   doesn't make a request slow on its own, unless there's a lot of it.
// - A request still running long after it started (hung, or nearly).
// - A git process outside any request (the watcher's, a background job's) that took long.
// - The server not getting to run its JavaScript for a while: busy with its own work (and garbage
//   collection), or not run at all although it wanted to (the Mac asleep, App Nap, the CPU taken),
//   which is only noted when a request was waiting on it.
//
// Each response also says how long the server took over it (a `server-timing` header), so the page
// can tell its own wait for an answer apart from the server's (ui/lib/logs.ts).

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import { log } from './log.ts';

/** A request is slow past this much of its own (not the network's) time... */
const SLOW_REQUEST = 1_000;
/** ...or this much in all. */
const SLOW_NETWORK = 10_000;
/** A request still running this long is noted while it runs. */
const STUCK = 30_000;
/** A git process outside any request taking this long is noted. */
const SLOW_GIT = 2_000;
/** How often the event loop is checked, and how late a check is a stall. */
const TICK = 100;
const STALL = 250;
/** A stall going on longer than this is noted before it ends. */
const LONG_EPISODE = 30_000;

/** Git subcommands that wait on the network (or another machine). */
const NETWORK = new Set(['fetch', 'push', 'pull', 'ls-remote', 'clone', 'submodule']);

interface Part {
  count: number;
  ms: number;
  max: number;
  /** What the longest one was, in full. */
  slowest: string;
  network: boolean;
}

export interface Timing {
  what: string;
  start: number;
  parts: Map<string, Part>;
  /** Time git processes spent waiting for a turn, summed. */
  queued: number;
  /** Time the event loop was stalled while this ran. */
  stalled: number;
  stuck: boolean;
}

const store = new AsyncLocalStorage<Timing>();
const active = new Set<Timing>();

const s = (ms: number) => (ms >= 10_000 ? `${Math.round(ms / 1000)}s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
const mb = (bytes: number) => `${Math.round(bytes / 1048576)} MB`;
const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

/** Run `fn` as `what` (`GET /api/diff/…`), noting it if it turns out slow. */
export function profiled<T>(what: string, fn: (t: Timing) => Promise<T>): Promise<T> {
  const t: Timing = { what: clip(what, 200), start: performance.now(), parts: new Map(), queued: 0, stalled: 0, stuck: false };
  active.add(t);
  return store.run(t, () => fn(t)).finally(() => {
    active.delete(t);
    const ms = performance.now() - t.start;
    if (ms >= SLOW_NETWORK || ms - Math.min(ms, networkMs(t)) >= SLOW_REQUEST) log(`slow: ${t.what} took ${s(ms)}${breakdown(t)}`);
  });
}

/** `server-timing` for a response: how long the server has spent on it so far, and on what. */
export function serverTiming(t: Timing): string {
  const parts = [`total;dur=${(performance.now() - t.start).toFixed(1)}`];
  const git = [...t.parts].filter(([k]) => k.startsWith('git ')).reduce((n, [, p]) => n + p.ms, 0);
  if (git) parts.push(`git;dur=${git.toFixed(1)}`);
  if (t.queued) parts.push(`queue;dur=${t.queued.toFixed(1)}`);
  if (t.stalled) parts.push(`stall;dur=${t.stalled.toFixed(1)}`);
  return parts.join(', ');
}

/** The request running now, if any. */
export const current = () => store.getStore();

function networkMs(t: Timing) {
  let ms = 0;
  for (const p of t.parts.values()) if (p.network) ms += p.ms;
  return ms;
}

/** ` — git 12× (diff-tree 10× 1.8s, …), waited 0.9s for a turn, …`, the costliest first. */
function breakdown(t: Timing): string {
  const parts = [...t.parts].sort((a, b) => b[1].ms - a[1].ms);
  const out: string[] = [];
  const shown = parts.slice(0, 5).map(([k, p]) => {
    const each = p.count > 1 ? `${p.count}× ${s(p.ms)}, longest ${s(p.max)}` : s(p.ms);
    return `${k} ${each}`;
  });
  if (parts.length > 5) shown.push(`${parts.length - 5} more`);
  if (shown.length) out.push(shown.join('; '));
  else out.push('no git or GitHub');
  if (t.queued >= 50) out.push(`waited ${s(t.queued)} in all for a turn to run git`);
  if (t.stalled) out.push(`the server was stalled ${s(t.stalled)} meanwhile`);
  const slowest = parts.find(([, p]) => p.slowest && p.max >= 200)?.[1];
  if (slowest) out.push(`longest: ${slowest.slowest} (${s(slowest.max)})`);
  return ` — ${out.join('; ')}`;
}

function add(t: Timing, key: string, ms: number, detail: string, network: boolean) {
  let p = t.parts.get(key);
  if (!p) t.parts.set(key, (p = { count: 0, ms: 0, max: 0, slowest: '', network }));
  p.count++;
  p.ms += ms;
  if (ms > p.max) {
    p.max = ms;
    p.slowest = detail;
  }
}

/** The subcommand in git's arguments (past `-c name=value`, `-C dir` and other options). */
export function subcommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' || args[i] === '-C') i++;
    else if (!args[i].startsWith('-')) return args[i];
  }
  return '?';
}

/** `git diff-tree -r -z a1b2c3d4… 5 more`: enough to tell which one it was. */
const describeGit = (args: string[]) => {
  const shown = args.slice(0, 8).map((a) => clip(a, 50));
  return clip(`git ${shown.join(' ')}${args.length > 8 ? ` …${args.length - 8} more` : ''}`, 240);
};

/** A git process ran: `queued` ms waiting for a turn, then `ran` ms. */
export function noteGit(args: string[], queued: number, ran: number) {
  const sub = subcommand(args);
  const t = store.getStore();
  if (t) {
    add(t, `git ${sub}`, ran, describeGit(args), NETWORK.has(sub));
    t.queued += queued;
  } else if (ran >= SLOW_GIT && !NETWORK.has(sub)) {
    log(`slow: ${describeGit(args)} took ${s(ran)}${queued >= 50 ? `, after waiting ${s(queued)} for a turn` : ''}`);
  }
}

/** Something else the current request waited on: a read from `cat-file --batch`, a GitHub call. */
export function notePart(key: string, ms: number, detail = '', network = false) {
  const t = store.getStore();
  if (t) add(t, key, ms, detail, network);
}

// ---- the event loop ----

let timer: NodeJS.Timeout | undefined;
let last = 0;
let lastCpu = process.cpuUsage();
let gcMs = 0;

interface Episode {
  start: number;
  /** How late the checks were, summed, and the latest. */
  late: number;
  longest: number;
  /** CPU used by the process meanwhile (all its threads), and garbage collection's pauses. */
  cpu: number;
  gcAt: number;
  /** What was being answered then. */
  during: Set<string>;
}
let episode: Episode | null = null;

/** Start checking the event loop (once; it doesn't keep the process alive). */
export function watch() {
  if (timer) return;
  last = performance.now();
  lastCpu = process.cpuUsage();
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) gcMs += e.duration;
    }).observe({ entryTypes: ['gc'] });
  } catch {
    // No GC entries here: the stall is noted without them.
  }
  timer = setInterval(tick, TICK).unref();
  // Started lowered, it stays lowered, and so does every git it starts: said once, it's the first thing to know.
  setTimeout(() => {
    lowered().then((p) => p && log(`legit's server runs at a lowered priority (${p}): on a busy Mac, it and each git it starts wait behind everything else`));
  }, 3000).unref();
}

/**
 * On macOS, the server's own priority when the system lowered it ("utility", "background"), else ''. A
 * process started by one that was lowered (an app napping, a background job) is too, and so is
 * everything it starts: on a busy Mac each git then waits 0.1 to several seconds to run, instead of
 * milliseconds. Read with ps (Node can't ask): its main thread's priority, 31 when not lowered.
 */
export function lowered(): Promise<string> {
  if (process.platform !== 'darwin') return Promise.resolve('');
  return new Promise((done) =>
    execFile('/bin/ps', ['-M', '-o', 'pri=', '-p', String(process.pid)], { timeout: 5000 }, (e, out) => {
      const pri = parseInt(out?.split('\n')[1]?.trim().split(/\s+/).at(-1) ?? '', 10);
      done(e || !(pri > 0) || pri >= 31 ? '' : pri <= 4 ? 'background' : 'utility');
    }),
  );
}

function tick() {
  const now = performance.now();
  const cpu = process.cpuUsage();
  const late = now - last - TICK;
  const used = (cpu.user - lastCpu.user + cpu.system - lastCpu.system) / 1000;
  last = now;
  lastCpu = cpu;
  for (const t of active) {
    if (late >= STALL) t.stalled += late;
    if (!t.stuck && now - t.start >= STUCK) {
      t.stuck = true;
      log(`slow: ${t.what} still running after ${s(now - t.start)}${breakdown(t)}`);
    }
  }
  if (late >= STALL) {
    episode ??= { start: now - late - TICK, late: 0, longest: 0, cpu: 0, gcAt: gcMs, during: new Set() };
    episode.late += late;
    episode.longest = Math.max(episode.longest, late);
    episode.cpu += used;
    for (const t of active) episode.during.add(t.what);
    if (now - episode.start >= LONG_EPISODE) endEpisode(now);
  } else if (episode) endEpisode(now);
}

function endEpisode(now: number) {
  const e = episode!;
  episode = null;
  const gc = gcMs - e.gcAt;
  const busy = e.cpu >= e.late * 0.5;
  // Held back while nothing was asked of it (asleep, napping in the background): nobody waited.
  if (!busy && !e.during.size) return;
  const { heapUsed, rss } = process.memoryUsage();
  const why = busy
    ? `busy with its own work (${s(e.cpu)} of CPU${gc >= 50 ? `, ${s(gc)} of it collecting garbage` : ''})`
    : `not run although it was waiting to (${s(e.cpu)} of CPU: the Mac asleep, App Nap, or the CPU taken by something else)`;
  const during = [...e.during].slice(0, 4).join(', ');
  const line =
    `slow: the server stalled ${s(e.late)}${e.late > e.longest + 1 ? ` over ${s(now - e.start)} (longest ${s(e.longest)})` : ''}, ${why}` +
    `${during ? `; answering ${during}${e.during.size > 4 ? ` and ${e.during.size - 4} more` : ''}` : ''}; heap ${mb(heapUsed)}, rss ${mb(rss)}`;
  if (busy) log(line);
  // Not run although it wanted to: whether the system lowered its priority tells why.
  else lowered().then((p) => log(p ? `${line}; the server runs at a lowered priority (${p})` : line));
}
