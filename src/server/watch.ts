// Watching a folder and what's in it, for the server's change notifications.

import { type FSWatcher, watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** macOS and Windows watch a whole tree natively; elsewhere Node stands in with a watch (and a stat) per file. */
const NATIVE = process.platform === 'darwin' || process.platform === 'win32';

/** How long folders that appeared are gathered before they're looked at together. */
const BATCH_MS = 50;

/**
 * `paths` (`/`-separated) as the folders they're in, a level up at a time, until there are at most
 * `max`; null if even at the top there are more. Git ignores everything in a folder it ignores (none
 * of it can be shown again) and says a folder holding a tracked file isn't ignored, so the folders
 * are all ignored only if the paths were.
 */
export function foldPaths(paths: Iterable<string>, max: number): Set<string> | null {
  let set = new Set(paths);
  while (set.size > max) {
    const up = new Set<string>();
    let moved = false;
    for (const p of set) {
      const slash = p.lastIndexOf('/');
      moved ||= slash > 0;
      up.add(slash > 0 ? p.slice(0, slash) : p);
    }
    if (!moved) return null;
    set = up;
  }
  return set;
}

/** Paths kept by `KnownIgnored` at most; past that, it starts again. */
const MAX_KNOWN = 10_000;

/**
 * Paths git ignores, as found so far (`/`-separated): the outermost ignored folder of each, else the
 * path itself. Everything in a folder git ignores is ignored and untracked (a folder holding a tracked
 * file isn't ignored), so a change under one can't change what's uncommitted, and is dropped as it
 * comes, without asking git again: a build in target/ costs nothing after its first files. Forgotten
 * whenever what's ignored may have changed (a .gitignore, info/exclude); when the index changes, only
 * what now holds a tracked file is (see `keepUntracked`).
 */
export class KnownIgnored {
  private known = new Set<string>();
  /** Bumped by `forget` and `keepUntracked`, so what was asked of git before isn't learnt after. */
  private era = 0;

  /** `path`, or a folder it's in, is known to be ignored. */
  has(path: string): boolean {
    for (let p = path; p; p = p.slice(0, Math.max(0, p.lastIndexOf('/')))) if (this.known.has(p)) return true;
    return false;
  }

  forget() {
    this.known.clear();
    this.era++;
  }

  /** What `learn` is told it was asked as of: what git said then is learnt only if nothing was forgotten since. */
  now() {
    return this.era;
  }

  /** The folders `paths` are in, at any depth, not known to be ignored: what to ask git about along with them (see `learn`). */
  folders(paths: string[]): string[] {
    const folders = new Set<string>();
    for (const p of paths) for (let s = p.indexOf('/'); s > 0; s = p.indexOf('/', s + 1)) folders.add(p.slice(0, s));
    return [...folders].filter((f) => !this.has(f));
  }

  /**
   * Learn `paths`, which git said are ignored (asked at `era`, from `now`): of each, the outermost
   * folder git said is ignored too (`ignoredFolders`, as asked for with `folders`), else the path itself.
   */
  learn(paths: string[], ignoredFolders: Set<string>, era: number) {
    if (era !== this.era) return;
    if (this.known.size + paths.length > MAX_KNOWN) this.known.clear();
    for (const p of paths) {
      if (this.has(p)) continue;
      let top = p;
      for (let s = p.indexOf('/'); s > 0; s = p.indexOf('/', s + 1)) {
        if (ignoredFolders.has(p.slice(0, s))) {
          top = p.slice(0, s);
          break;
        }
      }
      this.known.add(top);
    }
  }

  /**
   * The index changed: what's known stays known, but for what now holds (or is) a tracked file
   * (`git add -f`): `tracked` are the index's paths, sorted, as byte strings (latin1). What was being
   * asked of git when it changed isn't learnt.
   */
  keepUntracked(tracked: string[]) {
    this.era++;
    const latin1 = (p: string) => Buffer.from(p, 'utf8').toString('latin1');
    // The first index path at or after `p`.
    const at = (p: string) => {
      let [lo, hi] = [0, tracked.length];
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tracked[mid] < p) lo = mid + 1;
        else hi = mid;
      }
      return tracked[lo];
    };
    for (const k of this.known) {
      const p = latin1(k);
      // Whatever's in folder `p` sorts from `p/` on, before anything else that does.
      if (at(p) === p || at(`${p}/`)?.startsWith(`${p}/`)) this.known.delete(k);
    }
  }
}

