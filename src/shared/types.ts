// Types shared between the server and the UI.

export interface Person {
  name: string;
  email: string;
}

export interface CommitInfo {
  sha: string;
  subject: string;
  /** Message body without the subject line and without Co-authored-by trailers. */
  body: string;
  coauthors: Person[];
  author: Person & { time: number };
  /** Reachable from a remote-tracking branch: rewriting it will need a force-push. */
  pushed: boolean;
  /** Merge commits (and anything below them) can't be rewritten. */
  editable: boolean;
  merge: boolean;
  /** Listed under a merge (the SHA) as one of the commits it brought in. */
  side?: string;
}

/** A page of history past what `RepoState.commits` lists. */
export interface OlderCommits {
  commits: CommitInfo[];
  more: boolean;
}

/** Where a commit asked for by name sits: `index` along HEAD's first-parent history (0 is HEAD), or why it isn't listed. */
export interface LocatedCommit {
  sha: string;
  index: number | null;
  /** When `index` is null: a merge brought it in, or HEAD doesn't have it at all. */
  merged: boolean;
}

/** The commits a merge brought in (at most a few hundred of `total`). */
export interface MergedCommits {
  commits: CommitInfo[];
  total: number;
}

export interface RepoState {
  root: string;
  name: string;
  /** Branch name, or null when HEAD is detached. */
  branch: string | null;
  head: string | null;
  /** Newest first. */
  commits: CommitInfo[];
  /** Why history can't be edited right now (e.g. a rebase is in progress). */
  blocked: string | null;
  canUndo: boolean;
  canRedo: boolean;
  /** Uncommitted changes, counted in files. */
  work: { staged: number; unstaged: number; untracked: number };
  /** Where the current branch pushes to; null when detached or there's no remote. */
  push: PushInfo | null;
  /** `owner/repo` on GitHub that `#123` links to: `upstream`'s, else the one the push remote (or origin) is a fork of, else that one; null if not on GitHub. */
  github: string | null;
  /** `owner/repo` on GitHub the branch's commits are pushed to (or origin's), for links to code. */
  githubPush: string | null;
  /** When this repo last fetched (ms since epoch), from any tool; null if never. */
  fetchedAt: number | null;
  /** A merge, rebase, cherry-pick or revert that stopped halfway (on conflicts, usually). */
  conflict: Conflict | null;
  /** Changes legit stashed when leaving this branch, which can be brought back. */
  stashed: StashEntry | null;
  /** The default branch to rebase onto (see server/base.ts); null when on it, detached, or there's none. */
  base: BaseBranch | null;
  /** The `upstream` remote's default branch, when it has commits both HEAD and `base` lack (a fork's original moved on). */
  upstreamBase: BaseBranch | null;
}

export interface BaseBranch {
  /** As the rebase takes it: "main", or "origin/main". */
  name: string;
  /** Commits it has that HEAD doesn't: a rebase would change something. */
  behind: number;
}

export interface PushInfo {
  remote: string;
  /** Branch on the remote. */
  branch: string;
  /** No upstream yet (or it was deleted): pushing publishes the branch. */
  publish: boolean;
  /** Commits only here / only on the remote, as of the last fetch. */
  ahead: number;
  behind: number;
  /**
   * Diverged because commits that were pushed got rewritten here (the upstream's tip was once
   * part of this branch), so a force push is what's wanted; otherwise the remote has new
   * commits, and pulling is.
   */
  rewritten: boolean;
  /** The remote branch's tip as last fetched; null when publishing. A force push overwrites exactly this. */
  tip: string | null;
  /** A fork's pull request checked out with no remote to push to (its `owner:branch`): nothing is offered. */
  foreign?: string;
}

export type LineKind = ' ' | '+' | '-';

export interface DiffLine {
  t: LineKind;
  s: string;
  /** Index among the file's changed lines; present on '+' and '-' lines only. */
  i?: number;
  /** Old / new line numbers. */
  o?: number;
  n?: number;
  /** Line has no trailing newline. */
  eof?: boolean;
}

