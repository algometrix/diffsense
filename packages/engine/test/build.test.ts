import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { buildReportWith } from "../src/build.js";
import { buildReport, TooManyFilesError, UnknownRefError, type Report } from "../src/index.js";
import type { RulePack, UnitFacts } from "../src/rulepack.js";
import { pythonRulePack } from "../src/rules/python/index.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

async function report(base: Record<string, FileSpec>, head: Record<string, FileSpec>): Promise<Report> {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir, base: "main", head: "feature" });
}

const unitsOf = (r: Report): string[] => r.units.map((u) => `${u.status} ${u.id} [${u.kinds.join(",")}]`);

// ---- a booking change in miniature ----
// A FastAPI route now saves the ticket, charges it through the payments gateway, and cancels it when the charge
// is declined (the gateway voids the charge first). A migration adds the issued_at column the cancel query reads.

const TABLES = lines(
  "from sqlalchemy.orm import declarative_base",
  "",
  "Base = declarative_base()",
  "",
  "",
  "class Ticket(Base):",
  '    __tablename__ = "tickets"',
);

const REPO_BASE = [
  "from sqlalchemy import insert, update",
  "",
  "from tables import Ticket",
  "",
  "",
  "class TicketsRepo:",
  "    table = Ticket",
  "",
  "    async def mark_paid(self, conn, ticket_number):",
  '        await conn.execute(update(self.table).where(self.table.id == ticket_number).values(status="paid"))',
];

const REPO_HEAD = [
  ...REPO_BASE,
  "",
  "    async def save(self, conn, ticket):",
  '        await conn.execute(insert(self.table).values(total=ticket["total"], issued_at=None))',
  "        return ticket",
  "",
  "    async def cancel(self, conn, ticket_number):",
  "        await conn.execute(",
  '            update(self.table).where(self.table.id == ticket_number, self.table.issued_at.is_(None)).values(status="cancelled")',
  "        )",
];

const CLIENT_BASE = [
  "import httpx",
  "",
  'BASE_URL = "https://payments.example.com"',
  "",
  "",
  "class PaymentsGateway:",
  "    async def http_post(self, path, json):",
  "        async with httpx.AsyncClient() as client:",
  "            return await client.post(BASE_URL + path, json=json)",
  "",
  "    async def charge(self, ticket):",
  '        r = await self.http_post("/charges", json={"amount": ticket["total"]})',
  "        return r.json() if r.status_code == 200 else None",
];

const CLIENT_HEAD = [
  ...CLIENT_BASE.slice(0, 4),
  "",
  "class PaymentDeclined(Exception):",
  "    pass",
  "",
  "",
  ...CLIENT_BASE.slice(5),
  "",
  "    async def charge_or_raise(self, ticket):",
  '        r = await self.http_post("/charges", json={"amount": ticket["total"]})',
  "        if r.status_code != 200:",
  '            await self.http_post("/charges/void", json={"ticket_number": ticket["id"]})',
  "            raise PaymentDeclined(r.status_code)",
  "        return r.json()",
];

const ROUTES_TOP = [
  "from fastapi import APIRouter",
  "",
  "from client import PaymentDeclined, PaymentsGateway",
  "from repo import TicketsRepo",
  "",
  "router = APIRouter()",
  "",
  "",
  '@router.post("/tickets")',
  "async def start_booking(ticket: dict, payments: PaymentsGateway, repo: TicketsRepo):",
];

const ROUTES_BASE = [
  ...ROUTES_TOP,
  "    receipt = await payments.charge(ticket)",
  '    await repo.mark_paid(None, ticket["id"])',
  "    return receipt",
];

const ROUTES_HEAD = [
  ...ROUTES_TOP,
  "    saved = await repo.save(None, ticket)",
  "    try:",
  "        receipt = await payments.charge_or_raise(saved)",
  "    except PaymentDeclined:",
  '        await repo.cancel(None, saved["id"])',
  '        return {"status": "cancelled"}',
  '    await repo.mark_paid(None, saved["id"])',
  "    return receipt",
];

