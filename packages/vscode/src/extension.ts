import { dirname, join } from "node:path";
import * as vscode from "vscode";
import { analysedLine, isCompareTab, openCompare, openSource, registerCommitContent, sideOf, type Comparison } from "./compare.js";
import { changedFiles, commitOf, currentBranch, defaultBranch, fileAt, gitDirs, isCommitId, shortCommit, localBranches, repoRootOf, resolveBase, type ChangedFile } from "./git.js";
import { cachedFileReader } from "./commitFiles.js";
import { ChangeHoverProvider, CursorStatus, unitAtLine, type ReviewedBranch } from "./editorGlance.js";
import { FILTER_HINTS, FILTER_LABELS, FilterStore, toggled } from "./filters.js";
import { viewDescription } from "./glance.js";
import { reviewTools } from "./reviewTools.js";
import { FILTERS, type Filter } from "./insights.js";
import { ChangeLensProvider } from "./lens.js";
import { overviewModel, shouldOpenOverview, type OverviewModel } from "./overview.js";
import type { OverviewAction } from "./overviewPage.js";
import { OverviewPanel } from "./overviewPanel.js";
import { applyEdit, nextUnreviewed, parseMarkRequest, reconcile, ReviewStore, withReviewBoxes, type MarksEdit, type MarkTarget } from "./reviewState.js";
import { reviewNow, reviewSession, type ReviewNow, type ReviewSession } from "./reviewSession.js";
import { branchSummary } from "./summary.js";
import { buildFileList, buildReview, changeStops, fileStops, shortName, type ChangeStop } from "./review.js";
import { randomBytes } from "node:crypto";
import { buildCallGraph } from "./callGraph.js";
import { callGraphPage, type CallGraphPage } from "./callGraphPage.js";
import { editorCallGraph } from "./editorCalls.js";
import { functionCode, type CodeLine } from "./lineDiff.js";
import { registerRowColors } from "./rowColors.js";
import { EngineReportSource, FileReportSource, type ReportSource } from "./source.js";
import { buildTree, callGraphTree, isModuleLevel, node, unitAt, type SourceLocation, type TreeNode } from "./tree.js";
import { DiffsenseProvider } from "./treeProvider.js";
import type { Report, ReportUnit } from "../../engine/src/report.js";

const VIEW_ID = "diffsense.tree";
const GRAPH_VIEW_ID = "diffsense.callGraph";
const DETAILS_HINT = "The full report appears here after a comparison is loaded.";
const GRAPH_HINT = "Right-click a function in the editor or in the Changes list, then 'Diffsense: Show call graph'.";
const NOT_A_REPO = "This folder is not in a git repository. Open a repository, or open one of its files and refresh.";
const PICK_BRANCH = "diffsense.chooseBranch";
/** True while the active editor is a compare this extension opened; the keybinding of "mark reviewed" uses it. */
const IN_COMPARE_KEY = "diffsense.inCompare";
/** True while an analysis is loaded, so that buttons that need one show only then. */
const ANALYSED_KEY = "diffsense.analysed";
/** How long the status bar names the change a step opened. */
const STEP_MESSAGE_MS = 8000;
const OVERVIEW_SHOWN_PREFIX = "diffsense.overviewShown:";
const OPEN_OVERVIEW_SETTING = "overview.openAutomatically";



/**
 * What the engine says about a comparison. It reads commits only: `files` are the committed changes it is about,
 * and `uncommitted` counts the listed files whose text on disk is different.
 */
type Analysis =
  | { state: "running" }
  | { state: "ready"; report: Report; files: ChangedFile[]; uncommitted: number }
  | { state: "nothing-committed" }
  | { state: "failed"; why: string };

/** Where the graph in the panel came from: the report (about one of its units), or the editor's language server. */
type GraphShown = { source: "report"; unitId: string } | { source: "editor" };

/** What the views show: a comparison, and what the engine says about it. */
interface Loaded {
  comparison: Comparison;
  analysis: Analysis;
  /** The reviewed branch's name, "HEAD" when none is checked out: review marks are kept per branch. */
  branch: string;
}

const reportOf = (loaded: Loaded | undefined): Report | undefined =>
  loaded?.analysis.state === "ready" ? loaded.analysis.report : undefined;

/** The rows that stand for an analysis that cannot be shown. */
function analysisNote(analysis: Exclude<Analysis, { state: "ready" }>): TreeNode {
  switch (analysis.state) {
    case "running":
      return infoRow("analysis/wait", "Analysing the change...");
    case "nothing-committed":
      return infoRow("analysis/none", "Nothing is committed on this branch yet. The analysis reads committed code only.");
    case "failed":
      return infoRow("analysis/failed", `The analysis failed: ${analysis.why}`);
  }
}

