import { describe, expect, test } from "vitest";
import type { CallPlace, Report, ReportUnit } from "../../engine/src/report.js";
import { chipsOf, glancesOf, hoverName, hoverSentence, statusBarText, unitIndex, viewDescription } from "../src/glance.js";
import { insightsOf } from "../src/insights.js";

const unit = (id: string, extra: Partial<ReportUnit> = {}): ReportUnit => ({
  id, is_test: false, status: "changed", kinds: ["condition"], file: id.split("::")[0]!, details: [],
  lines: { base: { start: 1, end: 20 }, head: { start: 1, end: 20 } }, callers: [], tests: [], ...extra,
});
const place = (from: string, to: string, extra: Partial<CallPlace> = {}): CallPlace => ({
  from, to, file: from.split("::")[0]!, line: 1, side: "head", certainty: "confirmed", is_test: false, entry_points: [], ...extra,
});
const report = (units: ReportUnit[], callers: CallPlace[] = []): Report => ({
  schema: 1, repo: "r", base: "a".repeat(40), head: "b".repeat(40), base_source: null, language: ["python"],
  units, call_edges: [], services: [], service_routes: [], data: [], contracts: [], callers, field_traces: [], tour: [], unrecognised: [],
});

const create = unit("tickets.py::ReceiptService.create", {
  kinds: ["condition", "call-added"], details: ["condition: x (line 3)", "call-added: receipts.issue (line 5)", "call-added: audit.record (line 6)"],
});

describe("chipsOf", () => {
  test("calls are counted from the facts, and a new function says so first", () => {
    expect(chipsOf(create).map((chip) => `${chip.text}/${chip.tone}`)).toEqual(["condition/logic", "+2 calls/calls"]);
    expect(chipsOf(unit("tickets.py::total", { status: "added", kinds: [] })).map((chip) => chip.text)).toEqual(["new"]);
  });

  test("a call kind with no fact still counts one call", () => {
    expect(chipsOf(unit("tickets.py::f", { kinds: ["call-removed"] })).map((chip) => chip.text)).toEqual(["-1 call"]);
  });
});

describe("texts at a glance", () => {
  const r = report([create], [
    place("api.py::post_tickets", "tickets.py::ReceiptService.create", { entry_points: ["POST /tickets"] }),
    place("jobs.py::nightly", "tickets.py::ReceiptService.create", { entry_points: ["job nightly"] }),
  ]);
  const glance = glancesOf(r, insightsOf(r)).get(create.id)!;

  test("the status bar names the chips, the starts and the progress", () => {
    expect(statusBarText(glance, { reviewed: 12, total: 61 }, false)).toBe("$(diff) changed: condition, +2 calls · 2 starts · 12/61 reviewed");
    expect(statusBarText(glance, { reviewed: 12, total: 61 }, true)).toMatch(/^\$\(check\) /);
  });

  test("the hover says what changed, who reaches it and that no test calls it", () => {
    expect(hoverSentence(glance)).toBe("Changed on this branch: a condition changed, calls something new; reached from 2 entry points; no test found that calls it");
  });

  test("the view description adds the hidden count only when the filters hide something", () => {
    expect(viewDescription({ reviewed: 3, total: 10 }, 0)).toBe("3 / 10 reviewed");
    expect(viewDescription({ reviewed: 3, total: 10 }, 4)).toBe("3 / 10 reviewed (4 hidden)");
  });
});

describe("unitIndex", () => {
  const cls = unit("tickets.py::ReceiptService", { lines: { base: null, head: { start: 1, end: 40 } } });
  const method = unit("tickets.py::ReceiptService.create", { lines: { base: null, head: { start: 10, end: 20 } } });
  const top = unit("tickets.py::<module>", { lines: { base: null, head: { start: 1, end: 3 } } });
  const index = unitIndex(report([top, cls, method]));

  test("the smallest unit that holds the line wins, and top-level code comes last", () => {
    expect(index.at("tickets.py", 12, "head")?.id).toBe("tickets.py::ReceiptService.create");
    expect(index.at("tickets.py", 30, "head")?.id).toBe("tickets.py::ReceiptService");
    expect(index.at("tickets.py", 2, "head")?.id).toBe("tickets.py::ReceiptService");
  });

  test("another file, another side or a line outside every unit finds nothing", () => {
    expect(index.at("users.py", 12, "head")).toBeUndefined();
    expect(index.at("tickets.py", 12, "base")).toBeUndefined();
    expect(index.at("tickets.py", 99, "head")).toBeUndefined();
  });

  test("the hover answers to a method's own name, never to top-level code", () => {
    expect(hoverName(method)).toBe("create");
    expect(hoverName(top)).toBeUndefined();
  });
});
