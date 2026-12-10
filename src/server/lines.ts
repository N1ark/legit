// Replacing lines of a file's text, keeping its line endings: a commit's version (Repo.editLine) or a
// conflicted working tree's (sync.ts's editConflictLine).

import { GitError, fromUtf8, toUtf8 } from './git.ts';

/** `blob` (latin1, a byte a character) with `count` lines from `line` (1-based) replaced by `text` (UTF-8 as
 *  latin1, lines separated by '\n'; null deletes them). `where` ends the error for a line out of range. */
export function spliceLines(blob: string, path: string, line: number, count: number, text: string | null, where: string): string {
  const lines = blob.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  if (!Number.isInteger(count) || count < 1) throw new GitError('Edit how many lines?');
  if (!Number.isInteger(line) || line < 1 || line + count - 1 > lines.length) {
    throw new GitError(`${path} has no line ${line + count - 1}${where}; refresh.`);
  }
  const old = lines.slice(line - 1, line - 1 + count);
  // The text arrives as UTF-8: a line in another encoding would come back garbled.
  const bad = old.findIndex((l) => fromUtf8(toUtf8(l)) !== l);
  if (bad >= 0) throw new GitError(`Line ${line + bad} of ${path} isn't UTF-8 text, so it can't be edited here.`);
  if (text === null) {
    lines.splice(line - 1, count);
  } else {
    if (typeof text !== 'string') throw new GitError('Missing the new text.');
    // Keep the file's line endings: the last line's own, or (on a last line without one) the file's.
    const ending = /\r?\n$/.exec(old.at(-1)!)?.[0] ?? '';
    const eol = /\r?\n$/.exec(old[0])?.[0] || (lines.at(-2)?.endsWith('\r\n') ? '\r\n' : '\n');
    const out = fromUtf8(text).split('\n').map((l) => l.replace(/\r$/, '')).join(eol) + ending;
    if (out === old.join('')) throw new GitError(count > 1 ? 'Those lines are unchanged.' : 'That line is unchanged.');
    lines.splice(line - 1, count, out);
  }
  return lines.join('');
}