export interface Hunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  /** R: renamed from `oldPath` (C: copied from it), with the content changes in `hunks`. */
  status: 'A' | 'M' | 'D' | 'T' | 'R' | 'C';
  oldPath?: string;
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  binary: boolean;
  /** Individual lines can be selected (regular text file). */
  partial: boolean;
  /** Untracked file (working-tree changes only). */
  untracked?: boolean;
  /** Identifies this exact version of the file's diff (working-tree changes only). */
  token?: string;
  /** Uncommitted changes: whether the file's changes are staged (its checkbox). */
  stage?: 'all' | 'some' | 'none';
  /** Uncommitted changes: the changed lines that are staged (index 0 for a file without lines). */
  staged?: number[];
  /** Uncommitted changes: lines whose staged version is neither HEAD's nor the file's (edited again after staging). */
  mixed?: number[];
  /** Uncommitted changes: the index differs in a way no line shows. */
  unshown?: string;
  /** The conflict view: the file is still conflicted (unmerged). */
  conflicted?: boolean;
  /**
   * A submodule (a gitlink, mode 160000) on either side, or an untracked nested repository: what
   * commit it points at on each side, and what's going on inside it. Its patch ("Subproject commit
   * …" lines) is kept in `hunks`, but it's shown, picked and staged as a whole only.
   */
  submodule?: SubmoduleChange;
  hunks: Hunk[];
  added: number;
  removed: number;
}

/** A submodule's side of a diff. SHAs are full; a side without a gitlink has none. */
export interface SubmoduleChange {
  /** The commit it pointed at before (absent when added). */
  old?: string;
  /** The commit it points at after (absent when deleted). For the working tree: the submodule's checked-out HEAD. */
  new?: string;
  /** Uncommitted changes: what `git status` says of the inside of the submodule (nothing to stage here: they're committed in it). */
  dirty?: { modified: boolean; untracked: boolean };
  /** Uncommitted changes: it isn't checked out (not initialized, or its folder is empty), so nothing inside it can be read. */
  missing?: boolean;
  /** Uncommitted changes: an untracked folder that is a git repository of its own. Staging it adds it as a submodule. */
  nested?: boolean;
  /** The URL it's cloned from (.gitmodules, else its `origin`), when known. */
  url?: string;
}

/** `GET /api/submodule?path=<utf8 path>&old=<sha>&new=<sha>`: the commits between two of a submodule's commits. */
export interface SubmoduleLog {
  /** Commits `new` has that `old` doesn't, newest first (at most `MAX`, see `more`). */
  added: SubmoduleCommit[];
  /** Commits `old` has that `new` doesn't (it went back, or to another branch), newest first. */
  removed: SubmoduleCommit[];
  /** Commits left out past the limit, on each side. */
  more: { added: number; removed: number };
  /** Why the log can't be read, when it can't: not checked out here, or a commit it doesn't have (fetch it in the submodule). */
  unavailable?: 'not-checked-out' | 'missing-commit';
}

export interface SubmoduleCommit {
  sha: string;
  subject: string;
  author: string;
  /** Seconds since the epoch. */
  time: number;
}

export interface CommitDiff {
  sha: string;
  files: FileDiff[];
}

/** A file of a commit's diff without its content, for layout before anything is loaded. */
export interface FileSummary extends Omit<FileDiff, 'hunks'> {
  /** Generated (lockfile, minified, `linguist-generated`...): collapsed by default. */
  generated: boolean;
  /** A tree-sitter grammar to highlight it with (from the settings), instead of Prism's guess. */
  syntax?: string;
  /** Rows the file renders: one per hunk header and per diff line, and one after the last hunk when the file may go on. */
  rows: number;
  /** Removed lines that come back added with only their whitespace changed (rows saved when whitespace is hidden). */
  ws: number;
  /** Rows side by side saves, removed lines beside added ones (`pairedWs`: with whitespace hidden, as well). */
  paired: number;
  pairedWs: number;
  /** Widest line, in columns (tabs count as 4). */
  width: number;
  /** Binary files and images: their size in bytes before and after (absent on a side without one). */
  oldSize?: number;
  newSize?: number;
}

export interface DiffSummary {
  sha: string;
  files: FileSummary[];
}

/** One hunk in compact form: line kinds as a string of ' ', '+', '-' plus the line texts. */
export interface HunkData {
  header: string;
  oldStart: number;
  newStart: number;
  types: string;
  text: string[];
  /** Indices of lines without a trailing newline. */
  eof: number[];
}

/** A modified file's old version, for the unchanged lines between its hunks. */
export interface FileLines {
  lines: string[];
  /** The last line has no newline. */
  noNewline: boolean;
}

/** File contents by file index. */
export type FileContents = Record<number, HunkData[]>;

