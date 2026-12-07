import { describe, expect, test } from "vitest";
import type { CallPlace, Report, ReportUnit } from "../../engine/src/report.js";
import { reviewNow, reviewSession } from "../src/reviewSession.js";
import { fingerprintsOf, withReviewed } from "../src/reviewState.js";

const unit = (id: string, extra: Partial<ReportUnit> = {}): ReportUnit => ({
  id, is_test: false, status: "changed", kinds: ["condition"], file: id.split("::")[0]!, details: [],
  lines: { base: { start: 1, end: 5 }, head: { start: 1, end: 5 } }, callers: [], tests: [], ...extra,
});
const place = (from: string, to: string, extra: Partial<CallPlace> = {}): CallPlace => ({
  from, to, file: from.split("::")[0]!, line: 1, side: "head", certainty: "confirmed", is_test: false, entry_points: [], ...extra,
});
const units = [unit("tickets.py::create"), unit("users.py::orphan"), unit("tests/test_tickets.py::test_create", { is_test: true })];
const report: Report = {
  schema: 1, repo: "r", base: "a".repeat(40), head: "b".repeat(40), base_source: null, language: ["python"],
  units, call_edges: [], services: [], service_routes: [], data: [], contracts: [], field_traces: [], tour: [], unrecognised: [],
  callers: [place("api.py::post_tickets", "tickets.py::create", { entry_points: ["POST /tickets"] })],
};

describe("reviewSession", () => {
  test("names the branch by repository and branch, and works out each filter set once", () => {
    const session = reviewSession(report, "/work/box_office", "feature");
    expect(session.branchName).toBe("feature");
    expect(session.filtered(new Set(["tests", "unreached"]))).toBe(session.filtered(new Set(["unreached", "tests"])));
    expect(session.filtered(new Set(["tests"]))).not.toBe(session.filtered(new Set()));
  });
});

describe("reviewNow", () => {
  const session = reviewSession(report, "/work/box_office", "feature");

  test("combines the marks and the filters into what the views show", () => {
    const marks = withReviewed({}, ["tickets.py::create", "tests/test_tickets.py::test_create"], fingerprintsOf(units), true);
    const now = reviewNow(session, marks, new Set(["tests", "unreached"]));
    expect(now.reviewed).toEqual(new Set(["tickets.py::create", "tests/test_tickets.py::test_create"]));
    expect(now.hidden).toEqual(new Set(["users.py::orphan", "tests/test_tickets.py::test_create"]));
    expect(now.progress).toEqual({ reviewed: 1, total: 2 });
  });

  test("with no marks and no filters nothing is reviewed or hidden", () => {
    const now = reviewNow(session, {}, new Set());
    expect(now.reviewed.size).toBe(0);
    expect(now.hidden.size).toBe(0);
  });
});