const MIGRATION = lines(
  "from alembic import op",
  "import sqlalchemy as sa",
  "",
  "",
  "def upgrade():",
  '    op.add_column("tickets", sa.Column("issued_at", sa.DateTime(), nullable=True))',
);

const CONFIG = lines("services:", "  - name: PaymentsGateway", "    wrappers: [http_post]");

const bookingRepo = () =>
  makeRepo([
    {
      "tables.py": TABLES,
      "repo.py": lines(...REPO_BASE),
      "client.py": lines(...CLIENT_BASE),
      "routes.py": lines(...ROUTES_BASE),
      ".diffsense.yml": CONFIG,
    },
    {
      "migrations/0002_issued_at.py": MIGRATION,
      "repo.py": lines(...REPO_HEAD),
      "client.py": lines(...CLIENT_HEAD),
      "routes.py": lines(...ROUTES_HEAD),
    },
  ]);

function finder(report: Report) {
  return {
    unit: (id: string) => {
      const found = report.units.find((u) => u.id === id);
      if (!found) throw new Error(`no unit ${id} in ${report.units.map((u) => u.id).join(", ")}`);
      return found;
    },
    edge: (from: string, to: string) => report.call_edges.find((e) => e.from === from && e.to === to),
  };
}

describe("buildReport on the booking change", () => {
  test("joins change kinds, call graph, services, data and contracts into one report", async () => {
    const { dir } = await bookingRepo();
    const report = await buildReport({ repoDir: dir });
    const { unit, edge } = finder(report);

    expect(report.schema).toBe(1);
    expect(report.unrecognised).toEqual([]);
    // view 2
    expect(unit("routes.py::start_booking").kinds).toEqual(expect.arrayContaining(["error-handling", "call-added", "call-removed"]));
    // view 8
    expect(edge("routes.py::start_booking", "repo.py::TicketsRepo.save")).toMatchObject({ change: "new", certainty: "confirmed" });
    expect(edge("routes.py::start_booking", "client.py::PaymentsGateway.charge")).toMatchObject({ change: "removed" });
    expect(edge("routes.py::start_booking", "repo.py::TicketsRepo.mark_paid")).toMatchObject({ change: "unchanged" });
    // view 9
    const svc = report.services.find((s) => s.entry_point === "POST /tickets" && s.service === "PaymentsGateway")!;
    expect(svc.before.map((c) => c.path)).toEqual(['"/charges"']);
    expect(svc.after.map((c) => c.path).sort()).toEqual(['"/charges"', '"/charges/void"']);
    expect(svc.after.find((c) => c.path === '"/charges/void"')!.guards).toContain("if r.status_code != 200");
    // view 10
    const tickets = report.data.find((d) => d.table === "tickets")!;
    expect(tickets.structure).toMatchObject([{ op: "add_column", column: "issued_at", nullable: true }]);
    expect(tickets.use.map((u) => [u.op, u.change]).sort()).toEqual([["insert", "new"], ["update", "new"]]);
    // view 4
    expect(report.contracts).toContainEqual(
      expect.objectContaining({ kind: "raises", unit: "client.py::PaymentsGateway.charge_or_raise", before: null, after: "PaymentDeclined" }),
    );
  });

  test("the header names the repo, 7-character commit ids and the language; fields for later versions stay empty", async () => {
    const { dir, shas } = await bookingRepo();
    const report = await buildReport({ repoDir: dir });
    expect(report).toMatchObject({
      repo: dir.split("/").pop(),
      base: shas[0]!.slice(0, 7),
      head: shas[1]!.slice(0, 7),
      language: ["python"],
      tour: [],
      field_traces: [],
    });
    expect(report.units.every((u) => u.callers.length === 0 && u.tests.length === 0)).toBe(true);
    expect(report.units.find((u) => u.id === "repo.py::TicketsRepo.mark_paid")).toBeUndefined();
  });

  test("the same two refs give a byte-identical JSON report", async () => {
    const { dir } = await bookingRepo();
    const first = JSON.stringify(await buildReport({ repoDir: dir }));
    const second = JSON.stringify(await buildReport({ repoDir: dir }));
    expect(second).toBe(first);
    expect(first).not.toContain(dir);
  });
});

