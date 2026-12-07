// Git calls the extension makes itself. Argument arrays only, never a shell string.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 64 * 1024 * 1024;

async function git(repoRoot: string, args: string[]): Promise<string> {
  // No optional locks: a read here must never make the user's own git command fail on index.lock.
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  const { stdout } = await run("git", args, { cwd: repoRoot, maxBuffer: MAX_OUTPUT, timeout: GIT_TIMEOUT_MS, env });
  return stdout;
}

/** The output of a git command that may fail, or undefined when it does. */
async function tryGit(repoRoot: string, args: string[]): Promise<string | undefined> {
  return git(repoRoot, args).catch(() => undefined);
}

/**
 * The root of the repository `folder` is in, or undefined when it is in none. The path is written the way `folder`
 * is (git would resolve symlinks), so that it matches the paths of open editors.
 */
export async function repoRootOf(folder: string): Promise<string | undefined> {
  const up = await tryGit(folder, ["rev-parse", "--show-cdup"]);
  return up === undefined ? undefined : join(folder, up.trim()).replace(/(?<=.)\/$/, "");
}

/**
 * Where git keeps this checkout's `HEAD` (its own folder in a linked worktree) and the branches (shared by all
 * worktrees). Both absolute.
 */
export async function gitDirs(repoRoot: string): Promise<{ own: string; shared: string }> {
  const out = await git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  const [own, shared] = out.trim().split("\n");
  if (!own || !shared) throw new Error(`git rev-parse gave no git folders for ${repoRoot}`);
  return { own, shared };
}

const COMMIT_ID = /^[0-9a-f]{7,40}$/;

/** True when `ref` is a plain commit id. A report loaded from a file is untrusted, so nothing else reaches git. */
export function isCommitId(ref: string): boolean {
  return COMMIT_ID.test(ref);
}

/** A commit id short enough for a title or a message. */
export const shortCommit = (id: string): string => id.slice(0, 7);

/** The commit a ref names. Throws when git does not know the ref. */
export async function commitOf(repoRoot: string, ref: string): Promise<string> {
  return (await git(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
}

const CHOOSE_BASE = "Use 'Diffsense: Choose base ref...'.";

/**
 * The default branch as the last fetch saw it, and the local branch of that name. Either can be missing, and either
 * can be behind: a local `main` nobody pulls, or a clone nobody fetches.
 */
async function defaultBranchRefs(repoRoot: string): Promise<{ name: string; refs: string[] }> {
  const remoteHead = (await tryGit(repoRoot, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]))?.trim();
  const names = [...(remoteHead ? [remoteHead.slice("refs/remotes/origin/".length)] : []), "main", "master"];
  for (const name of names) {
    const refs: string[] = [];
    for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
      if (await tryGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) refs.push(ref);
    }
    if (refs.length > 0) return { name, refs };
  }
  throw new Error(`This repository has no main or master branch. ${CHOOSE_BASE}`);
}

/** The name of the default branch: what the remote calls it, else `main`, else `master`. */
export async function defaultBranch(repoRoot: string): Promise<string> {
  return (await defaultBranchRefs(repoRoot)).name;
}

/**
 * The commit to compare `head` with: the configured ref, else where `head` left the default branch. When the fetched
 * and the local default branch disagree, the later of the two points counts: the earlier one would show commits
 * that were already on the default branch as changes of this one.
 */
export async function resolveBase(repoRoot: string, configured: string, head: string): Promise<string> {
  if (configured.trim() !== "") return commitOf(repoRoot, configured.trim());
  const { name, refs } = await defaultBranchRefs(repoRoot);
  const points = (await Promise.all(refs.map((ref) => tryGit(repoRoot, ["merge-base", head, ref])))).flatMap((out) => (out ? [out.trim()] : []));
  if (points.length === 0) throw new Error(`This branch shares no history with ${name}. ${CHOOSE_BASE}`);
  return (await git(repoRoot, ["merge-base", "--independent", ...points])).split("\n")[0]!;
}

