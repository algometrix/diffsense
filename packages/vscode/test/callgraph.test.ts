import { describe, expect, test } from "vitest";
import type { CallEdge, CallPlace, Report, ReportUnit } from "../../engine/src/report.js";
import { callGraphTree, unitAt, type TreeNode } from "../src/tree.js";

function unit(id: string, head: [number, number] | null, base: [number, number] | null): ReportUnit {
  const range = (r: [number, number] | null) => (r ? { start: r[0], end: r[1] } : null);
  return {
    id, is_test: false, status: "changed", kinds: [], file: id.split("::")[0]!, details: [],
    lines: { base: range(base), head: range(head) }, callers: [], tests: [],
  };
}

function edge(from: string, to: string, change: CallEdge["change"]): CallEdge {
  return { from, to, change, certainty: "confirmed", certainty_source: "engine" };
}

const report = {
  schema: 1, repo: "r", base: "abc1234", head: "def5678", language: ["python"],
  units: [unit("a.py::<module>", [1, 40], [1, 30]), unit("a.py::f", [10, 20], [5, 12]), unit("a.py::g", [22, 30], null)],
  call_edges: [edge("a.py::f", "a.py::g", "new"), edge("a.py::f", "b.py::old", "removed"), edge("a.py::g", "a.py::f", "unchanged")],
  services: [], service_routes: [], data: [], contracts: [], tour: [], unrecognised: [], field_traces: [],
} as unknown as Report;

describe("unitAt", () => {
  test("picks the function that holds the line, not the file's module-level unit", () => {
    expect(unitAt(report, "a.py", 15, "head")?.id).toBe("a.py::f");
  });

  test("falls back to the module-level unit between functions", () => {
    expect(unitAt(report, "a.py", 21, "head")?.id).toBe("a.py::<module>");
  });

  test("uses base line numbers on the base side", () => {
    expect(unitAt(report, "a.py", 6, "base")?.id).toBe("a.py::f");
    expect(unitAt(report, "a.py", 25, "base")?.id).toBe("a.py::<module>");
  });

  test("finds nothing in a file with no reported unit", () => {
    expect(unitAt(report, "z.py", 1, "head")).toBeUndefined();
  });
});

