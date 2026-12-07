import { afterEach, describe, expect, test } from "vitest";
import { buildReport, type Report } from "../src/index.js";
import { disposeTree, getParser, parse, type Tree } from "../src/parse.js";
import { extractCallFacts, extractFileFacts } from "../src/rules/python/calls.js";
import { localAssignmentTexts } from "../src/rules/python/locals.js";
import { extractUnits } from "../src/rules/python/units.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";

const parser = await getParser("python");

const trees: Tree[] = [];
afterEach(() => {
  trees.splice(0).forEach(disposeTree);
});

function parsed(source: string): Tree {
  const tree = parse(parser, source);
  trees.push(tree);
  return tree;
}

/** Facts of the unit with this qualified name. */
function factsOf(source: string, qualifiedName = "f") {
  const unit = extractUnits(parsed(source), "m.py").find((u) => u.qualifiedName === qualifiedName);
  if (!unit) throw new Error(`no unit ${qualifiedName}`);
  return extractCallFacts(unit);
}

const callNamed = (facts: ReturnType<typeof factsOf>, name: string) => {
  const call = facts.calls.find((c) => c.name === name);
  if (!call) throw new Error(`no call ${name}`);
  return call;
};

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

async function report(base: Record<string, FileSpec>, head: Record<string, FileSpec>): Promise<Report> {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir, base: "main", head: "feature" });
}

const servicesOf = (r: Report): string[] => r.services.flatMap((s) => s.after.map((c) => `${c.unit} ${c.method} ${c.path}`));

