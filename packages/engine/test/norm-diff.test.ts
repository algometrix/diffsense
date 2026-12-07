import { describe, expect, test } from "vitest";
import { disposeTree, getParser, parse } from "../src/parse.js";
import { diffStatements, type NormNode, type StatementChange } from "../src/norm.js";
import { normalizeUnit } from "../src/rules/python/normalize.js";

const parser = await getParser("python");

function normOf(source: string): NormNode {
  const tree = parse(parser, source);
  const { norm } = normalizeUnit(tree.rootNode.namedChildren[0]!);
  disposeTree(tree);
  return norm;
}

function diff(base: string, head: string): StatementChange[] {
  return diffStatements(normOf(base), normOf(head));
}

const summary = (changes: StatementChange[]) =>
  changes.map((c) => ({ change: c.change, baseLine: c.baseLine, headLine: c.headLine }));

describe("diffStatements", () => {
  test("one inserted statement is reported once", () => {
    const changes = diff("def f():\n    a()\n    b()\n    c()\n", "def f():\n    a()\n    x()\n    b()\n    c()\n");
    expect(summary(changes)).toEqual([{ change: "added", baseLine: null, headLine: 3 }]);
    expect(changes[0]!.base).toBeNull();
    expect(changes[0]!.head!.type).toBe("expression_statement");
  });

  test("one edited statement inside an if is reported at the inner statement", () => {
    // Lines: 1 def, 2 if, 3 a(), 4 b(...).
    const changes = diff("def f(p):\n    if p:\n        a()\n        b(1)\n", "def f(p):\n    if p:\n        a()\n        b(2)\n");
    expect(summary(changes)).toEqual([{ change: "changed", baseLine: 4, headLine: 4 }]);
    expect(changes[0]!.head!.type).toBe("expression_statement");
  });

  test("an edited condition is reported at the compound statement", () => {
    const changes = diff("def f(p, q):\n    if p:\n        a()\n", "def f(p, q):\n    if q:\n        a()\n");
    expect(summary(changes)).toEqual([{ change: "changed", baseLine: 2, headLine: 2 }]);
    expect(changes[0]!.head!.type).toBe("if_statement");
  });

  test("a removed statement and an unrelated added one are two changes", () => {
    const changes = diff("def f():\n    a()\n    x = 1\n", "def f():\n    a()\n    del y\n");
    expect(summary(changes)).toEqual([
      { change: "removed", baseLine: 3, headLine: null },
      { change: "added", baseLine: null, headLine: 3 },
    ]);
  });

  test("a signature change is reported at the unit", () => {
    const changes = diff("def f(a):\n    return 1\n", "def f(b):\n    return 1\n");
    expect(summary(changes)).toEqual([{ change: "changed", baseLine: 1, headLine: 1 }]);
  });

  test("equal trees give no changes", () => {
    expect(diff("def f(a):\n    x = a\n    return x\n", "def f(a):\n    # same\n    y = a\n    return y\n")).toEqual([]);
  });
});