/** The name of the checked-out branch, or "HEAD" when no branch is checked out. */
export async function currentBranch(repoRoot: string): Promise<string> {
  return (await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
}

/** Local branch names, the most recently committed first. */
export async function localBranches(repoRoot: string): Promise<string[]> {
  const out = await git(repoRoot, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"]);
  return out.split("\n").filter((name) => name !== "");
}

export type FileStatus = "added" | "deleted" | "renamed" | "changed";

export interface ChangedFile {
  status: FileStatus;
  /** Repo-relative path at head (at base for a deleted file). */
  path: string;
  /** The path at base; differs from `path` only for a renamed file. */
  oldPath: string;
  /** Lines added and deleted; null for a binary file and for a file git does not track yet. */
  lines: { added: number; deleted: number } | null;
  /** The changed line blocks, top to bottom; empty for a binary file and for a file git does not track yet. */
  hunks: Hunk[];
}

/** One block of lines that differ. A block that only adds has no `oldLines`; one that only deletes has no `newLines`. */
export interface Hunk {
  /** 1-based line of the first deleted line at base. */
  oldStart: number;
  oldLines: string[];
  /** 1-based line of the first added line at head; for a block that only deletes, the line the gap follows. */
  newStart: number;
  newLines: string[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const NO_FILE = "/dev/null";

const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

/** A path from a `---` or `+++` line: git ends a path that has a space with a tab, and quotes one with odd characters. */
function headerPath(text: string): string {
  if (!text.startsWith('"')) return text.replace(/\t$/, "");
  return text.slice(1, text.lastIndexOf('"')).replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
    code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : (ESCAPES[code] ?? code));
}

/**
 * Reads `git diff -U0` output into the changed line blocks of each file, keyed by the path at head (at base for a
 * deleted file). Line counts from each block header say where the block ends, so file text that looks like a
 * header is never read as one.
 */
export function parseHunks(diff: string): Map<string, Hunk[]> {
  const byFile = new Map<string, Hunk[]>();
  const lines = diff.split("\n");
  let oldPath = "";
  let hunks: Hunk[] | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("--- ")) {
      oldPath = headerPath(line.slice(4));
      continue;
    }
    if (line.startsWith("+++ ")) {
      const newPath = headerPath(line.slice(4));
      const path = newPath === NO_FILE ? oldPath.slice(2) : newPath.slice(2);
      hunks = [];
      byFile.set(path, hunks);
      continue;
    }
    const header = HUNK_HEADER.exec(line);
    if (!header || !hunks) continue;
    const oldCount = Number(header[2] ?? 1);
    const newCount = Number(header[4] ?? 1);
    const hunk: Hunk = { oldStart: Number(header[1]), oldLines: [], newStart: Number(header[3]), newLines: [] };
    while (hunk.oldLines.length < oldCount || hunk.newLines.length < newCount) {
      const body = lines[++i];
      if (body === undefined) break;
      if (body.startsWith("-")) hunk.oldLines.push(body.slice(1));
      else if (body.startsWith("+")) hunk.newLines.push(body.slice(1));
    }
    hunks.push(hunk);
  }
  return byFile;
}

/** Each option overrides a user setting that would change the text `parseHunks` reads. */
const PLAIN_PATCH = [
  "-U0", "--inter-hunk-context=0", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short",
  "--src-prefix=a/", "--dst-prefix=b/",
];

async function changedLines(repoRoot: string, base: string, head: string | null): Promise<Map<string, Hunk[]>> {
  return parseHunks(await git(repoRoot, ["-c", "core.quotePath=false", "diff", ...PLAIN_PATCH, "-M", ...range(base, head)]));
}

const STATUS_OF: Record<string, FileStatus> = { A: "added", D: "deleted", R: "renamed", C: "added" };

/** `head` null means the code on disk: `git diff <base>` and not `git diff <base> <head>`. */
function range(base: string, head: string | null): string[] {
  return head === null ? [base] : [base, head];
}

/** Added and deleted line counts per path at head, from `git diff --numstat -z`. */
async function lineCounts(repoRoot: string, base: string, head: string | null): Promise<Map<string, ChangedFile["lines"]>> {
  const fields = (await git(repoRoot, ["diff", "--numstat", "-M", "-z", ...range(base, head)])).split("\0");
  const counts = new Map<string, ChangedFile["lines"]>();
  for (let i = 0; i < fields.length && fields[i] !== ""; ) {
    const [added = "-", deleted = "-", ...name] = fields[i]!.split("\t");
    const path = name.join("\t");
    // A rename has an empty path here, then the old and the new path as two more fields.
    const renamed = path === "";
    const at = renamed ? (fields[i + 2] ?? "") : path;
    counts.set(at, added === "-" ? null : { added: Number(added), deleted: Number(deleted) });
    i += renamed ? 3 : 1;
  }
  return counts;
}

/** Files on disk that git does not track and does not ignore. A path that ends in "/" is another repository or worktree inside this one, not a file. */
async function untrackedFiles(repoRoot: string): Promise<string[]> {
  const out = await git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return out.split("\0").filter((path) => path !== "" && !path.endsWith("/"));
}

/**
 * Every file that differs between `base` and `head`, in path order. With `head` null the right side is the code
 * on disk, so changes that are not committed yet and new untracked files are listed too.
 */
export async function changedFiles(repoRoot: string, base: string, head: string | null): Promise<ChangedFile[]> {
  const [names, counts, hunks, untracked] = await Promise.all([
    git(repoRoot, ["diff", "--name-status", "-M", "-z", ...range(base, head)]),
    lineCounts(repoRoot, base, head),
    changedLines(repoRoot, base, head),
    head === null ? untrackedFiles(repoRoot) : Promise.resolve([]),
  ]);
  const fields = names.split("\0");
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < fields.length; ) {
    const code = fields[i]!.charAt(0);
    const twoPaths = code === "R" || code === "C";
    const oldPath = fields[i + 1]!;
    const path = twoPaths ? fields[i + 2]! : oldPath;
    files.push({ status: STATUS_OF[code] ?? "changed", path, oldPath: code === "R" ? oldPath : path, lines: counts.get(path) ?? null, hunks: hunks.get(path) ?? [] });
    i += twoPaths ? 3 : 2;
  }
  for (const path of untracked) files.push({ status: "added", path, oldPath: path, lines: null, hunks: [] });
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** The text of `file` at `commit`; empty when the file does not exist there. */
export async function fileAt(repoRoot: string, commit: string, file: string): Promise<string> {
  if (!isCommitId(commit)) throw new Error(`Not a commit id: ${commit}`);
  try {
    return await git(repoRoot, ["show", `${commit}:${file}`]);
  } catch (error) {
    // Only a missing file is empty: after any other failure the compare would show the whole file as added.
    if ((await git(repoRoot, ["--literal-pathspecs", "ls-tree", "--full-tree", "--name-only", commit, "--", file])) === "") return "";
    throw error;
  }
}
