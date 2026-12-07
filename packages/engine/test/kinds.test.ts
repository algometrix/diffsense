import { afterEach, describe, expect, test } from "vitest";
import { classifyChange } from "../src/kinds.js";
import { disposeTree, getParser, parse, type Tree } from "../src/parse.js";
import type { UnitFacts } from "../src/rulepack.js";
import { extractCallFacts } from "../src/rules/python/calls.js";
import { extractUnits } from "../src/rules/python/units.js";
import { pairUnits, type Unit, type UnitPair } from "../src/units.js";

const parser = await getParser("python");

const trees: Tree[] = [];
afterEach(() => {
  trees.splice(0).forEach(disposeTree);
});

function unitsOf(file: string, source: string) {
  const tree = parse(parser, source);
  trees.push(tree);
  return extractUnits(tree, file);
}

/** Pairs the units of two versions of one file. */
function pairsOf(base: string, head: string): UnitPair[] {
  return pairUnits(unitsOf("m.py", base), unitsOf("m.py", head), new Map());
}

/** Real facts for a unit; the fields later tasks fill stay empty. */
function factsOf(unit: Unit | null): UnitFacts | null {
  if (!unit) return null;
  return { ...extractCallFacts(unit), locals: {}, importStatements: [], services: [], dataOps: [], decorators: [], routes: [], configKeys: [], logLines: [], metrics: [] };
}

/** Classifies the only pair of two one-function versions, with facts extracted from the real units. */
function classify(base: string, head: string) {
  const pairs = pairsOf(base, head);
  expect(pairs).toHaveLength(1);
  const pair = pairs[0]!;
  return classifyChange(pair, factsOf(pair.base), factsOf(pair.head));
}

/** Same pair classified with no facts at all. */
function classifyWithoutFacts(base: string, head: string) {
  return classifyChange(pairsOf(base, head)[0]!, null, null);
}

