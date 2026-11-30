import { IS_TAURI, copyText, persisted, toast } from 'purr';
import { expandable } from '../../shared/context.ts';
import { renderKind } from '../../shared/files.ts';
import { highlight, prepare } from './highlighter.ts';
import { type Expansion, type RowPlace, buildRows, noExpansion, rowHunks } from './rows.ts';
import { switchRefusal } from './busy.ts';
import { Lru } from './cache.ts';
import { type Older, carryOlder } from './older.ts';
import type { CsvIndex } from './csv.ts';
import { DocDiff } from './md-diff.ts';
import { renderSide, renderedDiff, renderedPaths } from './rendered.ts';
import { readTable } from './tables.ts';
import { invoke, recall } from './desktop.ts';
import { type SquashFields, squashFields } from './squash.ts';
import type { GhView } from './github.svelte.ts';
import type {
  CommitInfo, DiffSummary, DisplaySettings, LocatedCommit, EditLineRequest, EditRequest, SplitRequest, FileContents, FileLines, HunkData, MergedCommits, OlderCommits, OpResult, Person, Progress, RemoveChangesRequest, RepoState,
  RepoGone, Stashes, SyncResult,
} from '../../shared/types.ts';

/** GETs index.html sent before the bundle loaded, by path. */
const early: Record<string, Promise<Response> | undefined> = (window as any).__legitEarly ?? {};

export async function request<T>(path: string, body?: unknown): Promise<T> {
  const sent = body === undefined ? early[path] : undefined;
  if (sent) delete early[path];
  const res = await (sent ??
    fetch(
      path,
      body === undefined
        ? {}
        : { method: 'POST', headers: { 'content-type': 'application/json', 'x-legit': '1' }, body: JSON.stringify(body) },
    ));
  const data = await res.json();
  if (!res.ok) return refuse(data, res.statusText);
  return data;
}

/**
 * A failed response's error. When it's that the worktree is gone (`RepoGone`), the page goes elsewhere
 * (see `App.lost`) and the caller never hears back: nothing it would do or say then matters.
 */
export function refuse(data: { error?: string; code?: string }, status: string): Promise<never> {
  if (data.code !== 'repo-gone') return Promise.reject(Object.assign(new Error(data.error ?? status), { code: data.code }));
  app.lost(data as RepoGone);
  return new Promise(() => {});
}

class App {
  /** Replaced, never changed in place: a refresh brings a whole new one. */
  repo = $state.raw<RepoState | null>(null);
  /** Selected commit SHAs, in click order. Replaced, never changed in place. */
  selected = $state.raw<string[]>([]);
  anchor: string | null = null;
  busy = $state(false);
  /** The operation running while `busy` (its API name). */
  running: string | null = null;

  // Bounded by what they hold too (files, rows, lines), so a few huge diffs can't take all the memory.
  private diffs = new Lru<string, Promise<DiffSummary>>(200, 20_000);
  private contents = new Lru<string, Promise<HunkData[]>>(4000, 200_000);
  private contentsResolved = new WeakMap<Promise<HunkData[]>, HunkData[]>();
  private olds = new Lru<string, Promise<FileLines>>(50, 200_000);
  /** Whole files shown rendered, weighed by characters, with a table's rows read once; and those in, to show at once. */
  private texts = new Lru<string, Promise<RenderedText>>(20, 20_000_000);
  private textsIn = new WeakMap<Promise<RenderedText>, RenderedText>();
  private gen = 0;

  /** History loaded by scrolling past the state's commits; it continues from `from`, the oldest of those. */
  private older = $state.raw<Older | null>(null);
  loadingOlder = $state(false);
  /** Merges whose commits are listed under them, by SHA (null while loading). */
  expanded = $state.raw<Record<string, MergedCommits | null>>({});
  /** HEAD and its commits, listed until the first state is in (see `showList`). */
  private preview = $state.raw<Pick<RepoState, 'head' | 'commits'> | null>(null);
  /** HEAD's SHA, known with the commits listed before the state is in. */
  head = $derived(this.repo ? this.repo.head : (this.preview?.head ?? null));

  /** Everything the list shows, newest first: the state's commits, older ones, and expanded merges' commits. */
  commits = $derived.by(() => {
    const base = this.repo?.commits ?? this.preview?.commits ?? NONE;
    const older = this.older && this.older.from === base.at(-1)?.sha ? this.older.commits : NONE;
    // The same list when a refresh changed nothing in it, so what derives from it stays as it is.
    const last = this.listed;
    if (last && last.base === base && last.older === older && last.expanded === this.expanded) return last.out;
    const out: CommitInfo[] = [];
    for (const c of [...base, ...older]) {
      out.push(c);
      if (c.merge) out.push(...(this.expanded[c.sha]?.commits ?? []));
    }
    this.listed = { base, older, expanded: this.expanded, out };
    return out;
  });
  private listed: { base: CommitInfo[]; older: CommitInfo[]; expanded: unknown; out: CommitInfo[] } | null = null;
  /** No older history left to load. */
  atEnd = $derived(!!this.older && this.older.from === this.repo?.commits.at(-1)?.sha && !this.older.more);
  editable = $derived(this.commits.filter((c) => c.editable));
  bySha = $derived(new Map(this.commits.map((c) => [c.sha, c])));
  /** Selected commits, newest first. */
  selection = $derived.by(() => {
    if (this.selected.length === 1) {
      const c = this.bySha.get(this.selected[0]);
      return c ? [c] : NONE;
    }
    const picked = new Set(this.selected);
    return this.commits.filter((c) => picked.has(c.sha));
  });
  people = $derived.by(() => {
    const seen = new Map<string, { name: string; email: string }>();
    for (const c of this.commits) {
      for (const p of [c.author, ...c.coauthors]) {
        const key = p.email.toLowerCase();
        if (!seen.has(key)) seen.set(key, { name: p.name, email: p.email });
      }
    }
    return [...seen.values()];
  });

