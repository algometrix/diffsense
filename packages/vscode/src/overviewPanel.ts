// The webview panel that shows the branch overview. One panel, written anew whenever what it shows changes; what
// its buttons ask for is read by `parseOverviewMessage` and handed to the extension.
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { OverviewModel } from "./overview.js";
import { overviewPage, parseOverviewMessage, type OverviewAction, type OverviewPage } from "./overviewPage.js";

const RANDOM_BYTES = 16;
const randomId = (): string => randomBytes(RANDOM_BYTES).toString("hex");
const PANEL_TYPE = "diffsense.overviewPanel";
const TITLE = "Branch overview";

export class OverviewPanel implements vscode.Disposable {
  private open: { panel: vscode.WebviewPanel; page: OverviewPage } | undefined;

  constructor(private readonly act: (action: OverviewAction) => Promise<void>, private readonly logError: (error: unknown) => void) {}

  get isOpen(): boolean {
    return this.open !== undefined;
  }

  /** Opens the panel, or brings it to the front, showing `model`. */
  show(model: OverviewModel): void {
    const panel = this.open?.panel ?? this.create();
    this.render(panel, model);
    panel.reveal();
  }

  /** Shows `model` in the panel when it is open; does not open it. */
  update(model: OverviewModel): void {
    if (this.open) this.render(this.open.panel, model);
  }

  close(): void {
    this.open?.panel.dispose();
  }

  dispose(): void {
    this.close();
  }

  private create(): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel(PANEL_TYPE, TITLE, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
    panel.onDidDispose(() => { this.open = undefined; });
    panel.webview.onDidReceiveMessage((message: unknown) => {
      const action = this.open ? parseOverviewMessage(message, this.open.page) : undefined;
      if (action) this.act(action).catch(this.logError);
    });
    return panel;
  }

  private render(panel: vscode.WebviewPanel, model: OverviewModel): void {
    const page = overviewPage(model, randomId(), randomId());
    this.open = { panel, page };
    panel.title = `${TITLE}: ${model.header.branch}`;
    panel.webview.html = page.html;
  }
}
