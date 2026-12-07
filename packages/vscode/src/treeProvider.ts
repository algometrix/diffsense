// Thin adapter from pure TreeNode data to vscode.TreeDataProvider.
import * as vscode from "vscode";
import { toneUri } from "./rowColors.js";
import type { TreeNode } from "./tree.js";

export class DiffsenseProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private roots: TreeNode[] = [];

  /** `repoRoot` gives the folder that repo-relative paths of file rows are in. */
  constructor(private readonly repoRoot: () => string = () => "") {}

  set(roots: TreeNode[]): void {
    this.roots = roots;
    this.emitter.fire();
  }

  getChildren(element?: TreeNode): TreeNode[] {
    return element ? element.children : this.roots;
  }

  /** Only top rows are ever revealed, and they have no parent. */
  getParent(): undefined {
    return undefined;
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    const open = element.expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed;
    const state = element.children.length > 0 ? open : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(element.label, state);
    item.id = element.id;
    if (element.description !== undefined) item.description = element.description;
    if (element.tooltip !== undefined) item.tooltip = element.tooltip;
    if (element.unitId !== undefined) item.contextValue = "diffsenseUnit";
    if (element.icon) {
      const color = element.icon.color ? new vscode.ThemeColor(element.icon.color) : undefined;
      item.iconPath = new vscode.ThemeIcon(element.icon.id, color);
    }
    if (element.folderPath !== undefined) {
      item.resourceUri = vscode.Uri.file(`${this.repoRoot()}/${element.folderPath}`);
      item.iconPath = vscode.ThemeIcon.Folder;
    }
    if (element.filePath !== undefined) {
      item.resourceUri = vscode.Uri.file(`${this.repoRoot()}/${element.filePath}`);
      item.iconPath = vscode.ThemeIcon.File;
    }
    if (element.tone !== undefined) item.resourceUri = toneUri(element.tone);
    if (element.isReviewed !== undefined) {
      item.checkboxState = element.isReviewed ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
    }
    if (element.action !== undefined) {
      item.command = { command: element.action, title: element.label };
    } else if (element.location) {
      item.command = {
        command: "diffsense.compare",
        title: "Compare with base",
        arguments: [element.location.file, element.location.line],
      };
    }
    return item;
  }
}