  /** First load: the state, and the view this window left the repo in, if it's been here before. */
  async start() {
    this.loadDisplay();
    // Capturing, so it runs before the views' own scroll handlers have changed anything to lay out.
    const onScroll = (e: Event) => {
      if (e.target instanceof HTMLElement && e.target.hasAttribute('data-scroller')) this.scrolledDown = e.target.scrollTop > 0;
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    try {
      await this.load();
    } finally {
      this.started = true;
    }
  }

  /** Set once `start` is done. */
  started = $state(false);

  /** The views' scroller is scrolled down, as its last scroll event left it (known without laying the page out). */
  private scrolledDown = false;

  /** Start a new view at the top. Setting scrollTop lays out the page there and then, so only when it's needed. */
  scrollToTop() {
    const s = this.scrolledDown && document.querySelector('[data-scroller]');
    if (s) s.scrollTop = 0;
    this.scrolledDown = false;
  }

  private async load() {
    const kept = await recall<View>();
    if (kept) {
      this.kept = kept.views;
      this.selected = kept.selected;
      this.anchor = kept.anchor;
      this.keptFor = kept.root ?? null;
    }
    this.showList();
    await this.refresh();
    if (!kept || !this.repo || this.keptFor === undefined) return;
    // Commits listed under a merge only exist once it's expanded again.
    const merges = kept.expanded.filter((s) => this.bySha.get(s)?.merge);
    await Promise.all(merges.map((s) => this.toggleMerge(s, true)));
    const sel = kept.selected.filter((s) => this.bySha.has(s));
    if (merges.length && sel.length) [this.selected, this.anchor] = [sel, kept.anchor];
    if (kept.stash) {
      const s = await request<Stashes>('/api/stashes').catch(() => null);
      if (s && [...s.entries, ...s.dropped].some((x) => x.sha === kept.stash?.sha)) this.stash = kept.stash;
    }
  }

  /**
   * List HEAD's commits, and show the one selected, before the state is in: it waits for git status,
   * which takes seconds in a big tree, while the commits take a few milliseconds.
   */
  private async showList() {
    const r = await request<Pick<RepoState, 'head' | 'commits' | 'blocked'>>('/api/commits').catch(() => null);
    // Mid-rebase (say), the state may well show the conflict rather than a commit: it's waited for.
    if (this.repo || !r?.commits.length || r.blocked) return;
    this.preview = r;
    if (!this.selected.length) [this.selected, this.anchor] = [[r.commits[0].sha], r.commits[0].sha];
    if (this.selected.length === 1 && this.bySha.has(this.selected[0])) this.prefetch(this.selected[0]);
    this.loadAvatars(this.people.map((p) => p.email));
  }

  /** What views asked to keep (see `keep`) and what they left (see `restore`). */
  private keepers = new Map<string, () => unknown>();
  private kept: Record<string, unknown> = {};
  /** The repository what was kept is of; undefined once it turned out to be another's. */
  private keptFor: string | null | undefined = null;

  /** Have `get()` kept under `key` when the window switches repo. Returns the cleanup, for an $effect. */
  keep(key: string, get: () => unknown) {
    this.keepers.set(key, get);
    return () => {
      if (this.keepers.get(key) === get) this.keepers.delete(key);
    };
  }

  /**
   * A view going away (another commit selected, say) leaves `value` under `key`, for `restore` to find when
   * it's shown again in this window, or after a switch to another repo and back (an unsaved message).
   */
  park(key: string, value: unknown) {
    this.kept[key] = value;
  }

  /** What was kept under `key`, once (only if `fits` it). */
  restore<T>(key: string, fits: (v: T) => boolean = () => true): T | undefined {
    const v = this.kept[key] as T | undefined;
    if (v === undefined || v === null || !fits(v)) return undefined;
    delete this.kept[key];
    return v;
  }

  /** The view to come back to (see lib/desktop.ts). */
  snapshot(): View {
    return {
      root: this.repo?.root,
      selected: this.selected,
      anchor: this.anchor,
      stash: this.stash,
      expanded: Object.keys(this.expanded),
      // What views left as they went (see `park`), and what those shown would keep.
      views: { ...this.kept, ...Object.fromEntries([...this.keepers].map(([k, get]) => [k, get()])) },
    };
  }

  /**
   * Load the state again. Asked while a load is on its way, one more follows it, however often it's
   * asked meanwhile; asked during an operation, it waits for it to end (it may still be changing things).
   */
  refresh(): Promise<void> {
    if (this.gone) return Promise.resolve();
    if (this.busy) {
      this.stale = true;
      return Promise.resolve();
    }
    this.stale = false;
    if (!this.refreshing) return (this.refreshing = this.refreshNow().finally(() => (this.refreshing = null)));
    return (this.refreshAgain ??= this.refreshing.then(() => {
      this.refreshAgain = null;
      return this.refresh();
    }));
  }

  private refreshing: Promise<void> | null = null;
  private refreshAgain: Promise<void> | null = null;
  /** A refresh was asked for during an operation: it runs when the operation ends. */
  private stale = false;

  private async refreshNow() {
    const gen = ++this.gen;
    const sent = early['/api/state'];
    delete early['/api/state'];
    try {
      const res = await (sent ?? fetch('/api/state'));
      const text = await res.text();
      if (!res.ok) return void (await refuse(JSON.parse(text), res.statusText));
      // Window focus and file events refresh far more often than anything changes.
      if (gen !== this.gen || (text === this.fetched?.text && this.repo === this.fetched.repo)) return;
      this.setRepo(JSON.parse(text));
      this.fetched = { text, repo: this.repo! };
    } catch (e) {
      toast.error(e);
    }
  }

  /** The state last applied (by `refresh`, or from an operation's result), as the server sent it. */
  private fetched: { text: string; repo: RepoState } | null = null;

  /** Show the state an operation brought back; the refresh its changes set off then has nothing to redo if it finds the same. */
  private applyResult(r: OpResult) {
    const text = JSON.stringify(r.state);
    this.setRepo(r.state, r.focus.length ? r.focus : this.selected.map((s) => r.renamed[s] ?? s));
    this.fetched = { text, repo: this.repo! };
  }

  /**
   * Show the state an operation run outside `op` brought back (staging, as picks are made) instead of
   * asking for it again; with a refresh on its way (which may have started before it), that refresh is waited for as before.
   */
  took(r: OpResult) {
    if (this.gone || this.busy || this.refreshing) return void this.refresh();
    this.applyResult(r);
  }

  private setRepo(repo: RepoState, focus?: string[]) {
    const first = !this.repo;
    // Kept by another repository's page on this origin (its port used again): none of it applies here.
    if (first && this.keptFor && this.keptFor !== repo.root) {
      [this.kept, this.selected, this.anchor, this.keptFor] = [{}, [], null, undefined];
    }
    // A merge (or rebase...) that just stopped: show its conflicts.
    const conflictStarted = !!repo.conflict && !this.repo?.conflict;
    repo.commits = keepCommits(this.repo?.commits ?? this.preview?.commits, repo.commits);
    const older = carryOlder(this.repo?.commits ?? NONE, this.older, repo.commits);
    if (older) this.older = older;
    this.repo = repo;
    this.preview = null;
    this.loadAvatars(this.people.map((p) => p.email));
    const shas = new Set(this.commits.map((c) => c.sha));
    if (this.hasWork) shas.add(WORK);
    let sel = (conflictStarted ? [WORK] : (focus ?? this.selected)).filter((s) => shas.has(s));
    if (!sel.length && repo.commits.length) sel = [repo.commits[0].sha];
    // The same selection stays the same array, so what shows it doesn't redraw.
    if (sel.length !== this.selected.length || sel.some((s, i) => s !== this.selected[i])) this.selected = sel;
    if (this.anchor && !shas.has(this.anchor)) this.anchor = sel[0] ?? null;
    // The first commit shown: its diff is asked for now, not once the list and the view have rendered.
    if (first && sel.length === 1 && sel[0] !== WORK) this.prefetch(sel[0]);
  }

  /** Load the next page of older history (the list calls this when scrolled near its end), or the next `n` commits. */
  async loadOlder(retry = false, n = OLDER_PAGE) {
    const from = this.repo?.commits.at(-1)?.sha;
    if (!from || this.atEnd) return;
    const cur = this.older?.from === from ? this.older : null;
    const last = cur?.commits.at(-1) ?? this.repo!.commits.at(-1)!;
    // One page at a time per history; one still on its way for another history doesn't hold this one up.
    if (this.olderFor === last.sha) return this.olderPage ?? undefined;
    // A page that failed is asked for again on scroll, at most every few seconds.
    if (this.olderFailed?.sha === last.sha && (!retry || Date.now() - this.olderFailed.at < 3000)) return;
    this.olderFor = last.sha;
    this.loadingOlder = true;
    const page = this.fetchOlder(from, cur, last, n);
    this.olderPage = page;
    return page;
  }

  private async fetchOlder(from: string, cur: typeof this.older, last: CommitInfo, n: number) {
    try {
      const r = await request<OlderCommits>(`/api/older/${last.sha}?n=${n}${last.pushed ? '&pushed=1' : ''}`);
      // History changed meanwhile: the next call starts over from the new oldest commit.
      if (this.repo?.commits.at(-1)?.sha !== from || (this.older?.from === from ? this.older : null) !== cur) return;
      this.older = { from, commits: [...(cur?.commits ?? []), ...r.commits], more: r.more };
      this.olderFailed = null;
      this.loadAvatars(r.commits.map((c) => c.author.email));
    } catch (e) {
      if (this.olderFor !== last.sha) return;
      this.olderFailed = { sha: last.sha, at: Date.now() };
      toast.error(e);
    } finally {
      if (this.olderFor === last.sha) this.olderFor = null;
      this.loadingOlder = this.olderFor !== null;
    }
  }

  /** The oldest commit whose page of older history is on its way (`olderPage`), and the last one that couldn't be loaded (retried on scroll). */
  private olderFor: string | null = null;
  private olderPage: Promise<void> | null = null;
  private olderFailed: { sha: string; at: number } | null = null;

  /** Select commit `rev` (a SHA, a tag, `HEAD~3`…), loading older history until the list has it. */
  async goTo(rev: string): Promise<boolean> {
    let at: LocatedCommit;
    try {
      at = await request<LocatedCommit>(`/api/locate?rev=${encodeURIComponent(rev)}`);
    } catch (e) {
      toast.error(e);
      return false;
    }
    const what = `${shortSha(at.sha)} isn't in ${this.repo?.branch ?? 'HEAD'}'s history`;
    const head = this.repo?.head;
    // Listed already, under an expanded merge say.
    if (this.bySha.has(at.sha)) at.index = 0;
    else if (at.index === null) {
      toast.error(at.merged ? `${what} itself: a merge brought it in.` : `${what}.`);
      return false;
    }
    // Down to it at once (and a page past it), not a page at a time: a page takes as long to ask for as thousands of commits
    // take to read. Stops at a page that fails (it said why), and once the branch moves.
    for (let tries = Math.ceil(at.index / OLDER_MAX) + 2; !this.bySha.has(at.sha) && !this.atEnd && tries > 0; tries--) {
      const [base, older] = [this.repo?.commits ?? NONE, this.older];
      const listed = base.length + (older && older.from === base.at(-1)?.sha ? older.commits.length : 0);
      await this.loadOlder(true, Math.min(OLDER_MAX, Math.max(0, at.index - listed + 1) + OLDER_PAGE));
      if (this.olderFailed || this.repo?.head !== head) return false;
    }
    if (!this.bySha.has(at.sha)) {
      toast.error(`Couldn't load the history down to ${shortSha(at.sha)}.`);
      return false;
    }
    this.select(at.sha);
    this.reveal?.(at.sha);
    return true;
  }

  /** List a merge's commits under it, or stop listing them. */
  async toggleMerge(sha: string, open = !(sha in this.expanded)) {
    if (open === sha in this.expanded) return;
    if (!open) {
      const side = new Set(this.expanded[sha]?.commits.map((c) => c.sha));
      const { [sha]: _, ...rest } = this.expanded;
      this.expanded = rest;
      if (this.selected.some((s) => side.has(s))) this.select(sha);
      return;
    }
    this.expanded = { ...this.expanded, [sha]: null };
    try {
      const r = await request<MergedCommits>(`/api/merged/${sha}`);
      if (sha in this.expanded) this.expanded = { ...this.expanded, [sha]: r };
      this.loadAvatars(r.commits.map((c) => c.author.email));
    } catch (e) {
      const { [sha]: _, ...rest } = this.expanded;
      this.expanded = rest;
      toast.error(e);
    }
  }

  /** A commit's file list (no content). Cached: commits are immutable. */
  diff(sha: string): Promise<DiffSummary> {
    const had = this.diffs.get(sha);
    if (had) return had;
    const d = request<DiffSummary>(`/api/diff/${sha}`);
    d.then((r) => this.diffs.weigh(sha, d, r.files.length), () => this.diffs.delete(sha, d));
    this.diffs.set(sha, d);
    return d;
  }

  /** File i's contents are loaded or on their way. */
  hasContents(d: DiffSummary, i: number): boolean {
    return this.contents.has(fileKey(d, i));
  }

  /** Contents of some of a diff's files; misses are fetched in one request. */
  async fileContents(d: DiffSummary, files: number[]): Promise<Record<number, HunkData[]>> {
    const key = (i: number) => fileKey(d, i);
    // Taken now: filling the cache can push out others of these.
    const got = new Map(files.map((i) => [i, this.contents.get(key(i))]));
    const missing = files.filter((i) => !got.get(i));
    if (missing.length) {
      const batch = request<FileContents>(`/api/diff/${d.sha}/files?i=${missing.join(',')}`);
      for (const i of missing) {
        const p = batch.then((r) => r[i] ?? []);
        p.then((h) => this.contentsResolved.set(p, h), () => this.contents.delete(key(i), p));
        this.contents.set(key(i), p, Math.max(1, d.files[i].rows));
        got.set(i, p);
      }
    }
    const out: Record<number, HunkData[]> = {};
    for (const i of files) out[i] = await got.get(i)!;
    return out;
  }

  /** File i's old version, to show the unchanged lines between its hunks. */
  oldLines(sha: string, i: number): Promise<FileLines> {
    const key = `${sha}:${i}`;
    const had = this.olds.get(key);
    if (had) return had;
    const p = request<FileLines>(`/api/diff/${sha}/old?i=${i}`);
    p.then((r) => this.olds.weigh(key, p, r.lines.length), () => this.olds.delete(key, p));
    this.olds.set(key, p);
    return p;
  }

  /** File i's whole text on one side (rejecting when that side has none, or it's too big), to show it rendered; a
   *  CSV's or TSV's table too (see `readTable`). */
  renderedText(d: DiffSummary, i: number, side: 'old' | 'new'): Promise<RenderedText> {
    // By the file's token in a snapshot: the next snapshot, made as another file changes, has the same text.
    const key = `${fileKey(d, i)}:${side}`;
    const had = this.texts.get(key);
    if (had) return had;
    const kind = renderKind(d.files[i].path);
    const p = fetch(`/api/diff/${d.sha}/text?i=${i}&side=${side}`).then(async (res): Promise<RenderedText> => {
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? res.statusText);
      const text = await res.text();
      return kind === 'csv' || kind === 'tsv' ? { text, table: await readTable(text, kind === 'tsv' ? '\t' : ',') } : { text };
    });
    p.then(
      (r) => {
        this.textsIn.set(p, r);
        this.texts.weigh(key, p, r.text.length);
      },
      () => this.texts.delete(key, p),
    );
    this.texts.set(key, p);
    return p;
  }