describe("extractCallFacts", () => {
  test("guard chain lists enclosing conditions, outermost first", () => {
    const facts = factsOf(
      [
        "def f(x):",
        "    try:",
        "        a()",
        "    except Boom as e:",
        "        if e.code != 409:",
        "            raise",
        "        b()",
        "    else:",
        "        c()",
        "",
      ].join("\n"),
    );
    expect(callNamed(facts, "a").guards).toEqual([]);
    expect(callNamed(facts, "b").guards).toEqual(["except Boom"]);
    expect(callNamed(facts, "c").guards).toEqual(["try-else"]);
    expect(facts.raises).toEqual(["<re-raise>"]);
    expect(facts.catches).toEqual(["Boom"]);
  });

  test("a call under nested constructs lists every guard, and finally, loops and with are named", () => {
    const facts = factsOf(
      [
        "def f(items):",
        "    if items:",
        "        for i in items:",
        "            with open(i) as h:",
        "                while h.ready:",
        "                    go()",
        "    try:",
        "        pass",
        "    finally:",
        "        done()",
        "",
      ].join("\n"),
    );
    expect(callNamed(facts, "go").guards).toEqual(["if items", "for i in items", "with open(i) as h", "while h.ready"]);
    expect(callNamed(facts, "done").guards).toEqual(["finally"]);
    expect(callNamed(facts, "open").guards).toEqual(["if items", "for i in items"]);
  });

  test("an if-chain guard lists the negated earlier branches, then its own condition", () => {
    const facts = factsOf(
      ["def f(x):", "    if x > 1:", "        a()", "    elif x < 0:", "        b()", "    else:", "        c()", ""].join("\n"),
    );
    expect(callNamed(facts, "a").guards).toEqual(["if x > 1"]);
    expect(callNamed(facts, "b").guards).toEqual(["not (x > 1)", "if x < 0"]);
    expect(callNamed(facts, "c").guards).toEqual(["not (x > 1)", "not (x < 0)"]);
  });

  test("a compound condition is parenthesised under not", () => {
    const facts = factsOf("def f(a, b):\n    if a or b:\n        x()\n    else:\n        c()\n");
    expect(callNamed(facts, "c").guards).toEqual(["not (a or b)"]);
  });

  test("a call in an elif condition runs only when the earlier branches were false", () => {
    const facts = factsOf("def f(x):\n    if x:\n        a()\n    elif check():\n        b()\n    elif other():\n        c()\n");
    expect(callNamed(facts, "check").guards).toEqual(["not (x)"]);
    expect(callNamed(facts, "other").guards).toEqual(["not (x)", "not (check())"]);
    expect(callNamed(facts, "b").guards).toEqual(["not (x)", "if check()"]);
  });

  test("a comment between elif and else does not change the else guard", () => {
    const facts = factsOf(
      "def f(x):\n    if x > 1:\n        a()\n    elif x < 0:\n        b()\n    # note\n    else:\n        c()\n",
    );
    expect(callNamed(facts, "c").guards).toEqual(["not (x > 1)", "not (x < 0)"]);
  });

  test("a conditional expression guards each side", () => {
    const facts = factsOf("def f(c):\n    return a() if test(c) else b()\n");
    expect(callNamed(facts, "a").guards).toEqual(["if test(c)"]);
    expect(callNamed(facts, "b").guards).toEqual(["not (test(c))"]);
    expect(callNamed(facts, "test").guards).toEqual([]);
  });

  test("a comprehension guards its element and later clauses, not its first iterable", () => {
    const facts = factsOf("def f(xs):\n    return [g(x) for x in src(xs) if ok(x) for y in more(x)]\n");
    expect(callNamed(facts, "src").guards).toEqual([]);
    expect(callNamed(facts, "ok").guards).toEqual(["for x in src(xs)"]);
    expect(callNamed(facts, "more").guards).toEqual(["for x in src(xs)", "if ok(x)"]);
    expect(callNamed(facts, "g").guards).toEqual(["for x in src(xs)", "if ok(x)", "for y in more(x)"]);
  });

  test("a call in a lambda body gets a lambda guard and stays with the enclosing unit", () => {
    const facts = factsOf("def f(c):\n    if c:\n        h = lambda: g()\n");
    expect(callNamed(facts, "g").guards).toEqual(["if c", "lambda"]);
  });

  test("a bare except guards its body as plain except, with a comment before the block", () => {
    const facts = factsOf("def f():\n    try:\n        a()\n    except:  # any\n        b()\n");
    expect(callNamed(facts, "b").guards).toEqual(["except"]);
    expect(facts.catches).toEqual(["<bare>"]);
  });

  test("the constructor in a raise is not a call, but calls in its arguments are", () => {
    const facts = factsOf("def f():\n    raise Boom(make())\n");
    expect(facts.raises).toEqual(["Boom"]);
    expect(facts.calls.map((c) => c.name)).toEqual(["make"]);
  });

  test("receiver and name are split on the last dot", () => {
    const facts = factsOf("def f(self):\n    self.repo.insert(1)\n    bare()\n");
    const insert = callNamed(facts, "insert");
    expect(insert.text).toBe("self.repo.insert");
    expect(insert.receiver).toBe("self.repo");
    expect(insert.line).toBe(2);
    const bare = callNamed(facts, "bare");
    expect(bare.receiver).toBeNull();
    expect(bare.text).toBe("bare");
  });

  test("keyword arguments keep their names", () => {
    const facts = factsOf("def f(conn):\n    make(conn, shipped_at=None)\n");
    expect(callNamed(facts, "make").args).toEqual(["conn", "shipped_at=None"]);
  });

  test("raises lists exception class names, catches lists caught class names", () => {
    const facts = factsOf(
      [
        "def f():",
        "    try:",
        "        go()",
        "    except (A, B):",
        "        raise PaymentFailed(1)",
        "    except errors.C as e:",
        "        raise Other from e",
        "",
      ].join("\n"),
    );
    expect(facts.raises).toEqual(["PaymentFailed", "Other"]);
    expect(facts.catches).toEqual(["A", "B", "errors.C"]);
  });

  test("calls inside a nested function are not attributed to the outer unit", () => {
    const source = "def f():\n    outer()\n    def g():\n        inner()\n        raise Inner()\n    return g\n";
    const outer = factsOf(source, "f");
    expect(outer.calls.map((c) => c.name)).toEqual(["outer"]);
    expect(outer.raises).toEqual([]);
    expect(factsOf(source, "f.g").calls.map((c) => c.name)).toEqual(["inner"]);
  });

  test("calls made in decorators are not calls of the decorated unit", () => {
    const facts = factsOf('@router.post("/x")\ndef f():\n    work()\n');
    expect(facts.calls.map((c) => c.name)).toEqual(["work"]);
  });

  test("signature text includes annotations, defaults and return type", () => {
    const facts = factsOf("class R:\n    def save(self, conn, invoice_id: str, notes: dict = None) -> None:\n        pass\n", "R.save");
    expect(facts.signature).toBe("(self, conn, invoice_id: str, notes: dict = None) -> None");
    expect(factsOf("def f(a,\n      b=1):\n    pass\n").signature).toBe("(a, b=1)");
    expect(factsOf("def f(\n    a,\n    b\n):\n    pass\n").signature).toBe("(a, b)");
    expect(factsOf("def f(\n    a,\n    b,\n):\n    pass\n").signature).toBe("(a, b)");
  });

  test("file facts list imports, class attributes and base classes", () => {
    const file = extractFileFacts(
      parsed(
        [
          "from app.models import Order as V, Plain",
          "import os.path",
          "import json as j",
          "DEFAULT = make(1)",
          "class Repo(BaseRepository):",
          "    table = V",
          "    other: int = 3",
          "",
        ].join("\n"),
      ),
      "m.py",
    );
    expect(file.file).toBe("m.py");
    expect(file.imports).toEqual([
      { local: "V", module: "app.models", name: "Order" },
      { local: "Plain", module: "app.models", name: "Plain" },
      { local: "os.path", module: "os.path", name: null },
      { local: "j", module: "json", name: null },
    ]);
    expect(file.classes).toEqual([
      {
        name: "Repo",
        qualifiedName: "Repo",
        bases: ["BaseRepository"],
        attributes: { table: "V", other: "3" },
        attributeTypes: { other: "int" },
        attributeWrites: {},
        initParams: {},
        initParamTypes: {},
      },
    ]);
    expect(file.moduleAssignments).toEqual({ DEFAULT: "make(1)" });
  });
});