// ---- smaller repos ----

const GREET_BASE = lines("def greet(name):", '    return "hi " + name');
const GREET_HEAD = lines("def greet(name):", '    return "hello " + name');

describe("buildReport inputs", () => {
  test("a syntax error at head is listed and other files are still analysed", async () => {
    const { dir } = await makeRepo([{ "ok.py": GREET_BASE }, { "ok.py": GREET_HEAD, "broken.py": "def f(:\n" }]);
    const report = await buildReport({ repoDir: dir });
    expect(report.unrecognised).toEqual([{ file: "broken.py", reason: "parse-error", line: 1, text: "def f(:", side: "head", in_change: true }]);
    expect(report.units.map((u) => [u.id, u.status])).toEqual([["ok.py::greet", "changed"]]);
  });

  test("more changed files than maxFiles throws TooManyFilesError", async () => {
    const { dir } = await makeRepo([{ "a.py": "x = 1\n" }, { "a.py": "x = 2\n", "b.py": "y = 1\n" }]);
    await expect(buildReport({ repoDir: dir, maxFiles: 1 })).rejects.toBeInstanceOf(TooManyFilesError);
    await expect(buildReport({ repoDir: dir, maxFiles: 2 })).resolves.toMatchObject({ schema: 1 });
  });

  test("paths keeps only files under the prefix", async () => {
    const { dir } = await makeRepo([
      { "app/a.py": GREET_BASE, "application/b.py": GREET_BASE, "lib/c.py": GREET_BASE },
      { "app/a.py": GREET_HEAD, "application/b.py": GREET_HEAD, "lib/c.py": GREET_HEAD },
    ]);
    const report = await buildReport({ repoDir: dir, paths: ["app"] });
    expect(report.units.map((u) => u.id)).toEqual(["app/a.py::greet"]);
    const both = await buildReport({ repoDir: dir, paths: ["app/", "./lib"] });
    expect(both.units.map((u) => u.id)).toEqual(["app/a.py::greet", "lib/c.py::greet"]);
  });

  test("base comes from the option, then from the setup file at head, then main", async () => {
    const { dir, shas } = await makeRepo([{ "a.py": GREET_BASE }, { "a.py": GREET_HEAD }, { "b.py": "y = 1\n" }]);
    expect((await buildReport({ repoDir: dir })).base).toBe(shas[0]!.slice(0, 7));
    expect((await buildReport({ repoDir: dir, base: shas[1] })).base).toBe(shas[1]!.slice(0, 7));
    const { dir: configured, shas: configuredShas } = await makeRepo([
      { "a.py": GREET_BASE },
      { "a.py": GREET_HEAD, ".diffsense.yml": "base: feature~1\n" },
      { "b.py": "y = 1\n" },
    ]);
    const report = await buildReport({ repoDir: configured });
    expect(report.base).toBe(configuredShas[1]!.slice(0, 7));
    // Only the third commit's new module-level code differs from the configured base.
    expect(report.units.map((u) => `${u.status} ${u.id}`)).toEqual(["added b.py::<module>"]);
  });

  test("configPath reads the setup file from disk instead of the repo", async () => {
    const { dir } = await bookingRepo();
    const configPath = join(dir, "..", `outside-${Date.now()}.yml`);
    await writeFile(configPath, "services: []\n");
    const report = await buildReport({ repoDir: dir, configPath });
    expect(report.services.filter((s) => s.service === "PaymentsGateway")).toEqual([]);
  });

  test("a ref that starts with a dash is an unknown ref", async () => {
    const { dir } = await makeRepo([{ "a.py": GREET_BASE }, { "a.py": GREET_HEAD }]);
    await expect(buildReport({ repoDir: dir, head: "--output=x" })).rejects.toBeInstanceOf(UnknownRefError);
    await expect(buildReport({ repoDir: dir, base: "-h" })).rejects.toBeInstanceOf(UnknownRefError);
  });
});

