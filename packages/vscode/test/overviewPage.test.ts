import { describe, expect, test } from "vitest";
import type { CallPlace, Report, ReportUnit } from "../../engine/src/report.js";
import { applyFilters, insightsOf, type Filter } from "../src/insights.js";
import { overviewModel, shouldOpenOverview, type OverviewModel } from "../src/overview.js";
import { overviewPage, parseOverviewMessage } from "../src/overviewPage.js";

const unit = (id: string, extra: Partial<ReportUnit> = {}): ReportUnit => ({
  id, is_test: false, status: "changed", kinds: ["condition"], file: id.split("::")[0]!, details: [],
  lines: { base: { start: 1, end: 5 }, head: { start: 1, end: 5 } }, callers: [], tests: [], ...extra,
});
const place = (from: string, to: string, extra: Partial<CallPlace> = {}): CallPlace => ({
  from, to, file: from.split("::")[0]!, line: 1, side: "head", certainty: "confirmed", is_test: false, entry_points: [], ...extra,
});
const report = (units: ReportUnit[], callers: CallPlace[] = []): Report => ({
  schema: 1, repo: "r", base: "1234567890".repeat(4), head: "abcdef0123".repeat(4), base_source: null, language: ["python"],
  units, call_edges: [], services: [], service_routes: [], data: [], contracts: [], callers, field_traces: [], tour: [], unrecognised: [],
});
const bump = (id: string, line: number): ReportUnit => unit(id, { kinds: ["boundary"], details: [`boundary: 1 -> 2 (line ${line})`] });

const sample = report(
  [
    unit("tickets.py::create", { kinds: ["condition", "error-handling"] }),
    unit("tickets.py::cancel", { status: "removed", kinds: [], lines: { base: { start: 30, end: 40 }, head: null } }),
    bump("users.py::a", 1), bump("users.py::b", 2), bump("users.py::c", 3),
    unit("receipts.py::round_total", { status: "added", kinds: [], origin: { kind: "extracted-from", unit: "receipts.py::issue", similarity: 0.9 } }),
    unit("users.py::label", { kinds: ["layout-only"] }),
    unit("tests/test_tickets.py::test_create", { is_test: true }),
  ],
  [
    place("api.py::post_tickets", "tickets.py::create", { entry_points: ["POST /tickets"] }),
    place("jobs.py::nightly", "users.py::a", { entry_points: ["job nightly"] }),
    place("api.py::post_tickets", "users.py::a", { entry_points: ["POST /tickets"] }),
    place("tests/test_tickets.py::test_create", "tickets.py::create", { is_test: true }),
  ],
);