describe("callGraphTree", () => {
  const place = (from: string, to: string, line: number, extra: Partial<CallPlace> = {}): CallPlace => ({
    from, to, file: from.split("::")[0]!, line, side: "head", certainty: "confirmed", is_test: false, entry_points: [], ...extra,
  });
  const called = {
    ...report,
    units: [unit("a.py::Emitter.emit", [10, 20], [5, 12]), unit("svc.py::apply", [1, 30], [1, 29]), unit("a.py::g", [22, 30], null)],
    call_edges: [
      edge("svc.py::apply", "a.py::Emitter.emit", "unchanged"), edge("a.py::Emitter.emit", "a.py::g", "new"),
      edge("a.py::Emitter.emit", "b.py::old", "removed"), edge("svc.py::dropped", "a.py::Emitter.emit", "removed"),
    ],
    callers: [
      place("svc.py::apply", "a.py::Emitter.emit", 27),
      place("svc.py::Service.check", "svc.py::apply", 134),
      place("tasks/refresh.py::run", "svc.py::apply", 23, { certainty: "possible" }),
      place("api/routes.py::post_check", "svc.py::Service.check", 8, { entry_points: ["POST /tickets"] }),
      place("tests/test_a.py::test_emit", "a.py::Emitter.emit", 5, { is_test: true }),
    ],
  } as unknown as Report;
  const tree = callGraphTree(called, "a.py::Emitter.emit");
  const section = (id: string): TreeNode => tree.find((n) => n.id === id)!;
  const outline = (nodes: TreeNode[], depth = 0): string[] =>
    nodes.flatMap((n) => [`${"  ".repeat(depth)}${n.label} | ${n.description ?? ""}`, ...outline(n.children, depth + 1)]);

  test("lists each place that calls the function, and under it who calls that, up to the endpoint", () => {
    expect(outline(section("callgraph/in").children)).toEqual([
      "called by apply | svc.py:27",
      "  called by check | svc.py:134  Service",
      "    called by post_check | API request: POST /tickets  routes.py:8",
      "  called by run | refresh.py:23  not certain",
    ]);
  });

  test("a click on a caller opens the line of the call, also in a file the change does not touch", () => {
    const [apply] = section("callgraph/in").children;
    expect(apply!.location).toEqual({ file: "svc.py", line: 27 });
    expect(apply!.children[1]!.location).toEqual({ file: "tasks/refresh.py", line: 23 });
  });

  test("keeps tests in a closed group at the end, out of the callers", () => {
    expect(tree.at(-1)).toMatchObject({ id: "callgraph/tests", description: "1", children: [{ label: "called by test_emit" }] });
    expect(tree.at(-1)!.expanded).toBeFalsy();
  });

  test("says which function stopped calling it", () => {
    expect(outline(section("callgraph/gone").children)).toEqual(["dropped | svc.py"]);
  });

  test("the function the graph is about is the first row, and every section names it", () => {
    expect(tree.map((n) => [n.label, n.tone])).toEqual([
      ["emit", "focus"], ["Who calls emit", "callers"], ["Stopped calling emit", "removed"], ["What emit calls", "callees"], ["Tests that call emit", undefined],
    ]);
    expect(tree[0]!.description).toBe("changed  a.py:10  Emitter");
  });

  test("splits what it calls into new, removed and kept, each in its colour", () => {
    expect(outline(section("callgraph/out").children)).toEqual([
      "New calls (added by this change) | 1", "  g | changed too  a.py", "Calls removed by this change | 1", "  old | not changed  b.py",
    ]);
    expect(section("callgraph/out").children.map((g) => g.children[0]!.tone)).toEqual(["added", "removed"]);
  });

  test("an endpoint that leads to the function stands out", () => {
    expect(section("callgraph/in").children[0]!.children[0]!.children[0]!.tone).toBe("entry");
  });

  test("a call that is only at base is not shown as a current caller", () => {
    const deleted = { call_edges: [], units: [], callers: [place("b.py::now", "a.py::g", 4), place("b.py::before", "a.py::g", 9, { side: "base" })] } as unknown as Report;
    expect(callGraphTree(deleted, "a.py::g")[1]!.children.map((n) => n.label)).toEqual(["called by now"]);
  });

  test("a removed function shows who called it, once and in the past", () => {
    const removed = { call_edges: [edge("b.py::f", "a.py::gone", "removed")], units: [{ ...unit("a.py::gone", null, [3, 5]), status: "removed" }], callers: [place("b.py::f", "a.py::gone", 4, { side: "base" })] } as unknown as Report;
    const rows = callGraphTree(removed, "a.py::gone");
    expect(rows.map((n) => n.label)).toEqual(["gone", "Who called gone before this change", "What gone called"]);
    expect(rows[1]!.children[0]!.tooltip).toContain("f called gone before this change");
  });

  test("callers that call each other end", () => {
    const loop = { ...called, callers: [place("a.py::f", "a.py::g", 1), place("a.py::g", "a.py::f", 2)] } as Report;
    expect(outline(callGraphTree(loop, "a.py::g")[1]!.children)).toEqual(["called by f | a.py:1", "  called by g | a.py:2"]);
  });

  test("a report without call places shows the callers it knows", () => {
    const { callers: _, ...old } = called;
    expect(outline(callGraphTree(old as Report, "a.py::Emitter.emit")[1]!.children)).toEqual(["called by apply | svc.py:1"]);
  });

  test("says so when nothing calls it", () => {
    expect(callGraphTree(called, "a.py::g")[1]!.children.map((n) => n.label)).toEqual(["No call to it was found in this repository (tests left out)"]);
  });
});
