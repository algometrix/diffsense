import { describe, expect, test } from "vitest";
import type { CallPlace, ChangeKind, ContractChange, DataChange, Report, ReportUnit, ServiceRoute } from "../../engine/src/report.js";
import { addressWords, applyFilters, editClusters, normaliseDetail, readingOrder, stories, testReach, type Filter } from "../src/insights.js";

const unit = (id: string, extra: Record<string, unknown> = {}): ReportUnit => ({
  id, is_test: false, status: "changed", kinds: ["condition"], file: id.split("::")[0]!, details: [],
  lines: { base: { start: 1, end: 5 }, head: { start: 1, end: 5 } }, callers: [], tests: [], ...extra,
}) as ReportUnit;
const place = (from: string, to: string, extra: Partial<CallPlace> = {}): CallPlace => ({
  from, to, file: from.split("::")[0]!, line: 1, side: "head", certainty: "confirmed", is_test: false, entry_points: [], ...extra,
});
const report = (units: ReportUnit[], callers: CallPlace[] = [], extra: Partial<Report> = {}): Report => ({
  schema: 1, repo: "r", base: "a".repeat(40), head: "b".repeat(40), base_source: null, language: ["python"],
  units, call_edges: [], services: [], service_routes: [], data: [], contracts: [], callers, field_traces: [], tour: [], unrecognised: [], ...extra,
});
const POST_TICKETS = { entry_points: ["POST /tickets"] };
const JOB_RECEIPTS = { entry_points: ["job receipts"] };

describe("stories", () => {
  test("groups changes by the entry point that reaches them, and shares a helper both reach", () => {
    const r = report(
      [unit("tickets.py::create"), unit("receipts.py::bill"), unit("totals.py::total")],
      [
        place("tickets.py::create", "totals.py::total", POST_TICKETS),
        place("receipts.py::bill", "totals.py::total", JOB_RECEIPTS),
        place("api.py::post_tickets", "tickets.py::create", POST_TICKETS),
        place("jobs.py::run_receipts", "receipts.py::bill", JOB_RECEIPTS),
      ],
    );
    const found = stories(r);
    expect(found.map((story) => story.startedBy.kind === "entry-point" ? story.startedBy.label : "unreached")).toEqual(["POST /tickets", "job receipts"]);
    expect(found[0]!.units).toEqual([{ id: "tickets.py::create", sharedBy: 1 }, { id: "totals.py::total", sharedBy: 2 }]);
    expect(found[1]!.units.map((u) => u.id)).toEqual(["receipts.py::bill", "totals.py::total"]);
  });

  test("functions that call each other in a loop end the walk", () => {
    const r = report([unit("users.py::a")], [
      place("users.py::b", "users.py::a"), place("users.py::c", "users.py::b"), place("users.py::b", "users.py::c"),
      place("api.py::get_users", "users.py::c", { entry_points: ["GET /users"] }),
    ]);
    expect(stories(r).map((story) => story.startedBy.kind)).toEqual(["entry-point"]);
  });

  test("changes no entry point reaches go to one unreached story, last", () => {
    const r = report([unit("tickets.py::create"), unit("tickets.py::orphan")], [place("api.py::post", "tickets.py::create", POST_TICKETS)]);
    const found = stories(r);
    expect(found.map((story) => story.startedBy.kind)).toEqual(["entry-point", "unreached"]);
    expect(found[1]!.units.map((u) => u.id)).toEqual(["tickets.py::orphan"]);
  });

  test("the brief tells outside calls, database writes, counted kinds and what was not read", () => {
    const route = {
      change: "new", unit: "tickets.py::create", file: "tickets.py", line: 3, call: "self.send", args: [], guards: [], target: "http.py::send",
      entry_points: [], reaches: [{ service: "ticketing", method: "GET", path: "/x", unit: "http.py::send", file: "http.py", line: 1, hops: 1, certainty: "confirmed" }],
      truncated: false, certainty: "confirmed", certainty_source: "engine",
    } as ServiceRoute;
    const data: DataChange = { table: "tickets", structure: [], use: [{ op: "insert", columns: [], condition: [], unit: "tickets.py::create", file: "tickets.py", line: 4, change: "new" }] };
    const r = report(
      [unit("tickets.py::create", { kinds: ["condition", "call-added"] }), unit("tickets.py::check")],
      [place("tickets.py::create", "tickets.py::check", POST_TICKETS)],
      { service_routes: [route], data: [data], unrecognised: [{ file: "tickets.py", line: 9, text: "q", reason: "query", side: "head", in_change: true }], entry_points: { "tickets.py::create": ["POST /tickets"] } },
    );
    const [story] = stories(r);
    expect(story!.brief).toEqual(["new outside call: GET /x", "new DB write on table tickets", "2 conditions changed", "not analysed: 1"]);
    expect(story!.counts).toEqual({ functions: 2, tables: 1, services: 1 });
  });

  test("test code is not part of any story", () => {
    const r = report([unit("tests/test_tickets.py::test_create", { is_test: true })]);
    expect(stories(r)).toEqual([]);
  });
});

