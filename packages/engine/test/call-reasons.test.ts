// What makes a call reach a unit: the types the code gives, dependency injection and interfaces, and how little a
// method name alone says. Also: a call that is still written in a unit is never reported as removed.
import { describe, expect, test } from "vitest";
import { buildReport } from "../src/build.js";
import { resolveCall } from "../src/resolve.js";
import { makeRepo } from "./helpers/repo.js";
import { callsOf, indexFiles, unitById } from "./helpers/symbols.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

function targetsIn(files: Record<string, string>, id: string): Record<string, Array<string | null>> {
  const indexed = indexFiles(files);
  const caller = unitById(indexed, id);
  return Object.fromEntries(callsOf(indexed, id).map((call) => [call.text, resolveCall(call, caller, indexed.index).map((r) => r.target)]));
}

async function report(base: Record<string, string>, head: Record<string, string | null>) {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir });
}

describe("a call still written in the unit", () => {
  const repos = (from: number, to: number): Record<string, string> =>
    Object.fromEntries(Array.from({ length: to - from }, (_, i) => [`r${from + i}.py`, lines("import requests", `class C${from + i}:`, "    def save(self):", `        requests.post('https://x/${from + i}')`)]));
  const main = (line: string): string =>
    lines("import r0, r1, r2, r3, r4, r5", "from fastapi import APIRouter", "router = APIRouter()", "@router.post('/a')", "def a(x):", `    ${line}`, "    x.save()");

  test("a sixth class with the method gives no removed edge, service change or route", async () => {
    const r = await report({ ...repos(0, 5), "m.py": main("y = 1") }, { ...repos(5, 6), "m.py": main("y = 2") });
    expect(r.call_edges.filter((e) => e.change !== "unchanged")).toEqual([]);
    expect(r.services.filter((s) => s.entry_point !== "No known entry point")).toEqual([]);
    expect(r.service_routes).toEqual([]);
  });

  test("a new annotation that settles the target gives no removed edge for the other guesses", async () => {
    const files = { ...repos(0, 2) };
    const unit = (param: string): string => lines("from r0 import C0", "import r1", `def a(${param}):`, "    x.save()");
    const r = await report({ ...files, "m.py": unit("x") }, { "m.py": unit("x: C0") });
    expect(r.call_edges.map((e) => `${e.change} ${e.to}`)).toEqual(["unchanged r0.py::C0.save"]);
  });
});

describe("a method name alone", () => {
  const CACHE = lines("class Cache:", "    def get(self, k): ...", "    def load(self): ...");

  test("a dict method is no call of a repo class; a receiver named like the class is", () => {
    const files = { "cache.py": CACHE, "m.py": lines("import cache", "def f(d, cache):", "    d['k'].get('z')", "    d.get(1)", "    cache.get(1)") };
    expect(targetsIn(files, "m.py::f")).toEqual({ "d['k'].get": [null], "d.get": [null], "cache.get": ["cache.py::Cache.get"] });
  });

  test("a script that shares no module with the class is not linked to it", () => {
    const files = { "cache.py": CACHE, "script.py": lines("def f(x):", "    x.load()"), "view.py": lines("def g(x):", "    x.load()"), "app.py": lines("import cache, view") };
    expect(targetsIn(files, "script.py::f")).toEqual({ "x.load": [null] });
    expect(targetsIn(files, "view.py::g")).toEqual({ "x.load": ["cache.py::Cache.load"] });
  });

  test("source code never reaches test code by name", async () => {
    const fake = lines("import m", "class Fake:", "    def load(self): ...");
    const r = await report({ "tests/fakes.py": fake, "m.py": lines("def f(x):", "    return 1") }, { "m.py": lines("def f(x):", "    return x.load()") });
    expect(r.call_edges.map((e) => e.to)).toEqual(["unresolved:x.load"]);
  });

  test("a parameter of an enclosing function hides a function of that name", () => {
    const files = { "m.py": lines("def func(): ...", "def deco(func):", "    def inner():", "        func()", "    return inner") };
    expect(targetsIn(files, "m.py::deco.inner")).toEqual({ func: [] });
  });
});

describe("the types the code gives", () => {
  const REPOS = lines("from lib import Crud", "class Repo(Crud):", "    def save(self): ...", "class Other:", "    def save(self): ...", "    def update_all(self): ...");

  test("an annotated local, a constructor write and `x or Repo()`", () => {
    const files = {
      "repos.py": REPOS,
      "m.py": lines(
        "from repos import Repo",
        "def f(app):", "    repo: Repo = app['repo']", "    repo.save()",
        "class S:",
        "    def __init__(self, r=None):", "        self.a = Repo(1)", "        self.b = r or Repo(2)",
        "    def run(self):", "        self.a.save()", "        self.b.save()",
      ),
    };
    expect(targetsIn(files, "m.py::f")).toEqual({ "repo.save": ["repos.py::Repo.save"] });
    expect(targetsIn(files, "m.py::S.run")).toEqual({ "self.a.save": ["repos.py::Repo.save"], "self.b.save": ["repos.py::Repo.save"] });
  });

  test("a method inherited from outside the repo gives no repo edge", () => {
    const files = { "repos.py": REPOS, "m.py": lines("from repos import Repo", "def f(r: Repo):", "    r.update_all()") };
    expect(targetsIn(files, "m.py::f")).toEqual({ "r.update_all": [] });
  });

  test("Depends in a default, in Annotated and in a decorator is a call of the provider", () => {
    const files = {
      "deps.py": lines("def db(): ...", "def user(): ...", "def auth(): ..."),
      "m.py": lines(
        "from typing import Annotated", "import deps", "from deps import db, user",
        "@router.get('/a', dependencies=[Depends(deps.auth)])",
        "def a(d=Depends(db), u: Annotated[str, Depends(user)] = None): ...",
      ),
    };
    expect(targetsIn(files, "m.py::a")).toEqual({ db: ["deps.py::db"], user: ["deps.py::user"], "deps.auth": ["deps.py::auth"] });
  });

  test("a call through a Protocol also reaches the classes that name it as a base", () => {
    const files = {
      "p.py": lines("from typing import Protocol", "class Store(Protocol):", "    def put(self): ..."),
      "i.py": lines("from p import Store", "class Sql(Store):", "    def put(self): ...", "class Alone:", "    def put(self): ..."),
      "m.py": lines("from p import Store", "def f(s: Store):", "    s.put()"),
    };
    expect(targetsIn(files, "m.py::f")).toEqual({ "s.put": ["p.py::Store.put", "i.py::Sql.put"] });
    const meta = lines("from abc import ABCMeta, abstractmethod", "class Store(metaclass=ABCMeta):", "    @abstractmethod", "    def put(self): ...");
    expect(targetsIn({ ...files, "p.py": meta }, "m.py::f")).toEqual({ "s.put": ["p.py::Store.put", "i.py::Sql.put"] });
  });
});

test("only files a rule pack reads count against the limit of changed files", async () => {
  const docs = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`d${i}.md`, "x\n"]));
  const { dir } = await makeRepo([{ "m.py": "x = 1\n" }, { ...docs, "m.py": "x = 2\n" }]);
  await expect(buildReport({ repoDir: dir, maxFiles: 1 })).resolves.toBeTruthy();
});