describe("nothing is dropped silently", () => {
  const changedWith = (head: Record<string, FileSpec>) => makeRepo([{ "ok.py": GREET_BASE }, { "ok.py": GREET_HEAD, ...head }]);

  test("binary and non-UTF-8 Python files are listed and do not stop the report", async () => {
    const { dir } = await changedWith({ "bin.py": Buffer.from([0x78, 0x00, 0x01]), "latin.py": Buffer.from("s = '\xe9'\n", "latin1") });
    const report = await buildReport({ repoDir: dir });
    expect(report.unrecognised).toEqual([
      { file: "bin.py", line: 0, text: "", reason: "binary", side: "head", in_change: true },
      { file: "latin.py", line: 0, text: "", reason: "binary", side: "head", in_change: true },
    ]);
    expect(report.units.map((u) => u.id)).toEqual(["ok.py::greet"]);
  });

  test("a changed file in another language is listed", async () => {
    const { dir } = await changedWith({ "notes.md": "# notes\n" });
    expect((await buildReport({ repoDir: dir })).unrecognised).toEqual([{ file: "notes.md", line: 0, text: "", reason: "unsupported-language", side: "head", in_change: true }]);
  });

  test("a Python file over the size limit is listed", async () => {
    const { dir } = await changedWith({ "huge.py": `x = "${"a".repeat(1_100_000)}"\n` });
    expect((await buildReport({ repoDir: dir })).unrecognised).toEqual([{ file: "huge.py", line: 0, text: "", reason: "too-large", side: "head", in_change: true }]);
  });

  test("a file that became a symlink loses its units and is listed; one that became a file again is read", async () => {
    const { dir } = await makeRepo([
      { "a.py": GREET_BASE, "b.py": "y = 1\n", "c.py": { symlink: "b.py" } },
      { "a.py": { symlink: "b.py" }, "c.py": lines("def wave(name):", "    return name") },
    ]);
    const report = await buildReport({ repoDir: dir });
    expect(report.unrecognised).toEqual([
      { file: "a.py", line: 0, text: "", reason: "not-a-file", side: "head", in_change: true },
      { file: "c.py", line: 0, text: "", reason: "not-a-file", side: "base", in_change: true },
    ]);
    expect(report.units.map((u) => [u.id, u.status])).toEqual([
      ["a.py::greet", "removed"],
      ["c.py::wave", "added"],
    ]);
  });

  test("a path with spaces and non-ASCII characters round-trips into unit ids", async () => {
    const path = "my app/grüße.py";
    const { dir } = await makeRepo([{ [path]: GREET_BASE }, { [path]: GREET_HEAD }]);
    expect((await buildReport({ repoDir: dir })).units.map((u) => u.id)).toEqual([`${path}::greet`]);
  });

  test("an unknown client call in a changed unit is listed", async () => {
    const { dir } = await changedWith({ "fetch.py": lines("def pull(url):", "    client = new_client()", "    return client.fetch(url)") });
    expect((await buildReport({ repoDir: dir })).unrecognised).toEqual([
      { file: "fetch.py", line: 3, text: "client.fetch(url)", reason: "client-call", side: "head", in_change: true },
    ]);
  });
});