describe("readingOrder", () => {
  test("a condition change many entry points reach, with no test, is read first; a log change after", () => {
    const r = report(
      [unit("tickets.py::limit", { kinds: ["condition"] }), unit("tickets.py::note", { kinds: ["call-added"] })],
      [
        place("api.py::a", "tickets.py::limit", POST_TICKETS), place("jobs.py::b", "tickets.py::limit", JOB_RECEIPTS),
        place("api.py::a", "tickets.py::note", POST_TICKETS), place("tests/t.py::test_note", "tickets.py::note", { is_test: true }),
      ],
    );
    const ticket = readingOrder(r);
    expect(ticket.map((u) => u.id)).toEqual(["tickets.py::limit", "tickets.py::note"]);
    expect(ticket[0]).toMatchObject({ score: 15, reasons: ["a condition changed", "reached from 2 entry points", "no test found that calls it"] });
    expect(ticket[1]).toMatchObject({ score: 1, reasons: ["calls something new", "reached from 1 entry point"] });
  });

  test("reach only through calls matched by name lowers the score", () => {
    const r = report([unit("tickets.py::limit")], [place("api.py::a", "tickets.py::limit", { ...POST_TICKETS, certainty: "possible" })]);
    expect(readingOrder(r)[0]).toMatchObject({ score: 5.63, reasons: expect.arrayContaining(["reached only through calls the tool is not sure of"]) });
  });

  test("moved, quiet and extracted functions sink to the bottom as likely no behaviour change", () => {
    const r = report([
      unit("users.py::moved", { status: "moved", kinds: ["moved"] }),
      unit("users.py::tidy", { kinds: ["layout-only"] }),
      unit("users.py::helper", { status: "added", kinds: [], origin: { kind: "extracted-from", unit: "users.py::save", similarity: 0.9 } }),
      unit("users.py::save", { kinds: ["constant"] }),
    ]);
    const ticket = readingOrder(r);
    expect(ticket.map((u) => [u.id, u.standing])).toEqual([
      ["users.py::save", "review"],
      ["users.py::helper", "likely-no-change"], ["users.py::moved", "likely-no-change"], ["users.py::tidy", "likely-no-change"],
    ]);
    expect(ticket[1]!.reasons).toEqual(["likely no behaviour change", "extracted from save (90% alike)"]);
  });

  test("an origin field of an unexpected shape is ignored", () => {
    const r = report([unit("users.py::helper", { origin: { kind: "copied", unit: 3 } })]);
    expect(readingOrder(r)[0]!.standing).toBe("review");
  });
});

