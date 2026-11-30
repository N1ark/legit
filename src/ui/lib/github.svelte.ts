// The GitHub side of the current repo: who's signed in, and the current branch's pull request.
// Views reach GitHub through `ghRequest` (server/gh/routes.ts) and refresh with `gh.refresh()`.

import { toast } from 'purr';
import { app, request } from './app.svelte.ts';
import type { GithubStatus, PullRequest } from '../../shared/github.ts';
import type { PrOverview } from '../../shared/gh-prview.ts';
import type { PrDiffShow } from '../../shared/gh-prdiff.ts';

/**
 * GitHub reads sent at once; the others wait their turn. The page gets six connections to the
 * server, one of them the event stream: slow GitHub calls holding all the others made local ones
 * (the branch list) wait for GitHub.
 */
const MAX_READS = 3;
/**
 * Reads for nothing shown yet (emoji names, for the few messages with a `:shortcode:`): they go after the
 * others waiting, and never take the last turn, so what's on screen (the commit list's checks and
 * references, a diff's threads…) doesn't wait behind them for GitHub.
 */
const AROUND = new Set(['emojis']);
let reading = 0;
let readingAround = 0;
const waiting: { go: () => void; around: boolean }[] = [];

/** Start the next read waiting that may go now, if any; true if one did. */
function nextRead(): boolean {
  if (reading >= MAX_READS) return false;
  const i = waiting.findIndex((w) => !w.around);
  const at = i >= 0 ? i : readingAround < MAX_READS - 1 ? waiting.findIndex((w) => w.around) : -1;
  if (at < 0) return false;
  const [w] = waiting.splice(at, 1);
  reading++;
  if (w.around) readingAround++;
  w.go();
  return true;
}

async function readSlot<T>(name: string, read: () => Promise<T>): Promise<T> {
  const around = AROUND.has(name);
  await new Promise<void>((go) => {
    waiting.push({ go, around });
    while (nextRead());
  });
  try {
    return await read();
  } finally {
    reading--;
    if (around) readingAround--;
    while (nextRead());
  }
}

/** GET `/api/gh/<name>?query`, or POST `body` to it. */
export function ghRequest<T>(name: string, query?: Record<string, string | number | boolean | null | undefined>, body?: unknown): Promise<T> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== null && v !== undefined) q.set(k, String(v));
  const qs = q.size ? `?${q}` : '';
  if (body !== undefined) return request<T>(`/api/gh/${name}${qs}`, body);
  return readSlot(name, () => request<T>(`/api/gh/${name}${qs}`));
}

const reloads = new Map<string, () => void>();

/**
 * Ask for `name` again when the server says GitHub's answer changed: for reads it answers with what it
 * last had (the pull requests, the notifications), asking GitHub again behind them.
 */
export function onGhChange(name: string, reload: () => void) {
  reloads.set(name, reload);
}

/** The server's `github` event: GitHub's answer to `name` is no longer what the page was given. */
export function ghChanged(name: string) {
  reloads.get(name)?.();
}

/** POST `body` to `/api/gh/<name>`. */
export const ghPost = <T,>(name: string, body: unknown = {}) => ghRequest<T>(name, undefined, body);

/**
 * GitHub's answer is what's already shown. Background reloads (each refresh, every focus) mostly bring the same
 * data again: keeping what's shown then, rather than a new copy, spares everything derived from it a recompute and a redraw.
 */
export const sameData = (a: unknown, b: unknown) => a === b || (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b));

const PREFETCHED = 10_000;
const prviews = new Map<number, { at: number; value: Promise<PrOverview> }>();
/** An open overview is reloaded about this often anyway, so one this old shows at once when opened again. */
const KEPT = 60_000;
const kept = new Map<number, { at: number; pr: PrOverview }>();

/** Start loading pull request `number`'s overview, about to be opened (its card is shown). */
export function prefetchPrview(number: number) {
  const hit = prviews.get(number);
  if (hit && Date.now() - hit.at < PREFETCHED) return;
  const value = ghRequest<PrOverview>('prview', { number });
  value.then(keepPrview, () => {});
  // One never opened (its card was only shown) would otherwise stay for good, a whole overview each.
  for (const [n, p] of prviews) if (Date.now() - p.at >= PREFETCHED) prviews.delete(n);
  prviews.set(number, { at: Date.now(), value });
}