/** Per-file selection: 'all' or the indices of the selected changed lines. */
export type Selection = Record<string, 'all' | number[]>;

export interface EditRequest {
  sha: string;
  subject: string;
  body: string;
  author: Person;
  coauthors: Person[];
}

export interface SplitRequest {
  sha: string;
  selection: Selection;
  /** Message of the new commit made from the selected changes. */
  message: string;
  /** Put the new commit before the original instead of after it. */
  before: boolean;
}

export interface RemoveChangesRequest {
  sha: string;
  /** Changes to take out of the commit: picked '+' lines aren't added, picked '-' lines stay. */
  selection: Selection;
}

export interface EditLineRequest {
  sha: string;
  path: string;
  /** Line number in the commit's version of the file (an added or unchanged line), from 1. */
  line: number;
  /** Lines replaced, from `line` (1 by default). */
  count?: number;
  /** What replaces them: the new text, as many lines as it has, separated by '\n'; null deletes them. */
  text: string | null;
}

export interface SquashRequest {
  /** Commits to squash, any order; they're folded into the oldest one. */
  shas: string[];
  subject: string;
  body: string;
  coauthors: Person[];
}

export interface ReorderRequest {
  /** SHAs of the editable commits in their new order, newest first. */
  order: string[];
}

export interface DropRequest {
  shas: string[];
}

export interface OpResult {
  state: RepoState;
  /** Old SHA -> new SHA for every commit that was rewritten. */
  renamed: Record<string, string>;
  /** SHAs of the commits the UI should select after the operation. */
  focus: string[];
  /** Something to tell the user besides (uncommitted changes that came back with conflicts, say). */
  note?: string;
}

export interface Backup {
  ref: string;
  sha: string;
  /** Subject of the backed-up tip commit. */
  subject: string;
  /** Milliseconds since epoch. */
  time: number;
  /** Operation the backup was taken before. */
  label: string;
}

export interface BranchInfo {
  name: string;
  sha: string;
  subject: string;
  time: number;
  upstream: string | null;
  /** The upstream's remote and its branch there, e.g. origin and feature (null without one, or tracking a local branch). */
  tracking: { remote: string; branch: string } | null;
  /** e.g. "ahead 2, behind 1" or "gone". */
  track: string | null;
  /** Its `track` is still being counted (see `/api/branches`). */
  counting?: boolean;
  current: boolean;
  /** The other worktree it's checked out in, if any (it can't be switched to here). */
  worktree: string | null;
}

/**
 * Uncommitted changes: each file's diff from HEAD to the working tree (untracked files included),
 * with what's staged. Its `sha` is a snapshot key usable with the diff APIs.
 */
export interface WorkState {
  changes: DiffSummary;
  /** Identifies the diff itself, whatever is staged. */
  content: string;
}

export interface StageRequest {
  /** Snapshot key the selection was made on. */
  key: string;
  /** Lines of the working tree's diff ('all': the whole file). */
  selection: Selection;
}

export interface CommitRequest {
  subject: string;
  body: string;
  coauthors: Person[];
  /** Fold what's staged into HEAD and replace its message. */
  amend?: boolean;
}

export interface DiscardResult {
  state: RepoState;
  /** Where what was discarded is saved (refs/legit/discarded/<time>); null if it all went to the Trash. */
  ref: string | null;
  /** Files discarded. */
  files: number;
  /** Files too big to save in git, moved to the Trash instead. */
  trashed: string[];
}

/** Changes that were discarded, saved before they were. */
export interface Discarded {
  ref: string;
  sha: string;
  /** Milliseconds since epoch. */
  time: number;
  /** e.g. "discarded changes to 2 files". */
  label: string;
  /** The files (the first 50). */
  files: string[];
  count: number;
}

export interface RestoreDiscardedRequest {
  ref: string;
  /** Also write files that changed since the discard (their current content is saved first). */
  overwrite?: boolean;
}

export interface RestoreDiscardedResult {
  state: RepoState;
  restored: number;
  /** Files that changed since the discard; when not overwriting, nothing was restored. */
  conflicts: string[];
  /** Where the overwritten content was saved, when there was any. */
  saved: string | null;
}

