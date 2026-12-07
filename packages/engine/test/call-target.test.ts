// A unit whose text did not change is reported as call-target only when its confirmed targets changed.
import { describe, expect, test } from "vitest";
import { buildReport, type Report } from "../src/index.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

async function report(base: Record<string, FileSpec>, head: Record<string, FileSpec>): Promise<Report> {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir, base: "main", head: "feature" });
}

const unitsOf = (r: Report): string[] => r.units.map((u) => `${u.status} ${u.id} [${u.kinds.join(",")}] ${u.details.join("; ")}`.trimEnd());

/** Five unchanged files whose functions call `.save()` on a parameter (matched by method name only). */
const USERS = Object.fromEntries(
  [0, 1, 2, 3, 4].map((n) => [`u${n}.py`, lines(`def use${n}(obj):`, "    return obj.save()")]),
);
const LIB = lines("class A:", "    def save(self):", "        return 1");
const UNRELATED = lines("class Z:", "    def save(self):", "        return 2");

describe("call-target only for a change in confirmed targets", () => {
  test("adding an unrelated class with a method of the same name reports nothing in unchanged files", async () => {
    const r = await report({ ...USERS, "lib.py": LIB }, { "z.py": UNRELATED });
    expect(unitsOf(r)).toEqual(["added z.py::Z []", "added z.py::Z.save []"]);
    expect(r.call_edges.filter((e) => e.from.startsWith("u"))).toEqual([]);
  });

  test("deleting that class reports nothing in unchanged files either", async () => {
    const r = await report({ ...USERS, "lib.py": LIB, "z.py": UNRELATED }, { "z.py": null });
    expect(unitsOf(r)).toEqual(["removed z.py::Z []", "removed z.py::Z.save []"]);
    expect(r.call_edges.filter((e) => e.from.startsWith("u"))).toEqual([]);
  });

  test("a confirmed target that turns into a name-only match is reported, without the name-only targets", async () => {
    const caller = lines("import lib as helper", "def f():", "    return helper.save()");
    const confirmedGone = await report(
      { "lib.py": lines("def save():", "    return 1"), "other.py": LIB, "m.py": caller },
      { "lib.py": lines("save = None") },
    );
    const g = confirmedGone.units.find((u) => u.id === "m.py::f")!;
    expect([g.status, g.kinds, g.details]).toEqual(["changed", ["call-target"], ["helper.save: now no confirmed target (was lib.py::save)"]]);
  });
});

describe("the base side of a changed target is named as it was at base", () => {
  const F = lines("def f():", "    return 1");
  const removedEdges = (r: Report): string[] => r.call_edges.filter((e) => e.change === "removed").map((e) => `${e.from} -> ${e.to}`);

  test("a renamed target: the detail and the removed edge name its old name", async () => {
    const caller = lines("import a", "def g():", "    return a.send()");
    const r = await report({ "a.py": lines("def send():", "    return 1"), "m.py": caller }, { "a.py": lines("def send2():", "    return 1") });
    const g = r.units.find((u) => u.id === "m.py::g")!;
    expect(g.details).toEqual(["a.send: now no confirmed target (was a.py::send)"]);
    expect(removedEdges(r)).toEqual(["m.py::g -> a.py::send"]);
  });

  test("a target whose file moved: the detail names the file it was in", async () => {
    const caller = lines("from b import f", "def g():", "    return f()");
    const r = await report({ "b.py": F, "c.py": caller }, { "b.py": null, "pkg/b.py": F });
    const g = r.units.find((u) => u.id === "c.py::g")!;
    expect(g.details).toEqual(["f: now no confirmed target (was b.py::f)"]);
  });

  test("a call dropped to a function whose file moved: the removed edge names the file it was in", async () => {
    const caller = (body: string): string => lines("from b import f", "def g():", body);
    const r = await report({ "b.py": F, "c.py": caller("    return f()") }, { "b.py": null, "pkg/b.py": F, "c.py": caller("    return 2") });
    expect(removedEdges(r)).toEqual(["c.py::g -> b.py::f"]);
  });
});
