import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { lines, checkoutRepo } from "./helpers/fixture.js";
import { writeFileAtomic } from "../src/atomic.js";
import { makeRepo } from "./helpers/repo.js";

const execFileAsync = promisify(execFile);
const CLI_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const MAIN = join(CLI_DIR, "dist", "main.js");

interface Result { code: number; stdout: string; stderr: string }

async function cli(args: string[], cwd: string, env: Record<string, string> = {}): Promise<Result> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [MAIN, ...args], {
      cwd,
      env: { ...process.env, NO_COLOR: "", ...env },
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code: number; stdout: string; stderr: string };
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  }
}

const HEADINGS = ["Changed units", "Changed calls", "Outside services", "Data", "Contracts", "Unrecognised"];

describe("diffsense", () => {
  test("report --format json prints a Report with schema 1 and returns 0", async () => {
    const { dir } = await checkoutRepo();
    const result = await cli(["report", "--format", "json"], dir);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.endsWith("\n")).toBe(true);
    const report = JSON.parse(result.stdout);
    expect(report.schema).toBe(1);
    expect(result.stdout).toBe(`${JSON.stringify(report, null, 2)}\n`);
  });

  test("report text has the six section headings in order", async () => {
    const { dir, shas } = await checkoutRepo();
    const result = await cli([], dir);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`DIFFSENSE  ${dir.split("/").pop()}  ${shas[0]!.slice(0, 7)}..${shas[1]!.slice(0, 7)}`);
    const positions = HEADINGS.map((h) => result.stdout.search(new RegExp(`^${h} \\(\\d+`, "m")));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  test("text shows certainty as words and uses no colour codes when piped", async () => {
    const { dir } = await checkoutRepo();
    const result = await cli(["calls"], dir);
    expect(result.stdout).toMatch(/\+ routes\.py::start_checkout -> repo\.py::OrdersRepo\.save\s+\(confirmed\)/);
    expect(result.stdout).not.toContain("\u001b[");
  });

  test("services prints only the Outside services section", async () => {
    const { dir } = await checkoutRepo();
    const result = await cli(["services"], dir);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^Outside services \(\d+/m);
    for (const other of HEADINGS.filter((h) => h !== "Outside services")) {
      expect(result.stdout).not.toContain(`${other} (`);
    }
    expect(result.stdout).not.toContain("DIFFSENSE");
  });

  test("a guard chain is printed after 'when:'", async () => {
    const { dir } = await checkoutRepo();
    const result = await cli(["services"], dir);
    expect(result.stdout).toContain('POST "/charges/void"  when: if r.status_code != 200');
  });

  test("--out writes the file and prints nothing on stdout", async () => {
    const { dir } = await checkoutRepo();
    const out = join(tmpdir(), `diffsense-out-${process.pid}.json`);
    const result = await cli(["--format", "json", "--out", out], dir);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(JSON.parse(await readFile(out, "utf8")).schema).toBe(1);
  });

  test("an unknown base ref returns 2 and names the ref on stderr", async () => {
    const { dir } = await checkoutRepo();
    const result = await cli(["--base", "nope"], dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("nope");
    expect(result.stdout).toBe("");
  });

  test("a folder that is not a git repo returns 2", async () => {
    const result = await cli([], tmpdir());
    expect(result.code).toBe(2);
    expect(result.stderr).not.toBe("");
  });

  test("--fail-on unrecognised returns 1 for a parse error, 0 for none, and ignores unsupported languages", async () => {
    const clean = await checkoutRepo();
    expect((await cli(["--fail-on", "unrecognised"], clean.dir)).code).toBe(0);

    const broken = await makeRepo([{ "a.py": lines("def f():", "    return 1") }, { "a.py": lines("def f(:", "    return 1") }]);
    const failing = await cli(["--fail-on", "unrecognised"], broken.dir);
    expect(failing.code).toBe(1);
    expect(failing.stdout).toMatch(/a\.py:\d+ {2}parse-error/);

    const docs = await makeRepo([{ "README.md": "one\n" }, { "README.md": "two\n" }]);
    const readme = await cli(["--fail-on", "unrecognised"], docs.dir);
    expect(readme.code).toBe(0);
    expect(readme.stdout).toContain("README.md:0  unsupported-language");
  });

  test("--fail-on unrecognised ignores a removed construct and a file outside the change", async () => {
    const helper = lines("def fetch(session, url):", "    return session.get(url)");
    const removed = await makeRepo([{ "m.py": lines("X = 1", helper) }, { "m.py": lines("X = 1") }]);
    const result = await cli(["--fail-on", "unrecognised"], removed.dir);
    expect(result.stdout).toMatch(/base {2}m\.py:3 {2}client-call/);
    expect(result.code).toBe(0);

    const unchanged = await makeRepo([{ "bad.py": lines("def f(:"), "m.py": lines("X = 1") }, { "m.py": lines("X = 2") }]);
    const outside = await cli(["--fail-on", "unrecognised"], unchanged.dir);
    expect(outside.stdout).toContain("(file not in the change)");
    expect(outside.code).toBe(0);
  });

  test("a setup-file base that points at the reviewed commit exits 2 and says to pass --base", async () => {
    const repo = await makeRepo([{ "m.py": lines("X = 1") }, { "m.py": lines("X = 2"), ".diffsense.yml": "base: feature\n" }]);
    const result = await cli([], repo.dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--base");
    expect((await cli(["--base", "main"], repo.dir)).code).toBe(0);
  });

  test("a changed setup file counts for --fail-on unrecognised", async () => {
    const repo = await makeRepo([{ "m.py": lines("X = 1") }, { ".diffsense.yml": "entry_points: []\n" }]);
    const result = await cli(["--fail-on", "unrecognised"], repo.dir);
    expect(result.stdout).toContain("config-changed");
    expect(result.code).toBe(1);
  });

  test("too many files returns 2 and suggests --path", async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 501; i++) many[`pkg/f${i}.py`] = `X = ${i}\n`;
    const { dir } = await makeRepo([{ "keep.py": "A = 1\n" }, many]);
    const result = await cli([], dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--path");
    const narrowed = await cli(["--path", "pkg/f1"], dir);
    expect(narrowed.code).toBe(0);
  });

  test("explain returns 2 with the not-yet notice", async () => {
    const { dir } = await checkoutRepo();
    for (const command of ["explain", "tests", "trace"]) {
      const result = await cli([command], dir);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("Not available yet: planned for a later version.");
    }
    const untested = await cli(["--fail-on", "untested"], dir);
    expect(untested.code).toBe(2);
    expect(untested.stderr).toContain("Not available yet: planned for a later version.");
  });

  test("markdown output has a table under '## Data'", async () => {
    const { dir } = await checkoutRepo();
    const result = await cli(["--format", "md"], dir);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^## Data\n\n\| .* \|\n\| ?-+/m);
    expect(result.stdout).toContain("shipped_at");
  });

  test("--config reads the setup file from disk, and a missing file is an input error", async () => {
    const { dir } = await checkoutRepo();
    const config = join(tmpdir(), `diffsense-config-${process.pid}.yml`);
    await writeFile(config, lines("services:", "  - name: PaymentsGateway", "    wrappers: [http_post]"));
    expect((await cli(["--config", config], dir)).code).toBe(0);
    const missing = await cli(["--config", join(tmpdir(), "no-such-diffsense.yml")], dir);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("no-such-diffsense.yml");
  });

  test("usage errors return 2; --help and --version return 0", async () => {
    const { dir } = await checkoutRepo();
    expect((await cli(["--format", "xml"], dir)).code).toBe(2);
    expect((await cli(["--bogus"], dir)).code).toBe(2);
    expect((await cli(["frobnicate"], dir)).code).toBe(2);
    const help = await cli(["--help"], dir);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("--fail-on");
    expect(help.stdout).toContain("unsupported-language");
    expect((await cli(["--version"], dir)).stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
  });

  test("a base taken from the setup file is the first line in text and markdown and does not fail --fail-on", async () => {
    const { dir, shas } = await makeRepo([
      { "a.py": "X = 1\n", ".diffsense.yml": "base: main\n" },
      { "a.py": "X = 2\n" },
    ]);
    const note = `Note: base "main" (${shas[0]!.slice(0, 7)}) was taken from the setup file of the reviewed commit`;
    const text = await cli(["--head", "feature", "--fail-on", "unrecognised"], dir);
    expect(text.code).toBe(0);
    expect(text.stdout.split("\n")[0]).toBe(note);
    const md = await cli(["--head", "feature", "--format", "md"], dir);
    expect(md.stdout.split("\n")[0]).toBe(note);
    const json = JSON.parse((await cli(["--head", "feature", "--format", "json"], dir)).stdout);
    expect(json.base_source).toEqual({ from: "reviewed-commit", ref: "main", sha: shas[0] });
    expect(json.unrecognised).toEqual([]);
    expect((await cli(["services", "--head", "feature"], dir)).stdout.split("\n")[0]).toBe(note);
  });

  test("a base taken from the setup file given with --config is the first line and does not fail --fail-on", async () => {
    const { dir, shas } = await makeRepo([{ "a.py": "X = 1\n" }, { "a.py": "X = 2\n" }]);
    const config = join(await mkdtemp(join(tmpdir(), "diffsense-config-")), "setup.yml");
    await writeFile(config, "base: main\n");
    const result = await cli(["--head", "feature", "--config", config, "--fail-on", "unrecognised"], dir);
    expect(result.code).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe(`Note: base "main" (${shas[0]!.slice(0, 7)}) was taken from the setup file given with --config`);
  });

  test("a bad setup file is an input error, printed as is (not as a crash)", async () => {
    const { dir } = await makeRepo([
      { "a.py": "A = 1\n" },
      { ".diffsense.yml": "bogus: 1\n", "a.py": "A = 2\n" },
    ]);
    const result = await cli(["--base", "main", "--head", "feature"], dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe('unknown key "bogus" in .diffsense.yml\n');
  });

  test("the command and --fail-on are checked before anything is read; --help wins over a bad command", async () => {
    const notARepo = await mkdtemp(join(tmpdir(), "diffsense-norepo-"));
    const unknown = await cli(["frobnicate"], notARepo);
    expect(unknown).toMatchObject({ code: 2, stderr: 'Unknown command: frobnicate\nRun "diffsense --help" for usage.\n' });
    const badFailOn = await cli(["--fail-on", "everything"], notARepo);
    expect(badFailOn.stderr).toBe('Unknown --fail-on value: everything (use "unrecognised")\nRun "diffsense --help" for usage.\n');
    const unknownFlag = await cli(["--bogus"], notARepo);
    expect(unknownFlag.code).toBe(2);
    expect(unknownFlag.stderr).toMatch(/^Unknown option '--bogus'.*\nRun "diffsense --help" for usage\.\n$/);
    expect((await cli(["trace"], notARepo)).stderr).toBe("Not available yet: planned for a later version.\n");
    expect((await cli(["frobnicate", "--help"], notARepo)).code).toBe(0);
    const helpAfterBadFormat = await cli(["--format", "xml", "--help"], notARepo);
    expect(helpAfterBadFormat.code).toBe(0);
    expect(helpAfterBadFormat.stdout).toContain("Usage: diffsense");
    expect((await cli(["--format", "xml", "--version"], notARepo)).stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
  });

  test("an error shows a stack trace only with --verbose", async () => {
    const { dir } = await checkoutRepo();
    const quiet = await cli(["--base", "nope"], dir);
    expect(quiet.stderr).not.toContain("    at ");
    const verbose = await cli(["--base", "nope", "--verbose"], dir);
    expect(verbose.stderr).toContain("    at ");
  });

  test("escape bytes from a repo's setup file never reach stderr", async () => {
    const { dir } = await makeRepo([
      { "a.py": "A = 1\n" },
      { ".diffsense.yml": 'base: "zz\\x1b[31mevil\\x07"\n', "a.py": "A = 2\n" },
    ]);
    const result = await cli(["--head", "feature"], dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("zz\\x1b[31mevil\\x07");
    expect(result.stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  });

  test("escape bytes from command line values never reach stderr", async () => {
    const { dir } = await checkoutRepo();
    const esc = String.fromCharCode(0x1b);
    for (const args of [["--base", `zz${esc}[31m`], ["--base", `zz${esc}[31m`, "--verbose"], [`bad${esc}cmd`], ["--format", `x${esc}y`], ["a", `b${esc}`], ["--fail-on", `x${esc}`]]) {
      const result = await cli(args, dir);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stderr, args.join(" ")).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    }
  });

  test("a repeated scalar flag is a usage error", async () => {
    const { dir } = await checkoutRepo();
    for (const flag of ["--base", "--head", "--format", "--out", "--config", "--fail-on"]) {
      const result = await cli([flag, "x", flag, "y"], dir);
      expect(result.code, flag).toBe(2);
      expect(result.stderr, flag).toContain(flag);
    }
  });

  test("--config pointing at a folder is a usage error", async () => {
    const { dir } = await checkoutRepo();
    const result = await cli(["--config", tmpdir()], dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Cannot read config file");
  });

  test("two histories with nothing in common give a clear message and exit 2", async () => {
    const { dir } = await checkoutRepo();
    await execFileAsync("git", ["checkout", "--orphan", "other"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.name=T", "-c", "user.email=t@e.x", "commit", "--allow-empty", "-m", "x"], { cwd: dir });
    const result = await cli(["--base", "main", "--head", "other"], dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^main \([0-9a-f]{7}, given with --base\) and other \([0-9a-f]{7}\) both exist but share no history/);
    expect(result.stderr).toContain("--base");
  });

  test("a setup file whose base shares no history with head is named in the message", async () => {
    const { dir } = await checkoutRepo();
    await execFileAsync("git", ["checkout", "--orphan", "other"], { cwd: dir });
    await writeFile(join(dir, ".diffsense.yml"), "base: main\n");
    await execFileAsync("git", ["add", ".diffsense.yml"], { cwd: dir });
    await execFileAsync("git", ["-c", "user.name=T", "-c", "user.email=t@e.x", "commit", "-m", "x"], { cwd: dir });
    const result = await cli(["--head", "other"], dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^main \([0-9a-f]{7}, named in the setup file\) and other \([0-9a-f]{7}\) both exist but share no history/);
    expect(result.stderr).not.toContain("default base");
  });

  test("a file name with a newline prints on one line in text output", async () => {
    const { dir } = await makeRepo([{ "a.py": "A = 1\n" }, { "nl\nname.py": "def f(:\n  pass\n" }]);
    const result = await cli([], dir);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("nl\\nname.py");
    expect(result.stdout.split("\n").filter((l) => l.includes("name.py"))).toHaveLength(1);
  });

  test("a reader that closes the pipe early ends the run quietly with code 0", async () => {
    const files: Record<string, string> = { "keep.py": "A = 1\n" };
    const changed: Record<string, string> = {};
    for (let i = 0; i < 400; i++) changed[`${"d".repeat(120)}/m${i}.py`] = `def f${i}(x):\n    return x + ${i}\n`;
    const { dir } = await makeRepo([files, changed]);
    const child = spawn(process.execPath, [MAIN, "--format", "json"], { cwd: dir });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdout.once("data", () => child.stdout.destroy());
    const code = await new Promise<number | null>((done) => child.on("close", done));
    expect(stderr).toBe("");
    expect(code).toBe(0);
  }, 30_000);
});

describe("writeFileAtomic", () => {
  test("replaces the file and leaves no temporary file", async () => {
    const folder = await mkdtemp(join(tmpdir(), "diffsense-atomic-"));
    const target = join(folder, "out.txt");
    await writeFile(target, "old");
    await writeFileAtomic(target, "new");
    expect(await readFile(target, "utf8")).toBe("new");
    expect(await readdir(folder)).toEqual(["out.txt"]);
  });

  test("a failed write leaves the previous content and no temporary file", async () => {
    const folder = await mkdtemp(join(tmpdir(), "diffsense-atomic-"));
    const target = join(folder, "out");
    await mkdir(target);
    await writeFile(join(target, "keep.txt"), "old");
    const failure = await writeFileAtomic(target, "new").catch((error: Error) => error);
    expect((failure as Error).message).toContain(target);
    expect((failure as Error).message).not.toContain(".tmp");
    expect(await readFile(join(target, "keep.txt"), "utf8")).toBe("old");
    expect(await readdir(folder)).toEqual(["out"]);
  });
});
