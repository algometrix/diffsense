import { execFile, spawn } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import { DiffsenseError, GitNotFoundError, GitTimeoutError, NotAGitRepoError, UnknownRefError } from "./errors.js";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** The longest one git command may run before it is stopped (a partial clone can fetch over the network). */
export const GIT_TIMEOUT_MS = 120_000;
const KILL_SIGNAL = "SIGKILL";

/**
 * A added, M modified, D deleted, R renamed, C copied (from oldPath, which stays), T type changed (e.g. file to
 * symlink). Only a rename or a copy has a source path.
 */
export type ChangedFile =
  | { status: "R" | "C"; path: string; oldPath: string }
  | { status: "A" | "M" | "D" | "T"; path: string; oldPath: null };

/** One entry of `git ls-tree -r -l`: a blob (file or symlink) or a commit (submodule). */
export interface TreeEntry {
  path: string;
  /** "100644" or "100755" for a regular file, "120000" for a symlink, "160000" for a submodule. */
  mode: string;
  type: "blob" | "commit";
  /** Object id of the blob or submodule commit. */
  object: string;
  /** Size in bytes; null for a submodule. */
  size: number | null;
}

export interface GitRepo {
  root: string;
  name: string; // basename of root
  resolveRef(ref: string): Promise<string>; // full commit id; throws UnknownRefError. A ref starting with "-" is never read as an option
  defaultBase(): Promise<string>; // "main" if it exists, else "master"; throws UnknownRefError("main")
  mergeBase(a: string, b: string): Promise<string | null>; // null when the two share no history
  changedFiles(base: string, head: string): Promise<ChangedFile[]>; // git diff --name-status -M
  show(ref: string, path: string): Promise<string | null>; // null when the path is absent at ref
  listTree(ref: string): Promise<TreeEntry[]>; // git ls-tree -r -l, every entry with its mode, object id and size
  readBlobs(objects: string[]): Promise<Map<string, Buffer>>; // raw bytes by object id (one git cat-file --batch); throws on a missing object
}

interface GitFailure {
  code?: number | string;
  stderr?: string;
  /** Set by execFile when it killed the process for running past `timeout`. */
  killed?: boolean;
}

/**
 * The environment every git call runs with: the caller's, with the C locale, so the git messages this module
 * matches (for example "does not exist") are in English whatever the user's language, and with terminal
 * prompts off, so a credential helper fails at once instead of waiting for input nobody will type.
 */
export function gitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, LANG: "C", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
}

/** A failure to start git at all (ENOENT from the spawn) becomes GitNotFoundError; any other is rethrown. */
function gitNotFound(error: unknown): unknown {
  return (error as GitFailure).code === "ENOENT" ? new GitNotFoundError() : error;
}

async function runGit(root: string, args: string[], timeoutMs: number): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: root,
      maxBuffer: MAX_OUTPUT_BYTES,
      env: gitEnvironment(),
      timeout: timeoutMs,
      killSignal: KILL_SIGNAL,
    });
    return stdout;
  } catch (error) {
    if ((error as GitFailure).killed === true) throw new GitTimeoutError(args[0] ?? "", timeoutMs);
    throw gitNotFound(error);
  }
}

function isPathAbsentFailure(error: unknown): boolean {
  const { stderr = "" } = error as GitFailure;
  return /does not exist|exists on disk, but not in/.test(stderr);
}

/**
 * Parses `git diff --name-status -z`. Rename and copy records carry two paths. A status letter this parser does
 * not know (U unmerged, X unknown) throws: a changed file is never skipped silently.
 */
export function parseNameStatus(raw: string): ChangedFile[] {
  const fields = raw.split("\0");
  const files: ChangedFile[] = [];
  let i = 0;
  while (i < fields.length && fields[i] !== "") {
    const code = fields[i]![0];
    if (code === "R" || code === "C") {
      files.push({ status: code, path: fields[i + 2]!, oldPath: fields[i + 1]! });
      i += 3;
      continue;
    }
    if (code !== "A" && code !== "M" && code !== "D" && code !== "T") {
      throw new Error(`git diff reported status "${fields[i]}" for ${fields[i + 1]}`);
    }
    files.push({ status: code, path: fields[i + 1]!, oldPath: null });
    i += 2;
  }
  return files;
}

