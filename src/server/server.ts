// Local HTTP server: JSON API, change notifications (SSE), and the UI.

import { createHash, randomBytes } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, extname, join, normalize, sep } from 'node:path';
import { fileBytes, fileContent, fileSizes, oldLines, precount, summarize } from './diff.ts';
import { imageType, renderKind } from '../shared/files.ts';
import { avatars } from './avatars.ts';
import './gh/mock/index.ts';
import { githubRoute, warmGithub } from './gh/routes.ts';
import { onGithubChange } from './gh/client.ts';
import { ghRepos } from './gh/context.ts';
import {
  checkoutRemote, createBranch, deleteBranch, deleteRemoteBranch, deletedBranches, remoteBranches, renameBranch, restoreBranch,
  deleteBranches, deleteRemoteBranches, localBranches, remotes, setUpstream, unsetUpstream,
} from './branches.ts';
import { stash, stashApply, stashDrop, stashPop, stashes } from './stash.ts';
import { discard, discarded, restoreDiscarded } from './discard.ts';
import { cancelEdit, editChanges, finishEdit, startEdit } from './edit.ts';
import { displaySettings, globalSettingsFile, effectiveSettings, readSettings, repoSettingsFile, saveSettings } from './settings.ts';
import { grammarFiles, grammarProblems, syntaxes, zedGrammars } from './syntax.ts';
import { openInZed, openUrl } from './editor.ts';
import { generatedPaths } from './generated.ts';
import { Git, GitError, fromUtf8 } from './git.ts';
import { buildName } from './build.ts';
import { log, logText } from './log.ts';
import { profiled, serverTiming, watch } from './profile.ts';
import { branchCommits, cherryPick, copyTo } from './pick.ts';
import { onProgress } from './progress.ts';
import { KnownIgnored, type TreeWatch, foldPaths, watchTree } from './watch.ts';
import { folderState, unwatchWork, watchWork, workChanged } from './work.ts';
import {
  abortOp, conflictDiff, continueOp, editConflictLine, fetchRemote, markResolved, mergeBranch, resolveBlock, resolveSubmodule, unresolveBlock, pull, rebaseBranch, rebuildBranch, rebuildPlan,
} from './sync.ts';
import { addWorktree, fallbackWorktrees, findWorktree, removeWorktree, worktrees } from './worktrees.ts';
import { cloneInfo, cloneRepo, cloned } from './clone.ts';
import { checkoutPr } from './gh/checkout.ts';
import type { CommitDiff, FileContents, RepoGone, RepoState, SettingsInfo } from '../shared/types.ts';
import type { Repo } from './repo.ts';
import { submoduleGitDir, subDir } from './submodules.ts';
import { submoduleLog, submodulePaths } from './submodules.ts';

/** The folder of the repository checked out at `pathU` (a UTF-8 path under the root), or why it can't be opened. */
async function checkedOutSubmodule(git: Git, pathU: unknown): Promise<string> {
  const path = typeof pathU === 'string' ? fromUtf8(pathU) : '';
  if (!path || path.startsWith('/') || path.split('/').some((p) => p === '' || p === '.' || p === '..' || p === '.git')) {
    throw new GitError(`${String(pathU)} isn't a submodule here.`);
  }
  if (!(await submoduleGitDir(git, path))) throw new GitError(`${pathU} isn't checked out here, so it can't be opened.`);
  const dir = subDir(git, path);
  // It's a repository of its own, not a folder of this one's.
  const sub = await Git.open(dir).catch(() => null);
  if (sub?.root !== (await realpath(dir).catch(() => dir))) throw new GitError(`${pathU} isn't a repository of its own.`);
  return sub.root;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  // web-tree-sitter compiles its runtime while it downloads only when served as this; otherwise it fetches it again.
  '.wasm': 'application/wasm',
};

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

export interface ServeOpts {
  port: number;
  /** Directory with the built UI. */
  dist: string;
  /** Vite dev middleware, when running in dev mode. */
  dev?: Middleware;
  /** Serve another worktree of the repository, returning its URL (the browser version; the app switches its window itself). */
  open?: (path: string) => Promise<string>;
  /** Called once the worktree is gone (see `Repo.gone`) and no page has been left on it for a moment. */
  onGone?: () => void;
}

/** A request that makes no sense (a body that isn't JSON): answered 400, not as a failure of ours. */
class BadRequest extends Error {}

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        done(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        fail(new BadRequest(`The request's body isn't JSON: ${e instanceof Error ? e.message : e}`));
      }
    });
    req.on('error', fail);
  });
}

/** `etag`: the body never changes under it, so the page may keep it and ask again with the tag (see `unchanged`). */
function send(res: ServerResponse, status: number, body: unknown, etag?: string) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...(etag ? { 'cache-control': 'private, no-cache', etag } : { 'cache-control': 'no-store' }) });
  res.end(data);
}

/** The page already has the response tagged `etag`: tell it so (304), and it shows its own copy. */
function unchanged(req: IncomingMessage, res: ServerResponse, etag: string | undefined): boolean {
  if (!etag || req.headers['if-none-match'] !== etag) return false;
  res.writeHead(304, { 'cache-control': 'private, no-cache', etag });
  res.end();
  return true;
}