export interface TreeWatch {
  stop(): void;
  /** Look through the tree again for folders to watch (what `skip` says may have changed: a .gitignore). */
  rescan(): void;
}

/**
 * Watch `dir` and the folders under it, calling `changed` with what changed (its path from `dir`,
 * or undefined when the system doesn't say) and `failed` once if watching stops (out of watches,
 * say). Without native recursive watching, only folders are watched (a folder's watch sees its
 * files change), and only those `descend` allows (`/`-separated paths) and `skip` doesn't name
 * (asked a level at a time, for the folders found together).
 */
export function watchTree(
  dir: string,
  descend: (rel: string) => boolean,
  changed: (rel?: string) => void,
  failed: (e: Error) => void,
  skip?: (rels: string[]) => Promise<Set<string>>,
): TreeWatch {
  let stopped = false;
  const fail = (e: Error) => {
    if (stopped) return;
    stop();
    failed(e);
  };
  const folders = new Map<string, FSWatcher>();
  // Declared before `stop`, which `fail` and a native watch (returned early, below) call before reaching its use further down.
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    for (const w of folders.values()) w.close();
    folders.clear();
  };
  const open = (rel: string, w: () => FSWatcher) => {
    try {
      const watcher = w();
      watcher.on('error', fail);
      folders.set(rel, watcher);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') fail(e as Error);
      return false;
    }
  };
  if (NATIVE) {
    open('', () => watch(dir, { recursive: true }, (_, f) => changed(f?.toString())));
    return { stop, rescan: () => {} };
  }

  // Names that appeared, went or moved, looked at together: a burst of files written is one look at each.
  let renamed = new Set<string>();
  const settle = async () => {
    timer = undefined;
    const names = [...renamed];
    renamed = new Set();
    const found: string[] = [];
    await Promise.all(
      names.map((sub) =>
        stat(join(dir, sub)).then(
          (st) => {
            if (!st.isDirectory()) return remove(sub);
            // A folder that's there again was made anew (deleted and recreated, or moved in): its old watch sees nothing.
            remove(sub);
            found.push(sub);
          },
          () => remove(sub),
        ),
      ),
    );
    if (found.length && !stopped) await scan(found);
  };
  const watchFolder = (rel: string) =>
    open(rel, () =>
      watch(join(dir, rel), (type, f) => {
        if (!f) return changed(undefined);
        const sub = rel ? `${rel}/${f}` : f.toString();
        changed(sub);
        if (type === 'rename' && descend(sub)) {
          renamed.add(sub);
          timer ??= setTimeout(settle, BATCH_MS);
        }
      }),
    );

  /** Watch the folders `rels` and those under them, a level at a time; `again`: through those watched already too. */
  const scan = async (rels: string[], again = false) => {
    let level = rels;
    while (level.length && !stopped) {
      const asked = level.filter(Boolean);
      const skipped = skip && asked.length ? await skip(asked).catch(() => new Set<string>()) : new Set<string>();
      const next: string[] = [];
      await Promise.all(
        level.map(async (rel) => {
          if (stopped) return;
          // Ignored now (a .gitignore changed): no longer watched, nor anything under it.
          if (skipped.has(rel)) return remove(rel);
          const fresh = !folders.has(rel);
          if (fresh && !watchFolder(rel)) return;
          if (!fresh && !again) return;
          const entries = await readdir(join(dir, rel), { withFileTypes: true }).catch(() => []);
          for (const e of entries) {
            const sub = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory() && descend(sub)) next.push(sub);
          }
          // A new folder's files may have been made before it was watched.
          if (fresh && ready) changed(rel);
        }),
      );
      level = next;
    }
  };
  const remove = (rel: string) => {
    for (const [r, w] of folders) {
      if (r === rel || r.startsWith(rel + '/')) {
        w.close();
        folders.delete(r);
      }
    }
  };
  let ready = false;
  void scan(['']).then(() => (ready = true));
  return { stop, rescan: () => void scan([''], true) };
}