describe("views across versions", () => {
  test("a renamed unit keeps its call edges unchanged", async () => {
    const helper = ["def helper():", "    return 1"];
    const { dir } = await makeRepo([
      { "m.py": lines(...helper, "def old_name():", "    x = helper()", "    return x + 41") },
      { "m.py": lines(...helper, "def new_name():", "    x = helper()", "    return x + 41") },
    ]);
    const report = await buildReport({ repoDir: dir });
    expect(report.units.map((u) => [u.id, u.status])).toEqual([["m.py::new_name", "renamed"]]);
    expect(report.call_edges).toEqual([
      { from: "m.py::new_name", to: "m.py::helper", change: "unchanged", certainty: "confirmed", certainty_source: "engine" },
    ]);
  });

  test("a constructor call reaches the service calls made in __init__", async () => {
    const config = lines("services:", "  - name: Ticketing", "    wrappers: [http_get]");
    const ticketing = (path: string) =>
      lines(
        "class Ticketing:",
        "    def __init__(self, http):",
        `        self.plan = http.http_get("/${path}")`,
      );
    const job = lines("from ticketing import Ticketing", "", "", "def run(http):", "    return Ticketing(http)", "", 'if __name__ == "__main__":', "    run(None)");
    const { dir } = await makeRepo([
      { ".diffsense.yml": config, "ticketing.py": ticketing("plans"), "job.py": job },
      { "ticketing.py": ticketing("plans_v2") },
    ]);
    const report = await buildReport({ repoDir: dir });
    const run = report.services.find((s) => s.entry_point === "command run");
    expect(run).toMatchObject({ service: "Ticketing" });
    expect(run!.before.map((c) => c.path)).toEqual(['"/plans"']);
    expect(run!.after.map((c) => [c.path, c.unit])).toEqual([['"/plans_v2"', "ticketing.py::Ticketing.__init__"]]);
  });

  test("a changed unit with service calls that no entry point reaches is listed under No known entry point", async () => {
    const config = lines("services:", "  - name: Ticketing", "    wrappers: [http_get]");
    const sync = (path: string) => lines("def sync(http):", `    return http.http_get("/${path}")`);
    const { dir } = await makeRepo([{ ".diffsense.yml": config, "sync.py": sync("a") }, { "sync.py": sync("b") }]);
    const report = await buildReport({ repoDir: dir });
    expect(report.services).toMatchObject([
      { entry_point: "No known entry point", service: "Ticketing", before: [{ path: '"/a"', unit: "sync.py::sync" }], after: [{ path: '"/b"' }] },
    ]);
  });

  test("a changed query in one unit is one changed data use, and signature and route changes are contracts", async () => {
    const models = lines("class Ticket(Base):", '    __tablename__ = "tickets"');
    const repo = (column: string, params: string) =>
      lines(
        "from fastapi import APIRouter",
        "from sqlalchemy import select",
        "from models import Ticket",
        "router = APIRouter()",
        `@router.get("/tickets/${params === "conn" ? "all" : "recent"}")`,
        `async def tickets(${params}):`,
        `    return await conn.execute(select([Ticket.${column}]).where(Ticket.id == 1))`,
      );
    const { dir } = await makeRepo([{ "models.py": models, "api.py": repo("id", "conn") }, { "api.py": repo("issued_at", "conn, since") }]);
    const report = await buildReport({ repoDir: dir });
    expect(report.data).toEqual([
      {
        table: "tickets",
        structure: [],
        use: [
          {
            op: "select",
            columns: ["issued_at"],
            condition: ["Ticket.id == 1"],
            before: { columns: ["id"], condition: ["Ticket.id == 1"] },
            unit: "api.py::tickets",
            file: "api.py",
            line: 7,
            change: "changed",
          },
        ],
      },
    ]);
    expect(report.contracts.map((c) => [c.kind, c.before, c.after])).toEqual([
      ["route", null, "GET /tickets/recent"],
      ["route", "GET /tickets/all", null],
      ["signature", "(conn)", "(conn, since)"],
    ]);
  });
});