  /** File i's rendered text (as `renderedText`) if it's already in. */
  renderedTextIn(d: DiffSummary, i: number, side: 'old' | 'new'): RenderedText | undefined {
    const p = this.texts.get(`${fileKey(d, i)}:${side}`);
    return p && this.textsIn.get(p);
  }

  /** File i's contents, if they're already in. */
  contentsIn(d: DiffSummary, i: number): HunkData[] | undefined {
    const p = this.contents.get(fileKey(d, i));
    return p && this.contentsResolved.get(p);
  }

  /** The commits prefetched last, whose highlighting is still worth working out. */
  private prefetched: string[] = [];

  /**
   * Warm the caches for a commit: its file list, and the files on its first screen (generated ones
   * start collapsed) and their highlighting, which the worker does when the diff shown leaves it free;
   * files it shows rendered, their text and lines.
   */
  prefetch(sha: string): Promise<unknown> {
    this.prefetched = [sha, ...this.prefetched.filter((s) => s !== sha)].slice(0, 4);
    return this.diff(sha)
      .then(async (d) => {
        const first: number[] = [];
        const rendered = new Set<number>();
        let y = 0;
        d.files.forEach((f, i) => {
          const side = renderedPaths.has(f.path) ? renderSide(f) : null;
          if (!side) return;
          rendered.add(i);
          const text = this.renderedText(d, i, side);
          text.catch(() => {});
          // An edited markdown file shows as the diff of its versions: worked out ahead, when the page is idle.
          if (renderedDiff(f))
            Promise.all([this.renderedText(d, i, 'old'), text]).then(
              ([a, b]) => DocDiff.warm(a.text, b.text),
              () => {},
            );
        });
        for (let i = 0; i < d.files.length && y < 2000; i++) {
          const f = d.files[i];
          // A submodule shows as its card, not its lines.
          if (f.rows && !f.submodule && !f.generated && !rendered.has(i)) first.push(i);
          y += f.generated ? 44 : 40 + f.rows * 19;
        }
        const want = [...first, ...[...rendered].filter((i) => d.files[i].rows)];
        if (!want.length) return;
        prepare(first.map((i) => d.files[i].path));
        const res = await this.fileContents(d, want);
        for (const i of first) {
          const f = d.files[i];
          if (f.rows > PREHIGHLIGHT_ROWS) continue;
          const rows = buildRows(res[i], expandable(f), noExpansion(), hideWhitespace.value);
          const wanted = () => this.prefetched.includes(sha);
          highlight(highlightKey(d, i, f.syntax, undefined, rows.ws), f.path, rowHunks(rows), () => Infinity, wanted, f.syntax);
        }
      })
      .catch(() => {});
  }

