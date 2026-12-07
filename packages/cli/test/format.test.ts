import { describe, expect, test } from "vitest";
import { renderMarkdown } from "../src/format/markdown.js";
import { ALL_SECTIONS, printable } from "../src/format/shared.js";
import { renderText } from "../src/format/text.js";
import { emptyReport } from "./helpers/report.js";

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const HOSTILE = `${ESC}[31mINJECT${ESC}]0;pwned${BEL}`;
const text = (report = emptyReport()) => renderText(report, ALL_SECTIONS, { color: false, header: true });
const md = (report = emptyReport()) => renderMarkdown(report, ALL_SECTIONS, { header: true });

const hostileReport = () =>
  emptyReport({
    repo: `r${ESC}[1mepo`,
    units: [{ id: `a.py::f${HOSTILE}`, status: "changed", kinds: [], file: "a.py", details: [`d${HOSTILE}`], lines: { base: null, head: null }, callers: [], tests: [], is_test: false }],
    call_edges: [{ from: `x${HOSTILE}`, to: "nl\nname.py", change: "new", certainty: "confirmed", certainty_source: "engine" }],
    services: [{ entry_point: "GET e", service: "S", before: [], after: [{ service: "S", method: "GET", path: "p", guards: [`if ${HOSTILE}`], unit: "u", file: "f", line: 1, timeout: null, tags: [HOSTILE], certainty: "confirmed" }] }],
    unrecognised: [{ file: "nl\nname.py", line: 3, text: `t‮evil\u0085`, reason: "client-call", side: "head", in_change: true }],
  });

describe("printable", () => {
  test("shows controls, DEL, C1 and bidi characters as visible escapes", () => {
    expect(printable(HOSTILE)).toBe("\\x1b[31mINJECT\\x1b]0;pwned\\x07");
    expect(printable("a\nb\rc")).toBe("a\\nb\\rc");
    expect(printable("a\tb")).toBe("a b");
    expect(printable("\u007f\u0085")).toBe("\\x7f\\x85");
    expect(printable("‮x⁦")).toBe("\\u202ex\\u2066");
    expect(printable("plain ünïcode")).toBe("plain ünïcode");
  });
});

describe("renderers on hostile report content", () => {
  test("text output contains no control or bidi characters except its own newlines", () => {
    const out = text(hostileReport());
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/);
    expect(out).toContain("\\x1b[31mINJECT\\x1b]0;pwned\\x07");
    expect(out).toContain("  + x");
    expect(out.split("\n").filter((l) => l.includes("name.py"))).toHaveLength(2);
    expect(out).toContain("nl\\nname.py:3");
  });

  test("markdown output contains no control or bidi characters except its own newlines", () => {
    const out = md(hostileReport());
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/);
    expect(out).toContain("nl\\nname.py");
  });
});

describe("markdown cells", () => {
  const unrecognisedRow = (value: string) =>
    md(emptyReport({ unrecognised: [{ file: "f.py", line: 1, text: value, reason: "client-call", side: "head", in_change: true }] }))
      .split("\n").find((l) => l.startsWith("| head | `f.py:1`"))!;

  test("a backslash before a pipe stays inside its code span", () => {
    expect(unrecognisedRow("a\\|b")).toBe("| head | `f.py:1` | client-call | `a\\\\|b` |");
  });

  test("a code span fence is longer than any backtick run in the value", () => {
    expect(unrecognisedRow("x`y")).toBe("| head | `f.py:1` | client-call | ``x`y`` |");
    expect(unrecognisedRow("x``y")).toBe("| head | `f.py:1` | client-call | ```x``y``` |");
    expect(unrecognisedRow("`edge`")).toBe("| head | `f.py:1` | client-call | `` `edge` `` |");
  });

  test("a pipe in a code value is escaped, so the row keeps its cell count", () => {
    expect(unrecognisedRow("a|b")).toBe("| head | `f.py:1` | client-call | `a\\|b` |");
  });

  test("prose cells escape markdown characters, backslash first", () => {
    const out = md(emptyReport({ units: [{ id: "u", status: "changed", kinds: [], file: "f", details: ["a\\b|c`d<e>*f_g[h]"], lines: { base: null, head: null }, callers: [], tests: [], is_test: false }] }));
    expect(out).toContain("a\\\\b\\|c\\`d\\<e\\>\\*f\\_g\\[h\\]");
  });
});

