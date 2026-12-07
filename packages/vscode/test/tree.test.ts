import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { Report } from "../../engine/src/report.js";
import { InvalidReportError, parseReport } from "../src/source.js";
import { buildTree, messageNode, printable, type TreeNode } from "../src/tree.js";

const samplePath = join(dirname(fileURLToPath(import.meta.url)), "../sample/sample-report.json");
const sample: Report = parseReport(JSON.parse(readFileSync(samplePath, "utf8")));

function search(nodes: TreeNode[], id: string): TreeNode | undefined {
  for (const n of nodes) {
    if (n.id === id) return n;
    const inner = search(n.children, id);
    if (inner) return inner;
  }
  return undefined;
}

function find(nodes: TreeNode[], id: string): TreeNode {
  const found = search(nodes, id);
  if (!found) throw new Error(`no node ${id}`);
  return found;
}

describe("sample report", () => {
  test("has a few entries in every view", () => {
    expect(sample.units.length).toBeGreaterThan(1);
    for (const key of ["call_edges", "services", "data", "contracts", "unrecognised"] as const) {
      expect(sample[key].length, key).toBeGreaterThan(0);
    }
  });
  test("every certainty value appears", () => {
    const seen = new Set([
      ...sample.call_edges.map((e) => e.certainty),
      ...sample.units.flatMap((u) => u.callers.map((c) => c.certainty)),
    ]);
    expect(seen).toEqual(new Set(["confirmed", "possible", "unresolved"]));
  });
});

describe("parseReport", () => {
  test("rejects callers that do not say which version they are in", () => {
    expect(() => parseReport({ ...sample, callers: [{ from: "a.py::f", to: "a.py::g" }] })).toThrow(/older version/);
  });

  test("rejects a wrong schema", () => {
    expect(() => parseReport({ ...sample, schema: 2 })).toThrow(InvalidReportError);
  });
  test("rejects a missing array", () => {
    expect(() => parseReport({ ...sample, units: undefined })).toThrow(/units/);
  });
  test("rejects an edge with a bad certainty", () => {
    const bad = { ...sample, call_edges: [{ ...sample.call_edges[0], certainty: "sure" }] };
    expect(() => parseReport(bad)).toThrow(/certainty/);
  });
});