  /** Warm the caches for the commits either side of the one selected, as stepping to one wants them. */
  prefetchAround() {
    const i = this.selected.length === 1 ? this.commits.findIndex((x) => x.sha === this.selected[0]) : -1;
    if (i >= 0) for (const n of [this.commits[i - 1], this.commits[i + 1]]) if (n) this.prefetch(n.sha);
  }

  /**
   * Run a history-rewriting operation. Returns true on success. `prepare` runs once it has
   * succeeded, before the UI shows the result (to load what the next view needs, say).
   */
  async op(
    name: string,
    body: unknown = {},
    optimistic?: () => void,
    prepare?: (r: OpResult) => Promise<unknown>,
    /** Shows the error instead of the default toast; returns false to leave it to the toast. */
    fail?: (e: Error & { code?: string }) => boolean,
  ): Promise<boolean> {
    if (this.busy) return false;
    const gen = ++this.gen;
    const before = this.repo;
    this.busy = true;
    this.running = name;
    optimistic?.();
    try {
      const r = await request<OpResult>(`/api/${name}`, body);
      await prepare?.(r).catch(() => {});
      this.gen = Math.max(this.gen, gen);
      this.applyResult(r);
      if (r.note) toast(r.note, { timeout: 15_000 });
      return true;
    } catch (e) {
      if (optimistic) this.repo = before;
      if (!(e instanceof Error && fail?.(e))) toast.error(e);
      this.stale = true;
      return false;
    } finally {
      this.busy = false;
      if (this.stale) this.refresh();
    }
  }

  /**
   * Restore (`stashPop`) or apply a stash, toasting `done`, then run `then`. One that conflicts with
   * your files is refused, and the error offers to go ahead anyway, leaving the conflicts to resolve.
   */
  applyStash(op: 'stashPop' | 'stashApply', sha: string, done: string, then?: () => void): Promise<boolean> {
    const verb = op === 'stashPop' ? 'Restore' : 'Apply';
    const go = async (conflicts: boolean): Promise<boolean> => {
      const offer = (e: Error & { code?: string }) => {
        if (e.code !== 'stash-conflicts') return false;
        toast(e.message, { kind: 'error', timeout: 20_000, action: { label: `${verb} anyway`, run: () => go(true) } });
        return true;
      };
      if (!(await this.op(op, conflicts ? { sha, conflicts } : { sha }, undefined, undefined, offer))) return false;
      const c = this.repo?.conflict;
      if (c?.kind === 'stash') {
        // The conflict view shows in place of the stash.
        this.stash = null;
        const n = c.files.length;
        toast(`${verb === 'Restore' ? 'Restored' : 'Applied'} with conflicts in ${n} file${n === 1 ? '' : 's'}: resolve them, then Done. Abort puts your files back${verb === 'Restore' ? ' and the stash in the list' : ''}.`, { timeout: 15_000 });
      } else toast(done);
      then?.();
      return true;
    };
    return go(false);
  }