/** Diff keys (see `Repo.diff`): a commit, a stash, a working-tree snapshot, a squash's result, or between two commits. */
const KEY = String.raw`(s?[0-9a-f]{40,64}|w\d+|q[0-9a-f]{40,64}(?:[-.][0-9a-f]{40,64})*|r[0-9a-f]{40,64}-[0-9a-f]{40,64}(?:-[0-9a-f]{40,64}-[0-9a-f]{40,64})?)`;
const DIFF = new RegExp(`^/api/diff/${KEY}$`);
const DIFF_FILES = new RegExp(`^/api/diff/${KEY}/files$`);
const DIFF_OLD = new RegExp(`^/api/diff/${KEY}/old$`);
const DIFF_IMAGE = new RegExp(`^/api/diff/${KEY}/image$`);
const DIFF_TEXT = new RegExp(`^/api/diff/${KEY}/text$`);
/** Files bigger than this aren't rendered: a table shows some of its rows, but a document's laid out whole (a slice a frame). */
const MAX_TEXT = 5 * 1024 * 1024;
const MAX_DOCUMENT = 1024 * 1024;
/** A diff key whose content never changes (a commit's, a stash's or a squash's), unlike a working-tree snapshot's. */
const fixedKey = (key: string) => !/^w\d+$/.test(key);
/** Images bigger than this aren't shown. */
const MAX_IMAGE = 50 * 1024 * 1024;
/** Summaries kept, and how much of their JSON in all. */
const MAX_SUMMARIES = 100;
const MAX_SUMMARY_BYTES = 16 * 1024 * 1024;
/** What's left of them once no page has shown the repository for `IDLE_MS` (see `Repo.trim`). */
const IDLE_SUMMARIES = 20;
const IDLE_SUMMARY_BYTES = 2 * 1024 * 1024;
const IDLE_MS = 60_000;
/**
 * The state worked out ahead for a page coming back (see `ahead`): once things are quiet this long, and not more
 * often than every `AHEAD_EVERY`, twice as long after each time (files changing now and then in a repository
 * nobody looks at don't keep it busy), up to `AHEAD_MAX`.
 */
const AHEAD_QUIET = 1000;
const AHEAD_EVERY = 10_000;
const AHEAD_MAX = 30 * 60_000;

/** Most changed paths checked for being ignored at once; past that, their folders are (see `foldPaths`). */
const MAX_CHECKED = 2000;
/** How soon after a file changes uncommitted changes are looked at again (an editor's save is over by then). */
const FIRST_LOOK = 60;

/** Reads that never take the index lock, so they never get in the way of the user's git. */
const NO_LOCKS = { GIT_OPTIONAL_LOCKS: '0' };

/** Which of `paths` (relative to the root) git ignores; a folder holding a tracked file isn't. Asks a fresh git, so it knows the current rules. */
async function ignored(git: Git, paths: string[]): Promise<Set<string> | null> {
  const r = await git.run(['check-ignore', '-z', '--stdin'], { input: paths.join('\0') + '\0', env: NO_LOCKS, allowFail: true }).catch(() => null);
  // 1: none is.
  return r?.code === 0 || r?.code === 1 ? new Set(r.out.toString('utf8').split('\0')) : null;
}

/** Folders whose state (`folderState`) is kept, at most; past that, it starts again. */
const MAX_FOLDER_STATES = 100;

/** Changes in a folder a .gitignore (or info/exclude) governs may count, or not count, from now on. */
const IGNORE_RULES = /(^|\/)\.gitignore$/;
/** A nested repository's own git dir: nothing in it is a change to this one. */
const NESTED_GIT = /(^|[\\/])\.git([\\/]|$)/;
/** A submodule's (or nested repository's) own git dir, and its refs folders: what's checked out in it, watched. */
const SUB_GIT_DIRS = /^.+[\\/]\.git(?:[\\/]refs(?:[\\/].*)?)?$/;
/** What in such a git dir (in the folder, or in the modules folder of a git dir) changes what's checked out: its HEAD, index or refs. */
const SUB_GIT_STATE = /(?:^.+[\\/]\.git|(?:^|[\\/])modules[\\/].+)[\\/](?:HEAD|index|packed-refs|refs[\\/].+)$/;
/** Submodules' git dirs in a git dir's modules folder, without what's big and busy in them. */
const MODULES = /^modules(?:[\\/]|$)/;
const NOT_STATE = /[\\/](?:objects|logs|hooks|lfs|info|worktrees)(?:[\\/]|$)/;
/**
 * What in a git dir can't change what's uncommitted: objects, reflogs, and refs other than branches;
 * and the index, which work.ts checks itself (by its stat) before giving a look at it again.
 */
const NOT_WORK = /^(?:objects|logs|refs[\\/](?:remotes|tags|legit|worktree[\\/]legit)|FETCH_HEAD$|index(?:\.lock)?$)(?:[\\/]|$)/;
/** Operations that change only the index (staging): what's looked at after them is new by the index's stat, and stays so. */
const INDEX_ONLY = new Set(['/api/stage', '/api/unstage']);
/** Operations that never change what's uncommitted (a fetch moves remote-tracking refs only): what was looked at before stays good. */
const KEEPS_WORK = new Set(['/api/fetch']);