/** Pull request `number`'s overview: the one prefetched in the last few seconds (taken once), else asked for. */
export function loadPrview(number: number): Promise<PrOverview> {
  const hit = prviews.get(number);
  prviews.delete(number);
  return hit && Date.now() - hit.at < PREFETCHED ? hit.value : ghRequest<PrOverview>('prview', { number });
}

/** An overview as GitHub just gave it, to show at once next time; the last few are kept. */
export function keepPrview(pr: PrOverview) {
  kept.delete(pr.number);
  kept.set(pr.number, { at: Date.now(), pr });
  if (kept.size > 8) kept.delete(kept.keys().next().value!);
}

/** Pull request `number`'s overview loaded in the last minute, and when; null when there's none. */
export function keptPrview(number: number): { at: number; pr: PrOverview } | null {
  const k = kept.get(number);
  return k && Date.now() - k.at < KEPT ? k : null;
}

/** What the main area shows instead of a commit, when not null: a pull request's overview, or one of its diffs (lib/gh-prdiff.svelte.ts). */
export type GhView = { kind: 'pr'; number: number } | { kind: 'prdiff'; number: number; pr: PullRequest; show: PrDiffShow };

/** How often a refresh that found the same pull request still has the views reload theirs. */
const TICK_EVERY = 30_000;
/** How often the poll refreshes while the window is in the background: focusing it refreshes anyway. */
const UNFOCUSED_EVERY = 5 * 60_000;

/** What `follow()` follows: the branch, its tip and what was fetched of it. */
const followKey = () => `${app.repo?.branch}\0${app.repo?.head}\0${app.repo?.push?.tip}`;

class Github {
  /** Replaced, never changed in place. */
  status = $state.raw<GithubStatus | null>(null);
  /** The current branch's pull request (null: none, or not on GitHub); undefined until looked up. Replaced, never changed in place. */
  pr = $state.raw<PullRequest | null | undefined>(undefined);
  /** Bumped by `refresh()`, for views that keep their own GitHub data to reload it. */
  tick = $state(0);
  /** The branch `pr` is for: until it's the current one, `pr` is the previous branch's. */
  branch = $state<string | null>(null);

  /** On GitHub and signed in. */
  ready = $derived(!!this.status?.repo && !!this.status.login);

  private lastAt = 0;
  private tickAt = 0;
  private statusAt = 0;
  private statusLoad: Promise<{ status: GithubStatus; n: number; branch: string | null }> | null = null;
  private statusN = 0;
  private gen = 0;
  private refreshing = $state(false);
  private followed = $state<string | null>(null);
  /** Each branch's pull request as last looked up. */
  private seen = new Map<string, PullRequest | null>();