  /** Where to put the diff of a commit that was just rewritten from its own view (see `rewriteInPlace`). */
  diffPosition: { sha: string; at: DiffPosition } | null = null;

  /**
   * Run an operation that rewrites commit `sha` from its own view (edit its message or diff,
   * split it). The rewritten commit's view opens where this one was (`at`), with its file list and
   * the files that were in view already loaded, so it doesn't jump or flash.
   */
  rewriteInPlace(
    name: 'edit' | 'split' | 'removeChanges' | 'editLine',
    body: EditRequest | SplitRequest | RemoveChangesRequest | EditLineRequest,
    at: DiffPosition | null,
  ) {
    return this.op(name, body, undefined, async (r) => {
      const sha = r.renamed[body.sha];
      if (sha && !r.state.conflict) await this.placeDiff(sha, at);
    });
  }

  /** Have the next view of `sha`'s diff (or of the commit being edited, `EDITING`) open at `at`. */
  private async placeDiff(sha: string, at: DiffPosition | null) {
    if (!at) return;
    this.diffPosition = { sha, at };
    if (sha === EDITING) return;
    const d = await this.diff(sha);
    const want = d.files.flatMap((f, i) => (f.rows && at.shown.includes(f.path) ? [i] : []));
    if (!want.length) return;
    const res = await this.fileContents(d, want);
    // Highlighted too (a line edited changes its file's), so they're drawn once, not plain and again a moment
    // later; a busy worker holds the view up only so long.
    const jobs = want.flatMap((i) => {
      const f = d.files[i];
      if (f.submodule || at.collapsed.includes(f.path) || at.expanded?.[f.path] || renderedPaths.has(f.path)) return [];
      const rows = buildRows(res[i], expandable(f), noExpansion(), hideWhitespace.value);
      return [highlight(highlightKey(d, i, f.syntax, undefined, rows.ws), f.path, rowHunks(rows), () => -1, () => true, f.syntax)];
    });
    if (jobs.length) await Promise.race([Promise.all(jobs), new Promise((r) => setTimeout(r, HIGHLIGHT_WAIT))]);
  }

  /** Where the shown commit's diff is scrolled to, when `sha` is the one shown. */
  private shownPosition(sha: string): DiffPosition | null {
    const k = this.keepers.get('commit')?.() as { sha: string; position: DiffPosition | null } | undefined;
    return k?.sha === sha ? k.position : null;
  }

  /** Remove changes from commit `sha`'s diff or edit one of its lines, staying where its view was. */
  async editDiff(
    ...[name, body, at]: ['removeChanges', RemoveChangesRequest, DiffPosition | null] | ['editLine', EditLineRequest, DiffPosition | null]
  ): Promise<boolean> {
    const ok = await this.rewriteInPlace(name, body, at);
    // A later commit conflicted with the change, and the rebase replaying them stopped there.
    if (ok && this.repo?.conflict) {
      toast('A later commit conflicts with that change: resolve and continue, or abort to put everything back.', {
        timeout: 15_000,
      });
    }
    return ok;
  }

  /** The position saved for `sha`'s diff, once. */
  takeDiffPosition(sha: string): DiffPosition | null {
    // Another view may open first (a refresh landing mid-operation): the position waits for its own.
    if (this.diffPosition?.sha !== sha) return null;
    const p = this.diffPosition.at;
    this.diffPosition = null;
    return p;
  }

  /** Check out commit `sha` to edit its files (see EditView), which opens where its diff was. */
  editCommit(sha: string) {
    const at = this.shownPosition(sha);
    return this.sync('editStart', { sha }, () => this.placeDiff(EDITING, at));
  }

  /** Finish or cancel editing a commit; its view then opens where the editing view (`at`) was. */
  endEdit(how: 'editFinish' | 'editCancel', at: DiffPosition | null) {
    return this.sync(how, {}, async (r) => {
      if (!r.state.conflict && r.focus.length === 1) await this.placeDiff(r.focus[0], at);
    });
  }

  /**
   * Click on a commit: plain, toggle (cmd/ctrl) or range (shift). Several commits of the branch's own
   * history can be picked, rewritable or not (the panel then shows their combined changes); a merge's
   * commits listed under it are only picked one at a time.
   */
  select(sha: string, mode: 'set' | 'toggle' | 'range' = 'set') {
    const c = this.bySha.get(sha);
    if (!c) return;
    this.stash = null;
    this.ghView = null;
    const anchor = this.anchor ? this.bySha.get(this.anchor) : undefined;
    if (mode === 'toggle' && !c.side) {
      this.selected = this.selected.includes(sha)
        ? this.selected.filter((s) => s !== sha)
        : [...this.selected.filter((s) => this.bySha.has(s) && !this.bySha.get(s)!.side), sha];
      if (!this.selected.length) this.selected = [sha];
    } else if (mode === 'range' && anchor && !anchor.side && !c.side) {
      const a = this.commits.indexOf(anchor);
      const b = this.commits.indexOf(c);
      const [lo, hi] = a < b ? [a, b] : [b, a];
      this.selected = this.commits.slice(lo, hi + 1).filter((x) => !x.side).map((x) => x.sha);
      return;
    } else {
      this.selected = [sha];
      // Its neighbours once its own first screen is in, so their requests don't hold it up.
      this.prefetch(sha).then(() => this.selected.length === 1 && this.selected[0] === sha && this.prefetchAround());
    }
    this.anchor = sha;
  }

  /** Move selection up (-1) or down (+1). */
  step(dir: number, extend = false) {
    this.stash = null;
    this.ghView = null;
    const cur = this.anchor ?? this.selected[0];
    // "Uncommitted changes" sits above the newest commit.
    if (cur === WORK) {
      if (dir > 0 && !extend && this.commits[0]) this.select(this.commits[0].sha);
      return;
    }
    const i = this.commits.findIndex((c) => c.sha === cur);
    if (i === 0 && dir < 0 && !extend && this.hasWork) {
      this.selectWork();
      this.reveal?.(WORK);
      return;
    }
    let j = Math.max(0, Math.min(this.commits.length - 1, i + dir));
    // Extending the selection skips over an expanded merge's commits.
    if (extend) while (this.commits[j]?.side && this.commits[j + dir]) j += dir;
    const next = this.commits[j];
    if (!next) return;
    if (extend) {
      if (next.side || this.bySha.get(cur)?.side) return;
      const keep = this.selected.includes(next.sha);
      this.selected = keep ? this.selected.filter((s) => s !== cur) : [...this.selected, next.sha];
      this.anchor = next.sha;
    } else this.select(next.sha);
    this.reveal?.(next.sha);
  }