/** files: the plain list of changed files, as git sees them. analysis: what the change does, from the engine. */
type Mode = "files" | "analysis";
const MODE_KEY = "diffsense.mode";

function infoRow(id: string, text: string, action?: string): TreeNode {
  return node(id, text, { ...(action ? { action, icon: { id: "arrow-right" } } : { icon: { id: "info" } }) });
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Diffsense");
  /** The repository the views are about; empty before the first load. */
  let root = "";
  const currentRoot = (): string => root;
  const changes = new DiffsenseProvider(currentRoot);
  const changesView = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: changes, manageCheckboxStateManually: true });
  const graph = new DiffsenseProvider();
  const graphView = vscode.window.createTreeView(GRAPH_VIEW_ID, { treeDataProvider: graph });
  const details = new DiffsenseProvider();
  const lenses = new ChangeLensProvider(currentRoot);
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  status.command = `${VIEW_ID}.focus`;
  const engine = new EngineReportSource(context.extensionPath);

  let source: ReportSource = engine;
  let loaded: Loaded | undefined;
  /** The base ref the user chose; undefined means where the reviewed branch left the default branch. */
  let baseOverride: string | undefined;
  /** The branch the user chose to review; undefined means the code that is checked out. */
  let headBranch: string | undefined;
  /** Index into the change stops of the one shown last; -1 before the first. */
  let stopIndex = -1;
  let mode: Mode = context.workspaceState.get<Mode>(MODE_KEY, "files");
  /** Stops the load that is running, so that a slow one that was overtaken does not draw over a newer one. */
  let running = new AbortController();
  const reviews = new ReviewStore(context.workspaceState);
  const filterStore = new FilterStore(context.workspaceState);
  /** Derived from the loaded report once; replaced when another report is loaded. */
  let session: ReviewSession | undefined;
  const readCommitFile = cachedFileReader();
  const overview = new OverviewPanel(onOverviewAction, logError);
  const cursorStatus = new CursorStatus(reviewedBranch, readCommitFile, logError);

  /** The session of the loaded report, made on first use after each analysis. */
  function currentSession(): ReviewSession | undefined {
    const report = reportOf(loaded);
    if (!loaded || !report) return undefined;
    if (session?.report !== report) session = reviewSession(report, loaded.comparison.repoRoot, loaded.branch);
    return session;
  }

  function reviewOf(current: ReviewSession): ReviewNow {
    return reviewNow(current, reviews.marks(current.branch), filterStore.active());
  }

  /** The review as last drawn; every change to marks or filters redraws, so it is never stale. */
  let review: { session: ReviewSession; now: ReviewNow } | undefined;

  /** Works the review out once per redraw, for the Changes list, the overview and the editor features. */
  function updateReview(): typeof review {
    const current = currentSession();
    review = current ? { session: current, now: reviewOf(current) } : undefined;
    return review;
  }

  const NOTHING_REVIEWED: ReadonlySet<string> = new Set();

  /** What the hover and the status bar item need; undefined while nothing is analysed. */
  function reviewedBranch(): ReviewedBranch | undefined {
    if (!loaded || !review) return undefined;
    const { session: current, now } = review;
    return { comparison: loaded.comparison, index: current.index, glances: current.glances, reviewed: now.reviewed, progress: now.progress };
  }

  /** `drawn` is the review just worked out by `updateReview`; undefined when nothing is analysed. */
  function show(rows: TreeNode[], statusText: string, drawn: typeof review): void {
    changes.set(rows);
    graph.set([infoRow("graph/hint", GRAPH_HINT)]);
    graphView.description = "";
    const report = reportOf(loaded);
    details.set(report ? buildTree(report) : [infoRow("details/hint", DETAILS_HINT)]);
    lenses.set(report);
    status.text = `$(git-compare) ${statusText}`;
    // Once there is an analysis, the status bar is the quickest way back to the overview.
    status.command = drawn ? "diffsense.openOverview" : `${VIEW_ID}.focus`;
    status.tooltip = drawn ? "Diffsense: open branch overview" : "Diffsense: show the changes";
    void vscode.commands.executeCommand("setContext", ANALYSED_KEY, drawn !== undefined);
    status.show();
    stopIndex = -1;
    changesView.description = drawn ? viewDescription(drawn.now.progress, drawn.now.hidden.size) : "";
    if (drawn) overview.update(overviewOf(drawn.session, drawn.now));
    cursorStatus.refresh();
  }

  /**
   * The repository of the open folder, or of the file in the editor when the folder holds several repositories
   * (or the window has several folders).
   */
  async function findRepoRoot(): Promise<string> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const shown = vscode.window.activeTextEditor?.document.uri;
    const folderOfShown = shown?.scheme === "file" ? vscode.workspace.getWorkspaceFolder(shown) : undefined;
    const candidates = [
      ...(folderOfShown ? [folderOfShown.uri.fsPath, dirname(shown!.fsPath)] : []),
      ...folders.map((folder) => folder.uri.fsPath),
    ];
    for (const folder of candidates) {
      const found = await repoRootOf(folder);
      if (found !== undefined) return found;
    }
    throw new Error(NOT_A_REPO);
  }

  /** Makes the open repository the current one. A branch and base chosen in another repository do not carry over. */
  async function enterRepo(): Promise<void> {
    const found = await findRepoRoot();
    if (found === root) return;
    root = found;
    headBranch = baseOverride = undefined;
    await watchCommits(found);
  }

  /** Git writes several files for one commit or rebase step; this long without a write means it is done. */
  const QUIET_BEFORE_REANALYSE_MS = 750;
  let commitWatch: vscode.Disposable | undefined;
  let commitTimer: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push({ dispose: () => { commitWatch?.dispose(); clearTimeout(commitTimer); } });

  /**
   * Analyses again when a commit, checkout or reset moves the reviewed branch: the old report's line numbers would
   * point at other code. A failed watch only costs the automatic refresh, so it is logged, not shown.
   */
  async function watchCommits(repoRoot: string): Promise<void> {
    try {
      const { own, shared } = await gitDirs(repoRoot);
      // Replaced only after the await, so two overlapping calls cannot leave a watcher nobody disposes.
      commitWatch?.dispose();
      const watchers = [
        vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(own), "HEAD")),
        vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(shared), "{packed-refs,refs/heads/**}")),
      ];
      for (const watcher of watchers) {
        for (const event of [watcher.onDidCreate, watcher.onDidChange, watcher.onDidDelete]) event(commitsMoved);
      }
      commitWatch = vscode.Disposable.from(...watchers);
    } catch (error) {
      commitWatch?.dispose();
      commitWatch = undefined;
      logError(error);
    }
  }

  /** Git writes several files for one commit or rebase step: wait until it is quiet, then look once. */
  function commitsMoved(): void {
    clearTimeout(commitTimer);
    commitTimer = setTimeout(() => void reanalyseIfMoved(), QUIET_BEFORE_REANALYSE_MS);
  }

  async function reanalyseIfMoved(): Promise<void> {
    const current = loaded;
    if (!current || source !== engine) return;
    const { analysed } = current.comparison;
    let now: string;
    try {
      now = await commitOf(root, headBranch ?? "HEAD");
    } catch (error) {
      logError(error);
      return;
    }
    if (now === analysed || loaded !== current) return;
    output.appendLine(`[${new Date().toISOString()}] ${headBranch ?? "HEAD"} moved from ${analysed === null ? "an unknown commit" : shortCommit(analysed)} to ${shortCommit(now)}; analysing again.`);
    await load();
  }

  async function comparisonFor(): Promise<Comparison & { analysed: string }> {
    const configured = baseOverride ?? vscode.workspace.getConfiguration("diffsense").get<string>("baseRef", "");
    const headCommit = await commitOf(root, headBranch ?? "HEAD");
    const base = await resolveBase(root, configured, headCommit);
    const head = headBranch === undefined ? null : headCommit;
    const files = await changedFiles(root, base, head);
    return { repoRoot: root, base, head, analysed: headCommit, headName: headBranch ?? "working tree", files };
  }

  async function nothingToCompare(base: string): Promise<TreeNode[]> {
    const branch = headBranch ?? (await currentBranch(root));
    return [
      infoRow("empty/why", `No changes: "${branch}" is the same as the base commit (${shortCommit(base)}).`),
      infoRow("empty/branch", "Pick a branch to compare with the base...", PICK_BRANCH),
      infoRow("empty/base", "Choose another base...", "diffsense.chooseBase"),
    ];
  }

  /** The plain file list has no engine data when the report came from a file: only the analysis can be shown. */
  const shownMode = (current: Loaded): Mode => (current.comparison.files.length === 0 ? "analysis" : mode);

  function render(current: Loaded): void {
    const { comparison, analysis } = current;
    const report = reportOf(current);
    const comparing = `${shortCommit(comparison.base)} compared with ${comparison.headName}`;
    const statusText = `${comparison.files.length} files changed${analysis.state === "running" ? " (analysing...)" : ""}`;
    const drawn = updateReview();
    const reviewed = drawn?.now.reviewed ?? NOTHING_REVIEWED;
    const tools = drawn ? reviewTools({ progress: drawn.now.progress, hidden: drawn.now.hidden.size }) : [];
    if (shownMode(current) === "files") {
      const more = analysis.state === "ready" ? infoRow("files/more", "What does this change do? Open the analysis...", "diffsense.showAnalysis") : analysisNote(analysis);
      show([...tools, ...withReviewBoxes([...buildFileList(comparison.files, comparing, report), more], reviewed)], statusText, drawn);
      return;
    }
    const back = infoRow("analysis/back", "Back to the plain list of changed files", "diffsense.showFiles");
    const rows = analysis.state === "ready" ? analysisRows(analysis, drawn?.now) : [analysisNote(analysis)];
    show([...tools, ...(comparison.files.length > 0 ? [back, ...rows] : rows)], statusText, drawn);
  }

  function analysisRows({ report, files, uncommitted }: Extract<Analysis, { state: "ready" }>, now: ReviewNow | undefined): TreeNode[] {
    const rows = withReviewBoxes(buildReview(report, files, now?.hidden), now?.reviewed ?? NOTHING_REVIEWED);
    if (uncommitted === 0) return rows;
    const note = `${uncommitted} ${uncommitted === 1 ? "file has" : "files have"} edits that are not committed. They are not in this analysis.`;
    return [infoRow("analysis/uncommitted", note), ...rows];
  }

  async function analyse(comparison: Comparison & { analysed: string }, signal: AbortSignal): Promise<Analysis> {
    try {
      const { analysed } = comparison;
      if (comparison.base === analysed) return { state: "nothing-committed" };
      const [report, files, uncommitted] = await Promise.all([
        source.load(root, comparison.base, analysed, signal),
        comparison.head === null ? changedFiles(root, comparison.base, analysed) : comparison.files,
        comparison.head === null ? changedFiles(root, analysed, null) : [],
      ]);
      return { state: "ready", report, files, uncommitted: uncommitted.length };
    } catch (error) {
      signal.throwIfAborted();
      logError(error);
      return { state: "failed", why: (error as Error).message };
    }
  }

  async function loadFromEngine(signal: AbortSignal): Promise<void> {
    const comparison = await comparisonFor();
    signal.throwIfAborted();
    if (comparison.files.length === 0) {
      loaded = undefined;
      show(await nothingToCompare(comparison.base), "Diffsense: no changes", updateReview());
      return;
    }
    const branch = headBranch ?? (await currentBranch(root));
    signal.throwIfAborted();
    loaded = { comparison, analysis: { state: "running" }, branch };
    render(loaded);
    // The file list is on screen; the engine reads the committed code, which takes longer.
    const analysis = await analyse(comparison, signal);
    signal.throwIfAborted();
    loaded = { comparison, analysis, branch };
    render(loaded);
  }

  async function loadFromFile(signal: AbortSignal): Promise<void> {
    const report = await source.load(root, undefined, "HEAD");
    signal.throwIfAborted();
    const base = isCommitId(report.base) ? report.base : "";
    loaded = {
      comparison: { repoRoot: root, base, head: null, analysed: isCommitId(report.head) ? report.head : null, headName: "working tree", files: [] },
      analysis: { state: "ready", report, files: [], uncommitted: 0 },
      branch: report.head,
    };
    render(loaded);
  }

  async function setMode(next: Mode): Promise<void> {
    mode = next;
    await context.workspaceState.update(MODE_KEY, next);
    await vscode.commands.executeCommand("setContext", MODE_KEY, next);
    if (loaded) render(loaded);
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  }

  function logError(error: unknown): void {
    output.appendLine(`[${new Date().toISOString()}] ${(error as Error).stack ?? String(error)}`);
  }

  async function load(): Promise<void> {
    running.abort();
    running = new AbortController();
    const { signal } = running;
    try {
      await enterRepo();
      signal.throwIfAborted();
      await (source === engine ? loadFromEngine(signal) : loadFromFile(signal));
      signal.throwIfAborted();
      redrawGraph();
      await settleReview();
    } catch (error) {
      if (signal.aborted) return;
      loaded = undefined;
      logError(error);
      show([infoRow("error", (error as Error).message), infoRow("error/branch", "Pick a branch to compare...", PICK_BRANCH)], "Diffsense: could not load", updateReview());
    }
  }

  /** Loads with the Diffsense side bar in front, so that a command always shows its result. */
  async function refresh(): Promise<void> {
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    await vscode.window.withProgress({ location: { viewId: VIEW_ID } }, load);
  }

  async function chooseBranch(): Promise<void> {
    await enterRepo();
    const checkedOut = "$(folder-opened) The code that is checked out";
    const picked = await vscode.window.showQuickPick([checkedOut, ...(await localBranches(root))], {
      placeHolder: `Branch to review (compared with where it left ${await defaultBranch(root).catch(() => "the base")})`,
    });
    if (picked === undefined) return;
    headBranch = picked === checkedOut ? undefined : picked;
    source = engine;
    await refresh();
  }

  async function chooseBase(): Promise<void> {
    const value = await vscode.window.showInputBox({
      prompt: "Base git ref (branch, tag or commit). Empty means automatic.",
      value: baseOverride ?? "",
    });
    if (value === undefined) return;
    baseOverride = value.trim() === "" ? undefined : value.trim();
    source = engine;
    await refresh();
  }

  async function loadFile(): Promise<void> {
    const [picked] = (await vscode.window.showOpenDialog({ canSelectMany: false, filters: { JSON: ["json"] } })) ?? [];
    if (!picked) return;
    source = new FileReportSource(picked.fsPath);
    await refresh();
  }

  function needLoaded(): Loaded | undefined {
    if (!loaded) void vscode.window.showInformationMessage("Diffsense: nothing is loaded. Run 'Show changes on this branch' first.");
    return loaded;
  }

  /** The report, or a note to the user that the analysis is still running. */
  function needReport(): Report | undefined {
    const current = needLoaded();
    if (current && current.analysis.state !== "ready") void vscode.window.showInformationMessage(`Diffsense: ${analysisNote(current.analysis).label}`);
    return reportOf(current);
  }

  async function compare(file: string, line: number): Promise<void> {
    const current = needLoaded();
    if (current) await openCompare(current.comparison, file, line);
  }

  /** Opens the compare of the next (+1) or previous (-1) changed function, wrapping at the ends. */
  async function step(direction: 1 | -1): Promise<void> {
    const current = needLoaded();
    if (!current) return;
    const { analysis } = current;
    const byFunction = shownMode(current) === "analysis" && analysis.state === "ready";
    const stops: ChangeStop[] = byFunction ? changeStops(analysis.report, analysis.files) : fileStops(current.comparison.files);
    if (stops.length === 0) return;
    stopIndex = stopIndex < 0 && direction < 0 ? stops.length - 1 : (stopIndex + direction + stops.length) % stops.length;
    const stop = stops[stopIndex]!;
    vscode.window.setStatusBarMessage(`Change ${stopIndex + 1} of ${stops.length}: ${shortName(stop.unitId)}`, STEP_MESSAGE_MS);
    await openCompare(current.comparison, stop.file, stop.line);
  }

  /** The unit a "Show call graph" request is about: the clicked row, else the function under the cursor. */
  async function requestedUnit(report: Report, row: { unitId?: string } | undefined): Promise<string | undefined> {
    if (row?.unitId !== undefined) return report.units.some((unit) => unit.id === row.unitId) ? row.unitId : undefined;
    const editor = vscode.window.activeTextEditor;
    const shown = editor ? sideOf(editor.document.uri, currentRoot()) : undefined;
    if (!editor || !shown || !loaded) return undefined;
    // The report's lines are those of the analysed commit; the editor may show code that moved since.
    const line = shown.side === "head" ? await analysedLine(loaded.comparison, editor.document, shown.file, editor.selection.active.line + 1) : editor.selection.active.line + 1;
    return line === undefined ? undefined : unitAt(report, shown.file, line, shown.side)?.id;
  }

  let graphPanel: { panel: vscode.WebviewPanel; places: CallGraphPage["places"]; shown: GraphShown } | undefined;
  context.subscriptions.push({ dispose: () => graphPanel?.panel.dispose() });

  /**
   * The call graph of the clicked row, else of the function under the cursor. A function the branch changed is drawn
   * from the report; any other from the editor's language server, so every function gets the same picture.
   */
  async function showCallGraph(row?: { unitId?: string }): Promise<void> {
    const report = reportOf(loaded);
    const unitId = report ? await requestedUnit(report, row) : undefined;
    // The cursor between functions of a changed file finds the file's top-level code; inside a function the
    // editor knows better which function it is.
    const isTopOfFile = row === undefined && unitId !== undefined && isModuleLevel(unitId);
    if (report && unitId !== undefined && !isTopOfFile) {
      const rows = await drawGraph(report, unitId);
      if (graphView.visible) await graphView.reveal(rows[0]!, { select: true, focus: false });
      graphPanel?.panel.reveal();
      return;
    }
    if (row?.unitId !== undefined) {
      void vscode.window.showInformationMessage("Diffsense: this function is not in the current analysis. Refresh, then try again.");
      return;
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "file") {
      void vscode.window.showInformationMessage("Diffsense: put the cursor in a function in a file, then show its call graph.");
      return;
    }
    await enterRepo();
    const found = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Diffsense: finding who calls this function..." },
      () => editorCallGraph(editor.document.uri, editor.selection.active, root),
    ).then((value) => value, (error: unknown) => {
      logError(error);
      return "failed" as const;
    });
    if (found === "failed") {
      void vscode.window.showErrorMessage("Diffsense: the editor's language server could not list the calls. The Diffsense output has the error.");
      return;
    }
    if (!found && report && unitId !== undefined) {
      await drawGraph(report, unitId);
      graphPanel?.panel.reveal();
      return;
    }
    if (!found) {
      void vscode.window.showInformationMessage("Diffsense: no function at the cursor. Is a Python language server (Pylance) installed and running?");
      return;
    }
    graph.set([infoRow("graph/editor", `Not changed on this branch: the call graph of ${found.name} is in the panel.`)]);
    graphView.description = found.name;
    showGraphPanel(callGraphPage(found, randomBytes(16).toString("hex")), found.name, { source: "editor" });
    graphPanel?.panel.reveal();
  }

  /** Draws the call graph of `unitId` in the side bar list and the panel, without bringing either to the front. */
  async function drawGraph(report: Report, unitId: string): Promise<TreeNode[]> {
    const rows = callGraphTree(report, unitId);
    graph.set(rows);
    // Not in the title: VS Code changes the capitals there.
    graphView.description = rows[0]!.label;
    const unit = report.units.find((candidate) => candidate.id === unitId);
    const code = unit && loaded ? await codeOf(loaded, unit) : [];
    showGraphPanel(callGraphPage({ ...buildCallGraph(report, unitId), code }, randomBytes(16).toString("hex")), rows[0]!.label, { source: "report", unitId });
    return rows;
  }

  /** A changed function's code before and after the branch. Without it the graph still shows; the failure is logged. */
  async function codeOf({ comparison, analysis }: Loaded, unit: ReportUnit): Promise<CodeLine[]> {
    const { base, analysed, repoRoot } = comparison;
    const files = analysis.state === "ready" ? analysis.files : comparison.files;
    const oldPath = files.find((file) => file.path === unit.file)?.oldPath ?? unit.file;
    try {
      const [before, after] = await Promise.all([
        unit.lines.base && isCommitId(base) ? fileAt(repoRoot, base, oldPath).then((text) => ({ text, ...unit.lines.base! })) : null,
        unit.lines.head && analysed !== null ? fileAt(repoRoot, analysed, unit.file).then((text) => ({ text, ...unit.lines.head! })) : null,
      ]);
      return functionCode(before, after);
    } catch (error) {
      logError(error);
      return [];
    }
  }

  /**
   * After a new analysis, a graph drawn from the report is drawn again from the new one, or closed when its function
   * is no longer changed. A graph from the editor does not depend on the report and stays.
   */
  function redrawGraph(): void {
    const open = graphPanel;
    if (open?.shown.source !== "report") return;
    const { unitId } = open.shown;
    const report = reportOf(loaded);
    if (!report || !report.units.some((unit) => unit.id === unitId)) {
      open.panel.dispose();
      return;
    }
    void drawGraph(report, unitId);
  }

  /** Opens a line the graph panel names: a report's line is of the analysed code, an editor's of the code on disk. */
  async function openGraphPlace(shown: GraphShown, place: SourceLocation): Promise<void> {
    if (shown.source === "report") {
      await compare(place.file, place.line);
      return;
    }
    const selection = new vscode.Range(place.line - 1, 0, place.line - 1, 0);
    if (loaded) await openCompare({ ...loaded.comparison, analysed: null }, place.file, place.line);
    else await vscode.window.showTextDocument(vscode.Uri.file(join(root, place.file)), { selection });
  }

  /** One panel, reused: the call graph of the function asked for last. */
  function showGraphPanel(page: CallGraphPage, name: string, shown: GraphShown): void {
    if (!graphPanel) {
      const panel = vscode.window.createWebviewPanel("diffsense.callGraphPanel", "", vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
      panel.onDidDispose(() => { graphPanel = undefined; });
      panel.webview.onDidReceiveMessage(async (message: { open?: unknown }) => {
        const open = graphPanel;
        const place = open?.places[Number(message.open)];
        if (open && place) await openGraphPlace(open.shown, place);
      });
      graphPanel = { panel, places: [], shown };
    }
    graphPanel.places = page.places;
    graphPanel.shown = shown;
    graphPanel.panel.title = `Call graph: ${name}`;
    graphPanel.panel.webview.html = page.html;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Review: the branch overview, review marks and filters
  // -------------------------------------------------------------------------------------------------------------

  function overviewOf(current: ReviewSession, now: ReviewNow): OverviewModel {
    const { report, insights, branchName } = current;
    return overviewModel({ report, insights, branch: branchName, reviewed: now.reviewed, filters: now.filters, filtered: now.filtered });
  }

  /** The session, or a note to the user that nothing is analysed yet. */
  function needSession(): ReviewSession | undefined {
    return needReport() === undefined ? undefined : currentSession();
  }

  function showOverview(): void {
    const current = needSession();
    if (current) overview.show(overviewOf(current, reviewOf(current)));
  }

  /**
   * After each analysis: marks whose function changed again are dropped for good, and the overview opens by itself
   * the first time a branch is analysed.
   */
  async function settleReview(): Promise<void> {
    const current = currentSession();
    if (!current) return;
    await reviews.change(current.branch, (marks) => reconcile(marks, current.fingerprints));
    const shownKey = OVERVIEW_SHOWN_PREFIX + current.branch;
    const isEnabled = vscode.workspace.getConfiguration("diffsense").get<boolean>(OPEN_OVERVIEW_SETTING, true);
    const wasShown = context.workspaceState.get<boolean>(shownKey, false);
    if (!shouldOpenOverview(isEnabled, wasShown, current.report.units.length)) return;
    await context.workspaceState.update(shownKey, true);
    overview.show(overviewOf(current, reviewOf(current)));
  }

  /** Redraws everything that shows review marks or filters: the Changes list, the overview, the status bar. */
  function redrawReview(): void {
    if (loaded) render(loaded);
  }

  async function editMarks(edit: MarksEdit): Promise<void> {
    const current = currentSession();
    if (!current) return;
    await reviews.change(current.branch, (marks) => applyEdit(marks, edit, current.fingerprints));
    redrawReview();
  }

  const setReviewed = (unitIds: readonly string[], isReviewed: boolean): Promise<void> =>
    editMarks({ kind: "set", reviewed: isReviewed ? unitIds : [], unreviewed: isReviewed ? [] : unitIds });

  async function setFilters(active: ReadonlySet<Filter>): Promise<void> {
    await filterStore.save(active);
    redrawReview();
  }

  async function onOverviewAction(action: OverviewAction): Promise<void> {
    switch (action.kind) {
      case "compare":
        return compare(action.place.file, action.place.line);
      case "open-source":
        return openSourceAt(action.place.file, action.place.line);
      case "call-graph":
        return showCallGraph({ unitId: action.unitId });
      case "set-reviewed":
        return setReviewed(action.unitIds, action.isReviewed);
      case "toggle-filter":
        return setFilters(toggled(filterStore.active(), action.filter));
      case "copy-summary":
        return copySummary();
    }
  }

  async function openSourceAt(file: string, line: number): Promise<void> {
    const current = needLoaded();
    if (current) await openSource(current.comparison, file, line);
  }

  async function copySummary(): Promise<void> {
    const current = needSession();
    if (!current) return;
    await vscode.env.clipboard.writeText(branchSummary(current.report, current.insights));
    void vscode.window.showInformationMessage("Summary copied");
  }

  async function chooseFilters(): Promise<void> {
    const current = needSession();
    if (!current) return;
    const { filters, filtered } = reviewOf(current);
    const items = FILTERS.map((filter) => ({
      filter,
      label: FILTER_LABELS[filter],
      description: `${filtered.hiddenCount[filter]} ${filtered.hiddenCount[filter] === 1 ? "function" : "functions"}`,
      detail: FILTER_HINTS[filter],
      picked: filters.has(filter),
    }));
    const picked = await vscode.window.showQuickPick(items, { canPickMany: true, title: "Diffsense: hide these changes", placeHolder: "Picked filters hide the functions they match" });
    if (picked === undefined) return;
    await setFilters(new Set(picked.map((item) => item.filter)));
  }

  /** The id of the function a "mark reviewed" request is about; see MarkTarget. */
  async function markTarget(current: ReviewSession, target: MarkTarget): Promise<string | undefined> {
    const isKnown = (id: string | undefined): id is string => id !== undefined && current.fingerprints.has(id);
    switch (target.kind) {
      case "unit":
        return isKnown(target.unitId) ? target.unitId : undefined;
      case "tree-selection":
        return changesView.selection.map((row) => row.unitId).find(isKnown);
      case "cursor":
        return cursorOrLastStop(current);
    }
  }

  /** The function under the cursor, else the change shown last. */
  async function cursorOrLastStop(current: ReviewSession): Promise<string | undefined> {
    const branch = reviewedBranch();
    const editor = vscode.window.activeTextEditor;
    const atCursor = branch && editor ? await unitAtLine(branch, editor.document, editor.selection.active.line, readCommitFile) : undefined;
    if (atCursor) return atCursor.id;
    if (!loaded || loaded.analysis.state !== "ready") return undefined;
    return changeStops(current.report, loaded.analysis.files, reviewOf(current).hidden)[stopIndex]?.unitId;
  }

  async function markReviewed(request: unknown): Promise<string | undefined> {
    const current = needSession();
    if (!current) return undefined;
    const unitId = await markTarget(current, parseMarkRequest(request));
    if (unitId === undefined) {
      void vscode.window.showInformationMessage("Diffsense: put the cursor in a changed function, or select one in the Changes list.");
      return undefined;
    }
    await setReviewed([unitId], true);
    return unitId;
  }

  /** Marks the function reviewed, then opens the next change that is not reviewed yet. */
  async function markReviewedAndNext(request: unknown): Promise<void> {
    const unitId = await markReviewed(request);
    if (unitId === undefined || !review || loaded?.analysis.state !== "ready") return;
    const { session: current, now } = review;
    const stops = changeStops(current.report, loaded.analysis.files, now.hidden);
    const at = stops.findIndex((stop) => stop.unitId === unitId);
    const next = nextUnreviewed(stops, at >= 0 ? at : stopIndex, (id) => now.reviewed.has(id));
    if (next === undefined) {
      void vscode.window.showInformationMessage(`Diffsense: all ${now.progress.total} changed functions are reviewed.`);
      return;
    }
    stopIndex = next;
    const stop = stops[next]!;
    vscode.window.setStatusBarMessage(`Next not reviewed: ${shortName(stop.unitId)} (${now.progress.reviewed}/${now.progress.total} reviewed)`, STEP_MESSAGE_MS);
    await openCompare(loaded.comparison, stop.file, stop.line);
  }

  async function clearReviewed(): Promise<void> {
    const current = needSession();
    if (!current) return;
    const { reviewed } = reviewOf(current).progress;
    const clear = "Clear marks";
    const answer = await vscode.window.showWarningMessage(`Clear the ${reviewed} reviewed ${reviewed === 1 ? "mark" : "marks"} on ${current.branchName}?`, { modal: true }, clear);
    if (answer !== clear) return;
    await editMarks({ kind: "clear" });
  }

  /** Lets the "mark reviewed" keybinding work in a compare this extension opened, and nowhere else in an editor. */
  async function trackCompareFocus(): Promise<void> {
    await vscode.commands.executeCommand("setContext", IN_COMPARE_KEY, isCompareTab(vscode.window.tabGroups.activeTabGroup.activeTab?.input));
  }

  async function openJson(): Promise<void> {
    const report = needReport();
    if (!report) return;
    const content = JSON.stringify(report, null, 2);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: "json", content }));
  }

  const command = vscode.commands.registerCommand;
  context.subscriptions.push(
    output,
    status,
    registerCommitContent(),
    changesView,
    overview,
    cursorStatus,
    changesView.onDidChangeCheckboxState((event) => {
      const byState = (state: vscode.TreeItemCheckboxState): string[] =>
        event.items.filter(([, checked]) => checked === state).flatMap(([row]) => (row.unitId === undefined ? [] : [row.unitId]));
      const edit: MarksEdit = { kind: "set", reviewed: byState(vscode.TreeItemCheckboxState.Checked), unreviewed: byState(vscode.TreeItemCheckboxState.Unchecked) };
      editMarks(edit).catch(logError);
    }),
    vscode.languages.registerHoverProvider([{ scheme: "file", language: "python" }, { scheme: "diffsense", language: "python" }], new ChangeHoverProvider(reviewedBranch, readCommitFile, logError)),
    vscode.window.onDidChangeActiveTextEditor(() => trackCompareFocus().catch(logError)),
    vscode.window.tabGroups.onDidChangeTabs(() => trackCompareFocus().catch(logError)),
    graphView,
    registerRowColors(),
    vscode.window.registerTreeDataProvider("diffsense.details", details),
    vscode.languages.registerCodeLensProvider([{ scheme: "file" }, { scheme: "diffsense" }], lenses),
    command("diffsense.show", async () => {
      source = engine;
      await refresh();
    }),
    command("diffsense.refresh", refresh),
    command(PICK_BRANCH, chooseBranch),
    command("diffsense.chooseBase", chooseBase),
    command("diffsense.loadFile", loadFile),
    command("diffsense.openJson", openJson),
    command("diffsense.compare", compare),
    command("diffsense.next", () => step(1)),
    command("diffsense.previous", () => step(-1)),
    command("diffsense.showCallGraph", showCallGraph),
    command("diffsense.showFiles", () => setMode("files")),
    command("diffsense.showAnalysis", () => setMode("analysis")),
    command("diffsense.openOverview", showOverview),
    command("diffsense.copySummary", copySummary),
    command("diffsense.filter", chooseFilters),
    command("diffsense.markReviewed", (request?: unknown) => markReviewed(request)),
    command("diffsense.markReviewedNext", markReviewedAndNext),
    command("diffsense.clearReviewed", clearReviewed),
  );
  void vscode.commands.executeCommand("setContext", MODE_KEY, mode);
  trackCompareFocus().catch(logError);
  // Load once at start, without taking the side bar: the status bar and the editor lines show the result.
  if (vscode.workspace.workspaceFolders?.length) void load();
  context.subscriptions.push({ dispose: () => running.abort() });
}

export function deactivate(): void {}
