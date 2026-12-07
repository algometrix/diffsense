// What the editor says about the changed function under the cursor or the mouse: a hover with links, and a status
// bar item. Both find the function through the analysed code, so edits made since the analysis do not break them.
// The texts are decided in glance.ts; this file only reads the editor and shows them.
import * as vscode from "vscode";
import type { ReportUnit } from "../../engine/src/report.js";
import type { ReadCommitFile } from "./commitFiles.js";
import { analysedLine, sideOf, type Comparison } from "./compare.js";
import { hoverName, hoverSentence, statusBarText, type UnitGlance, type UnitIndex } from "./glance.js";
import type { Progress } from "./reviewState.js";
import { unitLocation } from "./tree.js";

/** What the editor features need from the current analysis. */
export interface ReviewedBranch {
  readonly comparison: Comparison;
  readonly index: UnitIndex;
  readonly glances: ReadonlyMap<string, UnitGlance>;
  readonly reviewed: ReadonlySet<string>;
  readonly progress: Progress;
}

export type CurrentBranch = () => ReviewedBranch | undefined;
type LogError = (error: unknown) => void;

const SETTINGS = "diffsense";
const HOVER_ENABLED = "hover.enabled";
const STATUS_BAR_ENABLED = "statusBar.enabled";
/** A cursor that stops this long is looked up; one still moving is not. */
const CURSOR_SETTLE_MS = 150;
const isEnabled = (key: string): boolean => vscode.workspace.getConfiguration(SETTINGS).get<boolean>(key, true);

/** The changed function at a line of a document, found in the code the report describes. */
export async function unitAtLine(branch: ReviewedBranch, document: vscode.TextDocument, line: number, read: ReadCommitFile): Promise<ReportUnit | undefined> {
  const shown = sideOf(document.uri, branch.comparison.repoRoot);
  if (!shown) return undefined;
  const analysed = shown.side === "head" ? await analysedLine(branch.comparison, document, shown.file, line + 1, read) : line + 1;
  return analysed === undefined ? undefined : branch.index.at(shown.file, analysed, shown.side);
}

const commandLink = (title: string, command: string, args: unknown[]): string =>
  `[${title}](command:${command}?${encodeURIComponent(JSON.stringify(args))})`;

const COMPARE_COMMAND = "diffsense.compare";
const CALL_GRAPH_COMMAND = "diffsense.showCallGraph";
const MARK_REVIEWED_COMMAND = "diffsense.markReviewed";
const HOVER_COMMANDS = [COMPARE_COMMAND, CALL_GRAPH_COMMAND, MARK_REVIEWED_COMMAND];

/** On the name of a changed function: what changed, who reaches it, whether a test calls it, and links. */
export class ChangeHoverProvider implements vscode.HoverProvider {
  constructor(private readonly current: CurrentBranch, private readonly read: ReadCommitFile, private readonly logError: LogError) {}

  async provideHover(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Hover | undefined> {
    const branch = this.current();
    const word = document.getWordRangeAtPosition(position);
    if (!isEnabled(HOVER_ENABLED) || !branch || !word) return undefined;
    const unit = await unitAtLine(branch, document, position.line, this.read).catch((error: unknown) => {
      this.logError(error);
      return undefined;
    });
    const glance = unit === undefined ? undefined : branch.glances.get(unit.id);
    if (!unit || !glance || hoverName(unit) !== document.getText(word)) return undefined;
    const { file, line } = unitLocation(unit);
    const text = new vscode.MarkdownString();
    text.isTrusted = { enabledCommands: HOVER_COMMANDS };
    text.appendMarkdown("**Diffsense** ");
    text.appendText(`${hoverSentence(glance)}${branch.reviewed.has(unit.id) ? " (reviewed)" : ""}`);
    text.appendMarkdown("\n\n");
    text.appendMarkdown([
      commandLink("Compare", COMPARE_COMMAND, [file, line]),
      commandLink("Call graph", CALL_GRAPH_COMMAND, [{ unitId: unit.id }]),
      ...(branch.reviewed.has(unit.id) ? [] : [commandLink("Mark reviewed", MARK_REVIEWED_COMMAND, [{ unitId: unit.id }])]),
    ].join(" · "));
    return new vscode.Hover(text, word);
  }
}

/** "changed: condition, +1 call · 3 starts · 12/61 reviewed" while the cursor is in a changed function. */
export class CursorStatus implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -1);
  private readonly listeners: vscode.Disposable[];
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Counts lookups, so that a slow one overtaken by a newer cursor move does not show. */
  private lookups = 0;

  constructor(private readonly current: CurrentBranch, private readonly read: ReadCommitFile, private readonly logError: LogError) {
    this.listeners = [
      vscode.window.onDidChangeTextEditorSelection(() => this.refresh()),
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`${SETTINGS}.${STATUS_BAR_ENABLED}`)) this.refresh();
      }),
    ];
  }

  /** Looks again once the cursor settles: after a move, a new analysis or a new review mark. */
  refresh(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.update(), CURSOR_SETTLE_MS);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.item.dispose();
    for (const listener of this.listeners) listener.dispose();
  }

  private async update(): Promise<void> {
    const lookup = ++this.lookups;
    const found = await this.find().catch((error: unknown) => {
      this.logError(error);
      return undefined;
    });
    if (lookup !== this.lookups) return;
    if (!found) {
      this.item.hide();
      return;
    }
    const { branch, glance } = found;
    const { id } = glance.unit;
    this.item.text = statusBarText(glance, branch.progress, branch.reviewed.has(id));
    this.item.tooltip = `${hoverSentence(glance)}\nClick to open its call graph.`;
    this.item.command = { command: CALL_GRAPH_COMMAND, title: "Show call graph", arguments: [{ unitId: id }] };
    this.item.show();
  }

  private async find(): Promise<{ branch: ReviewedBranch; glance: UnitGlance } | undefined> {
    const branch = this.current();
    const editor = vscode.window.activeTextEditor;
    if (!isEnabled(STATUS_BAR_ENABLED) || !branch || !editor) return undefined;
    const unit = await unitAtLine(branch, editor.document, editor.selection.active.line, this.read);
    const glance = unit === undefined ? undefined : branch.glances.get(unit.id);
    return glance === undefined ? undefined : { branch, glance };
  }
}
