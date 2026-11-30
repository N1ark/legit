// Web worker: syntax-highlights a file's hunks with Prism, off the main thread.
//
// In: { id, path, hunks: HunkData[], syntax? }, or { prepare: languages } to load those grammars
// ahead (no answer). Out: { id, tokens } where tokens encodes, for every row of the file (hunk
// headers included, empty), runs of [length, class id] over the text. Each side (old/new) of a hunk is tokenized as one block so multi-line strings and
// comments come out right. A file with a tree-sitter grammar (`syntax`) uses that instead of
// Prism, falling back to Prism if it can't load. Buffers are transferred, not copied.

import type { Grammar, Token, TokenStream } from 'prismjs';
import type { HunkData } from '../../shared/types.ts';
import { BUILTIN, LANGS, highlightable, language } from './languages.ts';
import { memoize } from './prism-memo.ts';

type Prism = typeof import('prismjs');

let prism: Promise<Prism> | null = null;
function core(): Promise<Prism> {
  prism ??= (async () => {
    // Don't let Prism install its own worker message handler.
    (globalThis as any).Prism = { manual: true, disableWorkerMessageHandler: true };
    const P = (await import('prismjs')).default;
    (globalThis as any).Prism = P; // grammars register themselves on the global
    return P;
  })();
  return prism;
}

const loading = new Map<string, Promise<void>>();
function load(lang: string): Promise<void> {
  if (BUILTIN.has(lang)) return core().then(() => {});
  let p = loading.get(lang);
  if (!p) {
    const [deps, imp] = LANGS[lang];
    p = (async () => {
      await core();
      for (const d of deps) await load(d);
      await imp();
    })();
    loading.set(lang, p);
  }
  return p;
}

interface Seg {
  len: number;
  c: string;
}

/** The classes of a token inside one of classes `cls` (its own added to them), built once each. */
const classNames = new Map<string, Map<string, string>>();
function classOf(cls: string, tok: Token): string {
  const key = tok.alias ? [tok.type, ...([] as string[]).concat(tok.alias)].join(' ') : tok.type;
  let byKey = classNames.get(cls);
  if (!byKey) classNames.set(cls, (byKey = new Map()));
  let c = byKey.get(key);
  if (c === undefined) {
    c = [cls, ...key.split(' ').map((x) => `t-${x}`)].filter(Boolean).join(' ');
    byKey.set(key, c);
  }
  return c;
}

/** Tokenize a block of lines into per-line runs. */
function tokenizeLines(P: Prism, lines: string[], grammar: Grammar): Seg[][] {
  const out: Seg[][] = [[]];
  let line = out[0];
  const emit = (t: string, c: string) => {
    let from = 0;
    for (let nl = t.indexOf('\n'); nl >= 0; nl = t.indexOf('\n', from)) {
      if (nl > from) line.push({ len: nl - from, c });
      out.push((line = []));
      from = nl + 1;
    }
    if (from < t.length) line.push({ len: t.length - from, c });
  };
  const walk = (stream: TokenStream, cls: string) => {
    if (typeof stream === 'string') return emit(stream, cls);
    for (const tok of (Array.isArray(stream) ? stream : [stream]) as (string | Token)[]) {
      if (typeof tok === 'string') emit(tok, cls);
      else walk(tok.content, classOf(cls, tok));
    }
  };
  walk(P.tokenize(lines.join('\n'), grammar), '');
  return out;
}

/** A block of lines with grammar `syntax`, or null when it can't be used. */
async function treeSitter(syntax: string, lines: string[]): Promise<Seg[][] | null> {
  try {
    return await (await import('./treesitter.ts')).tokenize(syntax, lines);
  } catch {
    return null;
  }
}

async function highlight(path: string, hunks: HunkData[], syntax?: string) {
  const lang = language(path);
  if (!lang && !syntax) return null;
  if (!highlightable(hunks)) return null;
  // Tree-sitter when the file has a grammar and it loads (tried on the first hunk), else Prism.
  let tokenizeSide: (lines: string[]) => Promise<Seg[][]> | Seg[][];
  // (The first hunk's new side, which is then not tokenized again.)
  let first = syntax && hunks.length ? await treeSitter(syntax, hunks[0].text.filter((_, k) => hunks[0].types[k] !== '-')) : null;
  if (first) tokenizeSide = async (lines) => (await treeSitter(syntax!, lines)) ?? lines.map(() => []);
  else {
    if (!lang) return null;
    await load(lang);
    const P = await core();
    const grammar = P.languages[lang];
    if (!grammar) return null;
    // Each time: loading another grammar can replace parts of this one.
    memoize(grammar);
    tokenizeSide = (lines) => tokenizeLines(P, lines, grammar);
  }

  const classes = [''];
  const ids = new Map([['', 0]]);
  const rows = hunks.reduce((n, h) => n + h.text.length + 1, 0);
  const offsets = new Uint32Array(rows + 1);
  const data: number[] = [];
  let r = 0;
  for (const h of hunks) {
    offsets[r++] = data.length; // hunk header: no tokens
    const oldSide = await tokenizeSide(h.text.filter((_, k) => h.types[k] !== '+'));
    const newSide = first ?? (await tokenizeSide(h.text.filter((_, k) => h.types[k] !== '-')));
    first = null;
    let o = 0;
    let n = 0;
    for (let k = 0; k < h.text.length; k++) {
      offsets[r++] = data.length;
      const t = h.types[k];
      const segs = t === '-' ? oldSide[o++] : t === '+' ? newSide[n++] : (o++, newSide[n++]);
      for (const s of segs ?? []) {
        let id = ids.get(s.c);
        if (id === undefined) {
          id = classes.push(s.c) - 1;
          ids.set(s.c, id);
        }
        data.push(s.len, id);
      }
    }
  }
  offsets[r] = data.length;
  return { classes, offsets, data: Uint32Array.from(data) };
}

self.onmessage = async (e: MessageEvent<{ id: number; path: string; hunks: HunkData[]; syntax?: string } | { prepare: string[] }>) => {
  // Loading ahead of need: no answer.
  if ('prepare' in e.data) {
    await Promise.all([core(), ...e.data.prepare.map(load)]).catch(() => {});
    return;
  }
  const { id, path, hunks, syntax } = e.data;
  let tokens = null;
  try {
    tokens = await highlight(path, hunks, syntax);
  } catch {
    // Unhighlighted is fine.
  }
  (self as unknown as Worker).postMessage({ id, tokens }, tokens ? [tokens.offsets.buffer, tokens.data.buffer] : []);
};
