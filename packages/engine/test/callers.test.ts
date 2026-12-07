import { describe, expect, test } from "vitest";
import { buildReport } from "../src/index.js";
import { makeRepo } from "./helpers/repo.js";

const EMITTER = (extra: string): string => `class Emitter:\n    def __init__(self, client):\n        self.client = client\n\n    def emit(self, number):\n        return ${extra}\n`;
const UNCHANGED = {
  "svc.py": "from emitter import Emitter\n\n\ndef apply(emitter: Emitter):\n    emitter.emit(1)\n",
  "task.py": "from svc import apply\n\n\ndef run(e):\n    for _ in range(3):\n        apply(e)\n",
  "api.py": "from fastapi import APIRouter\nfrom emitter import Emitter\nfrom svc import apply\n\nrouter = APIRouter()\n\n\n@router.post('/check')\ndef check():\n    apply(Emitter(None))\n",
  "tests/test_svc.py": "from svc import apply\n\n\ndef test_apply():\n    apply(None)\n\n\ndef test_all():\n    test_apply()\n",
};

describe("callers", () => {
  test("every call that leads to a changed function is listed with its line, from files the change does not touch", async () => {
    const { dir } = await makeRepo([{ ...UNCHANGED, "emitter.py": EMITTER("number") }, { "emitter.py": EMITTER("number + 1") }]);
    const { callers } = await buildReport({ repoDir: dir });
    expect(callers!.map((c) => `${c.from} -> ${c.to} @${c.file}:${c.line} ${c.entry_points.join()}${c.is_test ? "test" : ""}`.trim())).toEqual([
      "svc.py::apply -> emitter.py::Emitter.emit @svc.py:5",
      "api.py::check -> svc.py::apply @api.py:10 POST /check",
      "task.py::run -> svc.py::apply @task.py:6",
      "tests/test_svc.py::test_apply -> svc.py::apply @tests/test_svc.py:5 test",
    ]);
  });

  test("building a class is a call of its constructor", async () => {
    const changed = EMITTER("number").replace("self.client = client", "self.client = client or 1");
    const { dir } = await makeRepo([{ ...UNCHANGED, "emitter.py": EMITTER("number") }, { "emitter.py": changed }]);
    const { callers } = await buildReport({ repoDir: dir });
    expect(callers!.map((c) => `${c.from} -> ${c.to}`)).toEqual(["api.py::check -> emitter.py::Emitter.__init__"]);
  });

  test("callers of a deleted function are the ones it had", async () => {
    const { dir } = await makeRepo([
      { "a.py": "def gone():\n    return 1\n", "b.py": "from a import gone\n\n\ndef f():\n    return gone()\n" },
      { "a.py": "X = 1\n" },
    ]);
    const { callers } = await buildReport({ repoDir: dir });
    expect(callers!.map((c) => `${c.from} -> ${c.to} ${c.line}`)).toEqual(["b.py::f -> a.py::gone 5"]);
  });

  test("calls at base are marked, so a deleted call is not taken for a current one", async () => {
    const { dir } = await makeRepo([
      { "a.py": "def kept():\n    return 1\n\n\ndef gone():\n    return kept()\n", "b.py": "from a import gone, kept\n\n\ndef old():\n    kept()\n    return gone()\n\n\ndef stays():\n    return kept()\n" },
      { "a.py": "def kept():\n    return 2\n", "b.py": "from a import kept\n\n\ndef stays():\n    return kept()\n" },
    ]);
    const { callers } = await buildReport({ repoDir: dir });
    const at = (side: string) => callers!.filter((c) => c.side === side).map((c) => `${c.from} -> ${c.to}`);
    expect(at("head")).toEqual(["b.py::stays -> a.py::kept"]);
    expect(at("base")).toContain("b.py::old -> a.py::gone");
  });

  test("a changed endpoint says what starts it", async () => {
    const { dir } = await makeRepo([{ ...UNCHANGED, "emitter.py": EMITTER("1") }, { "api.py": UNCHANGED["api.py"].replace("Emitter(None)", "Emitter(1)") }]);
    expect((await buildReport({ repoDir: dir })).entry_points).toEqual({ "api.py::check": ["POST /check"] });
  });
});
