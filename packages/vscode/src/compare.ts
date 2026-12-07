// Side-by-side compare of one file: the base commit on the left, the reviewed code on the right.
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import { fileAt, isCommitId, shortCommit, type ChangedFile } from "./git.js";
import { analysedLineOf, placeLine } from "./relocate.js";
import type { ReadCommitFile } from "./commitFiles.js";

const SCHEME = "diffsense";

/** What is compared: two commits of one repo. `head` is null when the right side is the code on disk. */
export interface Comparison {
  repoRoot: string;
  base: string;
  head: string | null;
  /**
   * The commit whose code the report's line numbers describe: `head`, or the commit checked out when the analysis
   * started. Null when a report from a file names no commit.
   */
  analysed: string | null;
  /** Shown in titles: a branch name, or "working tree". */
  headName: string;
  files: ChangedFile[];
}

type Side = "base" | "head";

interface CommitFile {
  repoRoot: string;
  /** Empty for a file that does not exist on this side. */
  commit: string;
  file: string;
  side: Side;
}

function commitUri(target: CommitFile): vscode.Uri {
  return vscode.Uri.from({ scheme: SCHEME, path: `/${target.file}`, query: JSON.stringify(target) });
}

/** Serves a file as it was at a commit. A file that does not exist there is served as empty text. */
class CommitContentProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { repoRoot, commit, file } = JSON.parse(uri.query) as CommitFile;
    return commit === "" ? "" : fileAt(repoRoot, commit, file);
  }
}

export function registerCommitContent(): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(SCHEME, new CommitContentProvider());
}

function rightSide(comparison: Comparison, file: string, deleted: boolean): vscode.Uri {
  const { repoRoot, head } = comparison;
  if (deleted) return commitUri({ repoRoot, commit: "", file, side: "head" });
  if (head !== null) return commitUri({ repoRoot, commit: head, file, side: "head" });
  const onDisk = join(repoRoot, file);
  return existsSync(onDisk) ? vscode.Uri.file(onDisk) : commitUri({ repoRoot, commit: "", file, side: "head" });
}

/** Where a line of the analysed code is shown: on the right side as asked (maybe at another line), or, when the code is gone, in the analysed commit. */
type Target = { kind: "here"; uri: vscode.Uri; line: number } | { kind: "asAnalysed"; uri: vscode.Uri; line: number; commit: string };

/**
 * The analysed line in the code on disk. Commits or edits made after the analysis move the code, so the line is
 * looked up by its text; when it is gone, the analysed commit is shown instead, so a click never lands on other code.
 */
async function target(comparison: Comparison, file: string, line: number, right: vscode.Uri): Promise<Target> {
  const { repoRoot, analysed } = comparison;
  if (right.scheme !== "file" || analysed === null) return { kind: "here", uri: right, line };
  const [then, now] = await Promise.all([fileAt(repoRoot, analysed, file), textOf(right)]);
  const placed = placeLine(then, now, line);
  if (placed.kind === "here") return { kind: "here", uri: right, line: placed.line };
  return { kind: "asAnalysed", uri: commitUri({ repoRoot, commit: analysed, file, side: "head" }), line, commit: analysed };
}

/** The text an editor would show, unsaved edits included. */
const textOf = async (uri: vscode.Uri): Promise<string> => (await vscode.workspace.openTextDocument(uri)).getText();

const at = (line: number): vscode.Range => new vscode.Range(Math.max(0, line - 1), 0, Math.max(0, line - 1), 0);

function sayShownAsAnalysed(file: string, commit: string): void {
  const message = `Diffsense: this code in ${file} changed after the analysis, so it is shown as analysed (${shortCommit(commit)}). Refresh to analyse the new code.`;
  void vscode.window.showInformationMessage(message);
}

/**
 * The line of the analysed code that line `line` of `document` stands for, so that a report can be asked about the
 * code under the cursor. Undefined when the document's code is not in the analysed commit.
 */
export async function analysedLine(
  comparison: Comparison, document: vscode.TextDocument, file: string, line: number, read: ReadCommitFile = fileAt,
): Promise<number | undefined> {
  if (document.uri.scheme !== "file" || comparison.analysed === null) return line;
  return analysedLineOf(document.getText(), await read(comparison.repoRoot, comparison.analysed, file), line);
}

/** Opens `file` alone, as the reviewed version shows it, at `line` of the analysed code. */
export async function openSource(comparison: Comparison, file: string, line: number): Promise<void> {
  const isDeleted = comparison.files.find((changed) => changed.path === file)?.status === "deleted";
  await showAlone(comparison, file, line, rightSide(comparison, file, isDeleted));
}

/**
 * Opens `file` with the base version on the left and the reviewed version on the right, at `line` of the analysed
 * code. Without a usable base commit it opens the file alone.
 */
export async function openCompare(comparison: Comparison, file: string, line: number): Promise<void> {
  const { repoRoot, base } = comparison;
  if (!isCommitId(base)) {
    await showAlone(comparison, file, line, vscode.Uri.file(join(repoRoot, file)));
    return;
  }
  const entry = comparison.files.find((changed) => changed.path === file);
  if (!entry && comparison.files.length > 0) {
    // A caller in a file the change does not touch: both sides are equal, so there is nothing to compare.
    const unchanged = comparison.head === null ? vscode.Uri.file(join(repoRoot, file)) : commitUri({ repoRoot, commit: comparison.head, file, side: "head" });
    await showAlone(comparison, file, line, unchanged);
    return;
  }
  const left = commitUri({ repoRoot, commit: entry?.status === "added" ? "" : base, file: entry?.oldPath ?? file, side: "base" });
  const shown = await target(comparison, file, line, rightSide(comparison, file, entry?.status === "deleted"));
  if (shown.kind === "asAnalysed") sayShownAsAnalysed(file, shown.commit);
  const headName = shown.kind === "asAnalysed" ? shortCommit(shown.commit) : comparison.headName;
  const title = `${file} (${shortCommit(base)} ↔ ${headName})`;
  await vscode.commands.executeCommand("vscode.diff", left, shown.uri, title, { selection: at(shown.line) });
}

async function showAlone(comparison: Comparison, file: string, line: number, uri: vscode.Uri): Promise<void> {
  const shown = await target(comparison, file, line, uri);
  if (shown.kind === "asAnalysed") sayShownAsAnalysed(file, shown.commit);
  await vscode.window.showTextDocument(shown.uri, { selection: at(shown.line) });
}

/** True for the tab of a compare this extension opened: its left side is a file at the base commit. */
export function isCompareTab(input: unknown): boolean {
  return input instanceof vscode.TabInputTextDiff && input.original.scheme === SCHEME;
}

/** The repo-relative file and the side an editor shows, or undefined for a document outside the repo. */
export function sideOf(uri: vscode.Uri, repoRoot: string): { file: string; side: Side } | undefined {
  if (uri.scheme === SCHEME) {
    const { file, side } = JSON.parse(uri.query) as CommitFile;
    return { file, side };
  }
  const prefix = `${repoRoot}/`;
  if (uri.scheme !== "file" || !uri.fsPath.startsWith(prefix)) return undefined;
  return { file: uri.fsPath.slice(prefix.length), side: "head" };
}
