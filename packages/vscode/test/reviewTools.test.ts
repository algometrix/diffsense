import { describe, expect, test } from "vitest";
import { reviewTools } from "../src/reviewTools.js";

const shown = (rows: ReturnType<typeof reviewTools>): string[] =>
  rows.map((row) => `${row.label} -> ${row.action} (${row.description})`);

describe("reviewTools", () => {
  test("the headline features come first, each one click away", () => {
    expect(shown(reviewTools({ progress: { reviewed: 2, total: 14 } }))).toEqual([
      "Open branch overview -> diffsense.openOverview (what this branch does, what to read first)",
      "Go to the next change -> diffsense.next (12 of 14 left to review)",
    ]);
  });

  test("once everything is reviewed, the next row says so and opens the overview", () => {
    const next = reviewTools({ progress: { reviewed: 3, total: 3 } }).find((row) => row.id === "tools/next");
    expect([next?.label, next?.action]).toEqual(["Every change is reviewed", "diffsense.openOverview"]);
  });
});
