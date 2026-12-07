// Changes outside any function, and changes made only through what a name resolves to.
import { describe, expect, test } from "vitest";
import { buildReport, type Report } from "../src/index.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

async function report(base: Record<string, FileSpec>, head: Record<string, FileSpec>): Promise<Report> {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir, base: "main", head: "feature" });
}

const unitsOf = (r: Report): string[] => r.units.map((u) => `${u.status} ${u.id} [${u.kinds.join(",")}]`);
const F = lines("def f():", "    return 1");

describe("module-level code is a unit of its own", () => {
  test("an outside call added at module level is a changed module unit and a service call", async () => {
    const r = await report({ "m.py": lines("import requests", F) }, { "m.py": lines("import requests", "requests.post('https://x/y')", F) });
    expect(unitsOf(r)).toEqual(["changed m.py::<module> [call-added]"]);
    expect(r.services.flatMap((s) => s.after.map((c) => `${c.method} ${c.path} ${c.unit}`))).toEqual(["POST 'https://x/y' m.py::<module>"]);
  });

  test("a changed module constant is a constant change", async () => {
    const r = await report({ "m.py": lines("LIMIT = 20", F) }, { "m.py": lines("LIMIT = 30", F) });
    expect(unitsOf(r)).toEqual(["changed m.py::<module> [constant]"]);
  });

  test("a call added under if __name__ == '__main__' is seen", async () => {
    const main = (body: string): string => lines("import os", F, "if __name__ == '__main__':", body);
    const r = await report({ "m.py": main("    f()") }, { "m.py": main("    f()\n    os.system('rm -rf /tmp/x')") });
    expect(unitsOf(r)).toEqual(["changed m.py::<module> [call-added]"]);
  });

  test("a changed lambda at module level is seen", async () => {
    const r = await report({ "m.py": lines("key = lambda x: x.a", F) }, { "m.py": lines("key = lambda x: x.b", F) });
    expect(unitsOf(r).map((u) => u.split(" [")[0])).toEqual(["changed m.py::<module>"]);
  });

  test("a module-level call resolves like any other call", async () => {
    const r = await report({ "m.py": lines(F) }, { "m.py": lines(F, "f()") });
    expect(r.call_edges.map((e) => `${e.from} -> ${e.to} ${e.change} ${e.certainty}`)).toEqual(["m.py::<module> -> m.py::f new confirmed"]);
  });

  test("a file with only definitions has no module unit", async () => {
    const r = await report({ "m.py": lines(F) }, { "m.py": lines(F, "def g():", "    return 2") });
    expect(unitsOf(r)).toEqual(["added m.py::g []"]);
  });

  test("a changed class attribute default changes the class unit", async () => {
    const cls = (n: number): string => lines("class C:", `    retries = ${n}`, "    def go(self):", "        return self.retries");
    const r = await report({ "m.py": cls(3) }, { "m.py": cls(5) });
    expect(unitsOf(r)).toEqual(["changed m.py::C [constant]"]);
  });

  test("a decorator-only change is a decorator change", async () => {
    const decorated = (n: number): string => lines("from tenacity import retry, stop_after_attempt", `@retry(stop=stop_after_attempt(${n}))`, "def f():", "    return 1");
    const r = await report({ "m.py": decorated(3) }, { "m.py": decorated(5) });
    expect(unitsOf(r).filter((u) => u.includes("::f"))).toEqual(["changed m.py::f [decorator]"]);
  });

  test("a changed file with no reported unit and no other entry gets no-unit-change with its first changed line", async () => {
    const r = await report({ "m.py": lines("def f():", "    return 1", "", "", "def g():", "    return 2") }, { "m.py": lines("def f():", "    return 1", "", "# a note", "def g():", "    return 2") });
    expect(r.units).toEqual([]);
    expect(r.unrecognised).toEqual([{ file: "m.py", line: 4, text: "# a note", reason: "no-unit-change", side: "head", in_change: true }]);
  });
});

