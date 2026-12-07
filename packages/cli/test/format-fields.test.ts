// Renderer checks for report fields: certainties, timeouts, routes, data details, sides and test-file ordering.
import { describe, expect, test } from "vitest";
import type { Report, ServiceCall, ServiceRoute } from "@diffsense/engine";
import { renderMarkdown } from "../src/format/markdown.js";
import { ALL_SECTIONS } from "../src/format/shared.js";
import { renderText } from "../src/format/text.js";
import { emptyReport } from "./helpers/report.js";

const ESC = String.fromCharCode(0x1b);
const text = (report: Report) => renderText(report, ALL_SECTIONS, { color: false, header: true });
const md = (report: Report) => renderMarkdown(report, ALL_SECTIONS, { header: true });

const call = (overrides: Partial<ServiceCall> = {}): ServiceCall => ({
  service: "S", method: "GET", path: "p", guards: [], unit: "u.py::f", file: "u.py", line: 1, timeout: null, tags: [], certainty: "possible",
  ...overrides,
});

const route = (overrides: Partial<ServiceRoute> = {}): ServiceRoute => ({
  change: "new", unit: "m.py::a", file: "m.py", line: 3, call: "hub", args: [], guards: [], target: "hub.py::hub", entry_points: [],
  reaches: [
    { service: "x", method: "GET", path: "'https://x/hub'", unit: "hub.py::hub", file: "hub.py", line: 3, hops: 1, certainty: "confirmed" },
    { service: "x", method: "POST", path: "'https://x/s'", unit: "c.py::Client.send", file: "c.py", line: 4, hops: 2, certainty: "possible" },
  ],
  truncated: false,
  certainty: "possible", certainty_source: "engine",
  ...overrides,
});

describe("certainty words on service calls and reaches", () => {
  test("text prints the certainty of each service call and of each reach", () => {
    const out = text(emptyReport({ services: [{ entry_point: "GET /a", service: "S", before: [], after: [call()] }], service_routes: [route()] }));
    expect(out).toMatch(/now {2}GET p {2}when: always {2}\(possible\)/);
    expect(out).toContain("reaches: GET 'https://x/hub' (confirmed), POST 'https://x/s' (possible)");
  });

  test("markdown has a certainty column for service calls and words in the reaches cell", () => {
    const out = md(emptyReport({ services: [{ entry_point: "GET /a", service: "S", before: [], after: [call()] }], service_routes: [route()] }));
    expect(out).toContain("| Entry point | Service | Before | Now | Request | When | Certainty | Tags |");
    expect(out).toMatch(/\| `GET p` \| `always` \| possible \|/);
    expect(out).toContain("`GET 'https://x/hub' (confirmed), POST 'https://x/s' (possible)`");
  });

  test("hostile text in a reach stays printable", () => {
    const hostile = route({ reaches: [{ ...route().reaches[0]!, path: `p${ESC}[31m` }] });
    expect(text(emptyReport({ service_routes: [hostile] }))).not.toContain(ESC);
    expect(md(emptyReport({ service_routes: [hostile] }))).not.toContain(ESC);
  });
});

describe("a service call's timeout is printed when present", () => {
  test("text and markdown show the timeout", () => {
    const report = emptyReport({ services: [{ entry_point: "GET /a", service: "S", before: [], after: [call({ timeout: "5" })] }] });
    expect(text(report)).toContain("timeout: 5");
    expect(md(report)).toContain("`GET p  timeout: 5`");
    const none = emptyReport({ services: [{ entry_point: "GET /a", service: "S", before: [], after: [call()] }] });
    expect(text(none)).not.toContain("timeout");
  });
});

describe("an ambiguous table's candidates are printed", () => {
  test("text and markdown show the data use detail", () => {
    const detail = "table is one of: a/models.py::Record (receipts), b/models.py::Record (audit_log)";
    const report = emptyReport({
      data: [{ table: "unknown", structure: [], use: [{ op: "delete", columns: [], condition: [], unit: "u", file: "f", line: 1, change: "new", detail }] }],
    });
    expect(text(report)).toContain(detail);
    expect(md(report)).toContain(detail);
  });
});

describe("the side of an unrecognised entry", () => {
  const report = emptyReport({
    unrecognised: [
      { file: "a.py", line: 3, text: "s.get(url)", reason: "client-call", side: "base", in_change: true },
      { file: "b.py", line: 1, text: "def f(:", reason: "parse-error", side: "head", in_change: false },
    ],
  });

  test("text shows the side and marks a file that is not in the change", () => {
    const out = text(report);
    expect(out).toContain("  base  a.py:3  client-call  s.get(url)");
    expect(out).toContain("  head  b.py:1  parse-error  def f(:  (file not in the change)");
  });

  test("markdown has a side column", () => {
    const out = md(report);
    expect(out).toContain("| Side | Location | Reason | Text |");
    expect(out).toContain("| base | `a.py:3` | client-call | `s.get(url)` |");
    expect(out).toContain("| head, file not in the change | `b.py:1` |");
  });
});

describe("a changed setup file is shown first", () => {
  test("config-changed is the first unrecognised row in text and markdown", () => {
    const report = emptyReport({
      unrecognised: [
        { file: "!a.py", line: 1, text: "x", reason: "parse-error", side: "head", in_change: true },
        { file: ".diffsense.yml", line: 0, text: "the setup file changed between base and head; this report uses the head version", reason: "config-changed", side: "head", in_change: true },
      ],
    });
    const rows = text(report).split("\n");
    const heading = rows.findIndex((row) => row.startsWith("Unrecognised"));
    expect(rows[heading + 1]).toContain("config-changed");
    const mdRows = md(report).split("\n");
    expect(mdRows[mdRows.findIndex((row) => row.startsWith("| Side")) + 2]).toContain("config-changed");
  });
});

describe("truncated routes and argument paths", () => {
  test("a truncated route says where the search stopped, in text and markdown", () => {
    const report = emptyReport({ service_routes: [route({ reaches: [], truncated: true })] });
    expect(text(report)).toContain("(search stopped after 8 hops)");
    expect(md(report)).toContain("(search stopped after 8 hops)");
  });

  test("a reach shows the argument passed and the parameter name as written", () => {
    const reach = { ...route().reaches[0]!, path: "'/tickets'", path_as_written: "url" };
    const report = emptyReport({ service_routes: [route({ reaches: [reach] })] });
    expect(text(report)).toContain("reaches: GET '/tickets' [as written: url] (confirmed)");
    expect(md(report)).toContain("GET '/tickets' [as written: url] (confirmed)");
  });
});

describe("source units are printed before test units", () => {
  const unit = (id: string, is_test: boolean) => ({
    id, status: "changed" as const, kinds: [], file: id.split("::")[0]!, details: [], lines: { base: null, head: null }, callers: [], tests: [], is_test,
  });
  const report = emptyReport({
    units: [unit("a_tests/t.py::f", true), unit("b.py::g", false)],
    unrecognised: [
      { file: "a_tests/t.py", line: 1, text: "x", reason: "client-call", side: "head", in_change: true },
      { file: "b.py", line: 1, text: "y", reason: "client-call", side: "head", in_change: true },
    ],
  });

  test("text and markdown list the source unit first in every section", () => {
    for (const out of [text(report), md(report)]) {
      expect(out.indexOf("b.py::g")).toBeLessThan(out.indexOf("a_tests/t.py::f"));
      expect(out.indexOf("b.py:1")).toBeLessThan(out.indexOf("a_tests/t.py:1"));
    }
  });
});
