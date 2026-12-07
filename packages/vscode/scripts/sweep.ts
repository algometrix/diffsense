// Runs the extension's own code paths (git, engine bundle, trees, stops, call graphs) on real repositories, without
// VS Code, and checks rules that must hold for every change. It only reads the repositories.
// Run: npm run sweep -w packages/vscode -- <output.json> <repo> [<repo> ...]
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Report } from "../../engine/src/report.js";
import { changedFiles, commitOf, resolveBase, type ChangedFile } from "../src/git.js";
import { buildFileList, buildReview, changeStops, fileStops } from "../src/review.js";
import { EngineReportSource, parseReport } from "../src/source.js";
import { buildTree, callGraphTree, type TreeNode } from "../src/tree.js";

const COMMITS_PER_REPO = 25;
const BRANCHES_PER_REPO = 6;

interface Case { repo: string; name: string; base: string; head: string | null }
interface Result {
  repo: string; case: string; base?: string; head?: string | null; ms?: number; problems: string[];
  files?: number; python?: number; units?: number; edges?: Record<string, number>; unread?: Record<string, number>;
  services?: number; routes?: number; tables?: string[]; contracts?: Record<string, number>;
}

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
}
const lines = (text: string): string[] => text.split("\n").filter((line) => line !== "");

function tally(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

async function casesOf(repo: string, problems: Result[]): Promise<Case[]> {
  const cases: Case[] = [];
  const fail = (name: string, error: unknown): void => {
    problems.push({ repo, case: name, problems: [`base: ${(error as Error).message.split("\n")[0]}`] });
  };
  // What the extension does when the folder is opened: the code on disk against the automatic base.
  try {
    cases.push({ repo, name: "checked-out", base: await resolveBase(repo, "", await commitOf(repo, "HEAD")), head: null });
  } catch (error) { fail("checked-out", error); }
  for (const branch of lines(git(repo, "for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads")).slice(0, BRANCHES_PER_REPO)) {
    try {
      const head = await commitOf(repo, branch);
      cases.push({ repo, name: branch, base: await resolveBase(repo, "", head), head });
    } catch (error) { fail(branch, error); }
  }
  const trunk = git(repo, "rev-parse", "--abbrev-ref", "origin/HEAD").trim();
  for (const sha of lines(git(repo, "log", "--first-parent", "--min-parents=1", `-${COMMITS_PER_REPO}`, "--format=%H", trunk, "--", "*.py"))) {
    cases.push({ repo, name: `commit ${sha.slice(0, 9)}`, base: git(repo, "rev-parse", `${sha}^1`).trim(), head: sha });
  }
  return cases.filter((c) => c.base !== c.head);
}

function walk(nodes: TreeNode[], visit: (node: TreeNode) => void): void {
  for (const node of nodes) { visit(node); walk(node.children, visit); }
}

/** VS Code refuses to draw a tree in which two rows have the same id. */
function duplicateIds(view: string, roots: TreeNode[]): string[] {
  const ids: string[] = [];
  walk(roots, (node) => ids.push(node.id));
  return Object.entries(tally(ids)).filter(([, n]) => n > 1).slice(0, 3).map(([id, n]) => `${view}: id drawn ${n} times: ${id}`);
}

function checkFiles(c: Case, files: ChangedFile[]): string[] {
  const range = c.head === null ? [c.base] : [c.base, c.head];
  const expected = lines(git(c.repo, "-c", "core.quotePath=false", "diff", "--name-only", "-M", ...range)).length;
  if (files.length < expected) return [`files: git lists ${expected}, the extension ${files.length}`];
  if (c.head === null) return [];
  return files.filter((file) => file.hunks.length > 0 && rebuilt(c.repo, c.base, file).trimEnd() !== textAt(c.repo, c.head!, file.path).trimEnd())
    .map((file) => `hunks: the changed lines of ${file.path} do not turn the old text into the new one`);
}

function textAt(repo: string, commit: string, path: string): string {
  try { return git(repo, "show", `${commit}:${path}`); } catch { return ""; }
}

/** The old text with every changed block applied: it must be the new text. */
function rebuilt(repo: string, base: string, file: ChangedFile): string {
  const text = file.status === "added" ? [] : textAt(repo, base, file.oldPath).split("\n");
  for (const hunk of [...file.hunks].reverse()) {
    text.splice(hunk.oldLines.length > 0 ? hunk.oldStart - 1 : hunk.oldStart, hunk.oldLines.length, ...hunk.newLines);
  }
  return text.join("\n");
}

/** Whether Python itself reads the file; then a parse error is a fault of the engine. */
function isValidPython(text: string): boolean {
  try {
    execFileSync("python3", ["-I", "-W", "ignore", "-c", "import ast, sys; ast.parse(sys.stdin.buffer.read())"], { input: text, stdio: ["pipe", "ignore", "ignore"] });
    return true;
  } catch { return false; }
}

/** Every row must open a line that exists, on the base or the reviewed side. */
function checkLocations(c: Case, head: string, view: string, roots: TreeNode[], lengths: Map<string, number>): string[] {
  const lengthOf = (commit: string, file: string): number => {
    const key = `${commit}:${file}`;
    if (!lengths.has(key)) {
      let length = -1;
      try { length = git(c.repo, "show", key).split("\n").length; } catch { /* not at this commit */ }
      lengths.set(key, length);
    }
    return lengths.get(key)!;
  };
  const problems = new Set<string>();
  walk(roots, ({ id, location }) => {
    if (!location) return;
    const longest = Math.max(lengthOf(c.base, location.file), lengthOf(head, location.file));
    if (longest < 0) problems.add(`${view}: row ${id} opens a missing file ${location.file}`);
    else if (location.line > longest + 1) problems.add(`${view}: row ${id} opens ${location.file}:${location.line}, which has ${longest} lines`);
  });
  return [...problems].slice(0, 3);
}

/** A changed Python file must be in the report: as a changed unit, or as something the engine could not read. */
function checkCoverage(files: ChangedFile[], report: Report): string[] {
  const seen = new Set([...report.units.map((unit) => unit.file), ...report.unrecognised.map((item) => item.file)]);
  return files
    .filter((file) => file.path.endsWith(".py") && file.hunks.length > 0 && !seen.has(file.path) && !seen.has(file.oldPath))
    .map((file) => `coverage: ${file.path} changed and is nowhere in the report`);
}

async function runCase(c: Case, engine: EngineReportSource): Promise<Result> {
  const result: Result = { repo: basename(c.repo), case: c.name, base: c.base, head: c.head, problems: [] };
  const { problems } = result;
  try {
    const files = await changedFiles(c.repo, c.base, c.head);
    result.files = files.length;
    result.python = files.filter((file) => file.path.endsWith(".py")).length;
    problems.push(...checkFiles(c, files), ...duplicateIds("files", buildFileList(files, "x")));
    fileStops(files);
    const head = c.head ?? (await commitOf(c.repo, "HEAD"));
    if (head === c.base) return result;
    const start = performance.now();
    const report = await engine.load(c.repo, c.base, head);
    result.ms = Math.round(performance.now() - start);
    parseReport(JSON.parse(JSON.stringify(report)));
    result.units = report.units.length;
    result.edges = tally(report.call_edges.map((edge) => edge.certainty));
    result.unread = tally(report.unrecognised.map((item) => item.reason));
    result.services = report.services.length;
    result.routes = report.service_routes.length;
    result.tables = report.data.map((change) => change.table);
    result.contracts = tally(report.contracts.map((contract) => contract.kind));
    for (const item of report.unrecognised) {
      const misread = item.reason === "parse-error" && item.in_change && isValidPython(textAt(c.repo, item.side === "base" ? c.base : head, item.file));
      if (item.reason === "extract-error" || misread) problems.push(`${item.reason}: ${item.side} ${item.file}:${item.line} ${item.text}`);
    }
    if (c.head !== null) problems.push(...checkCoverage(files, report));
    const lengths = new Map<string, number>();
    const views: [string, TreeNode[]][] = [
      ["files+report", buildFileList(files, "x", report)],
      ["review", buildReview(report, files)],
      ["details", buildTree(report)],
    ];
    for (const [view, roots] of views) {
      problems.push(...duplicateIds(view, roots));
      if (c.head !== null) problems.push(...checkLocations(c, head, view, roots, lengths));
    }
    changeStops(report, files);
    for (const unit of report.units) problems.push(...duplicateIds(`graph of ${unit.id}`, callGraphTree(report, unit.id)));
  } catch (error) {
    problems.push(`threw: ${(error as Error).name}: ${(error as Error).message.split("\n")[0]}`);
  }
  return result;
}

const [out, ...repos] = process.argv.slice(2);
if (!out || repos.length === 0) {
  console.error("usage: sweep <output.json> <repo> [<repo> ...]");
  process.exit(2);
}
const engine = new EngineReportSource(join(import.meta.dirname, ".."));
const results: Result[] = [];
for (const repo of repos) {
  const before = results.length;
  for (const c of await casesOf(repo, results)) results.push(await runCase(c, engine));
  const own = results.slice(before);
  const slowest = Math.max(0, ...own.map((r) => r.ms ?? 0));
  console.log(`${repo}: ${own.length} cases, ${own.filter((r) => r.problems.length > 0).length} with problems, slowest ${slowest} ms`);
}
writeFileSync(out, JSON.stringify(results, null, 1));
const bad = results.filter((r) => r.problems.length > 0);
console.log(`total: ${results.length} cases, ${bad.length} with problems`);
process.exit(bad.length > 0 ? 1 : 0);