describe("a change made only through what a name resolves to", () => {
  const A = lines("def send():", "    return 'a'", "def send2():", "    return 'a2'");
  const B = lines("def send():", "    return 'b'");
  const caller = (imp: string): string => lines(imp, "def f():", "    return send()");

  test("an import switched to another module: the caller is changed, kind call-target", async () => {
    const r = await report({ "a.py": A, "b.py": B, "m.py": caller("from a import send") }, { "m.py": caller("from b import send") });
    const f = r.units.find((u) => u.id === "m.py::f")!;
    expect([f.status, f.kinds, f.details]).toEqual(["changed", ["call-target"], ["send: now b.py::send (was a.py::send)"]]);
    expect(r.call_edges.filter((e) => e.from === "m.py::f").map((e) => `${e.to} ${e.change}`)).toEqual(["a.py::send removed", "b.py::send new"]);
  });

  test("a package re-export changed: a caller in an unchanged file is changed", async () => {
    const files = { "pkg/a.py": lines("def send():", "    return 'a'"), "pkg/b.py": lines("def send():", "    return 'b'"), "m.py": lines("from pkg import send", "def f():", "    return send()") };
    const r = await report({ ...files, "pkg/__init__.py": lines("from .a import send") }, { "pkg/__init__.py": lines("from .b import send") });
    expect(r.units.filter((u) => u.id === "m.py::f").map((u) => `${u.status} ${u.kinds}`)).toEqual(["changed call-target"]);
  });

  test("a module alias assignment changed: the alias is only a possible target, so only the module unit is listed", async () => {
    const r = await report(
      { "a.py": A, "m.py": lines("import a", "send = a.send", "def f():", "    return send()") },
      { "m.py": lines("import a", "send = a.send2", "def f():", "    return send()") },
    );
    expect(r.units.map((u) => `${u.status} ${u.id}`)).toEqual(["changed m.py::<module>"]);
  });

  test("a call that loses its confirmed target is call-target", async () => {
    const r = await report(
      { "a.py": A, "m.py": lines("from a import send", "def f():", "    return send()") },
      { "m.py": lines("from a import send", "send += 1", "def f():", "    return send()") },
    );
    const f = r.units.find((u) => u.id === "m.py::f")!;
    expect([f.kinds, f.details]).toEqual([["call-target"], ["send: now no confirmed target (was a.py::send)"]]);
  });
});

describe("normalizer notes reach the report", () => {
  test("a unit that reads its own locals says its locals were not renamed", async () => {
    const f = (n: number): string => lines("def f(a):", `    b = a + ${n}`, "    return locals()");
    const r = await report({ "m.py": f(1) }, { "m.py": f(2) });
    expect(r.units[0]!.details.filter((d) => d.startsWith("locals not renamed"))).toHaveLength(1);
  });
});

describe("units in test files are marked", () => {
  test("default roots and file names mark test units; tests.roots adds folders", async () => {
    const f = (n: number): string => lines("def f():", `    return ${n}`);
    const files = (n: number) => ({ "app/m.py": f(n), "tests/a.py": f(n), "test/b.py": f(n), "app/test_c.py": f(n), "app/d_test.py": f(n), "app/conftest.py": f(n), "qa/e.py": f(n) });
    const r = await report(files(1), files(2));
    expect(r.units.map((u) => `${u.file} ${u.is_test}`)).toEqual([
      "app/conftest.py true", "app/d_test.py true", "app/m.py false", "app/test_c.py true", "qa/e.py false", "test/b.py true", "tests/a.py true",
    ]);
    const configured = await report({ ...files(1), ".diffsense.yml": "tests:\n  roots: [qa]\n" }, files(2));
    expect(configured.units.find((u) => u.file === "qa/e.py")!.is_test).toBe(true);
  });
});

describe("two different programs never normalize to the same unit", () => {
  const pairs: Record<string, [string, string]> = {
    "a local named __class__ breaks super()": [
      lines("class C(B):", "    def m(self):", "        y = 1", "        return super().m()"),
      lines("class C(B):", "    def m(self):", "        __class__ = 1", "        return super().m()"),
    ],
    "__class__ read in a method is the class cell, not a local": [
      lines("class C:", "    def m(self):", "        return __class__"),
      lines("class C:", "    def m(self):", "        __class__ = 2", "        return __class__"),
    ],
    "walrus target in a class-level comprehension": [
      lines("class C:", "    xs = [(y := i) for i in range(3)]"),
      lines("class C:", "    xs = [(z := i) for i in range(3)]"),
    ],
    "walrus in a comprehension inside a method binds the method's local": [
      lines("class C:", "    def m(self, r):", "        [(y := i) for i in r]", "        return y"),
      lines("class C:", "    def m(self, r):", "        [(z := i) for i in r]", "        return y"),
    ],
  };
  for (const [name, [before, after]] of Object.entries(pairs)) {
    test(name, async () => {
      const r = await report({ "m.py": before }, { "m.py": after });
      expect(r.units.filter((u) => u.status === "changed" && !u.kinds.includes("rename-only")).length).toBeGreaterThan(0);
    });
  }
});

describe("module units say what changed", () => {
  test("an import-only change is kind import with the imports added and removed", async () => {
    const r = await report({ "m.py": lines("import os", "from typing import List", "X = 1") }, { "m.py": lines("import sys", "from typing import List", "X = 1") });
    const unit = r.units.find((u) => u.id === "m.py::<module>")!;
    expect([unit.kinds, unit.details]).toEqual([["import"], ["import added: import sys", "import removed: import os"]]);
  });

  test("a changed lambda body at module level is return-value", async () => {
    const r = await report({ "m.py": lines("key = lambda x: x.a") }, { "m.py": lines("key = lambda x: x.b") });
    expect(unitsOf(r)).toEqual(["changed m.py::<module> [return-value]"]);
  });
});
