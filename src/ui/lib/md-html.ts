// The HTML in GitHub's markdown (a comment's, a pull request's description), as GitHub lets it
// through: tags it allows become elements, with only the attributes it allows, comments and other
// tags are left out. Never parsed by the browser: the pieces are elements the renderer builds.

import type { Token, Tokens } from 'marked';
import { safeHref } from './markdown.ts';

/** An element the HTML opened, holding what came before it closed: its own HTML, or markdown. */
export interface HtmlElement {
  type: 'element';
  raw: string;
  tag: string;
  attrs: Record<string, string>;
  children: Piece[];
}

export type Piece = Token | HtmlElement;

const ALIGN = ['align'];
const CELL = ['align', 'colspan', 'rowspan'];
/** The tags GitHub keeps, and the attributes it keeps on each. */
const ALLOWED: Record<string, string[]> = {
  a: ['href', 'title'],
  img: ['src', 'alt', 'title', 'width', 'height', 'align'],
  details: ['open'],
  summary: [],
  p: ALIGN,
  div: ALIGN,
  span: [],
  br: [],
  hr: [],
  h1: ALIGN,
  h2: ALIGN,
  h3: ALIGN,
  h4: ALIGN,
  h5: ALIGN,
  h6: ALIGN,
  b: [],
  i: [],
  strong: [],
  em: [],
  u: [],
  s: [],
  strike: [],
  del: [],
  ins: [],
  mark: [],
  small: [],
  sub: [],
  sup: [],
  kbd: [],
  code: [],
  samp: [],
  var: [],
  tt: [],
  q: [],
  cite: [],
  abbr: ['title'],
  pre: [],
  blockquote: [],
  ul: [],
  ol: ['start'],
  li: [],
  dl: [],
  dt: [],
  dd: [],
  table: [],
  caption: [],
  thead: [],
  tbody: [],
  tfoot: [],
  tr: [],
  th: CELL,
  td: CELL,
};

/** Tags that are left out with all they hold. */
const DROPPED = new Set(['script', 'style', 'textarea', 'title', 'iframe', 'noscript', 'template', 'select', 'svg', 'math', 'object']);

/** Tags that hold nothing. */
export const VOID = new Set(['br', 'hr', 'img', 'wbr', 'source', 'input', 'meta', 'link', 'area', 'col', 'embed', 'param', 'track']);

const VALID: Record<string, RegExp> = {
  width: /^\d+(?:\.\d+)?%?$/,
  height: /^\d+(?:\.\d+)?%?$/,
  align: /^(?:left|center|right|justify)$/i,
  colspan: /^\d+$/,
  rowspan: /^\d+$/,
  start: /^-?\d+$/,
};

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  laquo: '«',
  raquo: '»',
  middot: '·',
  bull: '•',
  times: '×',
  rarr: '→',
  larr: '←',
  check: '✓',
};

/** Text with its character references read (`&amp;`, `&#8212;`, `&#x2014;`); unknown ones stay as written. */
export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]+);/gi, (all, e: string) => {
    if (e[0] !== '#') return NAMED[e] ?? NAMED[e.toLowerCase()] ?? all;
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '�';
  });
}

type Part = { kind: 'text'; text: string } | { kind: 'open'; tag: string; attrs: Record<string, string>; void: boolean } | { kind: 'close'; tag: string };

const PART =
  /<!--[\s\S]*?(?:-->|$)|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>|<[!?][^>]*>/g;
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Raw HTML as text, tags and their ends; comments, doctypes and processing instructions left out. */
export function htmlParts(raw: string): Part[] {
  const out: Part[] = [];
  let at = 0;
  for (const m of raw.matchAll(PART)) {
    if (m.index > at) out.push({ kind: 'text', text: decodeEntities(raw.slice(at, m.index)) });
    at = m.index + m[0].length;
    if (m[1]) out.push({ kind: 'close', tag: m[1].toLowerCase() });
    else if (m[2]) {
      const tag = m[2].toLowerCase();
      const attrs: Record<string, string> = {};
      for (const a of (m[3] ?? '').matchAll(ATTR)) attrs[a[1].toLowerCase()] ??= decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
      out.push({ kind: 'open', tag, attrs, void: !!m[4] || VOID.has(tag) });
    }
  }
  if (at < raw.length) out.push({ kind: 'text', text: decodeEntities(raw.slice(at)) });
  return out;
}

/** The attributes GitHub keeps on a `tag`, made safe: a link only to a web page or mail. */
function keep(tag: string, attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ALLOWED[tag]) {
    let v: string | null | undefined = attrs[name];
    if (v === undefined) continue;
    if (name === 'href' || name === 'src') v = safeHref(v.trim());
    else if (name === 'open') v = '';
    else if (VALID[name] && !VALID[name].test(v.trim())) v = null;
    if (v !== null) out[name] = v;
  }
  return out;
}

const nested = new WeakMap<readonly Token[], Piece[]>();

/** `list` (a message's blocks, or a paragraph's spans) with its HTML made into elements holding what
 *  they enclose, markdown included (`<details>`, a blank line, markdown, `</details>`). At the top of
 *  blocks (`block`), text that is only white space between tags is left out. The tokens are shared:
 *  so is what's made of them. */
export function nestHtml(list: readonly Token[], block: boolean): readonly Piece[] {
  if (!list.some((t) => t.type === 'html')) return list;
  let out = nested.get(list);
  if (out) return out;
  const root: Piece[] = [];
  const open: HtmlElement[] = [];
  let into = root;
  /** A tag being dropped with all it holds, and how deep in it. */
  let dropping: string | null = null;
  let depth = 0;
  for (const t of list) {
    if (t.type !== 'html') {
      if (!dropping) into.push(t);
      continue;
    }
    for (const p of htmlParts(t.raw)) {
      if (dropping) {
        if (p.kind !== 'text' && p.tag === dropping) depth += p.kind === 'close' ? -1 : p.void ? 0 : 1;
        if (!depth) dropping = null;
      } else if (p.kind === 'text') {
        if (!block || p.text.trim()) into.push({ type: 'escape', raw: p.text, text: p.text } satisfies Tokens.Escape);
      } else if (p.kind === 'open') {
        if (DROPPED.has(p.tag)) {
          if (!p.void) [dropping, depth] = [p.tag, 1];
        } else if (ALLOWED[p.tag]) {
          const e: HtmlElement = { type: 'element', raw: '', tag: p.tag, attrs: keep(p.tag, p.attrs), children: [] };
          into.push(e);
          if (!p.void && !VOID.has(p.tag)) {
            open.push(e);
            into = e.children;
          }
        }
      } else {
        let k = open.length - 1;
        while (k >= 0 && open[k].tag !== p.tag) k--;
        if (k >= 0) {
          open.length = k;
          into = k ? open[k - 1].children : root;
        }
      }
    }
  }
  nested.set(list, (out = root));
  return out;
}
