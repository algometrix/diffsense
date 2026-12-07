// Requests through clients the calling file does not build itself, the URL behind a name, credentials, outside
// systems known by type, and service calls that only moved.
import { describe, expect, test } from "vitest";
import { buildReport, type Report } from "../src/index.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";
import { indexFiles } from "./helpers/symbols.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

async function report(base: Record<string, FileSpec>, head: Record<string, FileSpec>): Promise<Report> {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir });
}

const servicesOf = (files: Record<string, string>, id: string): string[] =>
  indexFiles(files).facts.get(id)!.services.map((s) => `${s.method} ${s.service} ${s.path}`);

describe("HTTP clients", () => {
  test("`client or httpx.AsyncClient()`, with keyword arguments and a sent request", () => {
    const files = {
      "m.py": lines(
        "import httpx",
        "class C:",
        "    def __init__(self, client=None):", "        self._client = client or httpx.AsyncClient()",
        "    async def a(self):", "        await self._client.request(method='post', url='https://x.io/a')",
        "    async def b(self):", "        req = self._client.build_request('PUT', 'https://x.io/b')", "        await self._client.send(req, stream=True)",
      ),
    };
    expect(servicesOf(files, "m.py::C.a")).toEqual(["POST x.io 'https://x.io/a'"]);
    expect(servicesOf(files, "m.py::C.b")).toEqual(["PUT x.io 'https://x.io/b'"]);
  });

  test("a session set by a base class in another file, and one held by a typed repo object", () => {
    const files = {
      "base.py": lines("from aiohttp import ClientSession", "class Base:", "    def __init__(self, session: ClientSession):", "        self.session = session"),
      "m.py": lines("from base import Base", "class D(Base):", "    async def run(self, url):", "        await self.session.delete(url)", "async def f(state: Base, url):", "    await state.session.post(url)"),
    };
    expect(servicesOf(files, "m.py::D.run")).toEqual(["DELETE unknown url"]);
    expect(servicesOf(files, "m.py::f")).toEqual(["POST unknown url"]);
  });

  test("a changed base class in another file changes the facts of an unchanged file", async () => {
    const base = (value: string): string => lines("import requests", "class Base:", "    def __init__(self):", `        self.session = ${value}`);
    const r = await report({ "base.py": base("None"), "m.py": lines("from base import Base", "class D(Base):", "    def run(self):", "        self.session.get('https://x.io/a')"), "n.py": lines("from m import D", "from fastapi import APIRouter", "router = APIRouter()", "@router.get('/a')", "def a(d: D):", "    d.run()") }, { "base.py": base("requests.Session()") });
    expect(r.services.map((s) => `${s.service} ${s.before.length} ${s.after.length}`)).toEqual(["x.io 0 1"]);
  });
});

