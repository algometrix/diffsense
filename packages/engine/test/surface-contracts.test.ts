import { describe, expect, test } from "vitest";
import { buildReport } from "../src/build.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";

async function report(before: Record<string, FileSpec>, after: Record<string, FileSpec>) {
  const { dir, shas } = await makeRepo([before, after]);
  return buildReport({ repoDir: dir, base: shas[0]!, head: shas[1]! });
}
const rows = async (before: Record<string, FileSpec>, after: Record<string, FileSpec>) =>
  (await report(before, after)).contracts.map((c) => [c.kind, c.before, c.after]);

describe("contracts of registered routes, prefixes and settings", () => {
  const handlers = "def a(r): ...\ndef b(r): ...\n";

  test("a table entry added and one removed are a new and a removed endpoint", async () => {
    const table = (entry: string) => `from h import a, b\nROUTES = [("GET", "/keep", a), ${entry}]\n`;
    expect(await rows({ "h.py": handlers, "t.py": table('("GET", "/old", a)') }, { "t.py": table('("POST", "/new", b)') })).toEqual([
      ["route", null, "POST /new"], ["route", "GET /old", null],
    ]);
  });

  test("a table entry moved to another unit is no change of endpoints", async () => {
    expect(await rows(
      { "h.py": handlers, "t.py": 'from h import a\nROUTES = [("GET", "/x", a)]\n', "u.py": "X = 1\n" },
      { "t.py": "ROUTES = []\n", "u.py": 'from h import a\nX = 1\ndef setup(app):\n    app.router.add_get("/x", a)\n' },
    )).toEqual([]);
  });

  test("a changed router prefix, or path constant in another file, shows on the unchanged routes", async () => {
    const router = (prefix: string) => `from fastapi import APIRouter\nrouter = APIRouter(prefix="${prefix}")\n@router.get("/x")\ndef x(): ...\n`;
    expect(await rows({ "r.py": router("/v1") }, { "r.py": router("/v2") })).toEqual([["route", null, "GET /v2/x"], ["route", "GET /v1/x", null]]);
    const table = 'from c import P\nfrom h import a\nROUTES = [("GET", P, a)]\n';
    expect(await rows({ "h.py": handlers, "t.py": table, "c.py": 'P = "/a"\n' }, { "c.py": 'P = "/b"\n' })).toEqual([["route", null, "GET /b"], ["route", "GET /a", null]]);
  });

  test("settings fields are config keys and a secret default is never printed", async () => {
    const settings = (body: string) => `from pydantic_settings import BaseSettings\nclass S(BaseSettings):\n${body}`;
    const built = await report(
      { "s.py": settings('    port: int = 1\n    gone: str = "x"\n    api_key: str = "old1"\n') },
      { "s.py": settings('    port: int = 2\n    fresh: str = "y"\n    api_key: str = "new1"\n') },
    );
    expect(built.contracts.map((c) => [c.kind, c.before, c.after])).toEqual([
      ["config-key", "port: int = 1", "port: int = 2"], ["config-key", null, "fresh"], ["config-key", "gone", null],
      ["config-key", "api_key: str = (value hidden)", "api_key: str = (value hidden)"],
    ]);
    expect(JSON.stringify(built)).not.toMatch(/old1|new1/);
  });

  test("a model's fields are named, not called a constant", async () => {
    const model = (body: string) => `from pydantic import BaseModel\nclass M(BaseModel):\n${body}`;
    const built = await report({ "m.py": model("    a: int\n    b: str\n") }, { "m.py": model("    a: str\n    c: str = None\n") });
    expect(built.units.map((u) => [u.kinds, u.details])).toEqual([
      [[], ["field removed: b: str", "field changed: a: int -> a: str (line 3)", "field added: c: str = None (line 4)"]],
    ]);
  });
});