export function serve(repo: Repo, opts: ServeOpts): Promise<{ url: string; close: () => void }> {
  warmGithub(repo);
  watch();
  const clients = new Set<ServerResponse>();
  /** Summaries' JSON by settings and key, least recently used first. */
  const summaries = new Map<string, string>();
  const summarizing = new Map<string, Promise<string>>();
  let summaryBytes = 0;
  // Tags what never changes on this server (its diffs, under the same settings), so a page reloaded on it, as
  // the app's is on coming back to its repo, keeps what it loaded. Another server, or version, has another.
  const boot = randomBytes(8).toString('hex');

  // The worktree went (deleted or moved): nothing more runs for it. Requests get `RepoGone` (410), and
  // pages are told where to go instead. Checked as files change, as requests come and fail, and now and then.
  let gone: Promise<RepoGone> | null = null;
  const watchers: TreeWatch[] = [];
  const stopWatching = () => (unwatchWork(repo.git), watchers.splice(0).forEach((w) => w.stop()));
  const isGone = (): boolean => {
    if (gone) return true;
    if (!repo.gone()) return false;
    const { root } = repo.git;
    log(`${root} is gone: it was deleted or moved.`);
    stopWatching();
    clearInterval(checking);
    gone = (async (): Promise<RepoGone> => {
      const [to = null, ...or] = await fallbackWorktrees(repo).catch(() => []);
      const url = to && opts.open ? await opts.open(to).catch(() => undefined) : undefined;
      return { error: `${basename(root)} is gone: ${root} was deleted or moved.`, code: 'repo-gone', root, to, or, ...(url ? { url } : {}) };
    })();
    void gone.then((g) => {
      for (const c of clients) c.write(`event: gone\ndata: ${JSON.stringify(g)}\n\n`);
      leaveIfUnwatched();
    });
    return true;
  };
  const checking = setInterval(isGone, 3000).unref();
  let goneTimer: NodeJS.Timeout | undefined;
  let left = false;
  /** Once gone, with no page left watching for a moment (the pages went elsewhere), the server's done. */
  const leaveIfUnwatched = () => {
    if (!gone || clients.size || left) return;
    clearTimeout(goneTimer);
    goneTimer = setTimeout(() => {
      if (clients.size || left) return;
      left = true;
      opts.onGone?.();
    }, 2000);
  };

  // Tell the UI when refs or in-progress operations change (commits from a terminal, etc),
  // and, separately, when files or the index change (uncommitted changes).
  let timer: NodeJS.Timeout | undefined;
  const notify = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (isGone()) return;
      for (const c of clients) c.write('data: change\n\n');
    }, 60);
  };
  // Throttled rather than debounced, so a file that keeps changing still shows up; while changes keep
  // coming straight after each look (a build, an install), less and less often, down to every 2 s.
  // Changes only to ignored files (build output, node_modules) can't change what's uncommitted, so they don't count.
  let workTimer: NodeJS.Timeout | undefined;
  let workDelay = FIRST_LOOK;
  let workAt = 0;
  let changed = new Set<string>();
  let anyChange = false;
  const notifyWork = (path?: string) => {
    if (path === undefined) anyChange = true;
    else if (!anyChange && changed.add(path).size > MAX_CHECKED) {
      // So many (a build): their folders are checked instead, an ignored one holding nothing that counts.
      const folders = foldPaths(changed, MAX_CHECKED / 2);
      if (folders) changed = folders;
      else anyChange = true;
    }
    if (workTimer) return;
    const before = workDelay;
    workDelay = Date.now() - workAt < 100 ? Math.min(workDelay * 2, 2000) : FIRST_LOOK;
    // Noted once each time it happens: every look at uncommitted changes then may be slow to come.
    if (workDelay === 2000 && before < 2000) {
      const sample = path ?? [...changed][0];
      log(`Files keep changing${sample ? ` (${sample}, …)` : ''}: uncommitted changes are looked at again every 2s until they settle`);
    }
    workTimer = setTimeout(look, workDelay);
  };
  // One look at a time: on a machine a build keeps busy, a look's gits can take longer than the wait
  // between looks, and looks started over one another only slow each other down. Changes that come
  // meanwhile are looked at once it's over.
  let looking = false;
  let lookAgain = false;
  const look = async () => {
    workTimer = undefined;
    if (looking) return void (lookAgain = true);
    workAt = Date.now();
    const [paths, any] = [[...changed], anyChange];
    [changed, anyChange] = [new Set(), false];
    if (!clients.size || isGone()) return;
    looking = true;
    try {
      if ((any || !(await nothingShownChanged(paths))) && !gone) for (const c of clients) c.write('data: work\n\n');
    } finally {
      looking = false;
      if (lookAgain && !workTimer) workTimer = setTimeout(look, workDelay);
      lookAgain = false;
    }
  };
  /** Paths (and the folders above them) git ignores: changes in them are dropped as they come. */
  const quiet = new KnownIgnored();
  /** What's shown of folders the system said changed, as last looked at (see `nothingShownChanged`). */
  const folderStates = new Map<string, string>();
  /**
   * Changes at only `paths` can't have changed what's shown: each is ignored (and learnt, see `quiet`),
   * or is a folder in which what's shown is as it was when one was last said to change. A folder is
   * said to change, not a file in it, when the system lost track of what in it did (a build writing
   * files faster than it can say each): looked at with a status of that folder alone.
   */
  const nothingShownChanged = async (paths: string[]): Promise<boolean> => {
    if (!paths.length) return true;
    // Learnt ignored since they came (while another look asked).
    paths = paths.filter((p) => !quiet.has(p));
    if (!paths.length) return true;
    const era = quiet.now();
    // The folders they're in are asked about by the same git, to learn which hold nothing that counts.
    const folders = quiet.folders(paths);
    const set = await ignored(repo.git, [...paths, ...folders]);
    if (!set) return false;
    const rest = paths.filter((p) => !set.has(p));
    quiet.learn(paths.filter((p) => set.has(p)), set, era);
    if (!rest.length) return true;
    if (rest.length > 10) return false;
    const states = await Promise.all(
      rest.map(async (p) => ((await lstat(join(repo.git.root, p)).catch(() => null))?.isDirectory() ? folderState(repo.git, p) : null)),
    );
    if (folderStates.size > MAX_FOLDER_STATES) folderStates.clear();
    const same = rest.every((p, k) => states[k] !== null && folderStates.get(p) === states[k]);
    rest.forEach((p, k) => (states[k] === null ? folderStates.delete(p) : folderStates.set(p, states[k]!)));
    return same;
  };
  // Fetches and pushes say how far they've got, as a `progress` event.
  const stopProgress = onProgress((root, p) => {
    if (root !== repo.git.root) return;
    for (const c of clients) c.write(`event: progress\ndata: ${JSON.stringify(p)}\n\n`);
  });
  // GitHub said something else than what the page was last given (its pull requests, the notifications): a `github` event, naming it.
  const stopGithub = onGithubChange(async (what, base) => {
    if (!clients.size || isGone()) return;
    if (base && (await ghRepos(repo).catch(() => null))?.base !== base) return;
    for (const c of clients) c.write(`event: github\ndata: ${JSON.stringify(what)}\n\n`);
  });
  /** Counts every event the watches below see, ignored or not, and every request that may change something (see `ahead`). */
  let changes = 0;
  // Out of watches (too many folders for the system's limit): the page is told to look again whenever it's focused.
  let blind = false;
  const lost = (e: Error) => {
    unwatchWork(repo.git);
    if (isGone()) return;
    if (!blind) log(`Changes made outside legit won't show until the window is focused: ${e.message}`);
    blind = true;
    for (const c of clients) c.write('data: blind\n\n');
  };
  // Folders newly ignored, or no longer, are watched or not from then on.
  let rescanTimer: NodeJS.Timeout | undefined;
  const rescan = () => {
    quiet.forget();
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => tree.rescan(), 500);
  };
  // Uncommitted changes looked at before this can be given again until something changes (see work.ts).
  watchWork(repo.git);
  const tree = watchTree(
    repo.git.root,
    (rel) => !NESTED_GIT.test(rel) || SUB_GIT_DIRS.test(rel),
    (name) => {
      // In a folder git ignores (a build's target/, at any depth): nothing that can change what's shown.
      if (name && sep === '/' && quiet.has(name)) return;
      happened();
      workChanged(repo.git);
      if (name !== undefined && NESTED_GIT.test(name)) {
        // A submodule's commit or checkout changing changes how it shows here (another repository's doesn't).
        if (SUB_GIT_STATE.test(name) && !name.endsWith('.lock')) {
          const at = name.split(/[\\/]\.git(?:[\\/]|$)/)[0];
          void submodulePaths(repo.git).then((subs) => subs.has(fromUtf8(at)) && notifyWork(sep === '/' ? at : undefined), () => {});
        }
        return;
      }
      notifyWork(name && sep === '/' ? name : undefined);
      if (name && IGNORE_RULES.test(name)) rescan();
    },
    lost,
    // Ignored folders (node_modules, build output) aren't watched: nothing in them counts, and they can be huge and busy.
    async (rels) => (await ignored(repo.git, rels)) ?? new Set(),
  );
  watchers.push(tree);
  const relevant = /^(HEAD|ORIG_HEAD|packed-refs|refs[\\/]|rebase-|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|legit-stash$)/;
  const dirs = [...new Set([repo.git.gitDir, repo.git.commonDir])];
  for (const d of dirs) {
    watchers.push(
      watchTree(
        d,
        (rel) => /^(refs|rebase-merge|rebase-apply|info)(\/|$)/.test(rel) || (MODULES.test(rel) && !NOT_STATE.test(rel)),
        (name = '') => {
          happened();
          // Objects, reflogs and refs other than branches change nothing uncommitted.
          if (!NOT_WORK.test(name)) workChanged(repo.git);
          // A pull request fetched to be read (gh/prdiff.ts) changes nothing shown.
          if (name.endsWith('.lock') || /^refs[\\/]worktree[\\/]legit[\\/]pull[\\/]/.test(name)) return;
          if (MODULES.test(name)) {
            if (SUB_GIT_STATE.test(name) && !NOT_STATE.test(name)) notifyWork(undefined);
          } else if (relevant.test(name)) notify();
          else if (name === 'index') {
            // A file in an ignored folder may be tracked now (`git add -f`).
            void repo.git.indexEntries().then(
              (es) => (es ? quiet.keepUntracked(es.map((e) => e.path)) : quiet.forget()),
              () => quiet.forget(),
            );
            notifyWork(undefined);
          }
          else if (/^info([\\/]exclude)?$/.test(name)) rescan();
        },
        lost,
      ),
    );
  }

  // The state a page asks for first, worked out ahead: as the server starts (while the window opens, or the
  // browser, and the page loads) and a moment after its pages have left (the app keeps the server for coming
  // back). It's handed out only if nothing happened since it began (`changes`), and the watches still work;
  // otherwise the state is worked out afresh, as it always is once a page is there.
  let ahead: { changes: number; state: Promise<RepoState | null> } | null = null;
  let aheadTimer: NodeJS.Timeout | undefined;
  let aheadAt = 0;
  let aheadEvery = AHEAD_EVERY;
  const workAhead = () => {
    aheadTimer = undefined;
    if (clients.size || gone || blind) return;
    if (aheadAt) aheadEvery = Math.min(aheadEvery * 2, AHEAD_MAX);
    aheadAt = Date.now();
    ahead = { changes, state: repo.state().catch(() => null) };
    // And the diff of the commit a page shows first (unless it had another selected): HEAD's, which never changes.
    void repo.git.headState().then(async ({ head }) => head && (await summary(await repo.diff(head)))).catch(() => {});
  };
  /** Again once things have been quiet for a moment, and not more often than every `aheadEvery`. */
  const aheadSoon = () => {
    clearTimeout(aheadTimer);
    aheadTimer = setTimeout(workAhead, Math.max(AHEAD_QUIET, aheadAt + aheadEvery - Date.now())).unref();
  };
  /** A page has been on this server: only then is the state worked out again, for one coming back. */
  let shown = false;
  function happened() {
    changes++;
    if (shown && !clients.size && !gone) aheadSoon();
  }
  /** What the page asking now can be given, if anything: the state worked out ahead, if it's still how things are. */
  async function takeAhead(): Promise<RepoState | null> {
    const a = ahead;
    ahead = null;
    clearTimeout(aheadTimer);
    if (!a || a.changes !== changes || blind) return null;
    const state = await a.state;
    if (a.changes !== changes || blind || !state) return null;
    given = changes;
    return state;
  }
  /**
   * `changes` when a state worked out ahead was last given out. What happened since, a page that wasn't watching
   * yet is told about once it is: a change made just before (the watches hear of it a moment later) shows.
   */
  let given: number | null = null;
  workAhead();

  const ops: Record<string, (body: any) => Promise<unknown>> = {
    edit: (b) => repo.edit(b),
    split: (b) => repo.split(b),
    removeChanges: (b) => repo.removeChanges(b),
    editLine: (b) => repo.editLine(b),
    squash: (b) => repo.squash(b),
    reorder: (b) => repo.reorder(b),
    drop: (b) => repo.drop(b),
    undo: () => repo.undo(),
    redo: () => repo.redo(),
    restore: (b) => repo.restore(b),
    switch: (b) => repo.switchBranch(b),
    push: (b) => repo.push(b),
    stage: (b) => repo.stage(b),
    unstage: (b) => repo.unstage(b),
    commit: (b) => repo.commit(b),
    uncommit: () => repo.uncommit(),
    fetch: (b) => fetchRemote(repo, b ?? {}),
    pull: (b) => pull(repo, b),
    merge: (b) => mergeBranch(repo, b),
    rebase: (b) => rebaseBranch(repo, b),
    rebuild: (b) => rebuildBranch(repo, b),
    cherryPick: (b) => cherryPick(repo, b),
    copyTo: (b) => copyTo(repo, b),
    resolve: (b) => markResolved(repo, b),
    resolveBlock: (b) => resolveBlock(repo, b),
    editConflictLine: (b) => editConflictLine(repo, b),
    resolveSubmodule: (b) => resolveSubmodule(repo, b),
    unresolveBlock: (b) => unresolveBlock(repo, b),
    continue: () => continueOp(repo),
    abort: () => abortOp(repo),
    editStart: (b) => startEdit(repo, b),
    editFinish: () => finishEdit(repo),
    editCancel: () => cancelEdit(repo),
    createBranch: (b) => createBranch(repo, b),
    renameBranch: (b) => renameBranch(repo, b),
    deleteBranch: (b) => deleteBranch(repo, b),
    deleteRemoteBranch: (b) => deleteRemoteBranch(repo, b),
    deleteBranches: (b) => deleteBranches(repo, b),
    deleteRemoteBranches: (b) => deleteRemoteBranches(repo, b),
    restoreBranch: (b) => restoreBranch(repo, b),
    checkoutRemote: (b) => checkoutRemote(repo, b),
    checkoutPr: (b) => checkoutPr(repo, b),
    setUpstream: (b) => setUpstream(repo, b),
    unsetUpstream: (b) => unsetUpstream(repo, b),
    addWorktree: (b) => addWorktree(repo, b),
    removeWorktree: (b) => removeWorktree(repo, b, opts.open),
    openWorktree: async (b) => {
      if (!opts.open) throw new GitError('Switching worktree is done by the app here.');
      return { url: await opts.open((await findWorktree(repo, b.path)).path) };
    },
    openSubmodule: async (b) => {
      if (!opts.open) throw new GitError('Opening a submodule is done by the app here.');
      return { url: await opts.open(await checkedOutSubmodule(repo.git, b.path)) };
    },
    clone: (b) => cloneRepo(repo, b),
    openClone: async (b) => {
      if (!opts.open) throw new GitError('Switching repository is done by the app here.');
      if (!cloned.has(b.path)) throw new GitError(`${b.path} wasn't cloned here.`);
      return { url: await opts.open(b.path) };
    },
    stash: () => stash(repo),
    stashApply: (b) => stashApply(repo, b),
    stashPop: (b) => stashPop(repo, b),
    stashDrop: (b) => stashDrop(repo, b),
    discard: (b) => discard(repo, b),
    restoreDiscarded: (b) => restoreDiscarded(repo, b),
    // Diffs' summaries say which files are collapsed and how they're highlighted: work them out again.
    saveSettings: async (b) => {
      const s = await saveSettings(repo.git, b);
      summaries.clear();
      summaryBytes = 0;
      return s;
    },
  };

  let origin = '';

  /**
   * The settings summaries depend on, and a tag for them. Read each time (it's quick), so settings
   * changed elsewhere (by hand, or on another repo's server for all repos) apply here too.
   */
  async function summarySettings() {
    const settings = await effectiveSettings(repo.git);
    return { settings, tag: createHash('sha1').update(JSON.stringify(settings)).digest('hex').slice(0, 16) };
  }

  /** A diff's summary as JSON, cached by key and settings (commit SHAs and snapshot keys never change content). */
  async function summary(d: CommitDiff, current?: Awaited<ReturnType<typeof summarySettings>>): Promise<string> {
    const { settings, tag } = current ?? (await summarySettings());
    const key = `${tag}:${d.sha}`;
    const json = summaries.get(key);
    if (json) {
      summaries.delete(key);
      summaries.set(key, json);
      return json;
    }
    // Asked for again while it's worked out (a page reloaded meanwhile): worked out once.
    let p = summarizing.get(key);
    if (!p) {
      p = summaryOf(d, key, settings).finally(() => summarizing.delete(key));
      summarizing.set(key, p);
    }
    return p;
  }

  async function summaryOf(d: CommitDiff, key: string, settings: Awaited<ReturnType<typeof summarySettings>>['settings']): Promise<string> {
    const work = /^w\d+$/.test(d.sha);
    const paths = d.files.map((f) => f.path);
    // A squash's attributes are its newest commit's, a range's its new side's.
    const source = work ? null : d.sha.replace(/^[sqr]/, '').split(/[-.]/)[0];
    const [generated, sizes] = await Promise.all([generatedPaths(repo.git, source, paths, settings.collapse), fileSizes(repo.git, d), precount(d)]);
    const s = summarize(d, generated, syntaxes(settings.syntax, paths));
    for (const [k, size] of sizes) Object.assign(s.files[k], size);
    // A snapshot's key changes with any file: the UI keeps what it loaded of the others by their tokens.
    if (work) s.files.forEach((f, k) => (f.token = d.files[k].token));
    const json = JSON.stringify(s);
    if (summaries.has(key)) return json;
    summaries.set(key, json);
    summaryBytes += json.length;
    evictSummaries(MAX_SUMMARIES, MAX_SUMMARY_BYTES, key);
    return json;
  }

  /** Drop summaries, least recently used first, down to `max` of them and `budget` bytes, but never `keep`'s. */
  function evictSummaries(max: number, budget: number, keep: string | undefined) {
    for (const [k, v] of summaries) {
      if (summaries.size <= max && summaryBytes <= budget) break;
      if (k === keep) continue;
      summaries.delete(k);
      summaryBytes -= v.length;
    }
  }

  // With no page on it for a while (the app's window shows another repository, and keeps this server
  // for coming back), most of what's cached goes: coming back needs what was on screen, not every diff seen.
  let idleTimer: NodeJS.Timeout | undefined;
  const idleSoon = () => {
    clearTimeout(idleTimer);
    if (clients.size) return;
    idleTimer = setTimeout(() => {
      if (clients.size) return;
      repo.trim();
      evictSummaries(IDLE_SUMMARIES, IDLE_SUMMARY_BYTES, [...summaries.keys()].at(-1));
    }, IDLE_MS).unref();
  };

  async function api(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams) {
    if (path === '/api/logs') return send(res, 200, JSON.stringify({ build: buildName(), log: logText() }));
    if (isGone()) {
      if (path !== '/api/events') return send(res, 410, await gone);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`event: gone\ndata: ${JSON.stringify(await gone)}\n\n`);
      clients.add(res);
      clearTimeout(idleTimer);
      req.on('close', () => (clients.delete(res), leaveIfUnwatched(), idleSoon()));
      return;
    }
    if (path === '/api/state') return send(res, 200, (await takeAhead()) ?? (await repo.state()));
    if (path === '/api/commits') return send(res, 200, await repo.commitList());
    if (path === '/api/backups') return send(res, 200, await repo.backups());
    if (path === '/api/discarded') return send(res, 200, await discarded(repo.git));
    // Counts that take long come with `?wait=1`, asked for once the list shows (see `localBranches`).
    if (path === '/api/branches') return send(res, 200, await localBranches(repo, query.get('wait') === '1' ? Infinity : 250));
    if (path === '/api/branches/remote') return send(res, 200, await remoteBranches(repo, query.get('all') === '1'));
    if (path === '/api/branches/commits') return send(res, 200, await branchCommits(repo, query.get('branch') ?? ''));
    if (path === '/api/branches/deleted') return send(res, 200, await deletedBranches(repo));
    if (path === '/api/rebuild/plan') {
      return send(res, 200, await rebuildPlan(repo, { branch: query.get('branch'), shas: (query.get('shas') ?? '').split(',').filter(Boolean) }));
    }
    if (path === '/api/remotes') return send(res, 200, await remotes(repo));
    if (path === '/api/worktrees') return send(res, 200, await worktrees(repo));
    if (path === '/api/clone/info') return send(res, 200, await cloneInfo(repo));
    if (path === '/api/stashes') return send(res, 200, await stashes(repo.git));
    if (path === '/api/submodule') return send(res, 200, await submoduleLog(repo.git, query.get('path') ?? '', query.get('old'), query.get('new')));
    if (path === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(blind ? 'data: blind\n\n' : ': hi\n\n');
      clients.add(res);
      clearTimeout(idleTimer);
      shown = true;
      aheadEvery = AHEAD_EVERY;
      if (given !== null && given !== changes) res.write('data: work\n\n');
      given = null;
      req.on('close', () => {
        clients.delete(res);
        leaveIfUnwatched();
        if (!clients.size && !gone) aheadSoon();
        idleSoon();
      });
      return;
    }
    if (path === '/api/avatars' && req.method === 'POST') {
      if (req.headers['x-legit'] !== '1') return send(res, 403, { error: 'Forbidden' });
      const { emails } = await readBody(req);
      return send(res, 200, await avatars(repo.git, Array.isArray(emails) ? emails.slice(0, 2000) : []));
    }
    // /api/gh/<name>: GitHub, through server/gh/routes.ts.
    const gh = /^\/api\/gh\/(\w+)$/.exec(path)?.[1];
    if (gh) {
      if (req.method === 'POST' && req.headers['x-legit'] !== '1') return send(res, 403, { error: 'Forbidden' });
      return send(res, 200, (await githubRoute(repo, req.method ?? 'GET', gh, req.method === 'POST' ? await readBody(req) : query)) ?? null);
    }
    if (path === '/api/work') {
      const changes = await repo.work();
      // The same diff with only what's staged changed keeps its id, so the UI keeps its view of it.
      const content = createHash('sha1').update(changes.files.map((f) => `${f.path}\0${f.token}`).join('\0')).digest('hex');
      return send(res, 200, `{"changes":${await summary(changes)},"content":"${content}"}`);
    }
    if (path === '/api/conflict') return send(res, 200, await summary(await conflictDiff(repo)));
    if (path === '/api/editing') return send(res, 200, await summary(await editChanges(repo, query.get('whole') === '1')));
    if (path === '/api/locate') return send(res, 200, await repo.locate(query.get('rev') ?? ''));
    const older = /^\/api\/older\/([0-9a-f]{40,64})$/.exec(path);
    if (older) return send(res, 200, await repo.older(older[1], query.get('pushed') === '1', Number(query.get('n') ?? undefined)));
    const merged = /^\/api\/merged\/([0-9a-f]{40,64})$/.exec(path);
    if (merged) return send(res, 200, await repo.merged(merged[1]));
    const diff = DIFF.exec(path);
    if (diff) {
      const current = await summarySettings();
      // Then the summary changes only with the settings.
      const etag = fixedKey(diff[1]) ? `"${boot}.${current.tag}"` : undefined;
      if (unchanged(req, res, etag)) return;
      return send(res, 200, await summary(await repo.diff(diff[1]), current), etag);
    }
    // /api/diff/<sha>/files?i=0,1,2: contents of some files, loaded as they scroll into view.
    const files = DIFF_FILES.exec(path);
    if (files) {
      const etag = fixedKey(files[1]) ? `"${boot}"` : undefined;
      if (unchanged(req, res, etag)) return;
      const d = await repo.diff(files[1]);
      const out: FileContents = {};
      for (const i of (query.get('i') ?? '').split(',').map(Number)) {
        if (Number.isInteger(i) && d.files[i]) out[i] = fileContent(d.files[i]);
      }
      return send(res, 200, out, etag);
    }
    // /api/diff/<sha>/old?i=3: a modified file's old version, to show the lines between its hunks.
    const old = DIFF_OLD.exec(path);
    if (old) {
      const etag = fixedKey(old[1]) ? `"${boot}"` : undefined;
      if (unchanged(req, res, etag)) return;
      const f = (await repo.diff(old[1])).files[Number(query.get('i'))];
      if (!f) return send(res, 404, { error: 'Not found' });
      return send(res, 200, await oldLines(repo.git, f), etag);
    }
    // /api/diff/<sha>/text?i=3&side=new: a file's whole text as it was or is (as text/plain), to show it rendered.
    const whole = DIFF_TEXT.exec(path);
    if (whole) {
      const side = query.get('side') === 'old' ? 'old' : 'new';
      const etag = fixedKey(whole[1]) ? `"${boot}"` : undefined;
      if (unchanged(req, res, etag)) return;
      const f = (await repo.diff(whole[1])).files[Number(query.get('i'))];
      const data = f && !f.binary ? await fileBytes(repo.git, f, side) : null;
      if (!data) return send(res, 404, { error: 'Not found' });
      if (data.length > (renderKind(f.path) === 'markdown' ? MAX_DOCUMENT : MAX_TEXT)) return send(res, 413, { error: 'Too big to render' });
      // The bytes as they are: decoded by the page, never escaped into JSON and parsed out of it.
      const cache = etag ? { 'cache-control': 'private, no-cache', etag } : { 'cache-control': 'no-store' };
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', ...cache });
      return void res.end(data);
    }
    // /api/diff/<sha>/image?i=3&side=old: an image file as it was or is, for an <img> of this page only.
    const image = DIFF_IMAGE.exec(path);
    if (image) {
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') return send(res, 403, { error: 'Forbidden' });
      const f = (await repo.diff(image[1])).files[Number(query.get('i'))];
      const type = f && imageType(f.path);
      if (!type) return send(res, 404, { error: 'Not found' });
      const data = await fileBytes(repo.git, f, query.get('side') === 'old' ? 'old' : 'new');
      if (!data) return send(res, 404, { error: 'Not found' });
      if (data.length > MAX_IMAGE) return send(res, 413, { error: 'Too big to show' });
      res.writeHead(200, {
        'content-type': type,
        // Commits and stashes never change; working-tree snapshots' files might.
        'cache-control': /^w\d+$/.test(image[1]) ? 'no-store' : 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
        // An SVG opened on its own runs no script and loads nothing.
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      });
      return res.end(data);
    }
    if (path === '/api/display') return send(res, 200, displaySettings(await readSettings(repo.git)));
    if (path === '/api/settings') {
      const s = await readSettings(repo.git);
      const [grammars, problems] = await Promise.all([
        zedGrammars(),
        grammarProblems(repo.git, [...s.global.syntax, ...s.repo.syntax]),
      ]);
      const info: SettingsInfo = { ...s, files: { repo: repoSettingsFile(repo.git), global: globalSettingsFile() }, grammars, problems };
      return send(res, 200, info);
    }
    // /api/grammar?name=ullbc&part=wasm|highlights: a grammar the syntax highlighting rules use.
    if (path === '/api/grammar') {
      const g = await grammarFiles(repo.git, (await effectiveSettings(repo.git)).syntax, query.get('name') ?? '');
      if (query.get('part') === 'wasm') {
        res.writeHead(200, { 'content-type': 'application/wasm', 'cache-control': 'no-store' });
        return res.end(g.wasm);
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(g.highlights);
    }
    if (path === '/api/open' && req.method === 'POST') {
      if (req.headers['x-legit'] !== '1') return send(res, 403, { error: 'Forbidden' });
      const { path: file, line } = await readBody(req);
      if (typeof file !== 'string') return send(res, 400, { error: 'Missing path' });
      await openInZed(repo.git.root, file, typeof line === 'number' ? line : undefined);
      return send(res, 200, {});
    }
    if (path === '/api/open-url' && req.method === 'POST') {
      if (req.headers['x-legit'] !== '1') return send(res, 403, { error: 'Forbidden' });
      const { url: link } = await readBody(req);
      if (typeof link !== 'string') return send(res, 400, { error: 'Missing url' });
      await openUrl(link);
      return send(res, 200, {});
    }
    const op = /^\/api\/(\w+)$/.exec(path)?.[1];
    // Its own, not one every object has (`constructor`, `toString`).
    if (op && Object.hasOwn(ops, op) && req.method === 'POST') {
      // A custom header can't be sent cross-origin without a CORS preflight, which we never grant.
      if (req.headers['x-legit'] !== '1') return send(res, 403, { error: 'Forbidden' });
      return send(res, 200, await ops[op](await readBody(req)));
    }
    send(res, 404, { error: 'Not found' });
  }

  async function staticFile(res: ServerResponse, path: string) {
    const file = normalize(join(opts.dist, path === '/' ? 'index.html' : path));
    if (!file.startsWith(opts.dist)) return send(res, 404, { error: 'Not found' });
    try {
      const data = await readFile(file);
      const immutable = path.startsWith('/assets/');
      res.writeHead(200, {
        'content-type': MIME[extname(file)] ?? 'application/octet-stream',
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      });
      res.end(data);
    } catch {
      send(res, 404, { error: 'Not found' });
    }
  }

  const server = createServer(async (req, res) => {
    // Only answer requests addressed to us (guards against DNS rebinding).
    if (req.headers.host !== origin) return send(res, 403, { error: 'Forbidden' });
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    // What it does may change what the state worked out ahead says.
    if (req.method !== 'GET') changes++;
    if (path === '/' && !isGone()) warmGithub(repo);
    // What's uncommitted, as looked at before an operation or while it runs, isn't given again after it.
    const changing = req.method === 'POST' && !KEEPS_WORK.has(path);
    if (changing) workChanged(repo.git);
    try {
      if (path.startsWith('/api/') && path !== '/api/events' && path !== '/api/logs') {
        await profiled(`${req.method} ${path}${url.search}`, (t) => {
          // Each response says how long the server took over it, for the page's log to compare with its own wait.
          const writeHead = res.writeHead;
          res.writeHead = function (this: ServerResponse, ...args: Parameters<typeof writeHead>) {
            if (!res.headersSent) res.setHeader('server-timing', serverTiming(t));
            return writeHead.apply(this, args);
          } as typeof writeHead;
          return api(req, res, path, url.searchParams);
        });
      } else if (path.startsWith('/api/')) await api(req, res, path, url.searchParams);
      else if (opts.dev) opts.dev(req, res, () => send(res, 404, { error: 'Not found' }));
      else await staticFile(res, path);
    } catch (e) {
      // Whatever failed, the reason is that it's gone.
      if (path.startsWith('/api/') && isGone()) return send(res, 410, await gone);
      if (e instanceof BadRequest) return send(res, 400, { error: e.message });
      const known = e instanceof GitError;
      log(`${req.method} ${path}${url.search}:`, known ? e.message : e);
      send(res, known ? 409 : 500, { error: e instanceof Error ? e.message : String(e), ...(known && e.code ? { code: e.code } : {}) });
    } finally {
      if (changing && !INDEX_ONLY.has(path)) workChanged(repo.git);
    }
  });

  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(opts.port, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : opts.port;
      origin = `127.0.0.1:${port}`;
      done({
        url: `http://${origin}/`,
        close: () => {
          stopWatching();
          clearTimeout(rescanTimer);
          clearInterval(checking);
          clearTimeout(goneTimer);
          clearTimeout(aheadTimer);
          clearTimeout(idleTimer);
          stopProgress();
          stopGithub();
          for (const c of clients) c.end();
          server.close();
        },
      });
    });
  });
}
