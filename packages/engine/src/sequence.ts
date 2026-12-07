// Alignment of two sequences, shared by the statement diff and the line diff, and the line diff itself.

/** Index pairs of one longest common subsequence, in order. */
export function longestCommonSubsequence(a: string[], b: string[]): Array<readonly [number, number]> {
  // lengths[i][j] = LCS length of a[i..] and b[j..].
  const lengths = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i]![j] = a[i] === b[j] ? lengths[i + 1]![j + 1]! + 1 : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }
  const pairs: Array<readonly [number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

/** How many leading items `was` and `now` share. */
export function commonPrefixLength(was: readonly string[], now: readonly string[]): number {
  let length = 0;
  while (length < was.length && length < now.length && was[length] === now[length]) length++;
  return length;
}

/** Above this many line pairs the middle of a diff is not aligned: all of it counts as changed. */
const MAX_LINE_DIFF_CELLS = 4_000_000;

export interface NumberedLine {
  /** 1-based. */
  line: number;
  text: string;
}

/** Lines only in `was` (removed) and only in `now` (added), with 1-based line numbers, by longest common subsequence. */
export function changedLines(was: string[], now: string[]): Record<"removed" | "added", NumberedLine[]> {
  const start = commonPrefixLength(was, now);
  const end = commonPrefixLength(was.slice(start).reverse(), now.slice(start).reverse());
  const a = was.slice(start, was.length - end);
  const b = now.slice(start, now.length - end);
  const kept = a.length * b.length > MAX_LINE_DIFF_CELLS ? [] : longestCommonSubsequence(a, b);
  const keptA = new Set(kept.map(([i]) => i));
  const keptB = new Set(kept.map(([, j]) => j));
  return {
    removed: a.flatMap((text, i) => (keptA.has(i) ? [] : [{ line: start + i + 1, text }])),
    added: b.flatMap((text, j) => (keptB.has(j) ? [] : [{ line: start + j + 1, text }])),
  };
}

/** 1-based number of the first line that differs (in `after`, or in `before` when `after` is shorter); 0 when equal. */
export function firstChangedLine(before: string, after: string): number {
  if (before === after) return 0;
  const was = before.split("\n");
  const now = after.split("\n");
  return Math.min(commonPrefixLength(was, now), Math.max(now.length, was.length) - 1) + 1;
}