describe("buildTree", () => {
  const roots = buildTree(sample);

  test("top level: header then the six views", () => {
    expect(roots.map((r) => r.id)).toEqual(["header", "kinds", "contracts", "graph", "services", "data", "unrecognised"]);
    expect(roots[0]?.label).toBe("a1b2c3d..e4f5a6b");
    expect(roots[0]?.description).toContain("6 units");
  });

  test("a unit shows its change kinds as the description and opens at its head line", () => {
    const unit = find(roots, "unit/routes.py::start_checkout");
    expect(unit.description).toBe("changed, error-handling, call-added, decorator");
    expect(unit.location).toEqual({ file: "routes.py", line: 9 });
  });

  test("a removed-side-only unit falls back to the base line", () => {
    const report: Report = {
      ...sample,
      units: [{ ...sample.units[0]!, status: "removed", lines: { base: { start: 4, end: 6 }, head: null } }],
    };
    expect(find(buildTree(report), "unit/routes.py::start_checkout").location?.line).toBe(4);
  });

  test("certainty is text in the description for edges and callers", () => {
    expect(find(roots, "edge/0").description).toBe("new, confirmed (engine)");
    expect(find(roots, "edge/2").description).toContain("unresolved");
    expect(find(roots, "unit/routes.py::start_checkout/caller/app.py::register").description).toBe("possible");
  });

  test("contract, service, data and unrecognised leaves open file:line", () => {
    expect(find(roots, "contract/0").location).toEqual({ file: "client.py", line: 48 });
    expect(find(roots, "contract/0").description).toBe("(none) -> PaymentDeclined");
    expect(find(roots, "service/0/a1").location).toEqual({ file: "client.py", line: 52 });
    expect(find(roots, "service/0/a1").description).toContain("except PaymentDeclined");
    expect(find(roots, "data/0/s0").location).toEqual({ file: "migrations/0002_shipped_at.py", line: 6 });
    expect(find(roots, "unrecognised/0").description).toBe("not understood: parse-error, head side, broken.py");
  });

  test("service routes sit under Outside services as a sub-group, with children", () => {
    const routes = find(roots, "routes");
    expect(find(roots, "services").children.at(-1)).toBe(routes);
    expect(routes.children).toHaveLength(2);
    const first = find(roots, "route/0");
    expect(first.label).toBe("payments.charge_or_raise(saved)");
    expect(first.description).toBe("new, possible");
    expect(first.location).toEqual({ file: "routes.py", line: 14 });
    expect(first.children.map((c) => c.label)).toEqual([
      "entry point: POST /orders",
      "reaches PaymentsGateway: POST /charges/void",
      "reaches PaymentsGateway: ? /charges/void",
      "search stopped at the hop limit",
    ]);
    expect(find(roots, "route/0/reach/0").tooltip).toContain("path as written in the called unit: path");
    expect(find(roots, "route/0/reach/0").description).toBe("2 hops, possible");
  });

  test("a long expanded route label is cut at 100 characters, full text in the tooltip", () => {
    const second = find(roots, "route/1");
    expect(second.label).toHaveLength(100);
    expect(second.label.endsWith("...")).toBe(true);
    expect(second.tooltip).toContain("&legacy=0");
    expect(second.description).toBe("removed, confirmed");
    expect(second.children[0]?.label).toBe("guards: except PaymentDeclined");
  });

  test("the header counts service routes", () => {
    expect(roots[0]?.description).toContain("2 service routes");
  });

  test("a changed data use has before and after children", () => {
    const use = find(roots, "data/0/u2");
    expect(use.children.map((c) => c.label)).toEqual(["before: select id", "after: select id, shipped_at"]);
    expect(use.children[0]?.description).toBe("where paid");
    expect(find(roots, "data/0/u0").children).toEqual([]);
  });

  test("Not understood is grouped by reason with unsupported-language last and collapsed", () => {
    const groups = find(roots, "unrecognised").children;
    expect(groups.map((g) => g.label)).toEqual([
      "config-changed", "parse-error", "client-call", "binary", "outside-system", "no-unit-change",
      "unsupported-language", "Not part of this change",
    ]);
    expect(groups.map((g) => g.expanded)).toEqual([true, true, true, true, true, true, false, undefined]);
    expect(find(roots, "unrecognised/outside").children[0]?.label).toBe("def g(:");
    expect(find(roots, "unrecognised/outside").children[0]?.description).toContain("base side");
    expect(find(roots, "unrecognised/2").location).toEqual({ file: "notes.md", line: 1 });
  });

  test("a report from before service_routes existed still parses and renders", () => {
    const { service_routes: _drop, ...old } = sample;
    const parsed = parseReport(old);
    expect(parsed.service_routes).toEqual([]);
    expect(find(buildTree(parsed), "routes").children).toEqual([]);
  });

  test("Change kinds splits into Source (expanded) and Tests (collapsed) with counts", () => {
    const [source, tests] = find(roots, "kinds").children;
    expect([source?.label, source?.description, source?.expanded]).toEqual(["Source", "5", true]);
    expect([tests?.label, tests?.description, tests?.expanded]).toEqual(["Tests", "1", undefined]);
    expect(tests?.children[0]?.label).toBe("tests/test_checkout.py::test_declined_charge_cancels_order");
  });

  test("module-level units are labelled by file, and new kinds render from the data", () => {
    const mod = find(roots, "unit/settings.py::<module>");
    expect(mod.label).toBe("settings.py (module level)");
    expect(mod.tooltip).toBe("settings.py::<module>");
    expect(find(roots, "unit/client.py::PaymentsGateway.charge").description).toContain("call-target");
  });

  test("call graph groups edges by calling unit; unchanged edges are collapsed under it; tests last", () => {
    const graph = find(roots, "graph");
    expect(graph.description).toBe("5");
    expect(graph.children.map((c) => c.label)).toEqual([
      "routes.py::start_checkout", "client.py::PaymentsGateway.charge", "Tests",
    ]);
    const caller = find(roots, "graph/routes.py::start_checkout");
    expect(caller.description).toBe("1 new, 1 removed, 1 unchanged");
    expect(caller.children.map((c) => c.label)).toEqual([
      "-> repo.py::OrdersRepo.save", "-> repo.py::OrdersRepo.cancel_old", "unchanged (1)",
    ]);
    expect(find(roots, "graph/routes.py::start_checkout/unchanged").expanded).toBeUndefined();
    expect(find(roots, "graph/tests").children).toHaveLength(1);
  });

  test("service calls show certainty as a word", () => {
    expect(find(roots, "service/0/b0").description).toMatch(/^confirmed, /);
    expect(find(roots, "service/0/a1").description).toMatch(/^possible, /);
  });

  test("a direct service call with an unknown method shows ?", () => {
    const call = find(roots, "service/0/a2");
    expect(call.label).toBe("after: ? /charges/void");
    expect(call.description).toMatch(/^possible, /);
  });

  test("a removed edge whose target is a base-side id opens the caller", () => {
    const edge = find(roots, "graph/routes.py::start_checkout").children.find((c) => c.description?.startsWith("removed"));
    expect(edge?.label).toBe("-> repo.py::OrdersRepo.cancel_old");
    expect(edge?.location).toEqual({ file: "routes.py", line: 9 });
  });

  test("a route without truncated (older report) renders without the stop line", () => {
    const old = JSON.parse(JSON.stringify(sample)) as Report;
    for (const route of old.service_routes) delete (route as { truncated?: boolean }).truncated;
    const kids = find(buildTree(parseReport(old)), "route/0").children.map((c) => c.label);
    expect(kids).not.toContain("search stopped at the hop limit");
  });

  test("a data use shows its detail line", () => {
    const use = find(roots, "data/0/u3");
    expect(use.children[0]?.label).toContain("table is one of");
  });

  test("labels, descriptions and tooltips are sanitised", () => {
    const evil: Report = {
      ...sample,
      contracts: [{ ...sample.contracts[0]!, unit: "a\u001b[31m\u202eb", before: "x\u009fy", after: "z\u007f" }],
    };
    const c = find(buildTree(evil), "contract/0");
    expect(c.label).toBe("raises: a\\x1b[31m\\u202eb");
    expect(c.description).toBe("x\\x9fy -> z\\x7f");
    expect(messageNode("bad\nline").label).toBe("bad\\x0aline");
  });

  test("the base note is the first line under the header and is not counted as not understood", () => {
    const header = roots[0]!;
    expect(header.children.map((c) => c.label)).toEqual([
      'base "develop" (a1b2c3d) was taken from the setup file given with --config',
    ]);
    // a --config file may lie outside the repo: nothing to open
    expect(header.children[0]?.location).toBeUndefined();
    expect(header.expanded).toBe(true);
    expect(header.description).toContain("8 not understood");
    expect(find(roots, "unrecognised").description).toBe("8");
  });

  test("every unit with details shows them as child lines, import units included", () => {
    for (const unit of sample.units) {
      const kids = find(roots, `unit/${unit.id}`).children.map((c) => c.label);
      for (const d of unit.details) expect(kids, unit.id).toContain(d);
    }
    expect(find(roots, "unit/routes.py::<module>").description).toBe("changed, import");
    expect(find(roots, "unit/routes.py::<module>").children[0]?.label).toBe("import added: from repo import OrdersRepo");
  });

  test("an empty report still shows every view with a zero count", () => {
    const empty = buildTree({ ...sample, units: [], call_edges: [], services: [], service_routes: [], data: [], contracts: [], unrecognised: [] });
    expect(empty.slice(1).map((r) => r.description)).toEqual(["0", "0", "0", "0", "0", "0"]);
  });
});

describe("printable", () => {
  test.each([
    ["\u0000", "\\x00"], ["\u001b", "\\x1b"], ["\u007f", "\\x7f"], ["\u0085", "\\x85"],
    ["\u202a", "\\u202a"], ["\u202e", "\\u202e"], ["\u2066", "\\u2066"], ["\u2069", "\\u2069"],
  ])("escapes %j", (input, expected) => {
    expect(printable(`a${input}b`)).toBe(`a${expected}b`);
  });
  test("keeps ordinary text, including non-ASCII", () => {
    expect(printable("naïve 日本 -> ok")).toBe("naïve 日本 -> ok");
  });
});

describe("older reports", () => {
  test("a report without any of the later optional fields parses and renders", () => {
    const old = JSON.parse(JSON.stringify(sample)) as Record<string, unknown>;
    delete old["service_routes"];
    const r = parseReport(old);
    expect(buildTree(r)).toHaveLength(7);
  });
});
