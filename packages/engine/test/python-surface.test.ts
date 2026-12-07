import { callKey } from "../src/rulepack.js";
import { afterEach, describe, expect, test } from "vitest";
import { DEFAULT_CONFIG, type Config } from "../src/config.js";
import { disposeTree, getParser, parse, type Tree } from "../src/parse.js";
import type { EntryPoint, UnitFacts } from "../src/rulepack.js";
import { buildIndex, classResolver, repoNames } from "../src/resolve.js";
import { pythonRulePack as pack } from "../src/rules/python/index.js";

const parser = await getParser("python");

const trees: Tree[] = [];
afterEach(() => {
  trees.splice(0).forEach(disposeTree);
});

/** Facts of every unit in the given files (name to source), plus the entry points they make. */
function analyse(files: Record<string, string>, config: Config = DEFAULT_CONFIG, confirmed: ReadonlyMap<string, string> = new Map()) {
  const parsed = Object.entries(files).map(([file, source]) => {
    const tree = parse(parser, source);
    trees.push(tree);
    return { file, tree };
  });
  const fileFacts = parsed.map(({ file, tree }) => pack.fileFacts(tree, file));
  const units = parsed.flatMap(({ file, tree }) => pack.extractUnits(tree, file));
  const models = pack.buildModelIndex(fileFacts, classResolver(buildIndex(units, fileFacts, new Map())), () => []);
  const own = new Map<string, UnitFacts>();
  for (const unit of units) {
    const ctx = { config, file: fileFacts.find((f) => f.file === unit.file)! };
    own.set(unit.id, pack.unitFacts(unit, ctx, models).facts);
  }
  const { facts, failures } = pack.linkFacts(units, own, fileFacts, repoNames(buildIndex(units, fileFacts, own)));
  expect(failures).toEqual([]);
  return { units, facts, entries: pack.entryPoints(units, facts, fileFacts, config, confirmed) };
}

const entry = (unit: string, kind: EntryPoint["kind"], label: string): EntryPoint => ({ unit, kind, label });