export interface Conflict {
  /** 'stash': a stash applied with conflicts, or unmerged files with nothing else in progress. */
  kind: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'am' | 'stash';
  /** What's going on, e.g. "Merge branch 'feature'" or "Rebasing main onto 1a2b3c4 (2 of 5)". */
  title: string;
  /** Files with unmerged entries. */
  files: ConflictFile[];
  /** Files merged automatically or marked resolved (staged, different from HEAD). */
  resolved: string[];
  /** In a rebase, tracked files changed since they were staged: it won't continue until they're staged again. */
  unstaged: string[];
  /** A rebase that stopped to edit a commit (not on a conflict); null otherwise. */
  edit: EditStop | null;
  /** The stash legit applied with conflicts (it can be aborted); null otherwise, unmerged files left by git included. */
  stash: { sha: string; pop: boolean } | null;
}

/** A commit checked out to edit its files, in the middle of a rebase that replays the ones after it. */
export interface EditStop {
  /** The commit being edited (HEAD). */
  sha: string;
  subject: string;
  /** Commits still to replay on top of it, oldest first. */
  pending: { sha: string; subject: string }[];
  /** Started from legit, which knows which untracked files were there before (they're left out). */
  legit: boolean;
}

export interface ConflictFile {
  path: string;
  /** As `git status` puts it: "both modified", "deleted by them"... */
  status: string;
  /** The working-tree file exists. */
  exists: boolean;
  /** It still has conflict markers (<<<<<<<, =======, >>>>>>> at a line start). */
  markers: boolean;
  /** Line of the first marker, to open the file at. */
  line: number | null;
  /** Its complete conflicts: how many, and the sides as the first one's markers name them (HEAD, feature). */
  sides: { ours: string; theirs: string; blocks: number } | null;
  /**
   * A submodule both sides moved: the commit each side points at (stages 1–3; absent where a side
   * has none), and the one checked out in it now. It's resolved by picking a commit (`resolveSubmodule`), never by markers.
   */
  submodule?: { base?: string; ours?: string; theirs?: string; checkedOut?: string };
}

/** `POST /api/resolveSubmodule`: resolve a conflicted submodule to one side's commit (or one given), checking it out in the submodule when that's safe. */
export interface ResolveSubmoduleRequest {
  path: string;
  side?: 'ours' | 'theirs' | 'checkedOut';
}

/** Cloning: the URL (or GitHub's `owner/name`), and the folder, relative to `CloneInfo.parent` or absolute. */
export interface CloneRequest {
  url: string;
  path?: string;
}

export interface CloneInfo {
  /** Where clones go by default: beside this repository ("~/code"). */
  parent: string;
  /** GitHub is reached over SSH here (a GitHub remote's URL uses it), so `owner/name` is cloned that way. */
  ssh: boolean;
}

/** One of the signed-in user's GitHub repositories, to clone. */
export interface GithubRepoInfo {
  fullName: string;
  description: string | null;
  private: boolean;
  fork: boolean;
  /** Last pushed to, ms since the epoch. */
  pushedAt: number;
}

/** How far a fetch or push has got, from git's --progress output; streamed to the UI as it runs. */
export interface Progress {
  op: 'fetch' | 'push' | 'clone';
  remote: string;
  /** git's words, e.g. "Receiving objects"; null once it's finished. */
  phase: string | null;
  /** The remote's side of the transfer ("remote: Compressing objects"). */
  server: boolean;
  percent: number | null;
  /** Amount and speed ("3.11 MiB | 590.00 KiB/s"), or the count ("5/12"). */
  detail: string | null;
}

/** Result of a fetch, pull, merge, rebase, continue or abort: the new state plus what happened. */
/** Several branches deleted at once: those that were, and those left alone with why. */
export interface DeleteBranchesResult extends OpResult {
  deleted: string[];
  skipped: { name: string; why: string }[];
}

export interface SyncResult extends OpResult {
  message: string;
}

/** What rebuilding the current branch on another from some of its commits would do. */
export interface RebuildPlan {
  /** The branch it's rebuilt on, e.g. origin/main. */
  base: string;
  /** Picked commits replayed on it, picked ones it already has, and the branch's other commits (dropped). */
  kept: number;
  there: number;
  dropped: number;
  /** The branch already is the base plus those commits. */
  unchanged: boolean;
}

export interface CreateBranchRequest {
  name: string;
  /** Commit to start from; HEAD when absent. */
  from?: string;
  /** Switch to the new branch (`git switch -c`); otherwise only create it. */
  checkout?: boolean;
  /** Stash uncommitted changes first, leaving them on the current branch. */
  stash?: boolean;
}

