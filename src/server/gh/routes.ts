// /api/gh/<name>: GET routes read from GitHub, POST routes change something there. Each feature
// module exports its own tables, merged here.

import { annotationsGet } from './annotations.ts';
import { checksGet, checksPost, warmChecks } from './checks.ts';
import { GithubError, MOCK, githubToken, resetToken, rest, viewerLogin } from './client.ts';
import { ghRepos } from './context.ts';
import { db } from './mock/registry.ts';
import { notificationsGet, notificationsPost, warmNotifications } from './notifications.ts';
import { knownPr, prForBranch } from './pulls.ts';
import { stackGet, stackPost } from './stack.ts';
import { issuesGet, issuesPost } from './issues.ts';
import { prfilesGet, prfilesPost } from './prfiles.ts';
import { prviewGet, prviewPost } from './prview.ts';
import { prdiffGet, prdiffPost, sweepPrRefs } from './prdiff.ts';
import { reviewGet, reviewPost } from './review.ts';
import { inboxGet, prInbox } from './inbox.ts';
import { emojisGet } from './emojis.ts';
import { checkoutPost } from './checkout.ts';
import { suggestionsPost } from './suggestions.ts';
import { type GithubStatus, type PullRequest, isLive } from '../../shared/github.ts';
import type { GithubRepoInfo } from '../../shared/types.ts';
import type { Repo } from '../repo.ts';

export type GetRoute = (repo: Repo, query: URLSearchParams) => Promise<unknown>;
export type PostRoute = (repo: Repo, body: any) => Promise<unknown>;

const core: Record<string, GetRoute> = {
  status: async (repo, q) => {
    if (q.get('retry') === '1') resetToken();
    const r = await ghRepos(repo);
    const status: GithubStatus = { repo: r?.base ?? null, headOwner: r?.headOwner ?? null, login: null, error: null };
    if (!r) return status;
    try {
      status.login = await viewerLogin();
    } catch (e) {
      status.error = e instanceof Error ? e.message : String(e);
    }
    const branch = q.get('branch');
    if (status.login && branch) {
      status.pr = await knownPr(repo, branch);
      // Older than that (a page loaded again, a window back on this repo): what GitHub last said, to show meanwhile.
      if (status.pr === undefined && (status.pr = await knownPr(repo, branch, true)) !== undefined) status.prStale = true;
    }
    return status;
  },
  pr: (repo, q) => prForBranch(repo, q.get('branch') ?? '', q.get('fresh') === '1'),
  // The signed-in user's repositories (theirs, and their organizations' and collaborations'), last pushed first: to clone one.
  myRepos: async () => {
    const list = await rest<any[]>('GET', '/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member');
    return list.map(
      (r): GithubRepoInfo => ({
        fullName: r.full_name,
        description: r.description ?? null,
        private: !!r.private,
        fork: !!r.fork,
        pushedAt: Date.parse(r.pushed_at ?? '') || 0,
      }),
    );
  },
};

export const getRoutes: Record<string, GetRoute> = {
  ...core,
  ...notificationsGet,
  ...stackGet,
  ...issuesGet,
  ...checksGet,
  ...prviewGet,
  ...reviewGet,
  ...prfilesGet,
  ...annotationsGet,
  ...inboxGet,
  ...emojisGet,
  ...prdiffGet,
};
export const postRoutes: Record<string, PostRoute> = {
  ...notificationsPost,
  ...stackPost,
  ...issuesPost,
  ...checksPost,
  ...prviewPost,
  ...reviewPost,
  ...prfilesPost,
  ...checkoutPost,
  ...prdiffPost,
  ...suggestionsPost,
};

// On stderr: the app reads the server's first line on stdout as its URL.
if (MOCK) console.error('legit: GitHub calls go to the mock (LEGIT_GITHUB_MOCK)');

/** The mock answers about the repo's branches as they are now. */
async function mockTips(repo: Repo) {
  db.gitDir = repo.git.root;
  const refs = await repo.git.text(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads', 'refs/remotes/origin']);
  db.tips = Object.fromEntries(refs.split('\n').filter(Boolean).map((l) => l.split(' ')));
}

/** Answer `/api/gh/<name>`. */
export async function githubRoute(repo: Repo, method: string, name: string, input: any): Promise<unknown> {
  const routes = method === 'POST' ? postRoutes : getRoutes;
  // Its own, not one every object has (`constructor`, `toString`).
  const route = Object.hasOwn(routes, name) ? routes[name] : undefined;
  if (!route) throw new GithubError(`No GitHub route ${method} ${name}.`, 404);
  if (MOCK) await mockTips(repo);
  return route(repo, input);
}

/** What the page asks for once it knows the branch's pull request: its head's checks, its stack, its review threads. */
function warmAround(repo: Repo, branch: string, pr: PullRequest | null): Promise<unknown> {
  if (!pr) return Promise.resolve();
  const q = (o: Record<string, string>) => new URLSearchParams(o);
  const live = isLive(pr.state);
  return Promise.allSettled([
    warmChecks(repo, pr),
    getRoutes.prStack(repo, q({ branch })),
    live && getRoutes.reviewThreads(repo, q({ number: String(pr.number) })),
  ]);
}

/**
 * Ask GitHub what the page asks first while it loads, so the answers are there when it does: the
 * token and who it is (with no repo yet, for a spare server), and the repo's branch's pull
 * request, what follows it, its pull requests and the notifications. Nothing for a repo that isn't on GitHub.
 * Called as the server starts and as it serves the page.
 */
export async function warmGithub(repo?: Repo) {
  try {
    if (repo && !(await ghRepos(repo))) return;
    if (repo) void sweepPrRefs(repo);
    if (MOCK && repo) await mockTips(repo);
    if (!MOCK && !(await githubToken())) return;
    const viewer = viewerLogin();
    if (!repo) return void (await viewer);
    // Failures are for the page to hear of, when it asks.
    const lists = Promise.all([warmNotifications(), prInbox(repo)]).catch(() => {});
    const branch = await repo.currentBranch();
    if (!branch) return void (await Promise.all([viewer, lists]));
    // The pull request it had last time is most likely still the one: what follows it needn't wait.
    const last = await knownPr(repo, branch, true);
    const early = warmAround(repo, branch, last ?? null);
    const pr = await prForBranch(repo, branch);
    await Promise.all([viewer, lists, early, pr?.number !== last?.number || pr?.headSha !== last?.headSha ? warmAround(repo, branch, pr) : null]);
  } catch {
    // The page's own requests say what went wrong.
  }
}
