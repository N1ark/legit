// How long legit keeps its safety refs (backups, discarded changes, deleted branches, dropped
// stashes). They exist to undo a mistake noticed soon after, not to archive everything, and
// each one keeps its objects alive, so old ones are pruned. Once a ref is gone, `git gc`
// eventually removes what only it kept.

import type { Git } from './git.ts';

export const ROOT = 'refs/legit/';
/** Entries older than this are pruned. */
export const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** And never more than this many per directory (e.g. per branch's backups), newest kept. */
export const MAX_COUNT = 500;

/** Refs made by others (by hand, another legit) are looked at again after this long at most. */
const RESCAN_MS = 10 * 60 * 1000;

/**
 * What the last look at a repository's safety refs found (by its common dir), when it left none to
 * prune: when the oldest becomes due, and how many more refs its fullest directory has room for.
 * Each prune is asked for after a ref is made, so until either runs out, or a while has passed,
 * nothing can be due and the look (which reads every ref, thousands of files when they're loose) is skipped.
 */
const seen = new Map<string, { at: number; due: number; room: number }>();

/**
 * Delete refs under refs/legit/ whose last path component is `<ms-timestamp>` or
 * `<ms-timestamp>-<label>` and that are older than MAX_AGE_MS or beyond the newest MAX_COUNT
 * in their directory. Anything not named that way is left alone, so every kind of safety ref
 * just needs that naming to be covered.
 */
export async function pruneRefs(git: Git, now = Date.now()) {
  const last = seen.get(git.commonDir);
  if (last && now <= last.due && now >= last.at && now - last.at < RESCAN_MS && last.room-- > 0) return;
  seen.delete(git.commonDir);
  const refs = (await git.text(['for-each-ref', '--format=%(refname)', ROOT])).split('\n').filter(Boolean);
  const dirs = new Map<string, { ref: string; time: number }[]>();
  for (const ref of refs) {
    const slash = ref.lastIndexOf('/');
    const time = Number(/^(\d{10,})(?:-[\w-]+)?$/.exec(ref.slice(slash + 1))?.[1]);
    if (!Number.isFinite(time)) continue;
    const dir = ref.slice(0, slash);
    if (!dirs.has(dir)) dirs.set(dir, []);
    dirs.get(dir)!.push({ ref, time });
  }
  const stale: string[] = [];
  let due = Infinity;
  let fullest = 0;
  for (const list of dirs.values()) {
    list.sort((a, b) => b.time - a.time);
    let kept = 0;
    for (const [i, r] of list.entries()) {
      if (i >= MAX_COUNT || now - r.time > MAX_AGE_MS) stale.push(r.ref);
      else {
        kept++;
        due = Math.min(due, r.time + MAX_AGE_MS);
      }
    }
    fullest = Math.max(fullest, kept);
  }
  // Housekeeping: when another git holds a lock it needs (packed-refs', during a gc), it's left for next time
  // rather than failing what it runs after (opening the repo, an operation's backup, an abort).
  if (stale.length) {
    const r = await git.run(['update-ref', '--stdin'], { input: stale.map((r) => `delete ${r}\n`).join(''), allowFail: true });
    if (r.code !== 0) return;
  }
  seen.set(git.commonDir, { at: now, due, room: MAX_COUNT - fullest });
}
