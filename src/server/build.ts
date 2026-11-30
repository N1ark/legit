// Which legit this is, for Settings ▸ Logs (so a bug report says what it's about): its version and
// commit. The app's server has them written in when it's built (scripts/build-sidecar.mjs); run from
// a checkout, they're read from it once, as the server starts, and "+changes" marks edits not committed.

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

declare const __LEGIT_BUILD__: { version: string; commit: string } | undefined;

/** The checkout this runs from (not asked of the app's server, built in one file). */
const root = () => join(import.meta.dirname, '..', '..');

function version(): string {
  try {
    return JSON.parse(readFileSync(join(root(), 'package.json'), 'utf8')).version ?? '?';
  } catch {
    return '?';
  }
}

const built = typeof __LEGIT_BUILD__ === 'undefined' ? undefined : __LEGIT_BUILD__;
const current = { version: built?.version ?? version(), commit: built?.commit ?? '' };

// A checkout's commit, read once in the background: nothing waits on it.
if (!built) {
  execFile('git', ['-C', root(), 'describe', '--always', '--abbrev=10', '--dirty=+changes', '--exclude=*'], { timeout: 10_000 }, (e, out) => {
    if (!e) current.commit = out.trim();
  });
}

/** The version and commit, such as "0.30.0 · ae97a6a1f2+changes" (no commit when unknown). */
export const buildName = () => (current.commit ? `${current.version} · ${current.commit}` : current.version);
