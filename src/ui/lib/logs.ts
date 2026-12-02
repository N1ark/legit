// Settings ▸ Logs: the server's log (server/log.ts), with the page's own uncaught errors woven in,
// and when it was slow: requests it waited long for (and how much of that the server took, from its
// `server-timing`; the rest is the page's wait to send it, or for it to arrive), and the times it
// froze (its own work, such as laying out a huge diff, kept it from doing anything else).

import { request } from './app.svelte.ts';

const MAX = 200;
const page: string[] = [];

/** Same stamp as the server's lines, so the two sort together. */
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 23);

function note(line: string) {
  page.push(`${stamp()} page ${line}`);
  if (page.length > MAX) page.shift();
}

function keep(what: string, e: unknown) {
  note(`${what}: ${e instanceof Error ? (e.stack ?? `${e.name}: ${e.message}`) : String(e)}`);
}

const s = (ms: number) => (ms >= 10_000 ? `${Math.round(ms / 1000)}s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

/** A request answered later than this is noted. */
const SLOW_REQUEST = 1500;
/** How often the page checks it's free to run, and how late a check is a freeze. */
const TICK = 100;
const FREEZE = 300;
/** How late a check can come, in a window without focus, because the system holds its timers back rather than because the page is busy. */
const THROTTLED = 1100;

/** The latest answers, for what a freeze right after one was most likely busy with. */
const answered: { what: string; at: number }[] = [];

const fetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  const path = url.pathname;
  if (url.origin !== location.origin || !path.startsWith('/api/') || path === '/api/events' || path === '/api/logs') return fetch(input, init);
  const what = clip(`${init?.method ?? (input instanceof Request ? input.method : 'GET')} ${path}${url.search}`, 200);
  const start = performance.now();
  const res = await fetch(input, init);
  const ms = performance.now() - start;
  const size = Number(res.headers.get('content-length'));
  answered.push({ what: `${what}${size >= 1e6 ? ` (${(size / 1e6).toFixed(1)} MB)` : ''}`, at: performance.now() });
  if (answered.length > 5) answered.shift();
  if (ms >= SLOW_REQUEST) {
    const server = Number(/(?:^|,)\s*total;dur=([\d.]+)/.exec(res.headers.get('server-timing') ?? '')?.[1]);
    const where = Number.isFinite(server) && server > 0
      ? `, ${s(server)} of it the server's${ms - server >= 500 ? `; ${s(ms - server)} waiting for it to be sent or received (the page sends a few at a time)` : ''}`
      : '';
    note(`slow: ${what} answered after ${s(ms)}${where}`);
  }
  return res;
};

// A timer that fires late means the page was busy (or hidden, when timers wait on purpose: not noted).
let last = performance.now();
let freeze: { start: number; late: number; longest: number; after: string[] } | null = null;
setInterval(() => {
  const now = performance.now();
  const late = now - last - TICK;
  last = now;
  // Hidden, or behind other windows: the system holds timers back on purpose, to about once a second
  // (macOS's App Nap, WebKit's for a window it can't see), with the page idle. A tick held back longer
  // than that, the page was busy after all.
  if (document.hidden || (late < THROTTLED && !document.hasFocus())) {
    freeze = null;
    return;
  }
  if (late >= FREEZE) {
    const start = now - late - TICK;
    freeze ??= { start, late: 0, longest: 0, after: answered.filter((a) => a.at >= start - 1000).map((a) => a.what) };
    freeze.late += late;
    freeze.longest = Math.max(freeze.longest, late);
  } else if (freeze) {
    const f = freeze;
    freeze = null;
    const after = f.after.length ? `, just after ${f.after.slice(-2).join(' and ')} came` : '';
    note(`slow: the page froze ${s(f.late)}${f.late > f.longest + 1 ? ` over ${s(now - f.start)} (longest ${s(f.longest)})` : ''}${after}`);
  }
}, TICK);
const resume = () => {
  last = performance.now();
  freeze = null;
};
document.addEventListener('visibilitychange', resume);
// Focused again: the tick held back meanwhile isn't a freeze either.
window.addEventListener('focus', resume);

window.addEventListener('error', (e) => keep('error', e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => keep('unhandled', e.reason));

/** Both logs, oldest line first (the sort is stable: lines stamped alike keep their order), and which legit wrote them (its version and commit). */
export async function loadLogs(): Promise<{ build: string; text: string }> {
  const { build, log } = await request<{ build: string; log: string }>('/api/logs');
  const lines = [...log.split('\n').filter(Boolean), ...page].sort((a, b) => a.slice(0, 23).localeCompare(b.slice(0, 23)));
  return { build, text: lines.join('\n') };
}
