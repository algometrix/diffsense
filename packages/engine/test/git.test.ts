import { chmod, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { GitNotFoundError, GitTimeoutError, NotAGitRepoError, UnknownRefError } from "../src/errors.js";
import { gitEnvironment, openRepo, parseNameStatus } from "../src/git.js";
import { makeRepo } from "./helpers/repo.js";

const twoCommits = () =>
  makeRepo([
    { "a.py": "x = 1\n", "b.py": "y = 1\n", "c.py": "def f():\n    return 1\n" },
    { "a.py": "x = 2\n", "b.py": null, "d.py": "def f():\n    return 1\n", "c.py": null, "e.py": "z = 1\n" },
  ]);

test("changedFiles lists added, modified, deleted and renamed files", async () => {
  const { dir, shas } = await twoCommits();
  const repo = await openRepo(dir);
  const files = await repo.changedFiles(shas[0], shas[1]);
  expect(files).toEqual(
    expect.arrayContaining([
      { status: "M", path: "a.py", oldPath: null },
      { status: "D", path: "b.py", oldPath: null },
      { status: "R", path: "d.py", oldPath: "c.py" },
      { status: "A", path: "e.py", oldPath: null },
    ]),
  );
});

test("show returns file content, and null for a path that is absent at the ref", async () => {
  const { dir, shas } = await twoCommits();
  const repo = await openRepo(dir);
  expect(await repo.show(shas[0], "e.py")).toBeNull();
  expect(await repo.show(shas[1], "e.py")).toBe("z = 1\n");
});

test("listTree lists the files at a ref", async () => {
  const { dir, shas } = await twoCommits();
  const repo = await openRepo(dir);
  expect((await repo.listTree(shas[1])).map((entry) => entry.path).sort()).toEqual(["a.py", "d.py", "e.py"]);
});

test("mergeBase returns the first commit for a one-commit feature branch", async () => {
  const { dir, shas } = await twoCommits();
  const repo = await openRepo(dir);
  expect(await repo.mergeBase("main", "feature")).toBe(shas[0]);
});

test("defaultBase falls back to master", async () => {
  const { dir } = await makeRepo([{ "a.py": "x = 1\n" }], { branch: "master" });
  const repo = await openRepo(dir);
  expect(await repo.defaultBase()).toBe("master");
});

test("defaultBase throws UnknownRefError when neither main nor master exists", async () => {
  const { dir } = await makeRepo([{ "a.py": "x = 1\n" }], { branch: "trunk" });
  const repo = await openRepo(dir);
  await expect(repo.defaultBase()).rejects.toMatchObject({ ref: "main" });
});

test("resolveRef returns a full commit id", async () => {
  const { dir, shas } = await twoCommits();
  const repo = await openRepo(dir);
  expect(await repo.resolveRef("main")).toBe(shas[0]);
  expect(repo.name).toBe(dir.split("/").pop());
});

test("resolveRef throws UnknownRefError with the ref name", async () => {
  const { dir } = await twoCommits();
  const repo = await openRepo(dir);
  await expect(repo.resolveRef("nope")).rejects.toBeInstanceOf(UnknownRefError);
  await expect(repo.resolveRef("nope")).rejects.toMatchObject({ ref: "nope" });
});

test("openRepo throws NotAGitRepoError outside a repo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "diffsense-nogit-"));
  await expect(openRepo(dir)).rejects.toBeInstanceOf(NotAGitRepoError);
});

test("parseNameStatus keeps copied and type-changed files", () => {
  const raw = ["C075", "src/a.py", "src/b.py", "T", "c.py", "M", "d.py", ""].join("\0");
  expect(parseNameStatus(raw)).toEqual([
    { status: "C", path: "src/b.py", oldPath: "src/a.py" },
    { status: "T", path: "c.py", oldPath: null },
    { status: "M", path: "d.py", oldPath: null },
  ]);
});

test("parseNameStatus throws on a status it does not know instead of skipping the file", () => {
  expect(() => parseNameStatus(["U", "a.py", ""].join("\0"))).toThrow(/"U".*a\.py/);
});

test("changedFiles reports a file that became a symlink as a type change", async () => {
  const { dir, shas } = await makeRepo([{ "a.py": "x = 1\n", "b.py": "y = 1\n" }, { "a.py": { symlink: "b.py" } }]);
  const repo = await openRepo(dir);
  expect(await repo.changedFiles(shas[0], shas[1])).toEqual([{ status: "T", path: "a.py", oldPath: null }]);
});

test("a ref that starts with a dash is an unknown ref, never a git option", async () => {
  const { dir } = await twoCommits();
  const repo = await openRepo(dir);
  for (const ref of ["--output=written.txt", "-h", "--all"]) {
    await expect(repo.resolveRef(ref)).rejects.toBeInstanceOf(UnknownRefError);
  }
  expect(await readdir(dir)).not.toContain("written.txt");
});

