import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { CallEdge, Report, ReportUnit } from "../../engine/src/report.js";
import { parseReport } from "../src/source.js";
import { parseHunks } from "../src/git.js";
import { buildFileList, buildReview, changeStops, shortName, type ListedFile } from "../src/review.js";
import type { TreeNode } from "../src/tree.js";

function unit(id: string, line: number, extra: Partial<ReportUnit> = {}): ReportUnit {
  return {
    id, is_test: false, status: "changed", kinds: [], file: id.split("::")[0]!, details: [],
    lines: { base: { start: line, end: line + 5 }, head: { start: line, end: line + 5 } }, callers: [], tests: [],
    ...extra,
  };
}

function edge(from: string, to: string, change: CallEdge["change"]): CallEdge {
  return { from, to, change, certainty: "confirmed", certainty_source: "engine" };
}

function report(parts: Partial<Report>): Report {
  return {
    schema: 1, repo: "r", base: "abc1234", head: "def5678", language: ["python"], units: [], call_edges: [],
    services: [], service_routes: [], data: [], contracts: [], tour: [], unrecognised: [], field_traces: [],
    ...parts,
  } as unknown as Report;
}

const byId = (nodes: TreeNode[], id: string): TreeNode | undefined => nodes.find((n) => n.id === id);

/** The row with this id, at any depth. */
function row(nodes: TreeNode[], id: string): TreeNode {
  for (const n of nodes) {
    if (n.id === id) return n;
    try {
      return row(n.children, id);
    } catch {
      // not under this row
    }
  }
  throw new Error(`no row ${id}`);
}

/** The tree as indented lines: folders end in "/". */
function outline(nodes: TreeNode[], depth = 0): string[] {
  return nodes.flatMap((n) =>
    n.folderPath !== undefined
      ? [`${"  ".repeat(depth)}${n.label}/`, ...outline(n.children, depth + 1)]
      : [`${"  ".repeat(depth)}${n.label}`],
  );
}

describe("shortName", () => {
  test("drops the file", () => expect(shortName("app/x.py::Ticket.save")).toBe("Ticket.save"));
  test("names module-level code in plain words", () => expect(shortName("app/x.py::<module>")).toBe("(top of file)"));
  test("leaves a plain file path as it is", () => expect(shortName("app/x.py")).toBe("app/x.py"));
  test("drops the marker of a call with no known target", () => expect(shortName("unresolved:self.r.get")).toBe("self.r.get"));
});

describe("buildReview", () => {
  const sample = report({
    units: [
      unit("app/b.py::g", 30, { status: "added" }),
      unit("app/b.py::f", 10, { kinds: ["signature", "call-added"] }),
      unit("app/a.py::<module>", 1, { kinds: ["import"] }),
      unit("tests/test_b.py::test_f", 5, { is_test: true }),
    ],
    call_edges: [edge("app/b.py::f", "app/b.py::g", "new"), edge("app/b.py::f", "app/c.py::old", "removed"), edge("app/b.py::f", "app/c.py::same", "unchanged")],
  });
  const tree = buildReview(sample);

  test("opens with a count of changed functions and files, tests left out", () => {
    expect(tree[0]?.label).toBe("3 functions changed in 2 files");
  });

  test("leaves out a section that has nothing in it", () => {
    expect(tree.map((n) => n.id)).toEqual(["review/title", "code", "tests"]);
  });

  test("lists files in order, and the functions of a file from top to bottom", () => {
    expect(outline(byId(tree, "code")!.children)).toEqual(["app/", "  a.py", "  b.py"]);
    expect(row(tree, "code/file/app/b.py").children.map((u) => u.label)).toEqual(["f", "g"]);
  });

  test("says in plain words what changed in a function", () => {
    const [f, g] = row(tree, "code/file/app/b.py").children;
    expect(f?.description).toBe("parameters changed, calls something new");
    expect(g?.description).toBe("new");
  });

  test("names the functions a changed function started and stopped calling, not calls with no known target", () => {
    const f = row(tree, "code/file/app/b.py").children[0]!;
    expect(f.children.map((n) => `${n.label} | ${n.description}`)).toEqual(["g | new call, a new function", "old | call removed"]);
  });

  test("keeps tests in their own section, closed", () => {
    const tests = byId(tree, "tests")!;
    expect(tests.expanded).toBeUndefined();
    expect(row(tree, "tests/file/tests/test_b.py").children[0]?.label).toBe("test_f");
  });

  test("lets every function row open its call graph", () => {
    expect(row(tree, "code/file/app/b.py").children.map((u) => u.unitId)).toEqual(["app/b.py::f", "app/b.py::g"]);
  });
});

