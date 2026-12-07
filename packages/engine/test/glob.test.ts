import { describe, expect, test } from "vitest";
import { globMatch } from "../src/glob.js";

describe("globMatch", () => {
  test("* matches any text, including none", () => {
    expect(globMatch("handle_*", "handle_ticket")).toBe(true);
    expect(globMatch("handle_*", "handle_")).toBe(true);
    expect(globMatch("*.py", "app/x.py")).toBe(true);
    expect(globMatch("a*b*c", "abxc")).toBe(true);
    expect(globMatch("a*b*c", "abxd")).toBe(false);
    expect(globMatch("a.b", "axb")).toBe(false);
    expect(globMatch("", "")).toBe(true);
    expect(globMatch("x", "")).toBe(false);
  });

  test("a pattern built to backtrack finishes at once", () => {
    const pattern = `${"*a".repeat(24)}*b`;
    const started = performance.now();
    expect(globMatch(pattern, "a".repeat(60))).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });
});