describe("routes", () => {
  test("HTTP verb decorators give a route and an entry point labelled METHOD path", () => {
    const { facts, entries } = analyse({
      "api.py": ["@router.get('/stock/{id}', response_model=R)", "async def read(id): ...", "@app.delete(\"/stock\")", "def drop(): ...", ""].join("\n"),
    });
    expect(facts.get("api.py::read")!.routes).toEqual([{ method: "GET", path: "/stock/{id}", line: 1 }]);
    expect(entries).toEqual([entry("api.py::read", "route", "GET /stock/{id}"), entry("api.py::drop", "route", "DELETE /stock")]);
  });

  test(".route with methods gives one route per method; without methods it is GET", () => {
    const { facts } = analyse({
      "api.py": ['@bp.route("/a", methods=["GET", "POST"])', "def a(): ...", '@bp.route("/b")', "def b(): ...", ""].join("\n"),
    });
    expect(facts.get("api.py::a")!.routes.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /a", "POST /a"]);
    expect(facts.get("api.py::b")!.routes.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /b"]);
  });

  test("a route whose path is a dictionary lookup shows the key", () => {
    const { facts } = analyse({ "api.py": ['@router.post(API_PATHS["items"], responses=r)', "def stock(): ...", ""].join("\n") });
    expect(facts.get("api.py::stock")!.routes).toMatchObject([{ method: "POST", path: "items" }]);
  });

  test("any other path expression gives its source text", () => {
    const { facts } = analyse({ "api.py": ["@router.get(PREFIX + '/x')", "def x(): ...", ""].join("\n") });
    expect(facts.get("api.py::x")!.routes).toMatchObject([{ method: "GET", path: "PREFIX + '/x'" }]);
  });

  test("get, put and patch decorators on other receivers with non-path arguments are not routes", () => {
    const { facts, entries } = analyse({
      "x.py": [
        '@cache.get("k")', "def a(): ...",
        '@registry.put("name")', "def b(): ...",
        '@mock.patch("mod.fn")', "def c(): ...", "",
      ].join("\n"),
    });
    for (const name of ["a", "b", "c"]) expect(facts.get(`x.py::${name}`)!.routes).toEqual([]);
    expect(entries).toEqual([]);
  });

  test("a path starting with a slash makes a route on any receiver (rule a)", () => {
    const { facts } = analyse({ "x.py": ['@thing.get("/health")', "def h(): ...", '@thing.get("")', "def root(): ...", ""].join("\n") });
    expect(facts.get("x.py::h")!.routes).toMatchObject([{ method: "GET", path: "/health" }]);
    expect(facts.get("x.py::root")!.routes).toMatchObject([{ method: "GET", path: "" }]);
  });

  test("a receiver named like a router makes a route even with a lookup path (rule b)", () => {
    const { facts } = analyse({ "x.py": ['@items_router.post(API_PATHS["items"])', "def s(): ...", "@v1.Blueprint.get(P)", "def t(): ...", ""].join("\n") });
    expect(facts.get("x.py::s")!.routes).toMatchObject([{ method: "POST", path: "items" }]);
    expect(facts.get("x.py::t")!.routes).toMatchObject([{ method: "GET", path: "P" }]);
  });

  test("api_route gives one route per method; websocket gives WEBSOCKET", () => {
    const { facts } = analyse({
      "x.py": ['@app.api_route("/a", methods=["GET", "PUT"])', "def a(): ...", '@app.api_route("/b")', "def b(): ...", '@app.websocket("/ws")', "def w(): ...", ""].join("\n"),
    });
    expect(facts.get("x.py::a")!.routes.map((r) => r.method)).toEqual(["GET", "PUT"]);
    expect(facts.get("x.py::b")!.routes.map((r) => r.method)).toEqual(["GET"]);
    expect(facts.get("x.py::w")!.routes).toMatchObject([{ method: "WEBSOCKET", path: "/ws" }]);
  });

  test("methods that are not a list of string literals give ANY, never the variable name", () => {
    const { facts } = analyse({ "x.py": ['@bp.route("/a", methods=M)', "def a(): ...", '@bp.route("/b", methods=[m, "GET"])', "def b(): ...", ""].join("\n") });
    expect(facts.get("x.py::a")!.routes).toMatchObject([{ method: "ANY", path: "/a" }]);
    expect(facts.get("x.py::b")!.routes).toMatchObject([{ method: "ANY", path: "/b" }]);
  });

  test("a decorator that is not a route gives none", () => {
    const { facts, entries } = analyse({ "api.py": ["@cache.fetch('k')", "def f(): ...", "@staticmethod", "def g(): ...", ""].join("\n") });
    expect(facts.get("api.py::f")!.routes).toEqual([]);
    expect(entries).toEqual([]);
  });
});

describe("registered routes", () => {
  const routes = (files: Record<string, string>) => {
    const { facts, entries } = analyse(files);
    return { routes: [...facts.values()].flatMap((f) => f.routes.map((r) => `${r.method} ${r.path}`)), entries: entries.map((e) => `${e.unit} ${e.label}`) };
  };

  test("add_get, add_route (positional and keyword, inside cors.add) and a local _add_route helper", () => {
    const found = routes({
      "h.py": "async def create(r): ...\nasync def read(r): ...\ndef factory():\n    async def inner(r): ...\n    return inner\n",
      "paths.py": 'NEW = "/new"\nITEM = "{}/{{id}}".format(NEW)\n',
      "app.py": [
        "from h import create, read, factory", "from paths import NEW, ITEM", "def setup(app, cors):",
        '    app.router.add_get("/x", read)', '    cors.add(app.router.add_route(method="POST", path=NEW, handler=create))',
        '    sub.router.add_route("*", ITEM, factory(a=1))', '    _add_route("PUT", NEW, factory, 1)', "",
      ].join("\n"),
    });
    expect(found.routes).toEqual(["GET /x", "POST /new", "ANY /new/{id}", "PUT /new"]);
    expect(found.entries).toEqual(["h.py::read GET /x", "h.py::create POST /new", "h.py::factory.inner ANY /new/{id}", "h.py::factory.inner PUT /new"]);
  });

  test("a table gives its entries, and the loop that registers them gives none", () => {
    const found = routes({
      "consts.py": 'BLOCK = "/blocks/{id}"\n',
      "table.py": ["from consts import BLOCK", "import handlers", "def create(r): ...", 'ROUTES = [("GET", "/y", create), (METHOD_POST, BLOCK, handlers.unblock), (hdrs.METH_ANY, f"{BLOCK}/z", get_handler(usecase_cls=X))]', ""].join("\n"),
      "handlers.py": "def unblock(r): ...\n",
      "app.py": "from table import ROUTES\ndef setup(app):\n    for method, path, handler in ROUTES:\n        app.router.add_route(method, path, handler)\n        app.router.add_get(path, handler)\n",
    });
    expect(found.routes).toEqual(["GET /y", "POST /blocks/{id}", "ANY /blocks/{id}/z"]);
    expect(found.entries).toEqual(["table.py::create GET /y", "handlers.py::unblock POST /blocks/{id}"]);
  });

  test("other 3-tuples, outside addresses and tests give no route", () => {
    const found = routes({
      "a.py": 'URL = "https://x.example"\nA = [("GET", URL, parse), ("name", "/x", f), ("GET", "/x", 200), ("GET", "label", f)]\n',
      "tests/test_a.py": 'def test(app):\n    app.router.add_get("/x", h)\nR = [("GET", "/y", h)]\n',
    });
    expect(found.routes).toEqual([]);
  });

  test("web.get in add_routes, a class view, and a sub-application's prefix", () => {
    const found = routes({
      "a.py": [
        "class V(web.View):", "    async def get(self): ...", "    async def post(self): ...",
        "async def h(r): ...", '@routes.view("/c")', "class C(web.View):", "    async def put(self): ...",
        "def setup(app):", "    sub = web.Application()", '    app.add_routes([web.get("/x", h), web.view("/v", V)])',
        '    sub.router.add_post("/p", h)', '    app.add_subapp("/v1", sub)', "",
      ].join("\n"),
    });
    expect(found.routes).toEqual(["ANY /c", "GET /x", "ANY /v", "POST /v1/p"]);
    expect(found.entries).toEqual(["a.py::C.put PUT /c", "a.py::h GET /x", "a.py::V.get GET /v", "a.py::V.post POST /v", "a.py::h POST /v1/p"]);
  });

  test("router prefixes are part of the path; an include adds to it only when it is certain", () => {
    const found = routes({
      "r.py": 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/admin", tags=["a"])\n@router.get("")\ndef root(): ...\n@router.post("/x")\ndef x(): ...\n',
      "s.py": 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/s")\n@router.get("/a")\ndef a(): ...\n',
      "t.py": 'from fastapi import APIRouter\nrouter = APIRouter()\n@router.get("/t")\ndef t(): ...\n',
      "app.py": 'from fastapi import FastAPI\nimport r, s, t\napp = FastAPI()\napp.include_router(r.router, prefix="/v2")\napp.include_router(s.router, prefix="/v1")\napp.include_router(s.router, prefix="/v2")\nunknown.include_router(t.router, prefix="/q")\n',
    });
    expect(found.routes).toEqual(["GET /v2/admin", "POST /v2/admin/x", "GET /s/a", "GET /t"]);
  });

  test("a router prefix and a path read from a table key meet at one slash", () => {
    const found = routes({
      "r.py": 'from fastapi import APIRouter\nPATHS = {"create": "create"}\nrouter = APIRouter(prefix="/tickets")\n@router.post(PATHS["create"])\ndef create(): ...\n',
    });
    expect(found.routes).toEqual(["POST /tickets/create"]);
  });

  test("an include prefix that ends in a slash does not double it", () => {
    const found = routes({
      "r.py": 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/admin")\n@router.get("/x")\ndef x(): ...\n',
      "app.py": 'from fastapi import FastAPI\nimport r\napp = FastAPI()\napp.include_router(r.router, prefix="/v2/")\n',
    });
    expect(found.routes).toEqual(["GET /v2/admin/x"]);
  });
});

describe("settings, models, jobs and helpers across files", () => {
  test("a settings class is found through a repo base, a model and a dataclass by their own", () => {
    const { facts } = analyse({
      "base.py": "from pydantic import BaseModel\nfrom pydantic_settings import BaseSettings\nclass Common(BaseSettings): ...\n",
      "a.py": "from base import Common\nclass S(Common):\n    port: int = 1\n    model_config = {}\nclass M(BaseModel):\n    x: str\n@dataclass\nclass D:\n    y: int\nclass P:\n    z: int\n",
    });
    expect(["S", "M", "D", "P"].map((n) => facts.get(`a.py::${n}`)!.fieldRole)).toEqual(["settings", "model", "model", undefined]);
    expect(facts.get("a.py::S")!.fields).toEqual([{ name: "port", annotation: "int", default: "1", line: 3 }]);
  });

  test("nested lookups on a configuration object give a dotted key", () => {
    const { facts } = analyse({ "a.py": 'def f(self, d):\n    a = self._config["db"]["host"]\n    b = conf[name]["x"]\n    c = d["k"]\n    cfg["w"] = 1\n' });
    expect(facts.get("a.py::f")!.configKeys).toEqual(["db.host"]);
  });

  test("add_job with a module's function is a job", () => {
    const { entries } = analyse({ "jobs/daily.py": "def run(): ...\n", "jobs/__init__.py": "", "app.py": 'from jobs import daily\ndef boot(s):\n    s.add_job(daily.run, "cron", hour=1)\n' });
    expect(entries).toEqual([entry("jobs/daily.py::run", "job", "job run")]);
  });

  test("_log is a logger, and raising what an annotated helper returns names the class", () => {
    const { facts } = analyse({ "a.py": 'def _http(e) -> HTTPException: ...\ndef _any(e): ...\ndef f(e):\n    _log.info("m")\n    raise _http(e)\ndef g(e):\n    raise _any(e)\n' });
    expect(facts.get("a.py::f")).toMatchObject({ logLines: ['"m"'], raises: ["HTTPException"] });
    expect(facts.get("a.py::g")!.raises).toEqual(["_any"]);
  });
});

describe("jobs", () => {
  const worker = ["class Runner:", "    def run_loop(self): ...", ""].join("\n");

  const started = { "runner.py": worker, "main.py": "async def start(runner):\n    asyncio.create_task(runner.run_loop())\n" };

  test("the target of create_task is a job when the call certainly goes to it", () => {
    const confirmed = new Map([[callKey("main.py::start", "runner.run_loop"), "runner.py::Runner.run_loop"]]);
    expect(analyse(started, undefined, confirmed).entries).toEqual([entry("runner.py::Runner.run_loop", "job", "job Runner.run_loop")]);
  });

  test("a method that only has the same name as the target of create_task is not a job", () => {
    expect(analyse(started).entries).toEqual([]);
  });

  test("a method started through self is a job of the caller's own class", () => {
    const own = "class Runner:\n    def start(self):\n        asyncio.create_task(self.run_loop())\n    def run_loop(self): ...\n";
    expect(analyse({ "a.py": own, "b.py": worker }).entries).toEqual([entry("a.py::Runner.run_loop", "job", "job Runner.run_loop")]);
  });

  test("add_job names its target function as the first argument", () => {
    const { entries } = analyse({
      "jobs.py": ["def refresh(): ...", "def boot(scheduler):", "    scheduler.add_job(refresh, 'interval', minutes=5)", ""].join("\n"),
    });
    expect(entries).toEqual([entry("jobs.py::refresh", "job", "job refresh")]);
  });

  test("a function decorated with .task is a job", () => {
    const { entries } = analyse({ "tasks.py": ["@celery.task(bind=True)", "def send(self): ...", ""].join("\n") });
    expect(entries).toEqual([entry("tasks.py::send", "job", "job send")]);
  });
});

describe("celery shared_task", () => {
  test("bare and called @shared_task from celery, and @x.shared_task, are jobs", () => {
    const { entries } = analyse({
      "t.py": [
        "from celery import shared_task",
        "@shared_task", "def a(): ...",
        "@shared_task(bind=True)", "def b(self): ...",
        "@app.shared_task", "def c(): ...", "",
      ].join("\n"),
      "u.py": ["@shared_task", "def not_celery(): ...", ""].join("\n"),
    });
    expect(entries.map((e) => e.label)).toEqual(["job a", "job b", "job c"]);
  });
});

describe("commands", () => {
  test("a class constructor in the main block is not a command, and a chained call gives none", () => {
    const { entries } = analyse({
      "cli.py": ["class C:", "    def go(self): ...", "if __name__ == '__main__':", "    C().go()", ""].join("\n"),
    });
    expect(entries).toEqual([]);
  });

  test("asyncio.run, run_until_complete and anyio.run make the inner function a command, not the runner", () => {
    const run = (call: string) =>
      analyse({ "cli.py": ["def main(): ...", "if __name__ == '__main__':", `    ${call}`, ""].join("\n") }).entries;
    for (const call of ["asyncio.run(main())", "loop.run_until_complete(main())", "anyio.run(main)"]) {
      expect(run(call), call).toEqual([entry("cli.py::main", "command", "command main")]);
    }
  });

  test("a call inside if __name__ == __main__ makes the called function a command", () => {
    const { entries } = analyse({
      "cli.py": ["def main(): ...", "def helper(): ...", "if __name__ == '__main__':", "    asyncio.run(main())", ""].join("\n"),
    });
    expect(entries).toEqual([entry("cli.py::main", "command", "command main")]);
  });

  test("a called name shared by two units in the file is skipped", () => {
    const { entries } = analyse({
      "cli.py": ["def main(): ...", "def main(): ...", "if __name__ == '__main__':", "    main()", ""].join("\n"),
    });
    expect(entries).toEqual([]);
  });

  test("click and other .command decorators, and invoke's @task, make commands", () => {
    const { entries } = analyse({
      "cli.py": ["@click.command()", "def sync(): ...", "@cli.command('x')", "def export(): ...", ""].join("\n"),
      "tasks.py": ["from invoke import task", "@task", "def build(c): ...", ""].join("\n"),
      "other.py": ["@task", "def not_invoke(c): ...", ""].join("\n"),
    });
    expect(entries.map((e) => e.label)).toEqual(["command sync", "command export", "command build"]);
  });
});

describe("configured entry points", () => {
  test("a configured pattern with a wildcard matches handler methods", () => {
    const config = { ...DEFAULT_CONFIG, entry_points: ["app/fsm.py::Fsm.handle_*"] };
    const { entries } = analyse(
      { "app/fsm.py": ["class Fsm:", "    def handle_a(self): ...", "    def handle_b(self): ...", "    def other(self): ...", ""].join("\n") },
      config,
    );
    expect(entries).toEqual([entry("app/fsm.py::Fsm.handle_a", "configured", "Fsm.handle_a"), entry("app/fsm.py::Fsm.handle_b", "configured", "Fsm.handle_b")]);
  });
});

describe("config keys, log lines and metrics", () => {
  test("environment lookups give their key once, in order", () => {
    const { facts } = analyse({
      "cfg.py": ["def load():", "    a = os.environ['A']", "    b = os.environ.get('B', 'x')", "    c = os.getenv('C')", "    d = os.environ['A']", "    e = os.getenv(name)", ""].join("\n"),
    });
    expect(facts.get("cfg.py::load")!.configKeys).toEqual(["A", "B", "C"]);
  });

  test("log calls give the first argument squashed and cut to 120 characters", () => {
    const long = "x".repeat(200);
    const { facts } = analyse({
      "svc.py": [
        "class S:",
        "    def run(self):",
        "        logger.info('started %s', 1)",
        "        self.reporter.error(",
        "            'two',",
        "            'lines')",
        "        self.cache.info('not a log')",
        `        log.debug("${long}")`,
        "",
      ].join("\n"),
    });
    const lines = facts.get("svc.py::S.run")!.logLines;
    expect(lines.slice(0, 2)).toEqual(["'started %s'", "'two'"]);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toHaveLength(120);
  });

  test("only receivers that are loggers or reporters give log lines", () => {
    const calls = [
      ["logger.info", true], ["self.logger.warning", true], ["log.error", true], ["logging.info", true],
      ["self.reporter.info", true], ["self.logger.error", true],
      ["self.catalog.error", false], ["dialog.info", false], ["blog.error", false],
    ] as const;
    const body = calls.map(([callee]) => `    ${callee}("m ${callee}")`);
    const { facts } = analyse({ "l.py": ["def f(self):", ...body, ""].join("\n") });
    expect(facts.get("l.py::f")!.logLines).toEqual(calls.filter(([, ok]) => ok).map(([callee]) => `"m ${callee}"`));
  });

  test("Counter, Histogram, Gauge and Summary give their name", () => {
    const { facts } = analyse({
      "m.py": ["def setup():", "    Counter('hits_total', 'doc')", "    Histogram(name='latency', documentation='d')", "    prom.Gauge('open')", "    Summary(NAME)", ""].join("\n"),
    });
    expect(facts.get("m.py::setup")!.metrics).toEqual(["hits_total", "latency", "open"]);
  });
});

describe("pythonRulePack", () => {
  test("unitFacts fills every UnitFacts field", () => {
    const source = [
      "class Repo(BaseRepository):",
      "    table = Req",
      "class Req(Base):",
      '    __tablename__ = "reqs"',
      "@router.get('/go')",
      "async def go(conn):",
      "    client = httpx.AsyncClient()",
      "    try:",
      "        data = await client.get('http://stock.example/stock')",
      "    except ValueError:",
      "        raise RuntimeError('bad')",
      "    await conn.execute(update(Req).where(Req.id == 1).values(state='x'))",
      "    logger.info('went')",
      "    return os.environ['REGION']",
      "",
    ].join("\n");
    const { facts } = analyse({ "app.py": ["from sqlalchemy import update", "import httpx", source].join("\n") });
    const go = facts.get("app.py::go")!;
    expect(go.signature).toBe("(conn)");
    expect(go.calls.map((c) => c.text)).toEqual(
      expect.arrayContaining(["httpx.AsyncClient", "client.get", "conn.execute", "update", "logger.info"]),
    );
    expect(go.raises).toEqual(["RuntimeError"]);
    expect(go.catches).toEqual(["ValueError"]);
    expect(go.dataOps).toMatchObject([{ table: "reqs", op: "update" }]);
    expect(go.decorators).toEqual(["router.get('/go')"]);
    expect(go.routes).toMatchObject([{ method: "GET", path: "/go" }]);
    expect(go.configKeys).toEqual(["REGION"]);
    expect(go.logLines).toEqual(["'went'"]);
    expect(go.services).toMatchObject([{ service: "stock.example", method: "GET", path: "'http://stock.example/stock'" }]);
  });
});
