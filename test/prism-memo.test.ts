import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

(globalThis as any).Prism = { manual: true, disableWorkerMessageHandler: true };
const Prism = (await import('prismjs')).default;
(globalThis as any).Prism = Prism;
const { BUILTIN, LANGS } = await import('../src/ui/lib/languages.ts');
const { memoize } = await import('../src/ui/lib/prism-memo.ts');

const loaded = new Set<string>();
async function load(l: string) {
  if (BUILTIN.has(l) || loaded.has(l)) return;
  loaded.add(l);
  for (const d of LANGS[l][0]) await load(d);
  await LANGS[l][1]();
}

/** A grammar's greedy patterns back to plain regexes. */
function plain(g: any, seen = new Set<any>()) {
  if (!g || typeof g !== 'object' || seen.has(g)) return;
  seen.add(g);
  for (const k of Object.keys(g)) {
    if (k === 'rest') plain(g[k], seen);
    for (const p of [g[k]].flat()) {
      if (!p || typeof p !== 'object' || p instanceof RegExp) continue;
      if (p.pattern instanceof RegExp && p.pattern.constructor !== RegExp) p.pattern = new RegExp(p.pattern.source, p.pattern.flags);
      if (p.inside) plain(p.inside, seen);
    }
  }
}

const shape = (s: any): any => (typeof s === 'string' ? s : Array.isArray(s) ? s.map(shape) : [s.type, s.alias, shape(s.content)]);

function both(lang: string, text: string) {
  const g = Prism.languages[lang];
  plain(g);
  let t = performance.now();
  const before = JSON.stringify(shape(Prism.tokenize(text, g)));
  const slow = performance.now() - t;
  memoize(g);
  t = performance.now();
  const after = JSON.stringify(shape(Prism.tokenize(text, g)));
  const fast = performance.now() - t;
  // And again, on another copy of the same text: what's remembered is still right.
  const again = JSON.stringify(shape(Prism.tokenize(text.split('').join(''), g)));
  return { before, after, again, slow, fast };
}

test('greedy patterns that remember their matches tokenize the same, without searching the rest of the file again and again', async () => {
  await load('rust');
  // Attributes with a string in them, and no block comment or char literal: each attribute takes
  // in the string token found before it, and Prism then looks again for the patterns before
  // attributes from there on, searching the rest of the file for a comment or char that isn't there.
  const body = Array.from({ length: 3000 }, (_, k) => `/// Doc ${k}, it's\n#[target_feature(enable = "avx${k}")]\npub fn f${k}<'a>(x: &'a str) -> u32 { ${k} }\n`).join('');
  const r = both('rust', body);
  assert.equal(r.after, r.before);
  assert.equal(r.again, r.before);
  assert.ok(r.fast * 3 < r.slow, `memoized ${r.fast.toFixed(0)} ms, plain ${r.slow.toFixed(0)} ms`);
});

test('every grammar tokenizes the same with remembered matches', async () => {
  const sample = [
    '/* block /* nested */ */ // line', '"str \\" esc" \'c\' `tpl ${x}` r#"raw"#', '# hash comment', '<div class="a">t</div>',
    '-- dash (* ml *) {- hs -} %% tex', 'let x = 1.5e3 + 0x1F; // done', '"""doc\nstring"""', "'''multi\nline'''",
    '```ts\nconst x = 1;\n```', '**bold** _em_ [link](u)', 'key: "value"\n- item', '[section]\nk = v', '$var @{h} ${x}',
  ];
  const text = Array.from({ length: 30 }, (_, k) => sample[k % sample.length]).join('\n');
  for (const lang of [...BUILTIN, ...Object.keys(LANGS)]) {
    await load(lang);
    if (!Prism.languages[lang]) continue;
    const r = both(lang, text);
    assert.equal(r.after, r.before, lang);
    assert.equal(r.again, r.before, lang);
  }
});