describe("plain facts for call resolution", () => {
  test("a class body that binds a called name twice lists it as rebound", () => {
    const source = lines("class A:", "    helper = other", "    helper = thing", "    y = helper()");
    expect(factsOf(source, "A").rebound).toEqual(["helper"]);
  });

  test("a name bound once in each of two sibling class bodies is rebound in neither", () => {
    const source = lines("def f():", "    class C:", "        x = one", "        x()", "    class D:", "        x = two", "        x()");
    expect([factsOf(source, "f.C").rebound, factsOf(source, "f.D").rebound]).toEqual([[], []]);
  });

  test("parameters keep their annotation text; a default such as Depends is not part of it", () => {
    const facts = factsOf("def f(self, a, b: int, c=1, d: 'X' = Depends(get), *args: int, e, **kw):\n    pass\n");
    expect(facts.params).toEqual([
      { name: "self", annotation: null },
      { name: "a", annotation: null },
      { name: "b", annotation: "int" },
      { name: "c", annotation: null },
      { name: "d", annotation: "'X'" },
      { name: "*args", annotation: "int" },
      { name: "e", annotation: null },
      { name: "**kw", annotation: null },
    ]);
  });

  test("each call records what the first name of its callee is: module, own parameter or local", () => {
    const source = [
      "def f(client, items):",
      "    helper = make()",
      "    save()",
      "    client.fetch()",
      "    helper.run()",
      "    [i.go() for i in items]",
      "    make().chain()",
      '    "x".join(items)',
      "    def inner():",
      "        client.inner_call()",
      "",
    ].join("\n");
    const scopes = Object.fromEntries(factsOf(source).calls.map((c) => [c.text, c.scope]));
    expect(scopes).toEqual({
      make: "module",
      save: "module",
      "client.fetch": "param",
      "helper.run": "local",
      "i.go": "local",
      "make().chain": "module",
      '"x".join': null,
    });
    const inner = factsOf(source, "f.inner").calls[0]!;
    expect(inner.scope).toBe("local"); // a parameter of the enclosing function, not of this unit
    expect(factsOf("class C:\n    x = make()\n", "C").calls[0]!.scope).toBe("module");
  });

  test("class facts carry the qualified name, annotated attributes and __init__ assignments from parameters", () => {
    const file = extractFileFacts(
      parsed(
        [
          "class Service(Base):",
          "    repo: InvoiceRepo",
          "    def __init__(self, client: Client, cache, log):",
          "        self.client = client",
          "        self.cache = cache",
          "        self.log = log",
          "        self.typed: Other = cache",
          "        self.made = Thing()",
          "    def reset(self):",
          "        self.log = None",
          "    class Inner:",
          "        pass",
          "def outer():",
          "    class Local:",
          "        pass",
          "",
        ].join("\n"),
      ),
      "m.py",
    );
    expect(file.classes.map((c) => c.qualifiedName)).toEqual(["Service", "Service.Inner", "outer.Local"]);
    const service = file.classes[0]!;
    expect(service.attributeTypes).toEqual({ repo: "InvoiceRepo", typed: "Other" });
    // log is assigned again outside __init__; made is built, not copied from a parameter
    expect(service.initParams).toEqual({ client: "client", cache: "cache", typed: "cache" });
  });

  test("class facts list the value text of every self.<attr> write; tuple and augmented writes give an empty text", () => {
    const file = extractFileFacts(
      parsed(
        [
          "class S:",
          "    def __init__(self, repo):",
          "        self.repo = repo",
          "        self.a, self.b = 1, 2",
          "        self.n += 1",
          "    def swap(self):",
          "        self.repo = Other()",
          "",
        ].join("\n"),
      ),
      "m.py",
    );
    expect(file.classes[0]!.attributeWrites).toEqual({ repo: ["repo", "Other()"], a: [""], b: [""], n: [""] });
  });

  test("file imports are module-level only; imports under if TYPE_CHECKING or try still count", () => {
    const file = extractFileFacts(
      parsed(
        [
          "import a",
          "if TYPE_CHECKING:",
          "    from b import B",
          "try:",
          "    import c",
          "except ImportError:",
          "    c = None",
          "def f():",
          "    from d import D",
          "class K:",
          "    import e",
          "",
        ].join("\n"),
      ),
      "m.py",
    );
    expect(file.imports.map((i) => i.local)).toEqual(["a", "B", "c"]);
  });

  test("module bindings list every module-level assignment, also under if, try and with blocks, not in bodies", () => {
    const file = extractFileFacts(
      parsed(
        [
          "f = 1",
          "try:",
          "    from a import g",
          "except ImportError:",
          "    g = fallback",
          "else:",
          "    h = None",
          "finally:",
          "    k = 2",
          "if X:",
          "    if Y:",
          "        f = other.fn",
          "with ctx():",
          "    w = make()",
          "def fn():",
          "    inner = 1",
          "class C:",
          "    attr = 1",
          "",
        ].join("\n"),
      ),
      "m.py",
    );
    expect(file.moduleBindings).toEqual({ f: ["1", "other.fn"], g: ["fallback"], h: ["None"], k: ["2"], w: ["make()"] });
    expect(file.moduleAssignments).toEqual({ f: "1" });
  });

  test("a unit's imports are those made in its own code and in its enclosing functions", () => {
    const source = [
      "import top",
      "def outer():",
      "    from lib import f as g",
      "    def inner():",
      "        import json",
      "    class C:",
      "        def m(self):",
      "            pass",
      "",
    ].join("\n");
    expect(factsOf(source, "outer").imports).toEqual([{ local: "g", module: "lib", name: "f" }]);
    expect(factsOf(source, "outer.inner").imports).toEqual([
      { local: "g", module: "lib", name: "f" },
      { local: "json", module: "json", name: null },
    ]);
    // a method of a class defined inside a function still sees that function's imports
    expect(factsOf(source, "outer.C.m").imports).toEqual([{ local: "g", module: "lib", name: "f" }]);
  });

  test("local assignments are kept as source text", () => {
    const unit = extractUnits(parsed("def f():\n    d = {'k': 1}\n    c = await Client(x)\n    with open(p) as fh:\n        pass\n"), "m.py")[0]!;
    expect(localAssignmentTexts(unit)).toEqual({ d: "{'k': 1}", c: "Client(x)", fh: "open(p)" });
  });
});


describe("calls in decorator arguments run at import time", () => {
  test("an outside call in a decorator argument is a service call of the module unit", async () => {
    const m = (arg: string): string => lines("import requests", "from d import deco", `@deco(${arg})`, "def f():", "    return 1");
    const r = await report({ "m.py": m("1"), "d.py": lines("def deco(x):", "    return lambda f: f") }, { "m.py": m("requests.get('https://x/deco')") });
    expect(servicesOf(r)).toEqual(["m.py::<module> GET 'https://x/deco'"]);
  });

  test("a repo call in a decorator argument is an edge of the module unit", async () => {
    const m = (arg: string): string => lines("from d import make, other", `@make(${arg})`, "def f():", "    return 1");
    const d = lines("def make(x):", "    return lambda f: f", "def other():", "    return 2");
    const r = await report({ "m.py": m("1"), "d.py": d }, { "m.py": m("other()") });
    expect(r.call_edges.filter((e) => e.change === "new").map((e) => `${e.from} -> ${e.to}`)).toEqual(["m.py::<module> -> d.py::other"]);
  });
});
