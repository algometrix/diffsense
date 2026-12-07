// End-to-end checks of the views (services, routes, data, kinds, unrecognised) on real temporary repos.
import { describe, expect, test } from "vitest";
import { buildReport, type Report } from "../src/index.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

async function report(base: Record<string, FileSpec>, head: Record<string, FileSpec>): Promise<Report> {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir, base: "main", head: "feature" });
}

const CLIENTS = lines(
  "import requests",
  "class Client:",
  "    def send(self):",
  "        return requests.post('https://x/s')",
  "def info():",
  "    return requests.get('https://x/info')",
);

describe("certainty on service calls and routes", () => {
  test("a call on an object never matches a free function by name (D2)", async () => {
    const route = (body: string): string =>
      lines("from fastapi import APIRouter", "router = APIRouter()", "@router.get('/a')", "def a(x):", body, "    return 1");
    const r = await report({ "c.py": CLIENTS, "m.py": route("    pass") }, { "m.py": route("    x.reporter.info('hi')") });
    expect(r.services).toEqual([]);
    expect(r.call_edges.map((e) => `${e.to} ${e.certainty}`)).toEqual(["unresolved:x.reporter.info unresolved"]);
  });

  test("each service call carries the weakest edge on its best path from the entry point", async () => {
    const route = (body: string[]): string =>
      lines(
        "import requests",
        "import c",
        "from fastapi import APIRouter",
        "router = APIRouter()",
        "def do():",
        "    return requests.get('https://x/do')",
        "@router.get('/a')",
        "def a(x):",
        ...body,
      );
    const r = await report(
      { "c.py": CLIENTS, "m.py": route(["    return 1"]) },
      { "m.py": route(["    requests.get('https://x/direct')", "    do()", "    x.send()"]) },
    );
    const calls = r.services.flatMap((s) => s.after.map((call) => `${call.path} ${call.certainty}`)).sort();
    expect(calls).toEqual(["'https://x/direct' confirmed", "'https://x/do' confirmed", "'https://x/s' possible"]);
  });

  test("a route's headline certainty is the weakest of its reaches", async () => {
    const hub = lines(
      "import c",
      "import requests",
      "def hub(y):",
      "    requests.get('https://x/hub')",
      "    y.send()",
    );
    const r = await report(
      { "c.py": CLIENTS, "hub.py": hub, "m.py": lines("from hub import hub", "def a(y):", "    return 1") },
      { "m.py": lines("from hub import hub", "def a(y):", "    return hub(y)") },
    );
    expect(r.service_routes).toHaveLength(1);
    const [route] = r.service_routes;
    expect(route!.reaches.map((reach) => `${reach.path} ${reach.certainty}`)).toEqual(["'https://x/hub' confirmed", "'https://x/s' possible"]);
    expect(route!.certainty).toBe("possible");
  });
});

describe("a model class name used in two files", () => {
  const model = (table: string): string =>
    lines("from sqlalchemy.orm import declarative_base", "Base = declarative_base()", "class Record(Base):", `    __tablename__ = "${table}"`);
  const files = { "a/models.py": model("receipts"), "b/models.py": model("audit_log") };

  test("the table comes from the class the file imports", async () => {
    const use = (body: string): string =>
      lines("from sqlalchemy import delete", "from a.models import Record", "async def wipe(conn, i):", body);
    const r = await report(
      { ...files, "a/repo.py": use("    return 0") },
      { "a/repo.py": use("    await conn.execute(delete(Record).where(Record.id == i))") },
    );
    expect(r.data.map((d) => d.table)).toEqual(["receipts"]);
  });

  test("a name that resolves to no import is unknown, with the candidates in the detail", async () => {
    const use = (body: string): string => lines("from sqlalchemy import delete", "async def wipe(conn, i):", body);
    const r = await report(
      { ...files, "c/repo.py": use("    return 0") },
      { "c/repo.py": use("    await conn.execute(delete(Record).where(Record.id == i))") },
    );
    expect(r.data.map((d) => d.table)).toEqual(["unknown"]);
    expect(r.data[0]!.use[0]!.detail).toBe("table is one of: a/models.py::Record (receipts), b/models.py::Record (audit_log)");
  });
});

describe("an unrecognised entry says which side and whether its file is in the change", () => {
  const helper = lines("def fetch(session, url):", "    return session.get(url)");

  test("a construct that moved to another file is listed once, on the head side", async () => {
    const r = await report(
      { "tests/a.py": lines("X = 1", "", helper), "tests/helpers.py": lines("Y = 2") },
      { "tests/a.py": lines("X = 1"), "tests/helpers.py": lines("Y = 2", "", helper) },
    );
    const entries = r.unrecognised.filter((u) => u.reason === "client-call");
    expect(entries.map((u) => `${u.side} ${u.file}:${u.line} ${u.in_change}`)).toEqual(["head tests/helpers.py:4 true"]);
  });

  test("a construct that was removed is kept, on the base side", async () => {
    const r = await report({ "m.py": lines("X = 1", helper) }, { "m.py": lines("X = 1") });
    const entries = r.unrecognised.filter((u) => u.reason === "client-call");
    expect(entries.map((u) => `${u.side} ${u.file}:${u.line} ${u.in_change}`)).toEqual(["base m.py:3 true"]);
  });

  test("an unchanged file with a syntax error is not in the change", async () => {
    const r = await report({ "bad.py": lines("def f(:", "    pass"), "m.py": lines("X = 1") }, { "m.py": lines("X = 2") });
    const bad = r.unrecognised.filter((u) => u.file === "bad.py");
    expect(bad.map((u) => `${u.side} ${u.reason} ${u.in_change}`)).toEqual(["head parse-error false"]);
  });
});