  /** Scrolls the commit list to a row (set by the list, which only mounts the rows in view). */
  reveal: ((sha: string) => void) | null = null;

  /** Move the selected commits by `dir` positions (negative = newer). */
  move(dir: number) {
    const list = this.editable.map((c) => c.sha);
    const picked = list.filter((s) => this.selected.includes(s));
    if (!picked.length || this.selection.some((c) => !c.editable)) return;
    const rest = list.filter((s) => !picked.includes(s));
    const first = list.indexOf(picked[0]);
    const at = Math.max(0, Math.min(rest.length, first + dir));
    this.reorder([...rest.slice(0, at), ...picked, ...rest.slice(at)]);
    // Moved one row at a time past the list's edge, they stay in view (the end they're moving towards).
    this.reveal?.(dir > 0 ? picked[picked.length - 1] : picked[0]);
  }

  /** Apply a new order of the editable commits (newest first), optimistically. */
  reorder(order: string[]) {
    const cur = this.editable.map((c) => c.sha);
    if (order.every((s, i) => s === cur[i])) return;
    this.op('reorder', { order }, () => {
      if (!this.repo) return;
      const by = this.bySha;
      const rest = this.repo.commits.filter((c) => !c.editable);
      this.repo = { ...this.repo, commits: [...order.map((s) => by.get(s)!), ...rest] };
    });
  }

  /** Open a file of the working tree (path relative to the repo root) in Zed. */
  async openInZed(path: string, line?: number) {
    try {
      await request('/api/open', { path, line });
    } catch (e) {
      toast.error(e);
    }
  }

  /** Open a web link: the desktop app's window can't, so the server asks the OS to. */
  async openUrl(url: string) {
    if (!IS_TAURI) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    try {
      await request('/api/open-url', { url });
    } catch (e) {
      toast.error(e);
    }
  }

  async copy(text: string, what = text) {
    if (await copyText(text)) toast(`Copied ${what}`);
    else toast.error("Couldn't access the clipboard");
  }

  /** Message the squash panel is showing, if the user edited it (keyed by the selected SHAs). */
  squashDraft = $state<({ key: string } & SquashFields) | null>(null);

  /** Squash commits (any order) into the oldest, with the edited draft or the combined message. */
  squash(commits: CommitInfo[]) {
    const newestFirst = this.commits.filter((c) => commits.some((x) => x.sha === c.sha));
    const key = newestFirst.map((c) => c.sha).join(' ');
    const { subject, body, coauthors } = this.squashDraft?.key === key ? this.squashDraft : squashFields(newestFirst);
    return this.op('squash', { shas: newestFirst.map((c) => c.sha), subject, body, coauthors });
  }

  /** Drop commits (the files lose their changes too); the toast offers to undo it. */
  async drop(commits: CommitInfo[]) {
    if (!commits.length || !(await this.op('drop', { shas: commits.map((c) => c.sha) }))) return;
    // Stopped at a conflict: the conflict view says so.
    if (this.repo?.conflict) return;
    const what = commits.length === 1 ? `"${commits[0].subject}"` : `${commits.length} commits`;
    const undo = async () => (await this.undo()) && this.select(commits[0].sha);
    toast(`Dropped ${what}.`, { timeout: 8000, action: { label: 'Undo', run: undo } });
  }

  /** Anything staged, unstaged or untracked, or a merge (rebase...) in progress. */
  hasWork = $derived(
    !!this.repo && (this.repo.work.staged + this.repo.work.unstaged + this.repo.work.untracked > 0 || !!this.repo.conflict),
  );
  /** Avatar URL by lowercased email, set once the picture is loaded; null when there's none (initials are shown instead). */
  avatars = $state.raw<Record<string, string | null>>({});
  private avatarsPending = new Set<string>();
  /** Pictures in since the last update: shown together, so the rows showing them redraw once, not once each. */
  private avatarsIn: Record<string, string | null> | null = null;

  private gotAvatar(email: string, src: string | null) {
    if (!this.avatarsIn) {
      this.avatarsIn = {};
      setTimeout(() => {
        this.avatars = { ...this.avatars, ...this.avatarsIn };
        this.avatarsIn = null;
      }, 50);
    }
    this.avatarsIn[email] = src;
  }

  loadAvatars(emails: string[]) {
    const need = [...new Set(emails.map((e) => e.trim().toLowerCase()))].filter(
      (e) => e && !(e in this.avatars) && !this.avatarsPending.has(e) && !(this.avatarsIn && e in this.avatarsIn),
    );
    if (!need.length) return;
    for (const e of need) this.avatarsPending.add(e);
    this.askAvatars(need);
  }

  /** Ask for `emails`' avatars; those GitHub is still being asked about aren't in the answer, and are asked for again. */
  private askAvatars(emails: string[]) {
    request<Record<string, string | null>>('/api/avatars', { emails })
      .then((r) => {
        const later = emails.filter((e) => !(e in r));
        if (later.length) this.askAvatars(later);
        return Promise.all(
          Object.entries(r).map(async ([email, url]) => {
            this.gotAvatar(email, (url && (await preloadAvatar(url))) || null);
            this.avatarsPending.delete(email);
          }),
        );
      })
      .catch(() => emails.forEach((e) => this.avatarsPending.delete(e)));
  }

  /** Bumped whenever files or the index change, so the changes view reloads. */
  workTick = $state(0);

  /** Message to put in the commit form (e.g. of a commit that was just undone). */
  workDraft = $state<{ subject: string; body: string; coauthors: Person[] } | null>(null);

  /** Undo the last commit, keeping its changes staged and its message in the commit form. */
  async uncommit() {
    const c = this.commits.find((x) => x.sha === this.repo?.head);
    if (!c || !(await this.op('uncommit'))) return;
    this.workDraft = { subject: c.subject, body: c.body, coauthors: c.coauthors };
    this.selectWork();
    toast(`Undid "${c.subject}"; its changes are staged.`);
  }

  selectWork() {
    this.stash = null;
    this.ghView = null;
    this.selected = [WORK];
    this.anchor = WORK;
  }

  /** Bumped when the settings change: open diffs take the new ones (see DiffView). */
  settingsTick = $state(0);

  /** How diffs are shown, from the settings. */
  display = $state.raw<DisplaySettings>({ wrap: 'none', wrapColumn: 100, guides: [] });

  async loadDisplay() {
    // Settings changed twice quickly: the answer to the first may come last.
    const n = ++this.displayAsked;
    const d = await request<DisplaySettings>('/api/display').catch(() => null);
    if (d && n === this.displayAsked) this.display = d;
  }

  private displayAsked = 0;

