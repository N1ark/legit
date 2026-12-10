import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lexBlocks } from '../src/ui/lib/markdown.ts';
import { type Piece, decodeEntities, nestHtml } from '../src/ui/lib/md-html.ts';

/** Pieces as a compact tree: elements as `<tag attrs>[children]`, tokens by type (text by its text). */
function shape(list: readonly Piece[], block: boolean): unknown[] {
  return list
    .filter((t) => t.type !== 'space')
    .map((t) => {
      if (t.type === 'element') {
        const attrs = Object.entries(t.attrs).map(([k, v]) => (v ? `${k}=${v}` : k));
        return { [[t.tag, ...attrs].join(' ')]: shape(t.children, block) };
      }
      if (t.type === 'escape') return t.text;
      if (t.type === 'paragraph') return { p: shape(nestHtml(t.tokens!, false), false) };
      if (t.type === 'text') return t.text;
      return t.type;
    });
}
const blocks = (md: string) => shape(nestHtml(lexBlocks(md), true), true);

test('comments are hidden, in blocks and in a paragraph', () => {
  assert.deepEqual(blocks('<!-- Describe your change -->\n\nFixes it.'), [{ p: ['Fixes it.'] }]);
  assert.deepEqual(blocks('<!--\nmulti\n\nline\n-->\nAfter'), [{ p: ['After'] }]);
  assert.deepEqual(blocks('Before <!-- hidden --> after'), [{ p: ['Before ', ' after'] }]);
});

test('details hold the markdown between their tags', () => {
  assert.deepEqual(blocks('<details>\n<summary>Logs</summary>\n\n- **a**\n- b\n\n</details>\n\nNext'), [
    { details: [{ summary: ['Logs'] }, 'list'] },
    { p: ['Next'] },
  ]);
  assert.deepEqual(blocks('<details open><summary>x</summary>\n\nBody\n</details>'), [{ 'details open': [{ summary: ['x'] }, { p: ['Body'] }] }]);
  // Never closed: open to the end.
  assert.deepEqual(blocks('<details>\n\nBody'), [{ details: [{ p: ['Body'] }] }]);
});

test('inline tags, and tags GitHub drops', () => {
  assert.deepEqual(blocks('H<sub>2</sub>O and <kbd>⌘</kbd><br>x'), [{ p: ['H', { sub: ['2'] }, 'O and ', { kbd: ['⌘'] }, { br: [] }, 'x'] }]);
  assert.deepEqual(blocks('a <foo>b</foo> c'), [{ p: ['a ', 'b', ' c'] }]);
  assert.deepEqual(blocks('<script>\nalert(1)\n</script>\n\nok'), [{ p: ['ok'] }]);
  assert.deepEqual(blocks('x <style>p{}</style> y'), [{ p: ['x ', ' y'] }]);
});

test('attributes: only the allowed ones, links only to the web', () => {
  assert.deepEqual(blocks('<p align="center" onclick="x()">\n<img src="https://x.com/a.png" width="200" height="1e9" onerror="x()">\n</p>'), [
    { 'p align=center': [{ 'img src=https://x.com/a.png width=200': [] }] },
  ]);
  assert.deepEqual(blocks('<a href="javascript:alert(1)">x</a> <a href="https://a.b/?q=1&amp;r=2">y</a>'), [
    { p: [{ a: ['x'] }, ' ', { 'a href=https://a.b/?q=1&r=2': ['y'] }] },
  ]);
});

test('shared tokens nest once; without HTML, the list itself', () => {
  const list = lexBlocks('<b>x</b>');
  assert.equal(nestHtml(list, true), nestHtml(list, true));
  const plain = lexBlocks('just *text*');
  assert.equal(nestHtml(plain, true), plain);
});

test('character references', () => {
  assert.equal(decodeEntities('a &amp; b &mdash; &#8212; &#x2014; &bogus; &#0;'), 'a & b — — — &bogus; �');
});