export interface WorktreeInfo {
  path: string;
  /** Its folder's name. */
  name: string;
  /** Shortened for display: "~/code/legit-feature". */
  short: string;
  /** Null when HEAD is detached. */
  branch: string | null;
  head: string | null;
  /** The repository's own folder, listed first. */
  main: boolean;
  /** Shown now. */
  current: boolean;
  /** Why it's locked (may be empty), or null when it isn't. */
  locked: string | null;
  /** Its folder is gone: removing it only forgets it. */
  missing: boolean;
}

/** What every request gets (status 410), and the pages are told (`gone` event), once the worktree served is gone. */
export interface RepoGone {
  error: string;
  code: 'repo-gone';
  /** The folder that was shown. */
  root: string;
  /** The worktree to go to instead (where it was moved, else the main one, else another), if any is left. */
  to: string | null;
  /** The others to try, in turn, if going to `to` is refused. */
  or: string[];
  /** Where the browser version serves `to`. */
  url?: string;
}

export interface WorktreeRequest {
  /** An existing local branch to check out, or the new branch to create. */
  branch: string;
  /** Its folder; next to the main worktree, as `<main>-<branch>`, when absent. */
  path?: string;
  /** Where the new branch starts (HEAD when absent). */
  from?: string;
  /** Make the new branch track `from`, a remote branch. */
  track?: boolean;
}

/** A remote-tracking branch with no local branch of its own. */
export interface RemoteBranchInfo {
  /** e.g. refs/remotes/origin/feature */
  ref: string;
  remote: string;
  /** Branch name on the remote, e.g. feature. */
  name: string;
  sha: string;
  subject: string;
  /** Seconds since epoch. */
  time: number;
}

/** A deleted branch, saved under refs/legit/deleted/<branch>/<time>[-<remote>]. */
export interface DeletedBranch {
  ref: string;
  name: string;
  sha: string;
  subject: string;
  /** When it was deleted, in milliseconds since epoch. */
  time: number;
  /** Set when it was deleted on a remote (this one) rather than locally. */
  remote: string | null;
}

export interface StashEntry {
  sha: string;
  /** e.g. "On main: legit: on main". */
  message: string;
  /** The branch legit stashed it from; null for stashes legit didn't make. */
  branch: string | null;
  legit: boolean;
  /** Milliseconds since epoch. */
  time: number;
  /** Paths it touches, untracked files included. */
  files: string[];
}

/** A stash that left the stash list (popped or dropped), kept under refs/legit/stashes. */
export interface DroppedStash {
  ref: string;
  sha: string;
  message: string;
  /** When it left the list, in milliseconds since epoch. */
  time: number;
  /** "pop" or "drop". */
  label: string;
}

export interface Stashes {
  /** The stash list, newest first. */
  entries: StashEntry[];
  /** Newest first. */
  dropped: DroppedStash[];
}

/** Where a setting applies: this repo, or every repo. */
export type Scope = 'repo' | 'global';

export interface ScopeSettings {
  /** Globs of files to collapse as generated, on top of the built-in ones. */
  collapse: string[];
  /** Tree-sitter grammars to highlight files with, by glob; the last matching rule wins. */
  syntax: { pattern: string; grammar: string }[];
  /** How diffs show long lines; this and the rest, unset in a repo's settings: as for all repos. */
  wrap?: Wrap;
  /** The column `wrap: 'column'` wraps at. */
  wrapColumn?: number;
  /** Columns to draw a guide line at, in diffs. */
  guides?: number[];
}

/** Long lines: scrolled sideways, or wrapped to the window, or at a column (or the window if narrower). */
export type Wrap = 'none' | 'window' | 'column';

/** How diffs are shown, as the settings of both scopes make it. */
export interface DisplaySettings {
  wrap: Wrap;
  wrapColumn: number;
  guides: number[];
}

export interface Settings {
  repo: ScopeSettings;
  global: ScopeSettings;
}

/** A grammar in Zed's installed extensions. */
export interface ZedGrammar {
  grammar: string;
  /** The language's name, e.g. "ULLBC Crate". */
  language: string;
  /** Its files' suffixes, e.g. ["crate"]. */
  suffixes: string[];
}

/** What the settings page shows. */
export interface SettingsInfo extends Settings {
  /** Where each scope is stored. */
  files: Record<Scope, string>;
  grammars: ZedGrammar[];
  /** Why a grammar in a rule can't be used, by grammar. */
  problems: Record<string, string>;
}