describe("call edges", () => {
  const edge = (change: "new" | "removed", certainty: "confirmed" | "possible" | "unresolved") =>
    ({ from: "a::f", to: "b::g", change, certainty, certainty_source: "engine" as const });

  test("a possible edge uses ~ and an unresolved one uses ?, each with its certainty word", () => {
    const report = emptyReport({ call_edges: [edge("new", "possible"), edge("removed", "possible"), edge("new", "unresolved"), edge("removed", "confirmed")] });
    const out = text(report);
    expect(out).toContain("  ~ a::f -> b::g  (possible)");
    expect(out.match(/^ {2}~ /gm)).toHaveLength(2);
    expect(out).toContain("  ? a::f -> b::g  (unresolved)");
    expect(out).toContain("  - a::f -> b::g  (confirmed)");
    expect(md(report)).toContain("| ~ | `a::f` | `b::g` | possible |");
  });
});

describe("service routes and data before/after", () => {
  const route = {
    change: "new" as const, unit: "routes.py::start_booking", file: "routes.py", line: 9, call: "self.http_post",
    args: [{ text: "path", expanded: "'/charges/void'" }, { text: "json", expanded: null }],
    guards: ["except PaymentDeclined"], target: "client.py::PaymentsGateway.http_post", entry_points: ["POST /tickets"],
    reaches: [{ service: "PaymentsGateway", method: "POST", path: "/charges/void", unit: "client.py::PaymentsGateway.http_post", file: "client.py", line: 4, hops: 1, certainty: "confirmed" as const }],
    truncated: false,
    certainty: "confirmed" as const, certainty_source: "engine" as const,
  };
  const used = {
    table: "tickets", structure: [],
    use: [{ op: "select" as const, columns: ["b"], condition: ["y = 1"], unit: "u", file: "f", line: 1, change: "changed" as const, before: { columns: ["a"], condition: ["x = 1"] } }],
  };

  test("text lists routes under 'Through helper functions' with every part", () => {
    const out = text(emptyReport({ service_routes: [route], data: [used] }));
    const line = out.split("\n").find((l) => l.includes("routes.py::start_booking") && l.includes("(confirmed)"))!;
    expect(out).toContain("Through helper functions (1)");
    expect(line).toContain("self.http_post(path [expanded: '/charges/void'], json)");
    expect(line).toContain("when: except PaymentDeclined");
    expect(line).toContain("entry points: POST /tickets");
    expect(line).toContain("reaches: POST /charges/void");
    expect(out.indexOf("Through helper functions")).toBeGreaterThan(out.indexOf("Outside services"));
    expect(out.indexOf("Through helper functions")).toBeLessThan(out.indexOf("Data ("));
  });

  test("with routes and no direct entries the heading counts both and says no direct call changed", () => {
    const out = text(emptyReport({ service_routes: [route] }));
    expect(out).toContain("Outside services (0 direct, 1 through helper functions)");
    const lines = out.split("\n");
    const at = lines.findIndex((l) => l.includes("No direct call changed."));
    expect(at).toBeGreaterThan(lines.findIndex((l) => l.startsWith("Outside services")));
    expect(at).toBeLessThan(lines.findIndex((l) => l.includes("Through helper functions (1)")));
    const mdOut = md(emptyReport({ service_routes: [route] }));
    expect(mdOut).toContain("## Outside services (0 direct, 1 through helper functions)");
    expect(mdOut).toContain("No direct call changed.");
    expect(mdOut).not.toContain("_None._\n\n### Through");
  });

  test("with direct entries and no routes the heading is unchanged; with neither, none is shown", () => {
    expect(text()).toContain("Outside services (0)");
    expect(md(emptyReport())).toContain("## Outside services\n\n_None._");
  });

  test("an empty entry points cell reads none in markdown too", () => {
    expect(md(emptyReport({ service_routes: [{ ...route, entry_points: [] }] }))).toMatch(/\| none \| /);
  });

  test("a changed data use prints its before and after", () => {
    const out = text(emptyReport({ data: [used] }));
    expect(out).toMatch(/before {2}columns: a {2}where: x = 1/);
    expect(out).toMatch(/after {3}columns: b {2}where: y = 1/);
  });

  test("markdown has the routes sub-heading with a table, and before/after in the data detail", () => {
    const out = md(emptyReport({ service_routes: [route], data: [used] }));
    expect(out).toMatch(/### Through helper functions\n\n\| /);
    expect(out).toContain("before: columns: a");
    expect(out).toContain("after: columns: b");
  });

  test("unknown extra fields never break either renderer", () => {
    const report = emptyReport({ service_routes: [{ ...route, future: 1 } as typeof route], data: [{ ...used, extra: [] } as typeof used] });
    expect(() => text(report)).not.toThrow();
    expect(() => md(report)).not.toThrow();
  });
});
