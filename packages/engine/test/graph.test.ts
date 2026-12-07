import { describe, expect, test } from "vitest";
import { diffCallEdges, reachableFrom, type RawEdge } from "../src/graph.js";
import { resolveCall } from "../src/resolve.js";
import { callsOf, indexFiles } from "./helpers/symbols.js";

/** Raw edges of every unit in the given files, resolved the way the engine resolves them. */
function edgesOf(files: Record<string, string>): RawEdge[] {
  const indexed = indexFiles(files);
  return indexed.units.flatMap((unit) =>
    callsOf(indexed, unit.id).flatMap((call) =>
      resolveCall(call, unit, indexed.index).map(({ target, certainty }) => ({ from: unit.id, to: target, text: call.text, certainty })),
    ),
  );
}

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

describe("changed call graph", () => {
  test("diffCallEdges marks new, removed and unchanged edges of changed units only", () => {
    const base = edgesOf({ "m.py": lines("def g(): ...", "def h(): ...", "def f():", "    g()", "def k():", "    g()") });
    const head = edgesOf({ "m.py": lines("def g(): ...", "def h(): ...", "def f():", "    h()", "    g()", "def k():", "    g()") });
    expect(diffCallEdges(base, head, new Set(["m.py::f"]), (id) => id)).toEqual([
      { from: "m.py::f", to: "m.py::g", change: "unchanged", certainty: "confirmed", certainty_source: "engine" },
      { from: "m.py::f", to: "m.py::h", change: "new", certainty: "confirmed", certainty_source: "engine" },
    ]);
  });

  test("an unresolved call keeps its text", () => {
    const base = edgesOf({ "m.py": lines("def f(client):", "    pass") });
    const head = edgesOf({ "m.py": lines("def f(client):", "    client.fetch()") });
    expect(diffCallEdges(base, head, new Set(["m.py::f"]), (id) => id)).toEqual([
      { from: "m.py::f", to: "unresolved:client.fetch", change: "new", certainty: "unresolved", certainty_source: "engine" },
    ]);
  });

  test("an edge only in base is removed, and a call made twice gives one edge", () => {
    const base = edgesOf({ "m.py": lines("def g(): ...", "def f():", "    g()", "    g()") });
    const head = edgesOf({ "m.py": lines("def g(): ...", "def f():", "    pass") });
    expect(diffCallEdges(base, head, new Set(["m.py::f"]), (id) => id)).toEqual([
      { from: "m.py::f", to: "m.py::g", change: "removed", certainty: "confirmed", certainty_source: "engine" },
    ]);
  });

  test("a callee called twice in head and once in base is one unchanged edge", () => {
    const base = edgesOf({ "m.py": lines("def g(): ...", "def f():", "    g()") });
    const head = edgesOf({ "m.py": lines("def g(): ...", "def f():", "    g()", "    g()") });
    expect(diffCallEdges(base, head, new Set(["m.py::f"]), (id) => id)).toEqual([
      { from: "m.py::f", to: "m.py::g", change: "unchanged", certainty: "confirmed", certainty_source: "engine" },
    ]);
  });

  test("reachableFrom reaches a class unit through a constructor call", () => {
    const edges = edgesOf({ "m.py": lines("class Repo: ...", "def f():", "    Repo()") });
    expect(reachableFrom(["m.py::f"], edges)).toEqual(["m.py::f", "m.py::Repo"]);
  });

  test("reachableFrom follows edges through a cycle without repeating", () => {
    const edge = (from: string, to: string | null, certainty: RawEdge["certainty"]): RawEdge => ({ from, to, text: to ?? "x", certainty });
    const edges = [
      edge("a", "b", "confirmed"),
      edge("b", "c", "confirmed"),
      edge("c", "a", "confirmed"),
      edge("b", "e", "possible"),
      edge("c", null, "unresolved"),
      edge("e", "b", "possible"),
    ];
    expect(reachableFrom(["a"], edges)).toEqual(["a", "b", "c", "e"]);
    expect(reachableFrom(["z"], edges)).toEqual(["z"]);
  });

  test("reachableFrom walks from several starts at once, starts first", () => {
    const edge = (from: string, to: string): RawEdge => ({ from, to, text: to, certainty: "confirmed" });
    const edges = [edge("a", "c"), edge("b", "c"), edge("c", "d")];
    expect(reachableFrom(["b", "a"], edges)).toEqual(["b", "a", "c", "d"]);
    expect(reachableFrom([], edges)).toEqual([]);
  });
});