describe("the reviewed branch cannot steer the tool through its setup file", () => {
  test("a setup-file base that points at the reviewed commit is an error", async () => {
    const { dir } = await makeRepo([{ "m.py": lines("X = 1") }, { "m.py": lines("X = 2"), ".diffsense.yml": "base: feature\n" }]);
    await expect(buildReport({ repoDir: dir, head: "feature" })).rejects.toMatchObject({ name: "BaseEqualsHeadError" });
    await expect(buildReport({ repoDir: dir, head: "feature" })).rejects.toThrow(/setup file.*base.*--base/);
  });

  test("an explicit --base equal to head stays an empty report", async () => {
    const { dir } = await makeRepo([{ "m.py": lines("X = 1") }, { "m.py": lines("X = 2") }]);
    const r = await buildReport({ repoDir: dir, base: "feature", head: "feature" });
    expect(r.units).toEqual([]);
  });

  test("a changed setup file is listed as unrecognised, reason config-changed", async () => {
    const r = await report({ "m.py": lines("X = 1"), ".diffsense.yml": "entry_points: []\n" }, { ".diffsense.yml": "entry_points: ['m.py::*']\n" });
    expect(r.unrecognised).toEqual([
      {
        file: ".diffsense.yml", line: 0, reason: "config-changed", side: "head", in_change: true,
        text: "the setup file changed between base and head; this report uses the head version",
      },
    ]);
  });
});

describe("service routes", () => {
  const SEND = lines("import requests", "def send(u):", "    return requests.post(u)");

  test("a route deeper than the hop limit is still listed, marked truncated", async () => {
    const hops = Array.from({ length: 10 }, (_, i) => (i < 9 ? lines(`def h${i}():`, `    return h${i + 1}()`) : lines(`def h${i}():`, "    return requests.post('https://x/deep')")));
    const chain = lines("import requests", ...hops);
    const r = await report(
      { "chain.py": chain, "m.py": lines("from chain import h0", "def f():", "    return 0") },
      { "m.py": lines("from chain import h0", "def f():", "    return h0()") },
    );
    expect(r.service_routes.map((route) => [route.call, route.truncated, route.reaches.length])).toEqual([["h0", true, 0]]);
  });

  test("an argument is expanded from the assignments before its call, all branches shown", async () => {
    const body = [
      "    url = '/safe'",
      "    if a:",
      "        url = '/admin/delete'",
      "    url = '/safe2'",
      "    send(url)",
      "    url = '/other'",
      "    url += '?force=1'",
      "    send(url)",
    ];
    const r = await report(
      { "s.py": SEND, "m.py": lines("from s import send", "def f(a):", "    return 0") },
      { "m.py": lines("from s import send", "def f(a):", ...body) },
    );
    expect(r.service_routes.map((route) => route.args[0]!.expanded)).toEqual(["'/safe2'", "'/other' + '?force=1'"]);
  });

  test("a branch before the call gives every value that can reach it", async () => {
    const r = await report(
      { "s.py": SEND, "m.py": lines("from s import send", "def f(a):", "    return 0") },
      { "m.py": lines("from s import send", "def f(a):", "    url = '/a'", "    if a:", "        url = '/b'", "    send(url)") },
    );
    expect(r.service_routes.map((route) => route.args[0]!.expanded)).toEqual(["'/a' | '/b'"]);
  });

  test("an added augmented assignment before an unchanged call is a route change", async () => {
    const f = (...extra: string[]): string => lines("from s import send", "def f():", "    url = '/x'", ...extra, "    send(url)");
    const r = await report({ "s.py": SEND, "m.py": f() }, { "m.py": f("    url += '/delete'") });
    expect(r.service_routes.map((route) => `${route.change} ${route.args[0]!.expanded}`)).toEqual(["new '/x' + '/delete'", "removed '/x'"]);
  });

  test("a reach whose path is the wrapper's parameter shows the argument passed for it", async () => {
    const client = lines("import requests", "class Client:", "    def send(self, url, body=None):", "        return requests.post(url)");
    const caller = (body: string): string => lines("from c import Client", "def f(c: Client):", body);
    const r = await report(
      { "c.py": client, "m.py": caller("    return 0") },
      { "m.py": caller("    c.send(body=1, url='/tickets')") },
    );
    const [reach] = r.service_routes[0]!.reaches;
    expect([reach!.path, reach!.path_as_written]).toEqual(["'/tickets'", "url"]);
  });
});

describe("a wrapper's method parameter is shown as the literal the route passes", () => {
  test("reaches method 'PUT', not the parameter name", async () => {
    const wrapper = lines("import requests", "class C:", "    def send(self, method, url):", "        return requests.request(method, url)");
    const caller = (body: string): string => lines("from w import C", "def f(c: C):", body, "    return 1");
    const r = await report({ "w.py": wrapper, "m.py": caller("    pass") }, { "m.py": caller("    c.send('put', 'https://x/a')") });
    expect(r.service_routes.flatMap((route) => route.reaches.map((reach) => `${reach.method} ${reach.path}`))).toEqual(["PUT 'https://x/a'"]);
  });
});