  /**
   * Look again: who's signed in (once it's known, else every so often, or now with `retry`), and
   * the current branch's pull request. A failure keeps what's shown, and the next refresh (focus,
   * the poll, any change to the repo) tries again.
   */
  async refresh(opts: { fresh?: boolean; retry?: boolean } = {}) {
    const gen = ++this.gen;
    this.refreshing = true;
    // Something changed on GitHub from here: an overview kept from before may not show it.
    if (opts.fresh) kept.clear();
    const branch = app.repo?.branch ?? null;
    // Back on a branch: its pull request as last seen, until GitHub's answer replaces it.
    if (branch !== this.branch) this.pr = branch ? (this.seen.get(branch) ?? undefined) : undefined;
    this.branch = branch;
    this.lastAt = Date.now();
    const ask = (b: string) => ghRequest<PullRequest | null>('pr', { branch: b, fresh: opts.fresh ? 1 : null });
    try {
      // Not signed in may only mean GitHub was out of reach when this window loaded (just woken up,
      // say): ask again, or the pull request would stay gone until a reload.
      const asking = !!this.statusLoad || !this.status || !!opts.retry || (!this.ready && Date.now() - this.statusAt > 15_000);
      const status = asking ? this.loadStatus(opts.retry, branch) : null;
      // Asked alongside the status rather than after it (dropped if that says signed out). When the
      // server has it at hand the status brings it, and both show at once, so the views that follow
      // them ask about the pull request's head once.
      const early = branch && (status ? !!app.repo?.github : this.ready) ? ask(branch) : null;
      early?.catch(() => {});
      let pr: PullRequest | null | undefined;
      if (status) {
        const s = await status;
        if (s.n === this.statusN && !sameData(s.status, this.status)) this.status = s.status;
        if (s.branch === branch && !opts.fresh && !s.status.prStale) pr = s.status.pr;
        // What GitHub said a while ago, when nothing's shown yet (the page just loaded): shown until it answers
        // again, and what follows it (checks, stack, threads) is asked for meanwhile, as it most likely still holds.
        if (s.branch === branch && !opts.fresh && s.status.prStale && s.status.pr !== undefined && this.pr === undefined && gen === this.gen && this.ready) {
          this.pr = s.status.pr;
          this.refreshing = false;
        }
      }
      if (!this.ready || !branch) {
        if (gen === this.gen) this.pr = null;
        return;
      }
      if (pr === undefined) pr = await (early ?? ask(branch));
      this.seen.set(branch, pr);
      if (gen === this.gen) {
        const changed = !sameData(pr, this.pr);
        // The same pull request again keeps the one shown, so what derives from it (every diff's review) stays as it is.
        if (changed) this.pr = pr;
        // Every edit here refreshes, but GitHub hasn't changed because of it: the views reload
        // their own data when the pull request did, when asked to, and otherwise at most this often.
        if (changed || opts.fresh || Date.now() - this.tickAt > TICK_EVERY) {
          this.tickAt = Date.now();
          this.tick++;
        }
      }
    } catch (e) {
      if (gen === this.gen && opts.fresh) toast.error(e);
    } finally {
      if (gen === this.gen) this.refreshing = false;
    }
  }

  /** The pull request is being looked up again, or about to be (the repo moved since): what it says may change. */
  get pending() {
    return this.refreshing || this.followed !== followKey();
  }

  /** Ask who's signed in; refreshes meanwhile wait for the same answer, and only the last one asked is kept. */
  private loadStatus(retry: boolean | undefined, branch: string | null): Promise<{ status: GithubStatus; n: number; branch: string | null }> {
    if (this.statusLoad && !retry) return this.statusLoad;
    this.statusAt = Date.now();
    const n = ++this.statusN;
    const load = ghRequest<GithubStatus>('status', { retry: retry ? 1 : null, branch })
      .then((status) => ({ status, n, branch }))
      .finally(() => {
        if (this.statusLoad === load) this.statusLoad = null;
      });
    this.statusLoad = load;
    return load;
  }

  /** After the repo's state reloads: refresh if the branch, its tip or what was fetched of it moved. */
  follow() {
    const key = followKey();
    if (key === this.followed) return;
    this.followed = key;
    this.refresh();
  }

  /** Refresh unless that happened in the last `ms` (or, while the window isn't focused, the last few minutes). */
  refreshIfOlder(ms: number) {
    if (!document.hasFocus()) ms = Math.max(ms, UNFOCUSED_EVERY);
    if (Date.now() - this.lastAt > ms || (app.repo?.branch ?? null) !== this.branch) this.refresh();
  }

  /** What the main area shows instead of a commit, if anything. */
  get view() {
    return app.ghView;
  }

  showPr(number: number) {
    app.stash = null;
    app.ghView = { kind: 'pr', number };
  }

  /** The overview of the current branch's pull request, or back to the commits if it's already shown. */
  togglePr() {
    const pr = this.pr;
    if (!pr) return toast(this.ready ? `${app.repo?.branch ?? 'HEAD'} has no pull request.` : (this.status?.error ?? 'This repository is not on GitHub.'));
    if (this.view?.kind === 'pr' && this.view.number === pr.number) this.close();
    else this.showPr(pr.number);
  }

  close() {
    app.ghView = null;
  }
}

export const gh = new Github();
