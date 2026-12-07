import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd: dir, env: GIT_ENV });
  return stdout.trim();
}

/** File content as text or bytes, a symlink to `target`, or null to delete the path. */
export type FileSpec = string | Buffer | { symlink: string } | null;

/**
 * Builds a real git repo in a temp folder. Each record maps path to content;
 * null deletes the path. The first commit is on opts.branch (default main),
 * later commits are on branch "feature".
 */
export async function makeRepo(
  commits: Array<Record<string, FileSpec>>,
  opts: { branch?: string } = {},
): Promise<{ dir: string; shas: string[] }> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "diffsense-repo-")));
  await git(dir, ["init", "-b", opts.branch ?? "main"]);
  const shas: string[] = [];
  for (const [index, files] of commits.entries()) {
    if (index === 1) await git(dir, ["checkout", "-b", "feature"]);
    for (const [path, content] of Object.entries(files)) {
      const full = join(dir, path);
      await rm(full, { force: true });
      if (content === null) continue;
      await mkdir(dirname(full), { recursive: true });
      if (typeof content === "object" && !Buffer.isBuffer(content)) await symlink(content.symlink, full);
      else await writeFile(full, content);
    }
    await git(dir, ["add", "-A"]);
    await git(dir, ["commit", "-m", `commit ${index}`]);
    shas.push(await git(dir, ["rev-parse", "HEAD"]));
  }
  return { dir, shas };
}
