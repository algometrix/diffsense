// A base chosen by the reviewed commit's own setup file is always visible in the report.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { buildReport } from "../src/index.js";
import { makeRepo } from "./helpers/repo.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (dir: string, ...args: string[]): string => execFileSync("git", args, { cwd: dir, env: GIT_ENV }).toString().trim();

describe("a base taken from the setup file", () => {
  test("a decoy base in the branch's own setup file cannot blank the report silently", async () => {
    const { dir } = await makeRepo([
      { "a.py": lines("X = 1") },
      { "a.py": lines("import requests", "requests.delete('https://x/all')"), ".diffsense.yml": "base: decoy\n" },
    ]);
    git(dir, "branch", "decoy", "feature");
    git(dir, "commit", "--allow-empty", "-m", "empty");
    const decoySha = git(dir, "rev-parse", "decoy");
    const r = await buildReport({ repoDir: dir, head: "feature" });
    expect(r.units).toEqual([]);
    expect(r.base_source).toEqual({ from: "reviewed-commit", ref: "decoy", sha: decoySha });
    expect(r.unrecognised.map((u) => `${u.reason} ${u.text}`)).toEqual([
      "config-changed the setup file at head differs from the one on main; this report uses the head version",
    ]);
  });

  test("a repo whose main holds the same setup file gets the base source and no config-changed", async () => {
    const { dir } = await makeRepo([
      { "a.py": lines("X = 1"), ".diffsense.yml": "base: main\n" },
      { "a.py": lines("X = 2") },
    ]);
    const r = await buildReport({ repoDir: dir, head: "feature" });
    expect(r.base_source?.from).toBe("reviewed-commit");
    expect(r.unrecognised).toEqual([]);
    expect(r.units.map((u) => u.id)).toEqual(["a.py::<module>"]);
  });

  test("a base taken from the setup file given with --config names that file", async () => {
    const { dir, shas } = await makeRepo([{ "a.py": lines("X = 1") }, { "a.py": lines("X = 2") }]);
    const configDir = await mkdtemp(join(tmpdir(), "diffsense-config-"));
    onTestFinished(() => rm(configDir, { recursive: true, force: true }));
    const configPath = join(configDir, "setup.yml");
    await writeFile(configPath, "base: main\n");
    const r = await buildReport({ repoDir: dir, head: "feature", configPath });
    expect(r.base_source).toEqual({ from: "config-flag", path: configPath, ref: "main", sha: shas[0] });
    expect(r.unrecognised).toEqual([]);
  });

  test("an explicit --base gives no base source", async () => {
    const { dir } = await makeRepo([
      { "a.py": lines("X = 1"), ".diffsense.yml": "base: main\n" },
      { "a.py": lines("X = 2") },
    ]);
    const r = await buildReport({ repoDir: dir, base: "main", head: "feature" });
    expect(r.base_source).toBeNull();
    expect(r.unrecognised).toEqual([]);
  });

  test("the base source sits right after head in the report", async () => {
    const { dir } = await makeRepo([{ "a.py": lines("X = 1") }, { "a.py": lines("X = 2") }]);
    const r = await buildReport({ repoDir: dir, base: "main", head: "feature" });
    expect(Object.keys(r).slice(0, 6)).toEqual(["schema", "repo", "base", "head", "base_source", "language"]);
  });

  test("a setup-file base that already contains the reviewed commit says so", async () => {
    const { dir } = await makeRepo([{ "a.py": lines("X = 1") }, { "a.py": lines("X = 2"), ".diffsense.yml": "base: main\n" }]);
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--ff-only", "feature");
    git(dir, "commit", "--allow-empty", "-m", "after merge");
    await expect(buildReport({ repoDir: dir, head: "feature" })).rejects.toThrow(
      'The setup file\'s base ("main") already contains the reviewed commit, so there is nothing to compare.',
    );
  });
});
