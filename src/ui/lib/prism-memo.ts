// Prism without its slow case. A greedy pattern (strings, comments, attributes...) is searched for
// in the whole rest of the text, and each time a match takes in tokens already found (an attribute
// with a string in it), Prism looks again for the patterns before it from there: every greedy one
// searches the rest of the file again, for a block comment, say, that isn't there. A file with
// thousands of those takes seconds (1.6 s for Rust's 27k-line avx512fp16.rs, 60 ms without).
// Where a regex matches doesn't depend on where its search started, so a match found at m (or
// none) searching from p is the match searching from anywhere between p and m too: it's kept, and
// given back until a search starts past it. Prism's tokens come out the same.

/** A global regex that remembers its last match in a text. */
class Remembering extends RegExp {
  #input: string | undefined;
  #from = 0;
  #match: RegExpExecArray | null = null;

  override exec(s: string): RegExpExecArray | null {
    const from = this.lastIndex;
    const m = this.#match;
    if (s === this.#input && from >= this.#from && (!m || from <= m.index) && this.global && !this.sticky) {
      // The same text, but maybe another copy of it: compared character by character just once.
      this.#input = s;
      if (!m) return (this.lastIndex = 0), null;
      this.lastIndex = m.index + m[0].length;
      return copy(m, s); // Prism changes the matches it's given
    }
    const found = super.exec(s);
    this.#input = s;
    this.#from = from;
    this.#match = found && copy(found, s);
    return found;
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
