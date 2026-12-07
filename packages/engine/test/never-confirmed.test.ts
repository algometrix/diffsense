// End-to-end checks that a call the code does not name statically is never reported as `confirmed`.
import { describe, expect, test } from "vitest";
import { buildReport, type Report } from "../src/index.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

async function report(base: Record<string, FileSpec>, head: Record<string, FileSpec>, extra: { configPath?: string } = {}): Promise<Report> {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir, base: "main", head: "feature", ...extra });
}

/** "from -> to certainty" for every edge leaving `from`. */
function edgesFrom(r: Report, from: string): string[] {
  return r.call_edges.filter((e) => e.from === from).map((e) => `${e.to} ${e.certainty}`);
}

const LIB = lines("class Repo:", "    def save(self):", "        return 1");

describe("a rebound name is never confirmed", () => {
  const moduleRebinds: Record<string, string> = {
    tuple: "f, x = 1, 2",
    walrus: "if (f := 3):\n    pass",
    for: "for f in []:\n    pass",
    with: "with open('x') as f:\n    pass",
    augmented: "f += 1",
    global: "def other():\n    global f\n    f = 2",
    del: "del f",
    except: "try:\n    pass\nexcept Exception as f:\n    pass",
  };
  for (const [form, rebind] of Object.entries(moduleRebinds)) {
    test(`module level, ${form}`, async () => {
      const r = await report(
        { "a.py": lines("def f():", "    return 1"), "m.py": lines("from a import f", rebind, "def caller():", "    return 0") },
        { "m.py": lines("from a import f", rebind, "def caller():", "    return f()") },
      );
      expect(edgesFrom(r, "m.py::caller")).toEqual(["a.py::f possible"]);
    });
  }

  test("a rebinding to None keeps confirmed", async () => {
    const r = await report(
      { "a.py": lines("def f():", "    return 1"), "m.py": lines("from a import f", "f = None", "def caller():", "    return 0") },
      { "m.py": lines("from a import f", "f = None", "def caller():", "    return f()") },
    );
    expect(edgesFrom(r, "m.py::caller")).toEqual(["a.py::f confirmed"]);
  });

  const paramRebinds: Record<string, string[]> = {
    for: ["    for repo in others:", "        pass"],
    tuple: ["    repo, x = others"],
    walrus: ["    if (repo := others):", "        pass"],
    augmented: ["    repo += others"],
    except: ["    try:", "        pass", "    except Exception as repo:", "        pass"],
    import: ["    import lib as repo"],
  };
  for (const [form, body] of Object.entries(paramRebinds)) {
    test(`parameter, ${form}`, async () => {
      const r = await report(
        { "lib.py": LIB, "m.py": lines("from lib import Repo") },
        { "lib.py": LIB, "m.py": lines("from lib import Repo", "def f(repo: Repo, others):", ...body, "    repo.save()") },
      );
      expect(edgesFrom(r, "m.py::f")).toEqual(["lib.py::Repo.save possible"]);
    });
  }

  test("an annotated parameter that is not rebound stays confirmed", async () => {
    const r = await report(
      { "lib.py": LIB, "m.py": lines("from lib import Repo") },
      { "lib.py": LIB, "m.py": lines("from lib import Repo", "def f(repo: Repo):", "    repo.save()") },
    );
    expect(edgesFrom(r, "m.py::f")).toEqual(["lib.py::Repo.save confirmed"]);
  });
});

