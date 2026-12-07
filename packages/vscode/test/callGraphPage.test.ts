import { describe, expect, test } from "vitest";
import type { CallEdge, CallPlace, Report, ReportUnit } from "../../engine/src/report.js";
import { buildCallGraph, type CallGraph } from "../src/callGraph.js";
import { callGraphPage, foldUnchanged } from "../src/callGraphPage.js";

const place = (from: string, to: string, line: number, extra: Partial<CallPlace> = {}): CallPlace => ({
  from, to, file: from.split("::")[0]!, line, side: "head", certainty: "confirmed", is_test: false, entry_points: [], ...extra,
});
const picked = { id: "a.py::pick", is_test: false, status: "added", kinds: [], file: "a.py", details: [], lines: { base: null, head: { start: 3, end: 9 } }, callers: [], tests: [] } as unknown as ReportUnit;
const report = (callers: CallPlace[], extra: Partial<Report> = {}): Report => ({ units: [picked], call_edges: [], callers, ...extra }) as unknown as Report;
const edge = (from: string, to: string, change: CallEdge["change"]): CallEdge => ({ from, to, change, certainty: "confirmed", certainty_source: "engine" });
const GET = { entry_points: ["GET /tickets/{id}"] };

/** Each path as "START text | hop:line > hop:line > target", the way a person reads the row. */
const rows = (graph: CallGraph): string[] =>
  graph.paths.map((path) => `${path.starts.map((start) => `${start.kind}: ${start.text}`).join(", ") || "no start"} | ${[...path.hops.map((hop) => `${hop.name}:${hop.call.line}`), graph.name].join(" > ")}`);

describe("buildCallGraph", () => {
  test("each way to the function is one path, from what starts it to the function", () => {
    const graph = buildCallGraph(report([place("b.py::mid", "a.py::pick", 1), place("c.py::get", "b.py::mid", 2, GET), place("c.py::get", "a.py::pick", 3, GET)]), "a.py::pick");
    expect(rows(graph)).toEqual([
      "API request: GET /tickets/{id} | get:3 > pick",
      "API request: GET /tickets/{id} | get:2 > mid:1 > pick",
    ]);
  });

  test("API requests come first, then jobs, then paths nothing known starts", () => {
    const graph = buildCallGraph(report([
      place("z.py::orphan", "a.py::pick", 9),
      place("j.py::loop", "a.py::pick", 5, { entry_points: ["job refresh"] }),
      place("c.py::get", "a.py::pick", 7, GET),
    ]), "a.py::pick");
    expect(rows(graph)).toEqual([
      "API request: GET /tickets/{id} | get:7 > pick",
      "Background job: refresh | loop:5 > pick",
      "no start | orphan:9 > pick",
    ]);
  });

  test("functions that call each other do not loop", () => {
    const graph = buildCallGraph(report([place("b.py::x", "a.py::pick", 1), place("b.py::y", "b.py::x", 2), place("b.py::x", "b.py::y", 3), place("a.py::pick", "b.py::y", 4)]), "a.py::pick");
    expect(rows(graph)).toEqual(["no start | y:2 > x:1 > pick"]);
  });

  test("a job that something else also calls ends one path and goes on into a longer one", () => {
    const job = { entry_points: ["job loop"] };
    const graph = buildCallGraph(report([place("j.py::loop", "a.py::pick", 1, job), place("m.py::boot", "j.py::loop", 2), place("c.py::get", "m.py::boot", 3, GET)]), "a.py::pick");
    expect(rows(graph)).toEqual([
      "API request: GET /tickets/{id} | get:3 > boot:2 > loop:1 > pick",
      "Background job: loop | loop:1 > pick",
    ]);
  });

  test("a call added on this branch is marked on the hop that makes it; tests are kept apart", () => {
    const graph = buildCallGraph(report([place("b.py::mid", "a.py::pick", 4), place("tests/t.py::test_pick", "a.py::pick", 8, { is_test: true })], { call_edges: [edge("b.py::mid", "a.py::pick", "new")] }), "a.py::pick");
    expect(graph.paths[0]!.hops.map((hop) => hop.isNew)).toEqual([true]);
    expect(graph.tests).toEqual([{ name: "test_pick", location: { file: "tests/t.py", line: 8 } }]);
  });

  test("a caller that calls twice is one hop, at its first call", () => {
    const graph = buildCallGraph(report([place("b.py::mid", "a.py::pick", 9), place("b.py::mid", "a.py::pick", 4)]), "a.py::pick");
    expect(rows(graph)).toEqual(["no start | mid:4 > pick"]);
  });

  test("callers that fan out are cut to a readable number, and the rest is counted", () => {
    const callers = Array.from({ length: 45 }, (_, i) => place(`m${i}.py::f${i}`, "a.py::pick", i + 1));
    const graph = buildCallGraph(report(callers), "a.py::pick");
    expect(graph.paths).toHaveLength(40);
    expect([graph.hiddenPaths, graph.hiddenIsLowerBound]).toEqual([5, false]);
  });
});

