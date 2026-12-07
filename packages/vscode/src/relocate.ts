// Where a line of analysed code is in the code as it is now. Pure: the caller reads both texts.

/** Lines above and below the asked-for line that are compared to tell equal lines apart. */
const CONTEXT = 6;

const linesOf = (text: string): string[] => text.split(/\r?\n/);

/**
 * The line in `now` that holds line `line` (1-based) of `analysed`, or undefined when that line is gone.
 * Of the lines with the same text, the one with the most equal neighbours wins, then the one nearest the old place.
 * When no neighbour matches, the text alone decides only if it occurs once and is not blank: a lone `return x` or
 * `pass` could be any copy of it.
 */
export function relocateLine(analysed: string, now: string, line: number): number | undefined {
  const before = linesOf(analysed);
  const after = linesOf(now);
  const wanted = before[line - 1];
  if (wanted === undefined) return undefined;
  const index = line - 1;
  const score = (i: number): number => {
    let equal = 0;
    for (let k = 1; k <= CONTEXT; k++) {
      if (index - k >= 0 && before[index - k] === after[i - k]) equal++;
      if (index + k < before.length && before[index + k] === after[i + k]) equal++;
    }
    return equal;
  };
  let best: { index: number; score: number } | undefined;
  let copies = 0;
  for (let i = 0; i < after.length; i++) {
    if (after[i] !== wanted) continue;
    copies++;
    const candidate = { index: i, score: score(i) };
    const isBetter = !best || candidate.score > best.score || (candidate.score === best.score && Math.abs(i - index) < Math.abs(best.index - index));
    if (isBetter) best = candidate;
  }
  if (!best || (best.score === 0 && (wanted.trim() === "" || copies > 1))) return undefined;
  return best.index + 1;
}

/** Where line `line` of `analysed` is shown in `now`. */
export type Placement = { kind: "here"; line: number } | { kind: "gone" };

export function placeLine(analysed: string, now: string, line: number): Placement {
  // An empty analysed text is a file the analysed commit does not have: nothing to look the line up in.
  if (analysed === now || analysed === "") return { kind: "here", line };
  const found = relocateLine(analysed, now, line);
  return found === undefined ? { kind: "gone" } : { kind: "here", line: found };
}

/** How far up from the cursor a line of the same function is looked for. */
const MAX_LOOK_UP = 400;

/**
 * The line of `analysed` that line `line` of `now` (the code being edited) stands for. A line typed after the
 * analysis has no counterpart, so the nearest line above it that has one is used: it is in the same function.
 */
export function analysedLineOf(now: string, analysed: string, line: number): number | undefined {
  if (analysed === now || analysed === "") return line;
  for (let up = line; up >= Math.max(1, line - MAX_LOOK_UP); up--) {
    const found = relocateLine(now, analysed, up);
    if (found !== undefined) return found;
  }
  return undefined;
}