describe("classifyChange", () => {
  test("a changed parameter list is a signature change", () => {
    const result = classify(
      "def f(a):\n    return a\n",
      "def f(a, b=1):\n    return a\n",
    );
    expect(result.kinds).toEqual(["signature"]);
  });

  test("a changed condition the comparison and boundary rules do not explain is a condition change", () => {
    const result = classify(
      "def f(x, y):\n    if x > 1:\n        return 1\n",
      "def f(x, y):\n    if y > 1:\n        return 1\n",
    );
    expect(result).toEqual({ kinds: ["condition"], details: [] });
  });

  test("a changed return expression is a return-value change", () => {
    expect(classify("def f(a):\n    return a\n", "def f(a):\n    return a + 1\n").kinds).toEqual(["return-value"]);
  });

  test("a widened except clause is an error-handling change", () => {
    const result = classify(
      "def f():\n    try:\n        g()\n    except A:\n        pass\n",
      "def f():\n    try:\n        g()\n    except (A, B):\n        pass\n",
    );
    expect(result.kinds).toEqual(["error-handling"]);
  });

  test("an added try/except is an error-handling change even without facts", () => {
    const result = classifyWithoutFacts(
      "def f():\n    g()\n",
      "def f():\n    try:\n        g()\n    except A:\n        pass\n",
    );
    expect(result.kinds).toContain("error-handling");
  });

  test("a new call is call-added", () => {
    const result = classify(
      "def f():\n    g()\n",
      "def f():\n    g()\n    h()\n",
    );
    expect(result.kinds).toEqual(["call-added"]);
  });

  test("a dropped call is call-removed", () => {
    const result = classify(
      "def f():\n    g()\n    h()\n",
      "def f():\n    g()\n",
    );
    expect(result.kinds).toEqual(["call-removed"]);
  });

  test("a changed literal outside any decision is a constant change", () => {
    const result = classify("def f():\n    LIMIT = 20\n    return LIMIT\n", "def f():\n    LIMIT = 30\n    return LIMIT\n");
    expect(result).toEqual({ kinds: ["constant"], details: ["LIMIT: 20 -> 30 (line 2)"] });
  });

  test("a changed comparison operator is a comparison change", () => {
    const result = classify(
      "def f(x):\n    if x < 1:\n        return 1\n",
      "def f(x):\n    if x <= 1:\n        return 1\n",
    );
    expect(result).toEqual({ kinds: ["comparison"], details: ["comparison: < -> <= (line 2)"] });
  });

  test("and turning into or is a comparison change", () => {
    const result = classify(
      "def f(a, b):\n    if a and b:\n        g()\n",
      "def f(a, b):\n    if a or b:\n        g()\n",
    );
    expect(result).toEqual({ kinds: ["comparison"], details: ["comparison: and -> or (line 2)"] });
  });

  test("a changed constant in a comparison is a boundary change", () => {
    const result = classify("def f(n):\n    if n > 20:\n        g()\n", "def f(n):\n    if n > 30:\n        g()\n");
    expect(result).toEqual({ kinds: ["boundary"], details: ["boundary: 20 -> 30 (line 2)"] });
  });

  test("a changed member of an in-collection is a boundary change", () => {
    const result = classify(
      'def f(s):\n    if s in ("a", "b"):\n        g()\n',
      'def f(s):\n    if s in ("a", "c"):\n        g()\n',
    );
    expect(result).toEqual({ kinds: ["boundary"], details: ['boundary: "b" -> "c" (line 2)'] });
  });

  test("renaming a local is rename-only", () => {
    const result = classify(
      "def f(a):\n    total = a\n    return total\n",
      "def f(a):\n    amount = a\n    return amount\n",
    );
    expect(result).toEqual({ kinds: ["rename-only"], details: [] });
  });

  test("a changed comment is docs-only", () => {
    const result = classify("def f(a):\n    return a\n", "def f(a):\n    # note\n    return a\n");
    expect(result).toEqual({ kinds: ["docs-only"], details: [] });
  });

  test("blank lines and wrapping are layout-only", () => {
    const result = classify(
      "def f(a, b):\n    return g(a, b)\n",
      "def f(a, b):\n\n    return g(\n        a, b\n    )\n",
    );
    expect(result).toEqual({ kinds: ["layout-only"], details: [] });
  });

  test("a moved unit with a body edit pairs as removed plus added, and neither has kinds", () => {
    const pairs = pairUnits(
      unitsOf("a.py", "def f(a):\n    return a\n"),
      unitsOf("b.py", "def f(a):\n    return a + 1\n"),
      new Map(),
    );
    expect(pairs.map((pair) => pair.status).sort()).toEqual(["added", "removed"]);
    for (const pair of pairs) expect(classifyChange(pair, null, null)).toEqual({ kinds: [], details: [] });
  });

  test("a changed constant in a comparison is not also a condition change", () => {
    const result = classify("def f(x):\n    if x > 1:\n        return 1\n", "def f(x):\n    if x > 2:\n        return 1\n");
    expect(result.kinds).toEqual(["boundary"]);
  });

  test("a renamed or moved unit reports only that status", () => {
    const renamed = pairUnits(
      unitsOf("m.py", "def f(a):\n    return a + 1\n"),
      unitsOf("m.py", "def g(a):\n    return a + 1\n"),
      new Map(),
    );
    expect(renamed.map((pair) => classifyChange(pair, null, null).kinds)).toEqual([["renamed"]]);
  });

  test("an unrelated local added before a condition and a return adds neither kind", () => {
    const base = "def f(s):\n    q = u(s)\n    if q:\n        g()\n    while q > 3:\n        g()\n    return q\n";
    const head = "def f(s):\n    m = 1\n    q = u(s)\n    if q:\n        g()\n    while q > 3:\n        g()\n    return q\n";
    const kinds = classify(base, head).kinds;
    expect(kinds).not.toContain("condition");
    expect(kinds).not.toContain("return-value");
  });

  test("an added if statement is still a condition change, an added return a return-value change", () => {
    expect(classify("def f(a):\n    g()\n", "def f(a):\n    if a:\n        g()\n").kinds).toContain("condition");
    expect(classify("def f(a):\n    g()\n", "def f(a):\n    g()\n    return a\n").kinds).toContain("return-value");
  });
});

