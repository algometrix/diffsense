import { afterEach, describe, expect, test } from "vitest";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { disposeTree, getParser, parse, type Tree } from "../src/parse.js";
import { extractCallFacts, extractFileFacts } from "../src/rules/python/calls.js";
import { extractServices } from "../src/rules/python/services.js";
import { extractUnits } from "../src/rules/python/units.js";

const parser = await getParser("python");

const trees: Tree[] = [];
afterEach(() => {
  trees.splice(0).forEach(disposeTree);
});

const PAYMENTS: Config = {
  ...DEFAULT_CONFIG,
  services: [{ name: "PaymentsGateway", wrappers: ["http_get"], path_table: null }],
};

/** Service facts and unrecognised calls of the unit with this qualified name. */
function servicesOf(source: string, qualifiedName = "f", config: Config = DEFAULT_CONFIG) {
  const tree = parse(parser, source);
  trees.push(tree);
  const unit = extractUnits(tree, "m.py").find((u) => u.qualifiedName === qualifiedName);
  if (!unit) throw new Error(`no unit ${qualifiedName}`);
  const { calls } = extractCallFacts(unit);
  return extractServices(unit, calls, { config, file: extractFileFacts(tree, "m.py") });
}

describe("extractServices", () => {
  test("httpx client call inside async with is a service call", () => {
    const { services } = servicesOf(
      [
        "import httpx",
        "async def f(url, h):",
        "    async with httpx.AsyncClient(timeout=Timeout(60.0)) as client:",
        "        r = await client.get(url=url, headers=h)",
        "",
      ].join("\n"),
    );
    expect(services).toEqual([
      {
        call: "client.get",
        service: "unknown",
        method: "GET",
        path: "url",
        timeout: "Timeout(60.0)",
        guards: ["with httpx.AsyncClient(timeout=Timeout(60.0)) as client"],
        tags: [],
        line: 4,
        certainty: "confirmed",
      },
    ]);
  });

  test("requests.post with a literal URL names the host as the service", () => {
    const { services } = servicesOf(
      ["import requests", "def f(body):", '    requests.post("https://api.example.com/v1/tickets", json=body)', ""].join("\n"),
    );
    expect(services).toMatchObject([
      { service: "api.example.com", method: "POST", path: '"https://api.example.com/v1/tickets"', timeout: null },
    ]);
  });

  test("a session built from requests and a call timeout are read", () => {
    const { services } = servicesOf(
      ["import requests", "def f():", "    session = requests.Session()", '    session.request("PUT", "http://svc:8080/x", timeout=5)', ""].join("\n"),
    );
    expect(services).toMatchObject([{ service: "svc", method: "PUT", path: '"http://svc:8080/x"', timeout: "5" }]);
  });

  test("a grpc stub call is a service call", () => {
    const { services, unrecognised } = servicesOf(
      [
        "from ticketing import ticketing_pb2_grpc",
        "def f(channel, req):",
        "    stub = ticketing_pb2_grpc.TicketingStub(channel)",
        "    stub.Charge(req)",
        "",
      ].join("\n"),
    );
    expect(services).toMatchObject([{ service: "Ticketing", method: "gRPC", path: "TicketingStub/Charge" }]);
    expect(unrecognised).toEqual([]);
  });

  test("a configured wrapper call takes its path from the make_url key", () => {
    const { services } = servicesOf(
      [
        "class C:",
        "    async def f(self):",
        '        url = self.http_client.make_url("items")',
        "        response = await self.http_get(url=url)",
        "",
      ].join("\n"),
      "C.f",
      PAYMENTS,
    );
    expect(services).toMatchObject([{ service: "PaymentsGateway", method: "GET", path: "items" }]);
  });

  test("a wrapper without a make_url variable falls back to the argument text, method null when not inferable", () => {
    const config: Config = { ...DEFAULT_CONFIG, services: [{ name: "PaymentsGateway", wrappers: ["call_payments"], path_table: null }] };
    const { services } = servicesOf("def f(u):\n    call_payments(u)\n", "f", config);
    expect(services).toMatchObject([{ service: "PaymentsGateway", method: null, path: "u" }]);
  });

  test("a unit that calls itself is tagged retries; a wrapper unit reports no inner library call", () => {
    const source = [
      "import requests",
      "def fetch(n):",
      "    try:",
      '        return requests.get("https://a.example.com/x")',
      "    except OSError:",
      "        return fetch(n - 1)",
      "def http_get(u):",
      "    return requests.get(u)",
      "",
    ].join("\n");
    expect(servicesOf(source, "fetch").services).toMatchObject([
      { service: "a.example.com", method: "GET", tags: ["retries"], guards: [] },
    ]);
    expect(servicesOf(source, "http_get", PAYMENTS)).toEqual({ services: [], unrecognised: [] });
  });

  test("guards come from the call fact", () => {
    const { services } = servicesOf(
      [
        "import requests",
        "def f():",
        "    try:",
        "        pass",
        "    except PaymentFailed:",
        '        requests.get("https://a.example.com/x")',
        "",
      ].join("\n"),
    );
    expect(services[0].guards).toEqual(["except PaymentFailed"]);
  });

  test("an unknown client call with a url argument is unrecognised", () => {
    const { services, unrecognised } = servicesOf("def f(url):\n    client = make_client()\n    client.fetch(url)\n");
    expect(services).toEqual([]);
    expect(unrecognised).toEqual([{ file: "m.py", line: 3, text: "client.fetch(url)", reason: "client-call" }]);
  });

  test("an ordinary method named get is not a service call", () => {
    const { services, unrecognised } = servicesOf('def f(payload):\n    return payload.get("enabled")\n');
    expect(services).toEqual([]);
    expect(unrecognised).toEqual([]);
  });
});

