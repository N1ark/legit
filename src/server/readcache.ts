// Answers to git's read-only questions (config, refs, the index's entries) kept until what they read
// changes, so a page's burst of requests runs a handful of gits rather than dozens: on a machine
// busy with something else (a build) each one can take a second or more just to get the CPU.
//
// Each answer is filed under a stamp of the files it depends on, taken before git runs: the config
// files (and those they include), refs (packed-refs, and the folders loose refs are in: git writes a
// ref by renaming a file into its folder, which changes the folder's time), HEADs, worktrees'
// metadata, shallow/grafts; or the index. Git replaces each of those files by renaming a new one in,
// so its inode changes with every write. A time with no fraction of a second (a filesystem that only
// keeps seconds) from the last two seconds can't be trusted: then git is asked.

import { execFile } from 'node:child_process';
import { type BigIntStats } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** What a git read depends on. */
export type Input = 'config' | 'refs' | 'index';

/** Answers kept, and the largest kept. */
const MAX_ENTRIES = 300;
const MAX_OUTPUT = 2 * 1024 * 1024;
/** A time this recent, in whole seconds, may hide another change in the same second. */
const RACY_NS = 2_000_000_000n;

/** The flags `git config` reads with (and never writes with). */
const CONFIG_READS = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l', '--get-urlmatch']);
const CONFIG_OTHER = /^(?:-z|--null|--name-only|--show-scope|--show-origin|--includes|--local|--global|--system|--worktree|--type=\S+|--bool|--int|--path|--default=.*)$/;
/** Revision arguments that read more than refs and objects: reflogs, the clock. */
const NOT_REFS_ONLY = /@\{|^--(?:reflog|walk-reflogs|since|after|until|before|max-age|min-age|stdin|exclude-hidden|fork-point|date=(?:relative|human))|^-g$|^:|:relative|:human|%[acg][rd]|%g[dDns]/;

/** Global options git takes before the subcommand, which don't change what a read depends on. */
const GLOBAL_OK = new Set(['--literal-pathspecs', '--no-optional-locks', '--no-pager']);

/** What `args` reads, if it's a read whose answer depends only on those (and objects, which never change); null otherwise. */
export function readInputs(args: string[]): Input[] | null {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (!GLOBAL_OK.has(args[i])) return null;
    i++;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  switch (sub) {
    case 'config': {
      if (!rest.some((a) => CONFIG_READS.has(a))) return null;
      // Flags it reads with, then a name (or pattern) and maybe a value pattern.
      const flags = rest.filter((a) => a.startsWith('-'));
      if (!flags.every((a) => CONFIG_READS.has(a) || CONFIG_OTHER.test(a))) return null;
      return ['config'];
    }
    case 'for-each-ref':
      return rest.some((a) => NOT_REFS_ONLY.test(a)) ? null : ['config', 'refs'];
    case 'remote':
      return rest.length === 0 || (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose')) ? ['config', 'refs'] : null;
    case 'worktree':
      return rest[0] === 'list' && rest.slice(1).every((a) => a === '--porcelain' || a === '-z') ? ['config', 'refs'] : null;
    case 'rev-list':
    case 'merge-base':
    case 'rev-parse':
    case 'show-ref':
    case 'symbolic-ref': {
      if (rest.some((a) => NOT_REFS_ONLY.test(a))) return null;
      // rev-parse also answers questions about the folder it runs in, or the environment.
      if (sub === 'rev-parse' && !rest.every((a) => !a.startsWith('-') || /^(?:-q|--quiet|--verify|--symbolic-full-name|--abbrev-ref)$/.test(a))) return null;
      if (sub === 'symbolic-ref' && !rest.every((a) => !a.startsWith('-') || /^(?:-q|--quiet|--short)$/.test(a))) return null;
      if (sub === 'symbolic-ref' && rest.filter((a) => !a.startsWith('-')).length !== 1) return null;
      return ['config', 'refs'];
    }
    case 'ls-files':
      // The index's entries only: not the files.
      return rest.every((a) => !a.startsWith('-') || /^(?:-s|--stage|-z|-u|--unmerged|--full-name|--)$/.test(a)) ? ['index'] : null;
    default:
      return null;
  }
}

export interface Answer {
  code: number;
  out: Buffer;
  err: string;
}

/** A file's identity and times; a device (GIT_CONFIG_GLOBAL=/dev/null, whose times change as anything writes to it) is just there. */
const statKey = (st: BigIntStats | null) =>
  !st ? 'none' : st.isFile() || st.isDirectory() ? `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : 'special';

class Racy extends Error {}

export class ReadCache {
  private answers = new Map<string, { stamp: string; answer: Answer }>();
  private stamping = new Map<string, Promise<string | null>>();
  /** Folders' subfolders as last listed, by the folder's stat. */
  private dirs = new Map<string, { key: string; subs: string[] }>();
  /** Files the config reads (includes found by asking git), and the stamp of those it was found from. */
  private configFiles: { from: string; files: string[] } | null = null;
  /** Worktrees' gitdir files' contents, by their stat. */
  private gitdirs = new Map<string, { key: string; target: string }>();

  private root: string;
  private gitDir: string;
  private commonDir: string;

  constructor(root: string, gitDir: string, commonDir: string) {
    this.root = root;
    this.gitDir = gitDir;
    this.commonDir = commonDir;
  }

  /** `args`' answer as it was last given, if nothing it reads changed since; else `ask()`'s, kept. */
  async read(args: string[], inputs: Input[], ask: () => Promise<Answer>): Promise<Answer> {
    const stamp = await this.stamp(inputs).catch(() => null);
    if (!stamp) return ask();
    const key = args.join('\0');
    const hit = this.answers.get(key);
    if (hit?.stamp === stamp) {
      this.answers.delete(key);
      this.answers.set(key, hit);
      return hit.answer;
    }
    const answer = await ask();
    if (answer.out.length <= MAX_OUTPUT) {
      this.answers.delete(key);
      this.answers.set(key, { stamp, answer });
      if (this.answers.size > MAX_ENTRIES) this.answers.delete(this.answers.keys().next().value!);
    }
    return answer;
  }

  /** Forget everything (nothing should need it: a stamp changes with what it covers). */
  clear() {
    this.answers.clear();
  }

  /** A stamp of `inputs`, shared by reads asking at once; null when it can't be trusted. */
  private stamp(inputs: Input[]): Promise<string | null> {
    const which = inputs.join(',');
    let p = this.stamping.get(which);
    if (!p) {
      p = this.take(inputs)
        .catch((e) => {
          if (e instanceof Racy) return null;
          throw e;
        })
        .finally(() => this.stamping.delete(which));
      this.stamping.set(which, p);
    }
    return p;
  }

  private async take(inputs: Input[]): Promise<string> {
    const now = BigInt(Date.now()) * 1_000_000n;
    const parts: string[] = [];
    const look = async (path: string) => {
      const st = await stat(path, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
        throw e;
      });
      if (st && (st.isFile() || st.isDirectory()) && st.mtimeNs % 1_000_000_000n === 0n && now - st.mtimeNs < RACY_NS) throw new Racy();
      parts.push(`${path} ${statKey(st)}`);
      return st;
    };
    const walk = async (dir: string): Promise<void> => {
      const st = await look(dir);
      if (!st?.isDirectory()) return void this.dirs.delete(dir);
      const key = statKey(st);
      let seen = this.dirs.get(dir);
      if (seen?.key !== key) {
        const subs = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
        this.dirs.set(dir, (seen = { key, subs }));
      }
      await Promise.all(seen.subs.map(walk));
    };
    const tasks: Promise<unknown>[] = [];
    if (inputs.includes('config')) tasks.push(this.configStamp(look));
    if (inputs.includes('refs')) {
      const common = this.commonDir;
      const dirs = [...new Set([common, this.gitDir])];
      for (const d of dirs) tasks.push(walk(join(d, 'refs')), look(join(d, 'HEAD')));
      tasks.push(
        look(join(common, 'packed-refs')),
        walk(join(common, 'reftable')),
        look(join(common, 'shallow')),
        look(join(common, 'info', 'grafts')),
        // `git remote` also lists remotes kept as files.
        walk(join(common, 'remotes')),
        walk(join(common, 'branches')),
        this.worktreesStamp(look),
      );
    }
    if (inputs.includes('index')) tasks.push(look(join(this.gitDir, 'index')));
    await Promise.all(tasks);
    return parts.sort().join('\n');
  }

  /** Other worktrees' metadata (their HEADs, and where they are: whether they're still there). */
  private async worktreesStamp(look: (path: string) => Promise<BigIntStats | null>) {
    const dir = join(this.commonDir, 'worktrees');
    const st = await look(dir);
    if (!st?.isDirectory()) return;
    const ids = await readdir(dir).catch(() => []);
    await Promise.all(
      ids.map(async (id) => {
        const at = join(dir, id);
        const [gitdir] = await Promise.all(['gitdir', 'HEAD', 'locked', 'commondir', 'config.worktree'].map((f) => look(join(at, f))).concat(look(at)));
        if (!gitdir) return;
        const file = join(at, 'gitdir');
        const key = statKey(gitdir);
        let known = this.gitdirs.get(file);
        if (known?.key !== key) {
          const target = (await readFile(file, 'utf8').catch(() => '')).trim();
          this.gitdirs.set(file, (known = { key, target: target ? resolve(at, target) : '' }));
        }
        if (known.target) await look(known.target);
      }),
    );
  }

  /**
   * The config files git reads, including those they include (found by asking git, again whenever
   * one of them changes), and where a file not there yet would be read from if made.
   */
  private async configStamp(look: (path: string) => Promise<BigIntStats | null>) {
    const env = process.env;
    const xdg = env.XDG_CONFIG_HOME || join(homedir(), '.config');
    const base = [
      join(this.commonDir, 'config'),
      join(this.gitDir, 'config.worktree'),
      ...(env.GIT_CONFIG_GLOBAL ? [env.GIT_CONFIG_GLOBAL] : [join(homedir(), '.gitconfig'), join(xdg, 'git', 'config')]),
      ...(env.GIT_CONFIG_NOSYSTEM ? [] : [env.GIT_CONFIG_SYSTEM || '/etc/gitconfig']),
    ];
    const known = [...new Set([...base, ...(this.configFiles?.files ?? [])])];
    const stamps = await Promise.all(known.map(async (f) => `${f} ${statKey(await look(f))}`));
    const from = stamps.join('\n');
    if (this.configFiles?.from === from) return;
    const files = await this.configOrigins();
    for (const f of files) if (!known.includes(f)) await look(f);
    // Stamped by what it was found from: a change to any of these looks again.
    this.configFiles = { from, files };
  }

  /** The files `git config --list` read, and those named by include.path / includeIf.*.path (made or not). */
  private configOrigins(): Promise<string[]> {
    return new Promise((done, fail) => {
      execFile('git', ['config', '--list', '--show-origin', '-z'], { cwd: this.root, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }, (e, out) => {
        if (e && !out?.length) return fail(e);
        const files = new Set<string>();
        const fields = out.toString('utf8').split('\0');
        for (let k = 0; k + 1 < fields.length; k += 2) {
          const origin = fields[k];
          if (!origin.startsWith('file:')) continue;
          const file = resolve(this.root, origin.slice(5));
          files.add(file);
          const nl = fields[k + 1].indexOf('\n');
          const name = nl < 0 ? fields[k + 1] : fields[k + 1].slice(0, nl);
          if (nl < 0 || !/^include(?:if\..*)?\.path$/i.test(name)) continue;
          const path = fields[k + 1].slice(nl + 1);
          if (path.startsWith('~/')) files.add(join(homedir(), path.slice(2)));
          else if (isAbsolute(path)) files.add(path);
          else if (path) files.add(resolve(dirname(file), path));
        }
        done([...files]);
      });
    });
  }
}