test("paths with spaces and non-ASCII characters round-trip through diff, ls-tree and show", async () => {
  const path = "dir with space/m\u00f6dule \u65e5\u672c.py";
  const { dir, shas } = await makeRepo([{ [path]: "x = 1\n" }, { [path]: "x = 2\n" }]);
  const repo = await openRepo(dir);
  expect(await repo.changedFiles(shas[0], shas[1])).toEqual([{ status: "M", path, oldPath: null }]);
  expect((await repo.listTree(shas[1])).map((e) => e.path)).toEqual([path]);
  expect(await repo.show(shas[1], path)).toBe("x = 2\n");
});

test("listTree gives mode, size and object id, and readBlobs returns raw bytes", async () => {
  const bytes = Buffer.from([0x78, 0x00, 0xff, 0x0a]);
  const { dir, shas } = await makeRepo([{ "bin.py": bytes, "link.py": { symlink: "bin.py" } }]);
  const repo = await openRepo(dir);
  const entries = await repo.listTree(shas[0]);
  expect(entries.map(({ path, mode, type, size }) => ({ path, mode, type, size }))).toEqual([
    { path: "bin.py", mode: "100644", type: "blob", size: 4 },
    { path: "link.py", mode: "120000", type: "blob", size: 6 },
  ]);
  const blobs = await repo.readBlobs(entries.map((e) => e.object));
  expect(blobs.get(entries[0]!.object)).toEqual(bytes);
  expect(blobs.get(entries[1]!.object)?.toString("utf8")).toBe("bin.py");
});

test("mergeBase of unrelated histories is null, not UnknownRefError", async () => {
  const { dir, shas } = await makeRepo([{ "a.py": "x = 1\n" }]);
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" };
  execFileSync("git", ["checkout", "-q", "--orphan", "other"], { cwd: dir, env });
  await writeFile(join(dir, "a.py"), "x = 5\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["commit", "-q", "-m", "o"], { cwd: dir, env });
  const repo = await openRepo(dir);
  const other = await repo.resolveRef("other");
  expect(await repo.mergeBase(shas[0]!, other)).toBeNull();
});

test("a missing git program is its own error, not 'not a git repository'", async () => {
  const { dir } = await twoCommits();
  const path = process.env.PATH;
  process.env.PATH = "";
  try {
    await expect(openRepo(dir)).rejects.toBeInstanceOf(GitNotFoundError);
  } finally {
    process.env.PATH = path;
  }
});

test("every git call runs with the C locale so its messages are in English", () => {
  expect(gitEnvironment({ LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8", PATH: "/bin" })).toEqual({
    LANG: "C",
    LC_ALL: "C",
    PATH: "/bin",
    GIT_TERMINAL_PROMPT: "0",
  });
});

/**
 * Puts a real executable named `git` first on PATH for the duration of `body`. It answers `rev-parse` with
 * `root` when `answerRevParse` is set and sleeps (as itself, through exec, so a kill reaches it) for anything else.
 */
async function withSleepingGit<T>(root: string, answerRevParse: boolean, body: () => Promise<T>): Promise<T> {
  const bin = await mkdtemp(join(tmpdir(), "diffsense-fake-git-"));
  const answer = answerRevParse ? `if [ "$1" = rev-parse ]; then echo "${root}"; exit 0; fi\n` : "";
  await writeFile(join(bin, "git"), `#!/bin/sh\n${answer}exec sleep 30\n`);
  await chmod(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ""}`;
  try {
    return await body();
  } finally {
    process.env.PATH = path;
  }
}

test("a git command that runs past the time limit is stopped and reported (execFile path)", async () => {
  const { dir } = await twoCommits();
  const started = Date.now();
  const failure = await withSleepingGit(dir, false, () => openRepo(dir, { timeoutMs: 300 }).catch((error: unknown) => error));
  expect(failure).toBeInstanceOf(GitTimeoutError);
  expect((failure as Error).message).toMatch(/^git rev-parse did not finish within 300 ms and was stopped\.$/);
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("a git command fed on stdin that runs past the time limit is stopped and reported (spawn path)", async () => {
  const { dir } = await twoCommits();
  const started = Date.now();
  const failure = await withSleepingGit(dir, true, async () => {
    const repo = await openRepo(dir, { timeoutMs: 300 });
    return repo.readBlobs(["0123456789abcdef0123456789abcdef01234567"]).catch((error: unknown) => error);
  });
  expect(failure).toBeInstanceOf(GitTimeoutError);
  expect((failure as GitTimeoutError).command).toBe("cat-file");
  expect(Date.now() - started).toBeLessThan(10_000);
});
