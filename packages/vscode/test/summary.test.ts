import { describe, expect, test } from "vitest";
import type { CallPlace, ContractChange, DataChange, Report, ReportUnit } from "../../engine/src/report.js";
import { insightsOf } from "../src/insights.js";
import { branchSummary } from "../src/summary.js";

const unit = (id: string, extra: Partial<ReportUnit> = {}): ReportUnit => ({
  id, is_test: false, status: "changed", kinds: ["condition"], file: id.split("::")[0]!, details: [],
  lines: { base: { start: 1, end: 5 }, head: { start: 1, end: 5 } }, callers: [], tests: [], ...extra,
});
const place = (from: string, to: string, extra: Partial<CallPlace> = {}): CallPlace => ({
  from, to, file: from.split("::")[0]!, line: 1, side: "head", certainty: "confirmed", is_test: false, entry_points: [], ...extra,
});

const bump = (id: string, line: number): ReportUnit => unit(id, { kinds: ["boundary"], details: [`boundary: 1 -> 2 (line ${line})`] });
const signature: ContractChange = { kind: "signature", unit: "tickets.py::create", before: "(a)", after: "(a, b)", file: "tickets.py", line: 1 };
const data: DataChange = { table: "tickets", structure: [], use: [{ op: "update", columns: [], condition: [], unit: "tickets.py::create", file: "tickets.py", line: 2, change: "new" }] };

const sample: Report = {
  schema: 1, repo: "r", base: "1234567890".repeat(4), head: "feature", base_source: null, language: ["python"],
  units: [
    unit("tickets.py::create"), bump("users.py::a", 1), bump("users.py::b", 2), bump("users.py::c", 3),
    unit("users.py::moved", { status: "moved", kinds: ["moved"] }),
    unit("tests/test_tickets.py::test_create", { is_test: true }),
  ],
  call_edges: [], services: [], service_routes: [], data: [data], contracts: [signature], field_traces: [], tour: [], unrecognised: [],
  callers: [
    place("api.py::post_tickets", "tickets.py::create", { entry_points: ["POST /tickets"] }),
    place("tests/test_tickets.py::test_create", "tickets.py::create", { is_test: true }),
  ],
};

describe("branchSummary", () => {
  const markdown = branchSummary(sample, insightsOf(sample));
  const lines = markdown.split("\n");

  test("opens with the compared commits, short when they are full ids", () => {
    expect(lines[0]).toBe("## Branch summary: `1234567..feature`");
  });

  test("lists every section that has something to say, in order", () => {
    const headings = lines.filter((line) => line.startsWith("### "));
    expect(headings).toEqual([
      "### What this branch does", "### Read these first", "### Data changes", "### Signature changes",
      "### Repeated edits", "### Untested changes", "### Not listed above",
    ]);
  });

  test("tells each story, the functions to read first, and what was set aside", () => {
    expect(lines).toContain("- **API request: POST /tickets**: 1 function, 1 table, 0 outside services. new DB write on table tickets; 1 condition changed");
    expect(lines).toContain("- **Reached by no entry point**: 3 functions, 0 tables, 0 outside services. 3 limit values changed");
    expect(lines).toContain("2. `a`: a limit value changed; no test found that calls it");
    expect(lines).toContain("- `create`: new DB write on table tickets");
    expect(lines).toContain("- `create`: `(a)` -> `(a, b)`");
    expect(lines).toContain("- Same edit in 3 functions (a limit value changed)");
    expect(lines).toContain("- 1 function with likely no behaviour change (moved, renamed, or only formatting)");
    expect(lines).toContain("- 1 changed test function");
  });

  test("uses no em dashes", () => {
    expect(markdown).not.toContain("\u2014");
  });
});
