// The fake GitHub behind LEGIT_GITHUB_MOCK: handlers registered by name (GraphQL) or route (REST),
// over one shared in-memory `db` that mutations change, so the UI sees its own writes.

import { createHash } from 'node:crypto';
import { GithubError } from '../client.ts';

type GraphqlHandler = (vars: Record<string, any>) => unknown | Promise<unknown>;
type RestHandler = (params: Record<string, string>, query: URLSearchParams, body: any) => unknown | Promise<unknown>;

const graphqlHandlers = new Map<string, GraphqlHandler>();
const restHandlers: { method: string; pattern: RegExp; keys: string[]; fn: RestHandler }[] = [];

/** Shared fake state; each fixture module keeps its own part under its own key. */
export const db: Record<string, any> = {};
/** The local repo's branch tips by name (origin's included as `origin/x`), refreshed before each call. */
db.tips = {} as Record<string, string>;

/** Answer the GraphQL operation called `name` (`query Name(…)` / `mutation Name(…)`). */
export function onGraphql(name: string, fn: GraphqlHandler) {
  graphqlHandlers.set(name, fn);
}

/** Answer e.g. `GET /repos/:owner/:repo/pulls/:number`; params are the `:x` parts. */
export function onRest(route: string, fn: RestHandler) {
  const [method, path] = route.split(' ');
  const keys: string[] = [];
  const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
  restHandlers.push({ method, pattern, keys, fn });
}

/** Every call answered, `GraphQL Name` or `GET /path`, oldest first: what tests count. */
export const mockCalls: string[] = [];

/** How long each call takes, in ms: `LEGIT_GITHUB_MOCK_LATENCY=800-2000` (or `=500`) to see how the app does with a slow GitHub. */
const [LATENCY_MIN, LATENCY_MAX] = (() => {
  const m = /^(\d+)(?:-(\d+))?$/.exec(process.env.LEGIT_GITHUB_MOCK_LATENCY ?? '');
  return m ? [Number(m[1]), Number(m[2] ?? m[1])] : [150, 400];
})();
const latency = () => new Promise((r) => setTimeout(r, LATENCY_MIN + Math.random() * (LATENCY_MAX - LATENCY_MIN)));

export async function mockGraphql(query: string, vars: Record<string, unknown>): Promise<unknown> {
  const name = /\b(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
  mockCalls.push(`GraphQL ${name}`);
  await latency();
  const fn = graphqlHandlers.get(name);
  if (!fn) throw new GithubError(`GitHub mock: no handler for GraphQL operation "${name}".`, 500);
  return structuredClone(await fn(vars));
}

export async function mockRest(method: string, path: string, body: unknown): Promise<unknown> {
  const url = new URL(path, 'https://api.github.com');
  mockCalls.push(`${method} ${url.pathname}`);
  await latency();
  return answer(method, url, body);
}

async function answer(method: string, url: URL, body: unknown): Promise<unknown> {
  for (const h of restHandlers) {
    const m = h.method === method ? h.pattern.exec(url.pathname) : null;
    if (!m) continue;
    const params = Object.fromEntries(h.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    return structuredClone((await h.fn(params, url.searchParams, body)) ?? null);
  }
  throw new GithubError(`GitHub mock: no handler for ${method} ${url.pathname}.`, 404);
}

/** Rate-limit headers every answer carries, and `retry-after` on a refusal, as a test sets them; none by default. */
export const mockLimits: { headers: Record<string, string> } = { headers: {} };

/**
 * A REST call answered as GitHub's API would over HTTP: JSON (or text) with an ETag, a 304 for a GET
 * whose `If-None-Match` still holds (counted as `GET /path 304`), a refusal with its status; and a
 * 403 while `mockLimits` says none are left.
 */
export async function mockResponse(path: string, init: { method?: string; headers: Record<string, string>; body?: string }) {
  const method = init.method ?? 'GET';
  const url = new URL(path, 'https://api.github.com');
  const at = mockCalls.push(`${method} ${url.pathname}`) - 1;
  await latency();
  const limits = mockLimits.headers;
  if (limits['x-ratelimit-remaining'] === '0' || limits['retry-after']) {
    return Response.json({ message: 'API rate limit exceeded' }, { status: 403, headers: limits });
  }
  let text: string;
  let status = 200;
  try {
    const data = await answer(method, url, init.body === undefined ? undefined : JSON.parse(init.body));
    text = typeof data === 'string' ? data : JSON.stringify(data);
  } catch (e) {
    status = e instanceof GithubError && e.status >= 400 ? e.status : 500;
    text = JSON.stringify({ message: (e instanceof Error ? e.message : String(e)).replace(/^GitHub: /, '') });
  }
  const etag = `W/"${createHash('sha1').update(text).digest('hex')}"`;
  if (method === 'GET' && status === 200 && init.headers['if-none-match'] === etag) {
    mockCalls[at] += ' 304';
    return new Response(null, { status: 304, headers: { ...limits, etag } });
  }
  return new Response(text, { status, headers: { ...limits, ...(status === 200 ? { etag } : {}) } });
}
