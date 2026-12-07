import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, test } from "vitest";
import { disposeTree, getParser, hasSyntaxError, parse } from "../src/parse.js";
import { pairUnits, type Unit } from "../src/units.js";
import { extractUnits } from "../src/rules/python/units.js";
import type { Tree } from "../src/parse.js";

const parser = await getParser("python");

const trees: Tree[] = [];
afterEach(() => {
  trees.splice(0).forEach(disposeTree);
});

function parseTracked(source: string): Tree {
  const tree = parse(parser, source);
  trees.push(tree);
  return tree;
}

function unitsOf(file: string, source: string): Unit[] {
  return extractUnits(parseTracked(source), file);
}

describe("grammar", () => {
  test("the committed wasm matches the one in node_modules", () => {
    const installed = createRequire(import.meta.url).resolve("tree-sitter-python/tree-sitter-python.wasm");
    const committed = new URL("../grammars/tree-sitter-python.wasm", import.meta.url);
    expect(readFileSync(committed).equals(readFileSync(installed))).toBe(true);
  });

  test("the python grammar loads and parses a function", () => {
    const tree = parseTracked("def f():\n    pass\n");
    expect(tree.rootNode.child(0)?.type).toBe("function_definition");
  });
});

describe("extractUnits", () => {
  test("finds functions, methods, nested functions and classes", () => {
    const source = [
      "def top():",
      "    def inner():",
      "        return 1",
      "    return inner",
      "",
      "class Repo:",
      "    @dec",
      "    def save(self):",
      "        return 2",
      "",
    ].join("\n");
    const units = unitsOf("m.py", source);
    expect(units.map((u) => u.id).sort()).toEqual(
      ["m.py::Repo", "m.py::Repo.save", "m.py::top", "m.py::top.inner"].sort(),
    );
    const save = units.find((u) => u.id === "m.py::Repo.save")!;
    expect(save.kind).toBe("method");
    expect(save.range.start).toBe(7);
    expect(save.range.end).toBe(9);
    expect(units.find((u) => u.id === "m.py::top.inner")!.kind).toBe("function");
    expect(units.find((u) => u.id === "m.py::Repo")!.kind).toBe("class");
  });
});

describe("pairUnits", () => {
  test("a body edit pairs as changed", () => {
    const base = unitsOf("a.py", "def f():\n    return 1\n");
    const head = unitsOf("a.py", "def f():\n    return 2\n");
    const pairs = pairUnits(base, head, new Map());
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.status).toBe("changed");
  });

  test("an untouched function pairs as unchanged", () => {
    const base = unitsOf("a.py", "def f():\n    return 1\n");
    const pairs = pairUnits(base, unitsOf("a.py", "def f():\n    return 1\n"), new Map());
    expect(pairs[0]!.status).toBe("unchanged");
  });

  test("a comment-only edit pairs as changed with equal normalized text", () => {
    const base = unitsOf("a.py", "def f():\n    return 1\n");
    const head = unitsOf("a.py", "def f():\n    # note\n    return 1\n");
    const pairs = pairUnits(base, head, new Map());
    expect(pairs[0]!.status).toBe("changed");
    expect(pairs[0]!.base!.normalized).toBe(pairs[0]!.head!.normalized);
    expect(pairs[0]!.base!.docNormalized).not.toBe(pairs[0]!.head!.docNormalized);
  });

  test("a function moved to another file pairs as moved", () => {
    const base = unitsOf("a.py", "def f():\n    return compute(1)\n");
    const head = unitsOf("b.py", "def f():\n    return compute(1)\n");
    const pairs = pairUnits(base, head, new Map());
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.status).toBe("moved");
    expect(pairs[0]!.id).toBe("b.py::f");
  });

  test("a function with a new name and the same body pairs as renamed", () => {
    const base = unitsOf("a.py", "def f():\n    return compute(1)\n");
    const head = unitsOf("a.py", "def g():\n    return compute(1)\n");
    const pairs = pairUnits(base, head, new Map());
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.status).toBe("renamed");
    expect(pairs[0]!.id).toBe("a.py::g");
  });

  test("units pair across a renamed file that was also edited", () => {
    const base = unitsOf("old.py", "def f():\n    return 1\n");
    const head = unitsOf("new.py", "def f():\n    return 2\n");
    const pairs = pairUnits(base, head, new Map([["old.py", "new.py"]]));
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.status).toBe("changed");
    expect(pairs[0]!.id).toBe("new.py::f");
  });

  test("unmatched units are added or removed", () => {
    const base = unitsOf("a.py", "def gone():\n    return 1\n");
    const head = unitsOf("a.py", "def fresh():\n    return 2\n");
    const statuses = pairUnits(base, head, new Map()).map((p) => p.status).sort();
    expect(statuses).toEqual(["added", "removed"]);
  });

  test("a docstring edit does not change normalized text", () => {
    const base = unitsOf("a.py", 'def f():\n    "one"\n    return 1\n');
    const head = unitsOf("a.py", 'def f():\n    "two"\n    return 1\n');
    expect(base[0]!.normalized).toBe(head[0]!.normalized);
    expect(base[0]!.docNormalized).not.toBe(head[0]!.docNormalized);
  });
});

describe("hasSyntaxError", () => {
  test("reports the line of a broken file", () => {
    expect(hasSyntaxError(parseTracked("def f(:\n    pass\n"))).toEqual({ line: 1 });
  });
  test("returns null for a clean file", () => {
    expect(hasSyntaxError(parseTracked("def f():\n    pass\n"))).toBeNull();
  });
});
