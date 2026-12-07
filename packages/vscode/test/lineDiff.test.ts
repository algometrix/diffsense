import { describe, expect, test } from "vitest";
import { diffLines, plainLines } from "../src/lineDiff.js";

const shown = (lines: ReturnType<typeof diffLines>): string[] =>
  lines.map(({ kind, text, line }) => `${kind === "added" ? "+" : kind === "removed" ? "-" : " "}${line} ${text}`);

describe("diffLines", () => {
  test("keeps equal lines and marks what was removed and added, with the file's line numbers", () => {
    const before = ["def f():", "    old_call()", "    return x"];
    const after = ["def f():", "    new_call()", "    log()", "    return x"];
    expect(shown(diffLines(before, after, 10, 20))).toEqual([
      " 20 def f():",
      "+21     new_call()",
      "+22     log()",
      "-11     old_call()",
      " 23     return x",
    ]);
  });

  test("an unchanged function is all kept lines", () => {
    expect(shown(diffLines(["a", "b"], ["a", "b"], 1, 5))).toEqual([" 5 a", " 6 b"]);
  });

  test("a function that was emptied out or filled in", () => {
    expect(shown(diffLines(["a"], [], 3, 3))).toEqual(["-3 a"]);
    expect(shown(diffLines([], ["a"], 3, 3))).toEqual(["+3 a"]);
  });
});

describe("plainLines", () => {
  test("numbers each line from the start", () => {
    expect(plainLines(["x", "y"], 7).map((line) => line.line)).toEqual([7, 8]);
  });
});
