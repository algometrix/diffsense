import { describe, expect, test } from "vitest";
import { analysedLineOf, placeLine, relocateLine } from "../src/relocate.js";

const code = (...lines: string[]): string => lines.join("\n");
const ANALYSED = code(
  "async def find_offer(request):", //       1
  "    country = request.country", //                  2
  "    response = await search_catalog(country)", //  3
  "    return response", //                      4
  "", //                                         5
  "async def search_catalog(country):", //            6
  "    return await find(country)", //              7
);

describe("relocateLine", () => {
  test("keeps the line when nothing moved", () => {
    expect(relocateLine(ANALYSED, ANALYSED, 6)).toBe(6);
  });

  test("follows a function that later commits pushed down", () => {
    const now = code("import os", "", "LIMIT = 5", "", ANALYSED);
    expect(relocateLine(ANALYSED, now, 6)).toBe(10);
    expect(relocateLine(ANALYSED, now, 3)).toBe(7);
  });

  test("picks the copy whose neighbours match, not the nearest copy", () => {
    const other = code("def unrelated():", "    response = await search_catalog(country)", "    log(response)");
    const now = code(other, "", "", ANALYSED);
    expect(relocateLine(ANALYSED, now, 3)).toBe(8);
  });

  test("finds the line when its body was edited around it", () => {
    const now = code("async def find_offer(request):", "    country = request.country or DEFAULT", "    response = await search_catalog(country)", "    return response");
    expect(relocateLine(ANALYSED, now, 3)).toBe(3);
  });

  test("is undefined when the line is gone", () => {
    const now = code("async def find_offer(request):", "    return None");
    expect(relocateLine(ANALYSED, now, 6)).toBeUndefined();
  });

  test("does not guess a blank line with no equal neighbours", () => {
    expect(relocateLine(ANALYSED, code("a", "", "b"), 5)).toBeUndefined();
  });

  test("is undefined for a line past the end of the analysed text", () => {
    expect(relocateLine(ANALYSED, ANALYSED, 99)).toBeUndefined();
  });

  test("does not guess a repeated line whose neighbours all changed", () => {
    const now = code("def a():", "    x = 1", "    return response", "# b", "def b():", "    y = 2", "    return response");
    expect(relocateLine(ANALYSED, now, 4)).toBeUndefined();
  });

  test("takes a line that occurs once even when its neighbours changed", () => {
    expect(relocateLine(ANALYSED, code("# new", "async def search_catalog(country):", "    return None"), 6)).toBe(2);
  });

  test("reads Windows line endings", () => {
    expect(relocateLine(ANALYSED, `x\r\n${ANALYSED.replace(/\n/g, "\r\n")}`, 6)).toBe(7);
  });
});

describe("placeLine", () => {
  test("keeps the line when the text did not change", () => {
    expect(placeLine(ANALYSED, ANALYSED, 3)).toEqual({ kind: "here", line: 3 });
  });

  test("keeps the line for a file the analysed commit does not have", () => {
    expect(placeLine("", ANALYSED, 3)).toEqual({ kind: "here", line: 3 });
  });

  test("moves the line with the code", () => {
    expect(placeLine(ANALYSED, code("import os", ANALYSED), 6)).toEqual({ kind: "here", line: 7 });
  });

  test("says gone when the code was deleted", () => {
    expect(placeLine(ANALYSED, code("async def find_offer(request):", "    return None"), 6)).toEqual({ kind: "gone" });
  });
});

describe("analysedLineOf", () => {
  test("maps the cursor in moved code back to the analysed line", () => {
    expect(analysedLineOf(code("import os", "", ANALYSED), ANALYSED, 8)).toBe(6);
  });

  test("uses the nearest line above for a line typed after the analysis", () => {
    const now = code("async def find_offer(request):", "    country = request.country", "    print('typed later')", "    response = await search_catalog(country)");
    expect(analysedLineOf(now, ANALYSED, 3)).toBe(2);
  });

  test("is the same line when nothing changed", () => {
    expect(analysedLineOf(ANALYSED, ANALYSED, 4)).toBe(4);
  });
});