const modelOf = (r: Report, reviewed: string[] = [], filters: Filter[] = []): OverviewModel => {
  const active = new Set(filters);
  return overviewModel({ report: r, insights: insightsOf(r), branch: "feature/tickets", reviewed: new Set(reviewed), filters: active, filtered: applyFilters(r.units, active, r) });
};
const NONCE = "n0nce";
const RENDER = "render-1";
/** The page's visible text, tags taken out and spaces made single. */
const text = (html: string): string => html.replace(/<style[^]*?<\/style>|<script[^]*?<\/script>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("overviewModel", () => {
  test("the header counts functions, likely-same ones and tests, and the review's progress", () => {
    const { header } = modelOf(sample, ["tickets.py::create"]);
    expect(header).toMatchObject({ branch: "feature/tickets", base: "1234567", head: "abcdef0", functions: 7, likelySame: 2, tests: 1, progress: { reviewed: 1, total: 7 } });
  });

  test("filters hide functions from the lists and say how many; likely-same ones stay in their own section", () => {
    const model = modelOf(sample, [], ["unreached", "moves", "quiet"]);
    expect(model.readFirst.items.map((row) => row.unit.id)).toEqual(["users.py::a", "tickets.py::create"]);
    expect(model.readFirst.hidden).toBe(3);
    expect(model.likelySame.map((row) => row.unit.id).sort()).toEqual(["receipts.py::round_total", "users.py::label"]);
    expect(model.filters.find((chip) => chip.filter === "unreached")).toMatchObject({ isActive: true, matches: 6 });
  });

  test("a function two entry points reach is in both stories and says so", () => {
    const stories = modelOf(sample).stories.items;
    const shared = stories.flatMap((story) => story.units.items).filter(({ unit: u }) => u.id === "users.py::a");
    expect(shared.map(({ alsoIn }) => alsoIn)).toEqual([1, 1]);
    expect(stories[stories.length - 1]!.start).toBeUndefined();
  });

  test("the overview opens by itself once per branch, only when something changed", () => {
    expect(shouldOpenOverview(true, false, 3)).toBe(true);
    expect(shouldOpenOverview(true, true, 3)).toBe(false);
    expect(shouldOpenOverview(false, false, 3)).toBe(false);
    expect(shouldOpenOverview(true, false, 0)).toBe(false);
  });
});

describe("overviewPage", () => {
  test("shows the header, every section and the copy button", () => {
    const { html } = overviewPage(modelOf(sample, ["tickets.py::create"]), NONCE, RENDER);
    const shown = text(html);
    expect(shown).toContain("feature/ tickets");
    expect(shown).toContain("1234567..abcdef0");
    expect(shown).toContain("7 functions changed · 2 likely no behaviour change · 1 test");
    expect(shown).toContain("1 of 7 reviewed");
    for (const title of ["Read these first", "What this branch does", "Same edit in many places", "No test found that calls it", "Likely no behaviour change", "Copy summary for PR"]) {
      expect(shown).toContain(title);
    }
    expect(shown).toContain("extracted from issue (90% alike)");
    expect(shown).toContain("also in 1 other story");
  });

  test("keeps the nonce on its style and script, and has no inline handlers", () => {
    const { html } = overviewPage(modelOf(sample), NONCE, RENDER);
    expect(html).toContain(`script-src 'nonce-${NONCE}'`);
    expect(html).toContain(`<style nonce="${NONCE}">`);
    expect(html).toContain(`<script nonce="${NONCE}">`);
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(html).not.toMatch(/\sstyle=/);
  });

  test("escapes every text from the repository", () => {
    const evil = report([unit("tickets.py::<img src=x onerror=alert(1)>", { details: ["condition: \"<b>\" (line 1)"] })]);
    const { html } = overviewPage(modelOf(evil), NONCE, RENDER);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  test("a branch with no changes says so, and offers nothing to click", () => {
    const { html, targets } = overviewPage(modelOf(report([])), NONCE, RENDER);
    expect(text(html)).toContain("No changed functions on this branch.");
    expect(targets).toEqual({ places: [], units: [], groups: [] });
  });

  test("a deleted function's place opens the compare, not the file", () => {
    const page = overviewPage(modelOf(sample), NONCE, RENDER);
    const index = page.targets.places.findIndex((at) => at.file === "tickets.py" && at.line === 30);
    expect(page.html).toContain(`data-action="compare" data-index="${index}"`);
    expect(page.html).not.toContain(`data-action="source" data-index="${index}"`);
  });

  test("an edit cluster offers to mark all its functions reviewed, and says when they are", () => {
    const open = overviewPage(modelOf(sample), NONCE, RENDER);
    expect(open.targets.groups).toEqual([["users.py::a", "users.py::b", "users.py::c"]]);
    const done = overviewPage(modelOf(sample, ["users.py::a", "users.py::b", "users.py::c"]), NONCE, RENDER);
    expect(text(done.html)).toContain("All 3 reviewed");
    expect(done.targets.groups).toEqual([]);
  });

  test("an active filter is pressed and its count always shows", () => {
    const { html } = overviewPage(modelOf(sample, [], ["tests"]), NONCE, RENDER);
    expect(html).toMatch(/class="filter on"[^>]*aria-pressed="true"[^>]*>.*?Tests<span class="n">1<\/span>/);
    expect(html).toMatch(/aria-pressed="false"[^>]*>Log-only<span class="n">0<\/span>/);
  });
});

describe("parseOverviewMessage", () => {
  const page = overviewPage(modelOf(sample), NONCE, RENDER);
  const message = (extra: Record<string, unknown>): unknown => ({ page: RENDER, ...extra });

  test("reads each kind of button into an action", () => {
    expect(parseOverviewMessage(message({ action: "compare", index: 0 }), page)).toEqual({ kind: "compare", place: page.targets.places[0] });
    expect(parseOverviewMessage(message({ action: "source", index: 0 }), page)).toEqual({ kind: "open-source", place: page.targets.places[0] });
    expect(parseOverviewMessage(message({ action: "graph", index: 0 }), page)).toEqual({ kind: "call-graph", unitId: page.targets.units[0] });
    expect(parseOverviewMessage(message({ action: "review", index: 0, checked: true }), page)).toEqual({ kind: "set-reviewed", unitIds: [page.targets.units[0]], isReviewed: true });
    expect(parseOverviewMessage(message({ action: "review-all", index: 0 }), page)).toEqual({ kind: "set-reviewed", unitIds: page.targets.groups[0], isReviewed: true });
    expect(parseOverviewMessage(message({ action: "filter", index: 0 }), page)).toEqual({ kind: "toggle-filter", filter: "tests" });
    expect(parseOverviewMessage(message({ action: "copy", index: 0 }), page)).toEqual({ kind: "copy-summary" });
  });

  test("drops what the page did not offer, and clicks on a page since written anew", () => {
    expect(parseOverviewMessage(message({ action: "compare", index: 9999 }), page)).toBeUndefined();
    expect(parseOverviewMessage(message({ action: "compare", index: 0.5 }), page)).toBeUndefined();
    expect(parseOverviewMessage(message({ action: "delete", index: 0 }), page)).toBeUndefined();
    expect(parseOverviewMessage(message({ action: "review", index: 0 }), page)).toBeUndefined();
    expect(parseOverviewMessage({ action: "compare", index: 0, page: "older" }, page)).toBeUndefined();
    expect(parseOverviewMessage("compare", page)).toBeUndefined();
  });
});