describe("unreadable files, failing extractors, and calls through unchanged wrappers", () => {
  test("a changed file with a syntax error on either side gives no units, only its unrecognised entry", async () => {
    const atHead = await makeRepo([{ "a.py": GREET_BASE, "ok.py": GREET_BASE }, { "a.py": "def greet(:\n", "ok.py": GREET_HEAD }]);
    const head = await buildReport({ repoDir: atHead.dir });
    expect(head.units.map((u) => [u.id, u.status])).toEqual([["ok.py::greet", "changed"]]);
    expect(head.unrecognised).toEqual([{ file: "a.py", line: 1, text: "def greet(:", reason: "parse-error", side: "head", in_change: true }]);

    const atBase = await makeRepo([{ "a.py": "def greet(:\n" }, { "a.py": GREET_HEAD }]);
    const base = await buildReport({ repoDir: atBase.dir });
    expect(base.units).toEqual([]);
    expect(base.unrecognised).toEqual([{ file: "a.py", line: 1, text: "def greet(:", reason: "parse-error", side: "base", in_change: true }]);
  });

  test("a renamed file that fails to parse at head hides the units of its old path too", async () => {
    const body = lines("def greet(name):", '    return "hi " + name', "", "", "def wave():", "    return 1");
    const { dir } = await makeRepo([{ "old.py": body }, { "old.py": null, "new.py": `${body}def broken(:\n` }]);
    const report = await buildReport({ repoDir: dir });
    expect(report.units).toEqual([]);
    expect(report.call_edges).toEqual([]);
    expect(report.unrecognised.map((u) => [u.file, u.reason])).toEqual([["new.py", "parse-error"]]);
  });

  test("a skipped file adds no service change although an entry point reaches it", async () => {
    const config = lines("services:", "  - name: Ticketing", "    wrappers: [http_get]");
    const helper = lines("def fetch(http):", '    return http.http_get("/plans")');
    const job = lines("from helper import fetch", "", "", "def run(http):", "    return fetch(http)", "", 'if __name__ == "__main__":', "    run(None)");
    const { dir } = await makeRepo([
      { ".diffsense.yml": config, "helper.py": helper, "job.py": job },
      { "helper.py": `${helper}def broken(:\n` },
    ]);
    const report = await buildReport({ repoDir: dir });
    expect(report.services).toEqual([]);
    expect(report.service_routes).toEqual([]);
    expect(report.unrecognised.map((u) => [u.file, u.reason])).toEqual([["helper.py", "parse-error"]]);
  });

  test("an extractor that throws for one file or unit is listed with its message and the rest is analysed", async () => {
    const broken = new Error("boom");
    const pack: RulePack = {
      ...pythonRulePack,
      migrations: (tree, file) => {
        if (file === "m.py") throw broken;
        return pythonRulePack.migrations(tree, file);
      },
      unitFacts: (unit, ctx, models) => {
        const built = pythonRulePack.unitFacts(unit, ctx, models);
        if (unit.id !== "b.py::bad") return built;
        // Facts that make classification, edge building and entry point extraction throw for this unit only.
        return { ...built, facts: { ...built.facts, calls: null } as unknown as UnitFacts };
      },
    };
    const { dir } = await makeRepo([
      { "m.py": "x = 1\n", "b.py": lines("def bad():", "    return 1"), "ok.py": GREET_BASE },
      { "m.py": "x = 2\n", "b.py": lines("def bad():", "    return 2"), "ok.py": GREET_HEAD },
    ]);
    const report = await buildReportWith({ repoDir: dir }, pack);
    expect(report.units.map((u) => u.id)).toEqual(["b.py::bad", "m.py::<module>", "ok.py::greet"]);
    expect(report.units.find((u) => u.id === "ok.py::greet")!.kinds).toEqual(["return-value"]);
    expect(report.unrecognised.map((u) => [u.file, u.line, u.reason])).toEqual([
      ["b.py", 1, "extract-error"],
      ["m.py", 0, "extract-error"],
    ]);
    expect(report.unrecognised.every((u) => u.text.includes(u.file === "m.py" ? "boom" : "bad: "))).toBe(true);
  });

  test("a new call through an unchanged HTTP wrapper is listed as a service route", async () => {
    const client = (extra: string[]) =>
      lines(
        "import httpx",
        "",
        "",
        "class Api:",
        "    def __init__(self, base_url):",
        "        self.base_url = base_url",
        "",
        "    async def http_get(self, url):",
        "        async with httpx.AsyncClient(timeout=30) as client:",
        "            return await client.get(url=url)",
        "",
        "    async def track(self, ticket_number):",
        '        status_url = f"{self.base_url}/seats/{ticket_number}"',
        "        response = await self.http_get(url=status_url)",
        ...extra,
        "        return response",
      );
    const route = lines(
      "from fastapi import APIRouter",
      "",
      "from api import Api",
      "",
      "router = APIRouter()",
      "",
      "",
      '@router.get("/tracking")',
      "async def tracking(api: Api):",
      "    return await api.track(1)",
    );
    const { dir } = await makeRepo([
      { "api.py": client([]), "routes.py": route },
      {
        "api.py": client([
          "        if response.status_code == 404:",
          '            label_url = f"{self.base_url}/labels/{ticket_number}"',
          "            response = await self.http_get(url=label_url)",
        ]),
      },
    ]);
    const report = await buildReport({ repoDir: dir });
    expect(report.services).toEqual([]);
    expect(report.service_routes).toEqual([
      {
        change: "new",
        unit: "api.py::Api.track",
        file: "api.py",
        line: 17,
        call: "self.http_get",
        args: [{ text: "url=label_url", expanded: 'url=f"{self.base_url}/labels/{ticket_number}"' }],
        guards: ["if response.status_code == 404"],
        target: "api.py::Api.http_get",
        entry_points: ["GET /tracking"],
        reaches: [
          {
            service: "unknown", method: "GET", path: 'f"{self.base_url}/labels/{ticket_number}"', path_as_written: "url",
            unit: "api.py::Api.http_get", file: "api.py", line: 10, hops: 1, certainty: "confirmed",
          },
        ],
        truncated: false,
        certainty: "confirmed",
        certainty_source: "engine",
      },
    ]);
  });
});


