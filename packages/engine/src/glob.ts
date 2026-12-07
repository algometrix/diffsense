// Wildcard matching for setup-file patterns, without regular expressions: a pattern comes from the reviewed
// branch, and a regular expression built from it can backtrack for minutes.

/**
 * True when `text` matches `pattern`, where `*` matches any run of characters (none included) and every other
 * character matches itself. Greedy match that returns to the last `*` on a mismatch: at most
 * pattern length times text length steps, never exponential.
 */
export function globMatch(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let resume = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] !== "*" && pattern[p] === text[t]) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      resume = t;
    } else if (star >= 0) {
      p = star + 1;
      t = ++resume;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}
