import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { changedFiles, commitOf, fileAt, gitDirs, repoRootOf, resolveBase } from "../src/git.js";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
let repo: string;

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: repo, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

function commit(path: string, text: string): string {
  write(path, text);
  git("add", "-A");
  git("commit", "-m", path);
  return git("rev-parse", "HEAD");
}

/** Makes `origin/<branch>` point at `sha` without a network, as a fetch would leave it. */
function fetched(branch: string, sha: string, isDefault = true): void {
  git("update-ref", `refs/remotes/origin/${branch}`, sha);
  if (isDefault) git("symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
}

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "diffsense-git-")));
  git("init", "-b", "main");
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("resolveBase", () => {
  test("uses the fetched default branch when the local one is behind", async () => {
    const old = commit("a.py", "1\n");
    const merged = commit("b.py", "1\n");
    fetched("main", merged);
    git("checkout", "-b", "feature");
    const head = commit("c.py", "1\n");
    git("branch", "-f", "main", old);
    expect(await resolveBase(repo, "", head)).toBe(merged);
  });

  test("uses the local default branch when the fetched one is behind", async () => {
    const old = commit("a.py", "1\n");
    fetched("main", old);
    const local = commit("b.py", "1\n");
    git("checkout", "-b", "feature");
    expect(await resolveBase(repo, "", commit("c.py", "1\n"))).toBe(local);
  });

  test("works in a clone that has no local default branch", async () => {
    const base = commit("a.py", "1\n");
    fetched("main", base);
    git("checkout", "-b", "feature");
    git("branch", "-D", "main");
    expect(await resolveBase(repo, "", commit("b.py", "1\n"))).toBe(base);
  });

  test("uses the remote's default branch when it is neither main nor master", async () => {
    git("checkout", "-b", "develop");
    const base = commit("a.py", "1\n");
    fetched("develop", base);
    git("checkout", "-b", "feature");
    expect(await resolveBase(repo, "", commit("b.py", "1\n"))).toBe(base);
  });

  test("a branch of another history is an error that says what to do", async () => {
    commit("a.py", "1\n");
    git("checkout", "--orphan", "other");
    const head = commit("b.py", "1\n");
    await expect(resolveBase(repo, "", head)).rejects.toThrow(/Choose base ref/);
  });

  test("without any default branch the error says what to do", async () => {
    git("checkout", "-b", "feature");
    const head = commit("a.py", "1\n");
    await expect(resolveBase(repo, "", head)).rejects.toThrow(/Choose base ref/);
  });
});

describe("repoRootOf", () => {
  test("a folder inside the repository gives the repository", async () => {
    commit("services/api/a.py", "1\n");
    expect(await repoRootOf(join(repo, "services/api"))).toBe(repo);
    expect(await repoRootOf(repo)).toBe(repo);
  });

  test("a folder in no repository gives undefined", async () => {
    const outside = mkdtempSync(join(tmpdir(), "diffsense-none-"));
    expect(await repoRootOf(outside)).toBeUndefined();
    rmSync(outside, { recursive: true });
  });
});

describe("changedFiles", () => {
  const NAMES = ["with space.py", "naïve.py", 'quo"te.py', "tab\there.py"];

  test.each(NAMES)("gives the changed lines of a file named %j", async (name) => {
    const base = commit(name, "a\nb\n");
    const head = commit(name, "a\nc\n");
    const [file] = await changedFiles(repo, base, head);
    expect(file).toMatchObject({ path: name, lines: { added: 1, deleted: 1 }, hunks: [{ oldLines: ["b"], newLines: ["c"] }] });
  });

  test("gives the changed lines of a deleted file", async () => {
    const base = commit("with space.py", "a\n");
    git("rm", "with space.py");
    git("commit", "-m", "gone");
    const [file] = await changedFiles(repo, base, await commitOf(repo, "HEAD"));
    expect(file).toMatchObject({ status: "deleted", path: "with space.py", hunks: [{ oldLines: ["a"] }] });
  });

  test.each([
    ["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["diff.interHunkContext", "10"], ["color.ui", "always"],
    ["diff.renames", "false"],
  ])("does not depend on the user's git setting %s", async (key, value) => {
    const base = commit("a.py", "1\n2\n3\n4\n5\n");
    const head = commit("a.py", "x\n2\n3\n4\ny\n");
    const plain = await changedFiles(repo, base, head);
    git("config", key, value);
    expect(await changedFiles(repo, base, head)).toEqual(plain);
    expect(plain[0]!.hunks).toHaveLength(2);
  });
});

test("a worktree inside the repository is not listed as a new file", async () => {
  const base = commit("a.py", "A = 1\n");
  git("worktree", "add", "-q", "--detach", join(repo, "nested/wt"));
  write("new.py", "B = 1\n");
  expect((await changedFiles(repo, base, null)).map((file) => file.path)).toEqual(["new.py"]);
});

test("a file is empty at a commit only when it is not there; any other failure is an error", async () => {
  const sha = commit("a.py", "A = 1\n");
  expect(await fileAt(repo, sha, "a.py")).toBe("A = 1\n");
  expect(await fileAt(repo, sha, "gone.py")).toBe("");
  await expect(fileAt(repo, "0123456789012345678901234567890123456789", "a.py")).rejects.toThrow();
});

describe("gitDirs", () => {
  test("a plain clone keeps HEAD and the branches in one .git folder", async () => {
    commit("a.py", "x = 1\n");
    expect(await gitDirs(repo)).toEqual({ own: join(repo, ".git"), shared: join(repo, ".git") });
  });

  test("a linked worktree has its own HEAD but shares the branches", async () => {
    commit("a.py", "x = 1\n");
    const linked = join(repo, "linked");
    git("worktree", "add", "-b", "side", linked);
    expect(await gitDirs(linked)).toEqual({ own: join(repo, ".git", "worktrees", "linked"), shared: join(repo, ".git") });
  });
});
