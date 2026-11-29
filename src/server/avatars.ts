// Author avatars from GitHub. GitHub no-reply emails map straight to an avatar; other emails
// are looked up as commit authors in the repo's own GitHub remote (the API links a commit's
// email to its account). Emails are only ever sent to api.github.com, and only for repos
// hosted there. Results are cached on disk, so each email is looked up at most once a month.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { githubToken } from './gh/client.ts';
import type { Git } from './git.ts';
import { githubRepo as repoOf } from './github.ts';

type Entry = { url: string | null; at: number };

const CACHE_FILE =
  process.platform === 'darwin'
    ? join(homedir(), 'Library/Caches/legit/avatars.json')
    : join(homedir(), '.cache/legit/avatars.json');
const HIT_TTL = 30 * 24 * 3600 * 1000;
const MISS_TTL = 7 * 24 * 3600 * 1000;
const PARALLEL = 4;
/** How long a request waits for GitHub: what's known is answered then, and the page asks again for the rest. */
const WAIT = 100;

const NOREPLY = /^(?:(\d+)\+)?([^@]+)@users\.noreply\.github\.com$/i;

let cache: Promise<Map<string, Entry>> | null = null;
let saveTimer: NodeJS.Timeout | undefined;
/** Set when GitHub rate-limits us; lookups pause until then. */
let limitedUntil = 0;

function loadCache() {
  cache ??= readFile(CACHE_FILE, 'utf8')
    .then((s) => new Map<string, Entry>(Object.entries(JSON.parse(s))))
    .catch(() => new Map<string, Entry>());
  return cache;
}

function saveCache(map: Map<string, Entry>) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    await mkdir(dirname(CACHE_FILE), { recursive: true });
    await writeFile(CACHE_FILE, JSON.stringify(Object.fromEntries(map)));
  }, 500);
}

/** owner/repo of the first github.com remote (origin preferred). */
async function githubRepo(git: Git): Promise<string | null> {
  // Every remote's URL as `remote get-url` gives it (url.<base>.insteadOf applied), from one git: `<name>\t<url> (fetch)`.
  const urls = new Map<string, string>();
  for (const line of (await git.text(['remote', '-v'], { allowFail: true })).split('\n')) {
    const tab = line.indexOf('\t');
    if (tab > 0 && line.endsWith(' (fetch)') && !urls.has(line.slice(0, tab))) urls.set(line.slice(0, tab), line.slice(tab + 1, -' (fetch)'.length));
  }
  const remotes = [...urls.keys()].sort((a, b) => (a === 'origin' ? -1 : b === 'origin' ? 1 : 0));
  for (const r of remotes) {
    // github.com itself, not a host whose name ends like it (a GitHub Enterprise server's).
    const repo = repoOf(urls.get(r)!);
    if (repo) return repo;
  }
  return null;
}

/** undefined: couldn't ask (rate limit, network); null: GitHub doesn't know this email. */
async function lookup(repo: string, email: string): Promise<string | null | undefined> {
  if (Date.now() < limitedUntil) return undefined;
  const t = await githubToken();
  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/commits?author=${encodeURIComponent(email)}&per_page=1`,
      {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'legit',
          ...(t ? { authorization: `Bearer ${t}` } : {}),
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (res.status === 403 || res.status === 429) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      limitedUntil = reset ? reset * 1000 : Date.now() + 10 * 60_000;
      return undefined;
    }
    if (!res.ok) return res.status === 404 || res.status === 422 ? null : undefined;
    const commits = (await res.json()) as { author?: { avatar_url?: string } | null }[];
    return commits[0]?.author?.avatar_url ?? null;
  } catch {
    return undefined;
  }
}

export async function avatars(git: Git, emails: string[]): Promise<Record<string, string | null>> {
  const map = await loadCache();
  const out: Record<string, string | null> = {};
  const todo: string[] = [];
  const now = Date.now();
  for (const raw of new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))) {
    const noreply = NOREPLY.exec(raw);
    if (noreply) {
      out[raw] = noreply[1]
        ? `https://avatars.githubusercontent.com/u/${noreply[1]}?v=4`
        : `https://github.com/${noreply[2]}.png`;
      continue;
    }
    const hit = map.get(raw);
    if (hit && now - hit.at < (hit.url ? HIT_TTL : MISS_TTL)) out[raw] = hit.url;
    else todo.push(raw);
  }
  const repo = todo.length ? await githubRepo(git) : null;
  if (!repo) {
    for (const e of todo) out[e] = map.get(e)?.url ?? null;
    return out;
  }
  const looked = Promise.all(todo.map((e) => look(repo, e, map).then((url) => void (out[e] = url))));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([looked, new Promise((r) => (timer = setTimeout(r, WAIT)))]);
  clearTimeout(timer);
  // Those still being looked up are left out (and answered when asked again); their lookups go on.
  return { ...out };
}

/** Lookups under way, or done in the last minute (so asking again finds those that couldn't be made), by email. */
const looking = new Map<string, Promise<string | null>>();
let lookups = 0;
const turns: (() => void)[] = [];

/** `email`'s avatar from GitHub (null if none, or if it couldn't be asked), PARALLEL lookups at a time across requests. */
function look(repo: string, email: string, map: Map<string, Entry>): Promise<string | null> {
  let p = looking.get(email);
  if (p) return p;
  p = new Promise<void>((go) => (lookups < PARALLEL ? (lookups++, go()) : turns.push(go)))
    .then(() => lookup(repo, email))
    .finally(() => {
      const next = turns.shift();
      if (next) next();
      else lookups--;
    })
    .then((url) => {
      if (url === undefined) return map.get(email)?.url ?? null;
      map.set(email, { url, at: Date.now() });
      saveCache(map);
      return url;
    });
  looking.set(email, p);
  p.finally(() => setTimeout(() => looking.get(email) === p && looking.delete(email), 60_000).unref());
  return p;
}