describe("callGraphPage", () => {
  test("an endpoint that is picked itself is its own path and says what starts it", () => {
    const { html } = callGraphPage(buildCallGraph(report([], { entry_points: { "a.py::pick": ["POST /tickets"] } }), "a.py::pick"), "n");
    expect(html).toContain("Started by <b>1 API request</b>.");
    expect(html).toMatch(/<span class="badge api"[^>]*>API<\/span><code>POST \/<wbr>tickets<\/code>/);
  });

  test("every name opens the line where it makes its call, and the title opens the function", () => {
    const { html, places } = callGraphPage(buildCallGraph(report([place("b.py::mid", "a.py::pick", 7)]), "a.py::pick"), "n");
    expect(places).toEqual([{ file: "b.py", line: 7 }, { file: "a.py", line: 3 }]);
    expect(html).toMatch(/<button class="head" data-open="0" title="mid calls pick: open b\.py:7">/);
    expect(html).toContain(`<span class="tag new">NEW FUNCTION</span>`);
  });

  test("a path nothing known starts says so", () => {
    const { html } = callGraphPage(buildCallGraph(report([place("b.py::mid", "a.py::pick", 7)]), "a.py::pick"), "n");
    expect(html).toContain("NO START");
    expect(html).toContain("No API request, job or command that leads to it was found.");
  });

  test("a changed function shows what changed and sorts its calls into new, no longer and still called", () => {
    const changedUnit = { ...picked, status: "changed", kinds: ["call-added", "call-removed"], details: ["boundary: 20 -> 30 (line 5)"] } as unknown as ReportUnit;
    const graph = buildCallGraph({ ...report([]), units: [changedUnit], call_edges: [edge("a.py::pick", "b.py::fresh", "new"), edge("a.py::pick", "b.py::gone", "removed"), edge("a.py::pick", "b.py::kept", "unchanged"), edge("a.py::pick", "unresolved:conn.execute", "removed")] } as unknown as Report, "a.py::pick");
    const { html } = callGraphPage(graph, "n");
    const ticket = ["What changed", "calls something new", "boundary: 20 -&gt; 30 (line 5)", "New calls", "fresh", "No longer called", "gone", "conn.<wbr>execute", "Still called", "kept"];
    const at = ticket.map((text) => html.indexOf(text));
    expect(at.every((index) => index > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  test("the code shows removed and added lines, and marks the calls in it", () => {
    const graph = { ...buildCallGraph(report([]), "a.py::pick"), status: "changed" as const, callees: [{ name: "fresh", place: "b.py", change: "new" as const, isCertain: true }], code: [
      { kind: "removed" as const, text: "    gone()", line: 4 }, { kind: "added" as const, text: "    fresh()", line: 5 },
    ] };
    const { html } = callGraphPage(graph, "n");
    expect(html).toContain(`<tr class="removed"><td class="num">4</td><td class="sign">−</td><td class="text">    gone()</td></tr>`);
    expect(html).toContain(`<mark class="new">fresh</mark>()`);
  });

  test("text from the code cannot become markup or script", () => {
    const bad = { entry_points: ["GET /</script><img src=x>"] };
    const { html } = callGraphPage(buildCallGraph(report([place("b.py::<module></script>", "a.py::pick", 1, bad)]), "a.py::pick"), "n");
    expect(html).not.toContain("<img");
    expect(html.match(/<\/script>/g)).toHaveLength(1);
  });
});

describe("foldUnchanged", () => {
  test("keeps each change with three lines around it and folds the rest", () => {
    const code = Array.from({ length: 12 }, (_, i) => ({ kind: (i === 8 ? "added" : "same") as "added" | "same", text: `l${i}`, line: i + 1 }));
    expect(foldUnchanged(code).map((line) => ("folded" in line ? `…${line.folded}` : line.text))).toEqual(["…5", "l5", "l6", "l7", "l8", "l9", "l10", "l11"]);
  });
});