describe("changed values are named", () => {
  const details = (base: string, head: string) => classify(base, head).details;

  test("a module constant, a keyword argument and a nested dictionary value show old and new", () => {
    expect(details("LIMIT = 5\n", "LIMIT = 6\n")).toEqual(["LIMIT: 5 -> 6 (line 1)"]);
    expect(details('dag = DAG("x", schedule="@daily")\n', 'dag = DAG("x", schedule=None)\n')).toEqual(['dag.schedule: "@daily" -> None (line 1)']);
    expect(details('C = {"a": {"n": 1}, "b": 2}\n', 'C = {"a": {"n": 3}, "c": 2}\n')).toEqual(['C: removed "b": 2 (line 1)', 'C: added "c": 2 (line 1)', "C.a.n: 1 -> 3 (line 1)"]);
  });

  test("lists say what was added and removed", () => {
    expect(details('X = ["a", "b"]\n', 'X = ["b", "c", "d"]\n')).toEqual(['X: removed "a" (line 1)', 'X: added "c" (line 1)', 'X: added "d" (line 1)']);
    expect(details('X = ["a", "b"]\n', 'X = ["b", "a"]\n')).toEqual(["X: order changed (line 1)"]);
  });

  test("a value with a secret-looking name is never shown", () => {
    const pairs = [
      ['API_TOKEN = "old1"\n', 'API_TOKEN = "new1"\n'],
      ['c = connect(password="old1")\n', 'c = connect(password="new1")\n'],
      ['C = {"db": {"secret": "old1"}}\n', 'C = {"db": {"secret": "new1"}}\n'],
      ['C = {"password": "old1"}\n', "C = {}\n"],
      ['U = "db://me:old1@h/x"\n', 'U = "db://me:new1@h/x"\n'],
      ['X = 1\n', 'X = 1\nPASSWORD = "new1"\n'],
      ['def f():\n    password = "old1"\n    return password\n', 'def f():\n    password = "new1"\n    return password\n'],
    ] as const;
    for (const [base, head] of pairs) {
      const text = details(base, head).join("\n");
      expect(text, head).toContain("(value hidden)");
      expect(text).not.toMatch(/old1|new1/);
    }
  });

  test("two long values are shown where they differ, not cut to the same start", () => {
    const value = (end: string) => `X = "${"a".repeat(200)}${end}"\n`;
    expect(details(value("1"), value("2"))).toEqual([`X: ...${"a".repeat(20)}1" -> ...${"a".repeat(20)}2" (line 1)`]);
  });

  test("a top-level change with no other kind shows both versions", () => {
    expect(details("t1 >> t2\n", "t2 >> t1\n")).toEqual(["t1 >> t2 -> t2 >> t1 (line 1)"]);
    expect(details("t = Op(python_callable=extract)\n", "t = Op(python_callable=load)\n")).toEqual(["t.python_callable: extract -> load (line 1)"]);
  });

  test("a changed job schedule shows old and new arguments", () => {
    const job = (args: string) => `def boot(s):\n    s.add_job(jobs.run, ${args})\n`;
    expect(details(job('"interval", minutes=5'), job("CronTrigger(hour=1)"))).toContain('job jobs.run schedule: "interval", minutes=5 -> CronTrigger(hour=1)');
  });
});

describe("statements inserted before a changed block", () => {
  test("a log line added before a try whose body changed: no return-value", () => {
    const base = "def f(x):\n    try:\n        a = g(x)\n        return a\n    except E:\n        return None\n";
    const head = "def f(x):\n    log.info('x')\n    try:\n        a = h(x)\n        return a\n    except E:\n        return None\n";
    expect(classify(base, head).kinds).toEqual(["call-added", "call-removed"]);
  });

  test("a guard moved out of a with block: neither condition nor return-value", () => {
    const base = "def f(x):\n    with lock:\n        if x:\n            return 1\n        do(x)\n";
    const head = "def f(x):\n    if x:\n        return 1\n    with lock:\n        do(x)\n";
    const kinds = classify(base, head).kinds;
    expect(kinds).not.toContain("condition");
    expect(kinds).not.toContain("return-value");
  });

  test("a removed return and an added one with another value is still return-value", () => {
    const base = "def f(x):\n    g(x)\n    return 1\n";
    const head = "def f(x):\n    if x:\n        g(x)\n    return 2\n";
    expect(classify(base, head).kinds).toContain("return-value");
    expect(classify(base, head).kinds).toContain("condition");
  });
});