/** Parses `git ls-tree -r -l -z`: "<mode> <type> <object> <size>\t<path>" records. */
function parseTree(raw: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const record of raw.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [mode, type, object, size] = record.slice(0, tab).split(/ +/);
    if (type !== "blob" && type !== "commit") continue; // `-r` never lists trees
    entries.push({ path: record.slice(tab + 1), mode: mode!, type, object: object!, size: size === "-" ? null : Number(size) });
  }
  return entries;
}

/** Splits `git cat-file --batch` output: "<object> <type> <size>\n<bytes>\n" per object, or "<object> missing\n". */
function parseBatch(output: Buffer): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  let offset = 0;
  while (offset < output.length) {
    const newline = output.indexOf(0x0a, offset);
    const header = output.subarray(offset, newline).toString("utf8").split(" ");
    if (header[1] === "missing") throw new Error(`git object ${header[0]} is missing`);
    const size = Number(header[2]);
    blobs.set(header[0]!, output.subarray(newline + 1, newline + 1 + size));
    offset = newline + 1 + size + 1;
  }
  return blobs;
}

/** Runs git with `input` on stdin and returns stdout as bytes; stops it after `timeoutMs`. */
function runGitWithInput(root: string, args: string[], input: string, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: root, stdio: ["pipe", "pipe", "pipe"], env: gitEnvironment() });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill(KILL_SIGNAL);
    }, timeoutMs);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(gitNotFound(error));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new GitTimeoutError(args[0] ?? "", timeoutMs));
      else if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`git ${args.join(" ")} exited with ${code}: ${Buffer.concat(err).toString("utf8").trim()}`));
    });
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}

export interface OpenRepoOptions {
  /** Time limit for each git command. Default GIT_TIMEOUT_MS. */
  timeoutMs?: number;
}

export async function openRepo(dir: string, options: OpenRepoOptions = {}): Promise<GitRepo> {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const git = (cwd: string, args: string[]): Promise<string> => runGit(cwd, args, timeoutMs);
  let root: string;
  try {
    root = (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
  } catch (error) {
    // Git missing or stuck is not "not a repository".
    if (error instanceof DiffsenseError) throw error;
    throw new NotAGitRepoError(dir);
  }

  const resolveRef = async (ref: string): Promise<string> => {
    try {
      return (await git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).trim();
    } catch (error) {
      if (error instanceof DiffsenseError) throw error;
      throw new UnknownRefError(ref);
    }
  };

  return {
    root,
    name: basename(root),
    resolveRef,

    async defaultBase() {
      for (const candidate of ["main", "master"]) {
        try {
          await resolveRef(candidate);
          return candidate;
        } catch (error) {
          if (!(error instanceof UnknownRefError)) throw error;
        }
      }
      throw new UnknownRefError("main");
    },

    async mergeBase(a, b) {
      try {
        return (await git(root, ["merge-base", "--end-of-options", a, b])).trim();
      } catch (error) {
        // git merge-base exits 1 with no output when the two commits share no history.
        if (error instanceof DiffsenseError) throw error;
        if ((error as GitFailure).code === 1) return null;
        throw new UnknownRefError(`${a}...${b}`);
      }
    },

    async changedFiles(base, head) {
      const raw = await git(root, ["diff", "--name-status", "-M", "-z", "--end-of-options", base, head]);
      return parseNameStatus(raw);
    },

    async show(ref, path) {
      try {
        return await git(root, ["show", "--end-of-options", `${ref}:${path}`]);
      } catch (error) {
        if (isPathAbsentFailure(error)) return null;
        throw error;
      }
    },

    async listTree(ref) {
      return parseTree(await git(root, ["ls-tree", "-r", "-l", "-z", "--full-tree", "--end-of-options", ref]));
    },

    async readBlobs(objects) {
      const unique = [...new Set(objects)];
      if (unique.length === 0) return new Map();
      return parseBatch(await runGitWithInput(root, ["cat-file", "--batch"], `${unique.join("\n")}\n`, timeoutMs));
    },
  };
}