describe("the safety net skips moves", () => {
  const F = lines("def f():", "    return 1");
  const G = lines("def g():", "    return 2");

  test("a pure file rename gives no no-unit-change entry", async () => {
    const r = await report({ "a.py": F }, { "a.py": null, "b.py": F });
    expect(r.unrecognised).toEqual([]);
  });

  test("a file whose only change is a function moved to another file gives no entry", async () => {
    const r = await report({ "a.py": `${F}\n\n${G}`, "b.py": lines("X = 1") }, { "a.py": G, "b.py": lines("X = 1", "", "", F.trimEnd()) });
    expect(unitsOf(r)).toEqual(["moved b.py::f [moved]"]);
    expect(r.unrecognised).toEqual([]);
  });

  test("a moved function plus another edit in the old file still gets the entry", async () => {
    const r = await report({ "a.py": `${F}\n# keep\n` }, { "a.py": "# changed\n", "b.py": F });
    expect(r.unrecognised.map((u) => `${u.file}:${u.line} ${u.reason}`)).toEqual(["a.py:1 no-unit-change"]);
  });
});

describe("test roots match a folder of that name at any depth", () => {
  test("app/tests/y.py is a test file", async () => {
    const f = (n: number): string => lines("def f():", `    return ${n}`);
    const r = await report({ "app/tests/y.py": f(1), "app/testsuite/z.py": f(1) }, { "app/tests/y.py": f(2), "app/testsuite/z.py": f(2) });
    expect(r.units.map((u) => `${u.file} ${u.is_test}`)).toEqual(["app/tests/y.py true", "app/testsuite/z.py false"]);
  });
});
