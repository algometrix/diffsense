import { describe, expect, test } from "vitest";
import { reviewTools } from "../src/reviewTools.js";

const shown = (rows: ReturnType<typeof reviewTools>): string[] =>
  rows.map((row) => `${row.label} -> ${row.action} (${row.description})`);

describe("reviewTools", () => {
  test("the headline features come first, each one click away", () => {
    expect(shown(reviewTools({ progress: { reviewed: 2, total: 14 }, hidden: 0 }))).toEqual([
      "Open branch overview -> diffsense.openOverview (what this branch does, what to read first)",
      "Go to the next change -> diffsense.next (12 of 14 left to review)",
      "Copy summary for PR -> diffsense.copySummary (markdown for the PR description)",
      "Filter changes... -> diffsense.filter (hide tests, moves, import-only...)",
    ]);
  });

  test("the filter row says how many changes the filters hide", () => {
    const filter = reviewTools({ progress: { reviewed: 0, total: 3 }, hidden: 4 }).find((row) => row.id === "tools/filter");
    expect(filter?.description).toBe("4 hidden");
  });

  test("once everything is reviewed, the next row says so and opens the overview", () => {
    const next = reviewTools({ progress: { reviewed: 3, total: 3 }, hidden: 0 }).find((row) => row.id === "tools/next");
    expect([next?.label, next?.action]).toEqual(["Every change is reviewed", "diffsense.openOverview"]);
  });
});
