// The lines of a function before and after a change, side by side in one list. Pure.

export type CodeLineKind = "same" | "added" | "removed";

export interface CodeLine {
  kind: CodeLineKind;
  text: string;
  /** The line number in the file: after the change for a same or added line, before it for a removed one. */
  line: number;
}

/** Longer functions are shown without a diff: the table below grows with the square of the length. */
const MAX_DIFF_LINES = 1500;

/**
 * The shortest list of kept, removed and added lines that turns `before` into `after` (longest common
 * subsequence). `beforeStart` and `afterStart` are the file line numbers of the first line of each.
 */
export function diffLines(before: string[], after: string[], beforeStart: number, afterStart: number): CodeLine[] {
  if (before.length > MAX_DIFF_LINES || after.length > MAX_DIFF_LINES) return plainLines(after, afterStart);
  const n = before.length;
  const m = after.length;
  // common[i][j]: how many lines before[i..] and after[j..] share, in order.
  const common = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      common[i]![j] = before[i] === after[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const lines: CodeLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && before[i] === after[j]) {
      lines.push({ kind: "same", text: after[j]!, line: afterStart + j });
      i++;
      j++;
    } else if (j < m && (i === n || common[i]![j + 1]! >= common[i + 1]![j]!)) {
      lines.push({ kind: "added", text: after[j]!, line: afterStart + j });
      j++;
    } else {
      lines.push({ kind: "removed", text: before[i]!, line: beforeStart + i });
      i++;
    }
  }
  return lines;
}

/** Lines with nothing to compare them with. */
export function plainLines(lines: string[], start: number): CodeLine[] {
  return lines.map((text, i) => ({ kind: "same", text, line: start + i }));
}

/** A function's lines in one version of its file. */
export interface FunctionText { text: string; start: number; end: number }

const slice = ({ text, start, end }: FunctionText): string[] => text.split(/\r?\n/).slice(start - 1, end);

/** The code of a function: the change when it has both versions, else the one version it has. */
export function functionCode(before: FunctionText | null, after: FunctionText | null): CodeLine[] {
  if (before && after) return diffLines(slice(before), slice(after), before.start, after.start);
  const only = after ?? before;
  return only ? plainLines(slice(only), only.start) : [];
}