describe("editClusters", () => {
  const bump = (id: string, from: number, to: number, line: number): ReportUnit =>
    unit(id, { kinds: ["boundary"], details: [`boundary: ${from} -> ${to} (line ${line})`] });

  test("normalising drops line numbers and numbers but keeps quoted text", () => {
    expect(normaliseDetail(`boundary: 20 -> 30 (line 41)`)).toBe("boundary: # -> #");
    expect(normaliseDetail(`constant: "eu" -> "us" (line 2)`)).toBe(`constant: "eu" -> "us"`);
  });

  test("three or more functions with the same edit form a cluster; a near one is an outlier", () => {
    const r = report([
      bump("tickets.py::a", 1, 2, 10), bump("receipts.py::b", 5, 6, 20), bump("users.py::c", 7, 9, 30),
      unit("users.py::d", { kinds: ["boundary"], details: ["boundary: 1 -> 2 (line 3)", `constant: "x" -> "y" (line 4)`] }),
      unit("users.py::e", { kinds: ["condition"], details: ["condition: a -> b"] }),
    ]);
    expect(editClusters(r)).toEqual([{
      kinds: ["boundary"],
      details: ["boundary: # -> #"],
      members: ["receipts.py::b", "tickets.py::a", "users.py::c"],
      outliers: [{ id: "users.py::d", differs: [`constant: "x" -> "y"`] }],
    }]);
  });

  test("two functions with the same edit are not a cluster", () => {
    expect(editClusters(report([bump("tickets.py::a", 1, 2, 1), bump("tickets.py::b", 1, 2, 2)]))).toEqual([]);
  });
});

describe("testReach", () => {
  test("names the tests that reach a function through others; a function none reach is untested", () => {
    const r = report([unit("tickets.py::total"), unit("tickets.py::lonely")], [
      place("tickets.py::create", "tickets.py::total"),
      place("tests/test_tickets.py::test_create", "tickets.py::create", { is_test: true }),
    ]);
    expect(testReach(r)).toEqual([
      { kind: "tested", id: "tickets.py::total", tests: ["tests/test_tickets.py::test_create"] },
      { kind: "untested", id: "tickets.py::lonely" },
    ]);
  });

  test("a deleted function is reached by the tests that called it before", () => {
    const r = report([unit("tickets.py::old", { status: "removed", kinds: [] })], [place("tests/t.py::test_old", "tickets.py::old", { is_test: true, side: "base" })]);
    expect(testReach(r)[0]!.kind).toBe("tested");
  });
});

describe("applyFilters", () => {
  const log: ContractChange = { kind: "log-line", unit: "tickets.py::log", before: "a", after: "b", file: "tickets.py", line: 1 };
  const units = [
    unit("tests/t.py::test_x", { is_test: true }),
    unit("tickets.py::moved", { status: "moved", kinds: ["moved"] }),
    unit("tickets.py::tidy", { kinds: ["docs-only"] }),
    unit("tickets.py::<module>", { kinds: ["import"] as ChangeKind[] }),
    unit("tickets.py::log", { kinds: ["call-added"] }),
    unit("tickets.py::real"),
  ];
  const r = report(units, [place("api.py::a", "tickets.py::real", POST_TICKETS), place("api.py::a", "tickets.py::log", POST_TICKETS)], { contracts: [log] });

  test("counts what each filter hides, and shows what no active filter matches", () => {
    const active = new Set<Filter>(["tests", "quiet", "imports"]);
    const { shown, hiddenCount } = applyFilters(units, active, r);
    expect(shown.map((u) => u.id)).toEqual(["tickets.py::moved", "tickets.py::log", "tickets.py::real"]);
    expect(hiddenCount).toEqual({ tests: 1, moves: 1, quiet: 1, imports: 1, logs: 1, unreached: 4 });
  });

  test("with no filter on, every unit is shown", () => {
    expect(applyFilters(units, new Set(), r).shown).toHaveLength(units.length);
  });
});

describe("addressWords", () => {
  test("a plain path stays as written", () => expect(addressWords("/tickets/{id}")).toBe("/tickets/{id}"));
  test("a built address gives its first quoted text", () =>
    expect(addressWords(`self.http.make_url("receipts") + f"&page={n}"`)).toBe("receipts"));
  test("an f-string address keeps its literal path", () => expect(addressWords(`f"/receipts/{receipt_id}"`)).toBe("/receipts/{receipt_id}"));
  test("a bare variable is not known", () => expect(addressWords("url")).toBe("(address built at run time)"));
  test("long text is cut to one glance", () => expect(addressWords("/a".repeat(40))).toHaveLength(49));
});
