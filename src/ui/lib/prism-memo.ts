// Prism without its slow case. A greedy pattern (strings, comments, attributes...) is searched for
// in the whole rest of the text, and each time a match takes in tokens already found (an attribute
// with a string in it), Prism looks again for the patterns before it from there: every greedy one
// searches the rest of the file again, for a block comment, say, that isn't there. A file with
// thousands of those takes seconds (in the app's WebKit, 1.4 s for Rust's 27k-line avx512fp16.rs,
// 50 ms without; 33 s for its 930 kB RELEASES.md, 0.8 s without). Where a regex matches doesn't
// depend on where its search started, so a match found at m (or none) searching from p is the
// match searching from anywhere between p and m too: it's kept, and given back while a search
// starts between the two. Prism's tokens come out the same.

/** What a search from `from` found in a text (`match` null: nothing). */
interface Found {
  input: string;
  from: number;
  match: RegExpExecArray | null;
}

/**
 * Searches a pattern remembers, the latest first: Prism goes back to search from before the last
 * one (a token found later took in earlier ones), and a pattern can be used inside tokens too
 * (markdown's bold in a link's text), searching their text meanwhile.
 */
const REMEMBERED = 16;

/** A global regex that remembers what its last few searches found. */
class Remembering extends RegExp {
  #found: Found[] = [];

  override exec(s: string): RegExpExecArray | null {
    const from = this.lastIndex;
    const found = this.#found;
    if (this.global && !this.sticky) {
      for (let k = 0; k < found.length; k++) {
        const f = found[k];
        if (from < f.from || (f.match && from > f.match.index) || f.input !== s) continue;
        // The same text, but maybe another copy of it: compared character by character just once.
        f.input = s;
        if (k) found.unshift(...found.splice(k, 1));
        if (!f.match) return (this.lastIndex = 0), null;
        this.lastIndex = f.match.index + f.match[0].length;
        return copy(f.match, s); // Prism changes the matches it's given
      }
    }
    const m = super.exec(s);
    if (found.unshift({ input: s, from, match: m && copy(m, s) }) > REMEMBERED) found.pop();
    return m;
  }
}

const copy = (m: RegExpExecArray, input: string) => Object.assign([...m], { index: m.index, input, groups: m.groups }) as RegExpExecArray;

type Grammar = Record<string, unknown>;

/** Make `grammar`'s greedy patterns, and those of the grammars inside it, remember their matches. */
export function memoize(grammar: Grammar, seen = new Set<object>()) {
  if (!grammar || typeof grammar !== 'object' || seen.has(grammar)) return;
  seen.add(grammar);
  for (const key of Object.keys(grammar)) {
    const v = grammar[key];
    if (key === 'rest') memoize(v as Grammar, seen);
    for (const p of (Array.isArray(v) ? v : [v]) as { pattern?: unknown; greedy?: boolean; inside?: Grammar }[]) {
      if (!p || typeof p !== 'object' || p instanceof RegExp) continue;
      if (p.greedy && p.pattern instanceof RegExp && !(p.pattern instanceof Remembering)) {
        const { source, flags } = p.pattern;
        p.pattern = new Remembering(source, flags.includes('g') ? flags : `${flags}g`);
      }
      if (p.inside) memoize(p.inside, seen);
    }
  }
}