  /** Diffs' summaries say which files are collapsed and how they're highlighted: drop them, and tell open diffs. */
  settingsChanged() {
    this.diffs.clear();
    this.settingsTick++;
    this.loadDisplay();
  }

  workChanged() {
    this.workTick++;
    this.refresh();
  }

  /** The worktree shown is gone (deleted or moved outside legit); set once. The page shows that in place of everything else. */
  gone = $state.raw<RepoGone | null>(null);
  /** The worktree is being left on purpose (removing it), so its going isn't news. */
  leaving = false;

  /** Go to the worktree the server says to instead (the main one, else another), if there's one; else just say it's gone. */
  async lost(g: RepoGone) {
    if (this.gone || this.leaving) return;
    this.gone = g;
    if (!g.to) return;
    // Replaced, so going back doesn't come back to it.
    if (!IS_TAURI) return g.url ? location.replace(g.url) : void (this.gone = { ...g, to: null });
    for (const path of [g.to, ...g.or]) {
      try {
        this.gone = { ...g, to: path };
        return await invoke('open_worktree', { path });
      } catch {}
    }
    this.gone = { ...g, to: null };
  }

  /** The stash shown in place of the selected commit, if any (from the stashes panel). */
  stash = $state<ShownStash | null>(null);
  /** A GitHub view shown in place of a commit (see lib/github.svelte.ts); picking a commit leaves it. */
  ghView = $state<GhView | null>(null);

  undo = () => this.op('undo');
  redo = () => this.op('redo');

  /**
   * Run a sync operation (pull, merge, rebase, resolve, continue, abort) and toast what
   * happened (with `action` as the toast's button, unless it offers Undo). Returns the result, or null if it failed.
   */
  async sync(
    name: string,
    body: unknown = {},
    prepare?: (r: SyncResult) => Promise<unknown>,
    undoable = false,
    action?: { label: string; run: () => void },
  ): Promise<SyncResult | null> {
    if (this.busy) return null;
    const gen = ++this.gen;
    this.busy = true;
    this.running = name;
    try {
      const r = await request<SyncResult>(`/api/${name}`, body);
      await prepare?.(r).catch(() => {});
      this.gen = Math.max(this.gen, gen);
      this.applyResult(r);
      // The toast's Undo only once it's finished (not stopped on a conflict).
      const undo = undoable && r.state.canUndo && !r.state.conflict ? { label: 'Undo', run: () => this.undo() } : action;
      if (r.message) toast(r.message, { timeout: r.message.length > 80 || undo ? 10_000 : undefined, action: undo });
      return r;
    } catch (e) {
      toast.error(e);
      this.stale = true;
      return null;
    } finally {
      this.busy = false;
      if (this.stale) this.refresh();
    }
  }

  /** Fetches and pushes under way (pulls' fetches too), by op and remote: how far each has got. */
  progress = $state.raw<Record<string, Progress>>({});

  gotProgress(p: Progress) {
    const key = `${p.op} ${p.remote}`;
    const { [key]: _, ...rest } = this.progress;
    this.progress = p.phase === null ? rest : { ...rest, [key]: p };
  }

  fetching = $state(false);
  /** Why the last background fetch failed, if it did. */
  fetchError = $state<string | null>(null);
  private fetchTried = 0;

  private fetchRun: Promise<boolean> | null = null;

  /**
   * Fetch the remote (or wait for the fetch running), then refresh; true if it worked. It doesn't
   * block other operations (a fetch only updates remote-tracking refs). In the background, a
   * failure is only noted, not toasted.
   */
  fetchRemote(background = false): Promise<boolean> {
    return (this.fetchRun ??= this.fetchNow(background).finally(() => (this.fetchRun = null)));
  }

  private async fetchNow(background: boolean): Promise<boolean> {
    this.fetching = true;
    this.userFetching = !background;
    this.fetchTried = Date.now();
    let moved = true;
    try {
      const r = await request<{ moved: boolean; fetchedAt: number | null }>('/api/fetch', {});
      this.fetchError = null;
      moved = r.moved;
      // Nothing moved (most fetches): only when it last happened changed, so the state isn't loaded again for it.
      if (!moved && this.repo) this.repo = { ...this.repo, fetchedAt: r.fetchedAt };
      return true;
    } catch (e) {
      this.fetchError = e instanceof Error ? e.message : String(e);
      if (!background) toast.error(e);
      return false;
    } finally {
      this.fetching = this.userFetching = false;
      if (moved) await this.refresh();
    }
  }

  /** Fetching for "Rebase on main" (or on upstream's, `'upstreamBase'`), so its button shows it. */
  fetchingBase = $state<false | 'base' | 'upstreamBase'>(false);
  private userFetching = $state(false);

  /**
   * Why the window can't switch repo now: an operation is running, or a fetch the user asked
   * for (a background fetch is just dropped).
   */
  switchBlocker = $derived(
    this.gone ? null : this.busy ? switchRefusal(this.running) : this.userFetching || this.fetchingBase ? switchRefusal('fetch') : null,
  );

  /**
   * Rebase onto the default branch (see server/base.ts), or with `'upstreamBase'` the `upstream`
   * remote's, fetched first so it's the latest. If the fetch fails, the toast says so and offers to
   * rebase onto what was fetched before.
   */
  async rebaseOnBase(which: 'base' | 'upstreamBase' = 'base') {
    if (this.busy || this.fetchingBase) return;
    const base = this.repo?.[which];
    if (!base) return toast("There's no default branch to rebase on, or you're on it.");
    if (this.repo?.push) {
      this.fetchingBase = which;
      const failed = await this.fetchBase(which).finally(() => (this.fetchingBase = false));
      if (failed) {
        toast(`${base.name} may not be the latest: ${failed}`, {
          kind: 'error',
          timeout: 15_000,
          action: { label: 'Rebase anyway', run: () => this.rebaseOnBaseNow(which, base.name) },
        });
        return;
      }
    }
    return this.rebaseOnBaseNow(which, base.name);
  }

  /**
   * Fetch only the remote the default branch (`which`) is on, then refresh: another remote, slow or out of
   * reach, doesn't hold the rebase up. Why it failed, if it did.
   */
  private async fetchBase(which: 'base' | 'upstreamBase'): Promise<string | null> {
    try {
      await request('/api/fetch', { base: which });
      return null;
    } catch (e) {
      return (this.fetchError = e instanceof Error ? e.message : String(e));
    } finally {
      await this.refresh();
    }
  }

  /** `name`: what was asked for, in case the fetch made it no longer worth showing (upstream's caught up with main). */
  private rebaseOnBaseNow(which: 'base' | 'upstreamBase', name: string) {
    const base = this.repo?.[which];
    if (!base && which === 'upstreamBase') return this.sync('rebase', { branch: name });
    if (!base) return toast("There's no default branch to rebase on, or you're on it.");
    if (!base.behind) return toast(`${this.repo?.branch} already has everything on ${base.name}.`);
    return this.sync('rebase', { branch: base.name });
  }

