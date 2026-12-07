// Lines above each changed function in the editor: what changed, and links to compare and to the call graph.
import * as vscode from "vscode";
import type { Report } from "../../engine/src/report.js";
import { sideOf } from "./compare.js";
import { unitSummary } from "./review.js";

export class ChangeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;
  private report: Report | undefined;

  constructor(private readonly repoRoot: () => string) {}

  set(report: Report | undefined): void {
    this.report = report;
    this.emitter.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const shown = sideOf(document.uri, this.repoRoot());
    if (!this.report || !shown) return [];
    return this.report.units.flatMap((unit) => {
      const range = unit.lines[shown.side];
      if (unit.file !== shown.file || range === null) return [];
      const line = Math.min(Math.max(0, range.start - 1), Math.max(0, document.lineCount - 1));
      const at = new vscode.Range(line, 0, line, 0);
      return [
        new vscode.CodeLens(at, {
          title: `Diffsense: ${unitSummary(unit)}`,
          tooltip: "Compare this function with the base",
          command: "diffsense.compare",
          arguments: [unit.file, range.start],
        }),
        new vscode.CodeLens(at, { title: "call graph", command: "diffsense.showCallGraph", arguments: [{ unitId: unit.id }] }),
      ];
    });
  }
}