describe("the URL behind a name", () => {
  const call = (...body: string[]): string => lines("import requests", "BASE = 'http://tickets.x'", "def f(n):", ...body.map((line) => `    ${line}`));

  test("locals and module constants are written out, and the host is read", () => {
    expect(servicesOf({ "m.py": call('url = f"http://tickets.x/v1/{n}"', "requests.get(url)") }, "m.py::f")).toEqual(['GET tickets.x f"http://tickets.x/v1/{n}"']);
    expect(servicesOf({ "m.py": call('requests.get(f"{BASE}/v1/{n}")') }, "m.py::f")).toEqual(['GET tickets.x f"http://tickets.x/v1/{n}"']);
    expect(servicesOf({ "m.py": call('requests.get(BASE + "/v1")') }, "m.py::f")).toEqual(['GET tickets.x "http://tickets.x/v1"']);
    expect(servicesOf({ "m.py": call("requests.get(BASE.format(n))") }, "m.py::f")).toEqual(["GET tickets.x 'http://tickets.x'"]);
  });

  test("moving a literal URL into a local is no change; a changed host is", async () => {
    const before = { "m.py": call("requests.get('http://tickets.x/v1')") };
    expect((await report(before, { "m.py": call("url = 'http://tickets.x/v1'", "requests.get(url)") })).services).toEqual([]);
    const moved = await report(before, { "m.py": call("url = 'http://tickets.y/v1'", "requests.get(url)") });
    expect(moved.services.map((s) => s.service)).toEqual(["tickets.x", "tickets.y"]);
  });

  test("a changed URL constant shows on the unchanged function that uses it", async () => {
    const file = (host: string): FileSpec => lines("import requests", `BASE = 'http://${host}/a'`, "def f():", "    requests.get(BASE)");
    const r = await report({ "m.py": file("tickets.x") }, { "m.py": file("tickets.y") });
    expect(r.services.map((s) => `${s.service} ${s.before.length} ${s.after.length}`)).toEqual(["tickets.x 1 0", "tickets.y 0 1"]);
  });

  test("credentials are masked and verify is part of the call", async () => {
    const r = await report({ "m.py": call("pass") }, { "m.py": call("requests.get('https://me:pw1@x.io/a?token=abc&n=1', verify=False)") });
    expect(r.services[0]!.service).toBe("x.io");
    expect(r.services[0]!.after[0]).toMatchObject({ path: "'https://***@x.io/a?token=***&n=1'", tags: ["verify=False"] });
    expect(JSON.stringify(r)).not.toMatch(/pw1|token=abc/);
  });
});

describe("outside systems", () => {
  const outside = async (...source: string[]): Promise<string[]> => {
    const r = await report({ "m.py": "x = 1\n" }, { "m.py": lines(...source) });
    return r.unrecognised.filter((u) => u.reason === "outside-system").map((u) => u.text);
  };

  test("known by annotation, also of a library's client module", async () => {
    expect(await outside("from redis.asyncio import Redis", "async def f(redis: 'Redis[bytes]', k):", "    await redis.get(k)")).toEqual(["redis.get(k)"]);
    expect(await outside("from acme_sdk.mailer import MailerService", "async def f(svc: MailerService):", "    await svc.push(1)")).toEqual(["svc.push(1)"]);
    expect(await outside("from prometheus_client import Counter", "def f(c: Counter):", "    c.inc()")).toEqual([]);
  });

  test("a publish with a routing key shows the key, however long the call is", async () => {
    const long = `'${"a".repeat(130)}'`;
    expect(await outside("def f(x):", `    x.publish(${long}, Message(routing_key='tickets.new'))`)).toEqual(["x.publish(routing_key='tickets.new', ...)"]);
    expect(await outside("def f(x):", "    m = Message(1, routing_key=x.key)", "    x.publish(m)")).toEqual(["x.publish(routing_key=x.key, ...)"]);
  });
});

describe("service routes", () => {
  const API = lines("import requests", "def send(url, note=None):", "    requests.post(url)");
  const main = (...body: string[]): string => lines("from api import send", ...body);

  test("an argument that does not reach the request gives no pair of rows", async () => {
    const r = await report({ "api.py": API, "m.py": main("def a():", "    send('https://x/1', note=1)") }, { "m.py": main("def a():", "    send('https://x/1', note=2)") });
    expect(r.service_routes).toEqual([]);
  });

  test("a call moved into a helper the unit now calls is not a lost route", async () => {
    const r = await report({ "api.py": API, "m.py": main("def a():", "    send('https://x/1')") }, { "m.py": main("def b():", "    send('https://x/1')", "def a():", "    b()") });
    expect(r.service_routes.filter((route) => route.change === "removed")).toEqual([]);
  });

  test("a second call that is gone stays a lost route", async () => {
    const r = await report({ "api.py": API, "m.py": main("def a():", "    send('https://x/1')", "    send('https://x/2')") }, { "m.py": main("def a():", "    send('https://x/1')") });
    expect(r.service_routes.map((route) => `${route.change} ${route.reaches[0]!.path}`)).toEqual(["removed 'https://x/2'"]);
  });
});