describe("a star import after another binding", () => {
  test("after an explicit import: possible, with the star module's definition", async () => {
    const r = await report(
      { "a.py": lines("def f():", "    return 1"), "b.py": lines("def f():", "    return 2"), "m.py": lines("from a import f", "from b import *", "def caller():", "    return 0") },
      { "m.py": lines("from a import f", "from b import *", "def caller():", "    return f()") },
    );
    expect(edgesFrom(r, "m.py::caller").sort()).toEqual(["a.py::f possible", "b.py::f possible"]);
  });

  test("after a local def: possible", async () => {
    const r = await report(
      { "b.py": lines("def f():", "    return 2"), "m.py": lines("def f():", "    return 1", "from b import *", "def caller():", "    return 0") },
      { "m.py": lines("def f():", "    return 1", "from b import *", "def caller():", "    return f()") },
    );
    expect(edgesFrom(r, "m.py::caller").sort()).toEqual(["b.py::f possible", "m.py::f possible"]);
  });

  test("a star import from outside the repo after the binding: possible", async () => {
    const r = await report(
      { "a.py": lines("def f():", "    return 1"), "m.py": lines("from a import f", "from somelib import *", "def caller():", "    return 0") },
      { "m.py": lines("from a import f", "from somelib import *", "def caller():", "    return f()") },
    );
    expect(edgesFrom(r, "m.py::caller")).toEqual(["a.py::f possible"]);
  });

  test("a star import before the explicit binding changes nothing", async () => {
    const r = await report(
      { "a.py": lines("def f():", "    return 1"), "b.py": lines("def f():", "    return 2"), "m.py": lines("from b import *", "from a import f", "def caller():", "    return 0") },
      { "m.py": lines("from b import *", "from a import f", "def caller():", "    return f()") },
    );
    expect(edgesFrom(r, "m.py::caller")).toEqual(["a.py::f confirmed"]);
  });
});

describe("a repo folder named like a library", () => {
  const files = {
    "app/__init__.py": "",
    "app/infra/__init__.py": "",
    "app/infra/redis/client.py": lines("class Redis:", "    pass"),
    "app/use.py": lines("from redis.client import Redis"),
  };

  test("a nested package path is possible, not confirmed", async () => {
    const r = await report(files, { "app/use.py": lines("from redis.client import Redis", "def f():", "    return Redis()") });
    expect(edgesFrom(r, "app/use.py::f")).toEqual(["app/infra/redis/client.py::Redis possible"]);
  });

  test("a folder named in source_roots is an import root: confirmed", async () => {
    const r = await report(
      { ...files, ".diffsense.yml": "source_roots: [app/infra]\n" },
      { "app/use.py": lines("from redis.client import Redis", "def f():", "    return Redis()") },
    );
    expect(edgesFrom(r, "app/use.py::f")).toEqual(["app/infra/redis/client.py::Redis confirmed"]);
  });

  test("a folder with no __init__.py is an import root: confirmed", async () => {
    const r = await report(
      { "services/ticketing/api.py": lines("def charge():", "    return 1"), "services/use.py": lines("from ticketing.api import charge") },
      { "services/use.py": lines("from ticketing.api import charge", "def f():", "    return charge()") },
    );
    expect(edgesFrom(r, "services/use.py::f")).toEqual(["services/ticketing/api.py::charge confirmed"]);
  });
});

describe("an HTTP call through an Optional client parameter", () => {
  test("Optional[...] and a quoted union are read as clients", async () => {
    const r = await report(
      { "m.py": lines("import httpx") },
      {
        "m.py": lines(
          "from typing import Optional",
          "import httpx",
          "def f(c: Optional[httpx.Client], conn: 'httpx.AsyncClient | None', target):",
          "    c.post(target)",
          "    conn.delete(target)",
        ),
      },
    );
    const calls = r.services.flatMap((s) => s.after.map((call) => `${call.method} ${call.path}`)).sort();
    expect(calls).toEqual(["DELETE target", "POST target"]);
  });
});

describe("a file that failed to parse is not an outside library", () => {
  test("a call imported from it is unresolved", async () => {
    const r = await report(
      { "h.py": lines("def send(x):", "    return x"), "m.py": lines("from h import send", "def f():", "    return 0") },
      { "h.py": lines("def send(x)", "    return x"), "m.py": lines("from h import send", "def f():", "    return send('/x')") },
    );
    expect(edgesFrom(r, "m.py::f")).toEqual(["unresolved:send unresolved"]);
  });
});

describe("a method replaced by an instance attribute", () => {
  test("self.run() is possible when __init__ assigns self.run", async () => {
    const r = await report(
      { "m.py": lines("X = 1") },
      {
        "m.py": lines(
          "class C:",
          "    def __init__(self, cb):",
          "        self.run = cb",
          "    def run(self):",
          "        return 1",
          "    def go(self):",
          "        return self.run()",
        ),
      },
    );
    expect(edgesFrom(r, "m.py::C.go")).toEqual(["m.py::C.run possible"]);
  });
});