describe("extractServices: what counts as an HTTP client", () => {
  test("a response object is not a client: data.get after requests.get(u).json() is not a service", () => {
    const { services, unrecognised } = servicesOf(
      ["import requests", "def f(u):", "    data = requests.get(u).json()", '    return data.get("k")', ""].join("\n"),
    );
    expect(services).toMatchObject([{ method: "GET", path: "u" }]);
    expect(services).toHaveLength(1);
    expect(unrecognised).toEqual([]);
  });

  test("a response object is not a client: r.get after httpx.get(u)", () => {
    const { services, unrecognised } = servicesOf(
      ["import httpx", "def f(u):", "    r = httpx.get(u)", '    return r.get("k")', ""].join("\n"),
    );
    expect(services).toHaveLength(1);
    expect(unrecognised).toEqual([]);
  });

  test("a function imported from an HTTP module is a service call, also under an alias", () => {
    const { services } = servicesOf(
      [
        "from requests import get",
        "from httpx import post as send",
        "def f(u, b):",
        '    get("https://a.example.com/x")',
        "    send(u, json=b)",
        "",
      ].join("\n"),
    );
    expect(services).toMatchObject([
      { service: "a.example.com", method: "GET" },
      { service: "unknown", method: "POST", path: "u" },
    ]);
  });

  test("a client class imported by name or alias counts as a client", () => {
    const { services } = servicesOf(
      ["from httpx import AsyncClient as AC", "async def f(u):", "    async with AC(timeout=3) as c:", "        await c.put(u)", ""].join("\n"),
    );
    expect(services).toMatchObject([{ method: "PUT", path: "u", timeout: "3" }]);
  });

  test("self.client built in __init__ is a client in other methods, and its timeout is used", () => {
    const source = [
      "import httpx",
      "class C:",
      "    def __init__(self):",
      "        self.client = httpx.AsyncClient(timeout=10)",
      "    async def f(self, u, b):",
      "        await self.client.post(u, json=b)",
      "        await self.client.get(u, timeout=2)",
      "",
    ].join("\n");
    expect(servicesOf(source, "C.f").services).toMatchObject([
      { method: "POST", path: "u", timeout: "10" },
      { method: "GET", path: "u", timeout: "2" },
    ]);
  });

  test("a parameter annotated with a client class is a client", () => {
    const { services } = servicesOf(
      ["import aiohttp", "async def f(session: aiohttp.ClientSession, u):", "    await session.get(u)", ""].join("\n"),
    );
    expect(services).toMatchObject([{ method: "GET", path: "u" }]);
  });

  test("self.<attr> assigned from an annotated __init__ parameter is a client", () => {
    const source = [
      "import aiohttp",
      "class C:",
      "    def __init__(self, session: aiohttp.ClientSession):",
      "        self.s = session",
      "    async def f(self, u):",
      "        await self.s.get(u)",
      "",
    ].join("\n");
    expect(servicesOf(source, "C.f").services).toMatchObject([{ method: "GET", path: "u" }]);
  });

  test("requests.request upper-cases a literal method and keeps a non-literal one as written", () => {
    const { services } = servicesOf(
      ["import requests", "def f(m, u):", '    requests.request("post", u)', "    requests.request(m, u)", ""].join("\n"),
    );
    expect(services.map((s) => s.method)).toEqual(["POST", "m"]);
  });

  test("a receiver named like a client but not known to be one is unrecognised", () => {
    const source = ["class C:", "    def f(self, session, u):", "        self.client.post(u)", "        session.get(u)", ""].join("\n");
    const { services, unrecognised } = servicesOf(source, "C.f");
    expect(services).toEqual([]);
    expect(unrecognised).toEqual([
      { file: "m.py", line: 3, text: "self.client.post(u)", reason: "client-call" },
      { file: "m.py", line: 4, text: "session.get(u)", reason: "client-call" },
    ]);
  });

  test.each([
    ["d.get('k')", "d.get('k')"],
    ["os.environ.get('K')", "os.environ.get('K')"],
    ["q.put(x)", "q.put(x)"],
    ["self.cache.delete(key)", "self.cache.delete(key)"],
    ["payload.get(\"enabled\")", "payload.get(\"enabled\")"],
  ])("ordinary call %s gives nothing", (_label, statement) => {
    const { services, unrecognised } = servicesOf(`class C:\n    def f(self, d, q, x, key, payload):\n        ${statement}\n`, "C.f");
    expect({ services, unrecognised }).toEqual({ services: [], unrecognised: [] });
  });
});