describe("buildReview on the sample report", () => {
  const samplePath = join(dirname(fileURLToPath(import.meta.url)), "../sample/sample-report.json");
  const tree = buildReview(parseReport(JSON.parse(readFileSync(samplePath, "utf8"))));

  test("puts the effects outside the code before the code", () => {
    expect(tree.map((n) => n.id).slice(0, 3)).toEqual(["review/title", "effects", "code"]);
  });

  test("gives every row a unique id", () => {
    const ids: string[] = [];
    const walk = (nodes: TreeNode[]): void => nodes.forEach((n) => { ids.push(n.id); walk(n.children); });
    walk(tree);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("changeStops", () => {
  test("goes file by file, top to bottom, source before tests", () => {
    const stops = changeStops(report({
      units: [unit("tests/t.py::t", 1, { is_test: true }), unit("b.py::z", 40), unit("b.py::a", 2), unit("a.py::k", 9)],
    }));
    expect(stops.map((s) => `${s.unitId}:${s.line}`)).toEqual(["a.py::k:9", "b.py::a:2", "b.py::z:40", "tests/t.py::t:1"]);
  });
});

describe("calls to other services", () => {
  const route = (change: "new" | "removed", target: string, path: string) => ({
    change, unit: "app/b.py::f", file: "app/b.py", line: 12, call: "helper", args: [], guards: [], target, entry_points: [],
    reaches: [{ service: "unknown", method: "GET", path, unit: "app/c.py::send", file: "app/c.py", line: 3, hops: 2, certainty: "confirmed" }],
    truncated: false, certainty: "confirmed", certainty_source: "engine",
  });
  const rows = (parts: Partial<Report>): string[] => {
    const effects = buildReview(report(parts)).find((n) => n.id === "effects");
    return (effects?.children[0]?.children ?? []).map((n) => `${n.label} | ${n.description}`);
  };

  test("says which function reaches an outside service, and through which helper", () => {
    expect(rows({ service_routes: [route("new", "app/c.py::Client.search", "url")] as unknown as Report["service_routes"] })).toEqual([
      "f now reaches an outside service through Client.search | GET",
    ]);
  });

  test("shows a path that is written out, and not a helper's parameter name", () => {
    expect(rows({ service_routes: [route("removed", "app/c.py::get", "/tickets/{id}")] as unknown as Report["service_routes"] })).toEqual([
      "f no longer reaches an outside service through get | GET /tickets/{id}",
    ]);
  });

  test("lists the same function and helper once", () => {
    const twice = [route("new", "app/c.py::get", "url"), route("new", "app/c.py::get", "url")];
    expect(rows({ service_routes: twice as unknown as Report["service_routes"] })).toHaveLength(1);
  });

  test("a call that makes the same request with other arguments gained and lost nothing", () => {
    const same = [route("removed", "app/c.py::get", "/tickets"), { ...route("new", "app/c.py::get", "/tickets"), args: [{ text: "retry=True", expanded: null }] }];
    expect(rows({ service_routes: same as unknown as Report["service_routes"] })).toEqual([]);
  });

  test.each([
    ["the argument passed as the URL", route("removed", "app/c.py::get", "OLD_URL"), route("new", "app/c.py::get", "NEW_URL")],
    ["the value of a local passed as the URL",
      { ...route("removed", "app/c.py::get", "url"), args: [{ text: "url", expanded: "'/a'" }] },
      { ...route("new", "app/c.py::get", "url"), args: [{ text: "url", expanded: "'/b'" }] }],
  ])("a changed request is listed when the difference is %s", (_, before, after) => {
    expect(rows({ service_routes: [before, after] as unknown as Report["service_routes"] })).toHaveLength(2);
  });

  test("requests that tests make are not effects", () => {
    const inTest = { ...route("new", "app/c.py::get", "/tickets"), unit: "tests/test_b.py::f", file: "tests/test_b.py" };
    expect(rows({ service_routes: [inTest] as unknown as Report["service_routes"], test_files: ["tests/test_b.py"] })).toEqual([]);
  });
});

describe("buildFileList", () => {
  const files = [
    { status: "changed" as const, path: "app/b.py", oldPath: "app/b.py", lines: { added: 12, deleted: 3 } },
    { status: "renamed" as const, path: "docs/new.md", oldPath: "docs/old.md", lines: { added: 0, deleted: 0 } },
    { status: "added" as const, path: "logo.png", oldPath: "logo.png", lines: null },
  ];

  test("opens with the file count and the line totals", () => {
    const [title] = buildFileList(files, "abc1234 compared with working tree");
    expect(`${title?.label} | ${title?.description}`).toBe("3 files changed | +12 -3   abc1234 compared with working tree");
  });

  test("arranges the files as the folder tree of the repository", () => {
    expect(outline(buildFileList(files, "x").slice(1))).toEqual(["app/", "  b.py", "docs/", "  new.md", "logo.png"]);
  });

  test("shows a chain of folders that hold nothing else as one row", () => {
    const deep = [
      { status: "changed" as const, path: "app/web/routes/a.py", oldPath: "app/web/routes/a.py", lines: null },
      { status: "changed" as const, path: "app/web/routes/b.py", oldPath: "app/web/routes/b.py", lines: null },
      { status: "changed" as const, path: "app/db.py", oldPath: "app/db.py", lines: null },
    ];
    expect(outline(buildFileList(deep, "x").slice(1))).toEqual(["app/", "  web/routes/", "    a.py", "    b.py", "  db.py"]);
  });

  test("gives each file its status letter and line counts, and each folder its file count", () => {
    const rows = buildFileList(files, "x");
    expect(row(rows, "files/app/b.py").description).toBe("M  +12 -3");
    expect(row(rows, "files/docs/new.md").description).toBe("R  +0 -0  from docs/old.md");
    expect(row(rows, "files/logo.png").description).toBe("A");
    expect(row(rows, "files/folder/app").description).toBe("1 file");
  });

  test("opens every file at its first line when clicked", () => {
    expect(row(buildFileList(files, "x"), "files/app/b.py").location).toEqual({ file: "app/b.py", line: 1 });
  });

  test("has no rows under a file before the analysis is ready", () => {
    expect(row(buildFileList(files, "x"), "files/app/b.py").children).toEqual([]);
  });

  test("lists a file's changed functions under it once the analysis is ready", () => {
    const analysed = report({ units: [unit("app/b.py::g", 30), unit("app/b.py::f", 10), unit("other.py::h", 1)] });
    expect(row(buildFileList(files, "x", analysed), "files/app/b.py").children.map((r) => r.label)).toEqual(["f", "g"]);
  });
});

describe("parseHunks", () => {
  const diff = [
    "diff --git a/app/b.py b/app/b.py",
    "--- a/app/b.py",
    "+++ b/app/b.py",
    "@@ -12 +12,2 @@ def f():",
    "-    return 1",
    "+    --- not a header",
    "+    return 2",
    "@@ -30,2 +30,0 @@",
    "-    a()",
    "-    b()",
    "diff --git a/gone.py b/gone.py",
    "--- a/gone.py",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-x = 1",
    "",
  ].join("\n");

  test("reads each block with its lines and positions", () => {
    expect(parseHunks(diff).get("app/b.py")).toEqual([
      { oldStart: 12, oldLines: ["    return 1"], newStart: 12, newLines: ["    --- not a header", "    return 2"] },
      { oldStart: 30, oldLines: ["    a()", "    b()"], newStart: 30, newLines: [] },
    ]);
  });

  test("files a deleted file under its old path", () => {
    expect(parseHunks(diff).get("gone.py")).toHaveLength(1);
  });
});

describe("the lines that differ", () => {
  const file = (hunks: ListedFile["hunks"]): ListedFile[] => [{ status: "changed", path: "app/b.py", oldPath: "app/b.py", lines: null, hunks }];
  const units = [
    unit("app/b.py::<module>", 1, { lines: { base: { start: 1, end: 99 }, head: { start: 1, end: 99 } } }),
    unit("app/b.py::f", 10, { kinds: ["constant"] }),
    unit("app/b.py::g", 20, { kinds: ["docs-only"] }),
    unit("app/b.py::h", 30, { kinds: [] }),
  ];
  const changed = file([
    { oldStart: 13, oldLines: ["    limit = 20"], newStart: 13, newLines: ["    limit = 30", ""] },
    { oldStart: 21, oldLines: ["    # old"], newStart: 22, newLines: ["    # new"] },
  ]);
  const tree = buildReview(report({ units }), changed);

  test("a changed function opens on its first changed line, and does not repeat the code in the tree", () => {
    const f = row(tree, "code/app/b.py::f");
    expect(f.children).toEqual([]);
    expect(f.location).toEqual({ file: "app/b.py", line: 13 });
    expect(f.description).toBe("+2 -1  a constant changed");
  });

  test("a function with only comment changes, or with no line of its own changed, is in the quiet section", () => {
    const quiet = byId(tree, "quiet")!;
    expect(quiet.expanded).toBeUndefined();
    expect(quiet.children[0]?.children[0]?.children.map((n) => n.label)).toEqual(["(top of file)", "g", "h"]);
    expect(tree[0]?.label).toBe("1 function changed in 1 file");
  });

  test("next and previous stop only at real changes, on the first line that differs", () => {
    expect(changeStops(report({ units }), changed)).toEqual([{ unitId: "app/b.py::f", file: "app/b.py", line: 13 }]);
  });

  test("with no line data every unit is listed and opens at its first line", () => {
    expect(row(buildReview(report({ units })), "code/app/b.py::h").location).toEqual({ file: "app/b.py", line: 30 });
  });
});

describe("endpoints, errors and log messages", () => {
  const contract = (kind: string, unitId: string, before: string | null, after: string | null) => ({ kind, unit: unitId, before, after, file: "app/b.py", line: 3 });
  const units = [unit("app/b.py::f", 1), unit("app/b.py::fresh", 20, { status: "added" })];
  const labels = (contracts: unknown[]): string[] => {
    const effects = buildReview(report({ units, contracts: contracts as Report["contracts"] })).find((n) => n.id === "effects");
    return (effects?.children[0]?.children ?? []).map((n) => `${n.label} | ${n.description}`);
  };

  test("says what a changed function now does", () => {
    expect(labels([contract("log-line", "app/b.py::f", null, "'failed'"), contract("raises", "app/b.py::f", "NotFound", null)])).toEqual([
      "f now logs: 'failed' | ",
      "f no longer raises: NotFound | ",
    ]);
  });

  test("parameters of an existing function are in a group of their own, after the effects", () => {
    const contracts = [contract("signature", "app/b.py::f", "(a)", "(a, b)"), contract("log-line", "app/b.py::f", null, "'x'")];
    const effects = buildReview(report({ units, contracts: contracts as Report["contracts"] })).find((n) => n.id === "effects")!;
    expect(effects.children.map((group) => [group.id, group.children.length])).toEqual([["effects/contracts", 1], ["effects/parameters", 1]]);
  });

  test("a new function is not a changed log line or error; only its endpoint is listed", () => {
    expect(labels([contract("log-line", "app/b.py::fresh", null, "'x'"), contract("route", "app/b.py::fresh", null, "POST /tickets")])).toEqual([
      "New endpoint: POST /tickets | fresh",
    ]);
  });
});

describe("changed lines that span more than one unit", () => {
  // One block: a changed constant, then a new function directly below it.
  const block = { oldStart: 3, oldLines: ["FILTERS = (a,)"], newStart: 3, newLines: ["FILTERS = (a, b)", "def b(x):", "    return x"] };
  const file: ListedFile = { status: "changed", path: "a.py", oldPath: "a.py", lines: { added: 3, deleted: 1 }, hunks: [block] };
  const top = unit("a.py::<module>", 1, { kinds: ["constant"], lines: { base: { start: 1, end: 9 }, head: { start: 1, end: 11 } } });
  const fresh = unit("a.py::b", 4, { status: "added", lines: { base: null, head: { start: 4, end: 5 } } });

  test("top-level code next to a new function is a change, not the same behaviour", () => {
    const tree = buildReview(report({ units: [top, fresh] }), [file]);
    expect(tree.find((n) => n.id === "quiet")).toBeUndefined();
    expect(row(tree, "code/a.py::<module>").description).toContain("+1 -1");
  });

  test("a function counts only its own lines of the block", () => {
    const edited = unit("a.py::b", 4, { kinds: ["constant"], lines: { base: { start: 4, end: 5 }, head: { start: 4, end: 5 } } });
    expect(row(buildReview(report({ units: [edited] }), [file]), "code/a.py::b").description).toContain("+2 -0");
  });
});

describe("what the view claims", () => {
  const call = (unitId: string, path: string, timeout: string | null = null) => ({
    service: "unknown", method: "GET", path, guards: [], unit: unitId, file: unitId.split("::")[0]!, line: 3, timeout, tags: [], certainty: "confirmed",
  });
  const serviceLabels = (units: ReportUnit[], before: unknown[], after: unknown[]): string[] => {
    const services = [{ entry_point: "e", service: "unknown", before, after }] as unknown as Report["services"];
    const effects = buildReview(report({ units, services })).find((n) => n.id === "effects");
    return (effects?.children[0]?.children ?? []).map((n) => n.label);
  };

  test("a function that did not change is never said to call something new", () => {
    expect(serviceLabels([unit("a.py::f", 1)], [], [call("client.py::get", "'/x'")])).toEqual([]);
  });

  test("a request that moved to another function is listed for both", () => {
    expect(serviceLabels([unit("a.py::f", 1), unit("a.py::g", 9)], [call("a.py::f", "'/x'")], [call("a.py::g", "'/x'")])).toEqual([
      "g now calls an outside service: GET '/x'", "f no longer calls an outside service: GET '/x'",
    ]);
  });

  test("a changed time limit of a request is listed", () => {
    expect(serviceLabels([unit("a.py::f", 1)], [call("a.py::f", "'/x'", "5")], [call("a.py::f", "'/x'", "500")])).toEqual([
      "f now calls an outside service: GET '/x' timeout 500", "f no longer calls an outside service: GET '/x' timeout 5",
    ]);
  });

  test("a call matched by name only is marked as not certain", () => {
    const guess = { ...edge("a.py::f", "b.py::C.save", "new"), certainty: "possible" as const };
    const f = row(buildReview(report({ units: [unit("a.py::f", 1)], call_edges: [guess] })), "code/a.py::f");
    expect(f.children[0]!.description).toBe("new call, not certain");
  });

  test("a config key read by a new function is an effect", () => {
    const contracts = [{ kind: "config-key", unit: "a.py::f", before: null, after: "API_HOST", file: "a.py", line: 2 }] as Report["contracts"];
    expect(row(buildReview(report({ units: [unit("a.py::f", 1, { status: "added" })], contracts })), "effects/contract/0").label).toBe("f now reads config: API_HOST");
  });

  test("'could not analyse' leaves out files listed as other files, and keeps tests apart", () => {
    const entry = (file: string, reason: string) => ({ file, line: 1, text: "x", reason, side: "head", in_change: true });
    const unrecognised = [entry("README.md", "unsupported-language"), entry("a.py", "query"), entry("tests/test_a.py", "client-call")] as Report["unrecognised"];
    const readme: ListedFile = { status: "changed", path: "README.md", oldPath: "README.md", lines: null, hunks: [] };
    const unread = buildReview(report({ unrecognised, test_files: ["tests/test_a.py"] }), [readme]).find((n) => n.id === "unread")!;
    expect(unread.description).toContain("1");
    expect(unread.children.map((n) => n.id)).toEqual(["unrecognised/reason/query", "unread/tests"]);
  });
});

describe("database rows", () => {
  const use = (unitId: string) => ({ op: "select", columns: ["id"], condition: [], unit: unitId, file: unitId.split("::")[0]!, line: 2, change: "changed" });
  const table = (name: string, unitId: string): TreeNode => {
    const data = [{ table: name, structure: [], use: [use(unitId)] }] as unknown as Report["data"];
    return row(buildReview(report({ data })), "effects/data/0");
  };

  test("a table in a schema keeps its name", () => expect(table("audit.bots", "a.py::f").label).toBe("Table audit.bots"));

  test("a query held in a constant is not said to be run by the file", () => {
    expect(table("bots", "db/queries.py::<module>").children[0]!.label).toBe("Changed query at the top of queries.py: reads rows");
    expect(table("bots", "a.py::f").children[0]!.label).toBe("f differently: reads rows");
  });
});

test("a call that now reaches different code is not filed under 'Same behaviour'", () => {
  const retargeted = report({ units: [unit("a.py::f", 3, { kinds: ["call-target"] })] });
  expect(changeStops(retargeted, []).map((stop) => stop.unitId)).toEqual(["a.py::f"]);
});