  /** Fetch in the background when the last fetch (or attempt) is older than `ms`. */
  fetchIfOlder(ms: number) {
    const last = Math.max(this.repo?.fetchedAt ?? 0, this.fetchTried);
    if (this.repo?.push && !this.fetching && Date.now() - last > ms) this.fetchRemote(true);
  }
}

/** Where a diff view is scrolled to, and which of its files are collapsed or in view (by path). */
export interface DiffPosition {
  /** File at the top of the viewport and how far into it, or null when the diff starts below the top. */
  path: string | null;
  offset: number;
  /** The scroller's scrollTop, for when `path` is null. */
  scrollTop: number;
  collapsed: string[];
  /** Every file: one that wasn't there starts collapsed or not as it would anyway (missing when kept by an older version). */
  files?: string[];
  shown: string[];
  /** The line at the top of the viewport in `path`'s diff, found again once its contents are in (see `rowPlace`). */
  row?: RowPlace | null;
  /** The old lines shown between hunks, by file (see `shownRanges`). */
  expanded?: Record<string, [number, number][]>;
}

/** A stash being looked at: one in the stash list, or a dropped one legit kept. */
export interface ShownStash {
  sha: string;
  title: string;
  message: string;
  time: number;
  /** Dropped or popped (only under refs/legit/stashes): it can only be applied. */
  dropped: boolean;
}

/** What a window remembers of a repo while it shows another. */
interface View {
  /** Missing when kept by an older version. */
  root?: string;
  selected: string[];
  anchor: string | null;
  stash: ShownStash | null;
  expanded: string[];
  views: Record<string, unknown>;
}

/** Selection key of the "Uncommitted changes" entry. */
export const WORK = 'work';

/** A file's whole text, to show it rendered; a CSV's or TSV's rows too, read once. */
export interface RenderedText {
  text: string;
  table?: CsvIndex;
}
/**
 * What identifies file i's diff: its token in a working-tree snapshot (unchanged files keep it across snapshots), else
 * the two versions it's between, as any diff of them is the same (a commit rewritten from its view, editing a line say,
 * keeps its other files' contents and highlighting, as do the commits a rebase replays), else its place in the diff.
 */
export const fileKey = (d: DiffSummary, i: number) => {
  const f = d.files[i];
  if (f.token) return `${f.token}:${f.path}`;
  // A working-tree snapshot's (w<n>) file without a token: its new side isn't a version git has.
  if (!f.oldSha || !f.newSha || /^w\d+$/.test(d.sha)) return `${d.sha}:${i}`;
  return `${f.oldMode} ${f.oldSha} ${f.newMode} ${f.newSha} ${f.status} ${f.binary ? 'b' : f.rows} ${f.oldPath ?? ''}:${f.path}`;
};

/** Highlighting's cache key for file i's rows: with grammar `syntax`, lines `x` shown between hunks, whitespace changes hidden (`ws`). */
export const highlightKey = (d: DiffSummary, i: number, syntax: string | undefined, x: Expansion | undefined, ws: boolean) =>
  `${fileKey(d, i)}:${syntax ?? ''}` + (x ? `:${x.top.join()}/${x.bottom.join()}` : '') + (ws ? ':ws' : '');

/** Show lines whose only change is whitespace as unchanged, in every diff. */
export const hideWhitespace = persisted<boolean>('legit:hide-whitespace', false);

/** Show diffs side by side, old on the left and new on the right, where they're wide enough. */
export const sideBySide = persisted<boolean>('legit:side-by-side', false);

/** Which end of a pull request's conversation comes first. */
export const conversationOrder = persisted<'oldest' | 'newest'>('legit:conversation-order', 'oldest', (v): v is 'oldest' | 'newest' => v === 'oldest' || v === 'newest');

/** Bigger files aren't highlighted ahead of being shown: the worker can't be interrupted. */
const PREHIGHLIGHT_ROWS = 3000;
/** How long a rewritten commit's view waits for the highlighting of the files it opens on (see `placeDiff`). */
const HIGHLIGHT_WAIT = 250;

/** `diffPosition` key of the view of the commit being edited (see EditView). */
export const EDITING = 'editing';

export const app = new App();

const NONE: CommitInfo[] = [];
/** Commits in a page of older history, and the most asked for at once (`PAGE` and `MAX_PAGE` in server/repo.ts). */
const OLDER_PAGE = 200;
const OLDER_MAX = 20_000;

/**
 * `next`, keeping the commits `prev` already had unchanged (a commit's SHA fixes all but whether
 * it's pushed or rewritable), and `prev` itself if it's the same list, so that rows don't re-render.
 */
function keepCommits(prev: CommitInfo[] | undefined, next: CommitInfo[]): CommitInfo[] {
  if (!prev?.length) return next;
  const by = new Map(prev.map((c) => [c.sha, c]));
  let same = prev.length === next.length;
  const out = next.map((c, i) => {
    const p = by.get(c.sha);
    const kept = p && p.pushed === c.pushed && p.editable === c.editable ? p : c;
    if (kept !== prev[i]) same = false;
    return kept;
  });
  return same ? prev : out;
}

export function shortSha(c: CommitInfo | string) {
  return (typeof c === 'string' ? c : c.sha).slice(0, 7);
}

/** A person's avatar at `size` px (doubled for retina), or null for initials. */
/** Avatars are shown 14 to 22px wide: one size for all, sharp at 2x, so each is downloaded once. */
const AVATAR_PX = 64;
/**
 * Downloaded and decoded pictures, held so the browser keeps them ready for every view that shows one;
 * the most recently shown few hundred (16 KB each decoded), so a long history's thousands of authors don't all stay.
 */
const avatarImages = new Lru<string, HTMLImageElement>(500);

/** The one URL an avatar is shown from, once it's downloaded and decoded; null if it won't load. */
async function preloadAvatar(url: string): Promise<string | null> {
  const src = url.includes('avatars.githubusercontent.com') ? `${url}&s=${AVATAR_PX}` : `${url}?size=${AVATAR_PX}`;
  if (avatarImages.has(src)) return src;
  const img = new Image();
  img.src = src;
  try {
    await img.decode();
  } catch {
    return null;
  }
  avatarImages.set(src, img);
  return src;
}

/** Avatar URL for `email`, the same at every size (so a picture loaded once shows everywhere at once). */
export function avatarUrl(email: string, _size?: number): string | null {
  const src = app.avatars[email.trim().toLowerCase()] ?? null;
  // Shown again: the last to be let go.
  if (src) avatarImages.get(src);
  return src;
}
