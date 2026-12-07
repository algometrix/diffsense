// Colours the text of call graph rows. VS Code colours a tree label only through a decoration of the row's URI.
import * as vscode from "vscode";
import type { Tone } from "./tree.js";

const SCHEME = "diffsense-row";

const COLORS: Record<Tone, string> = {
  focus: "charts.yellow",
  callers: "charts.blue",
  callees: "charts.purple",
  entry: "charts.orange",
  added: "gitDecoration.addedResourceForeground",
  removed: "gitDecoration.deletedResourceForeground",
};

export function toneUri(tone: Tone): vscode.Uri {
  return vscode.Uri.from({ scheme: SCHEME, path: `/${tone}` });
}

export function registerRowColors(): vscode.Disposable {
  return vscode.window.registerFileDecorationProvider({
    provideFileDecoration(uri) {
      const color = uri.scheme === SCHEME ? COLORS[uri.path.slice(1) as Tone] : undefined;
      return color ? { color: new vscode.ThemeColor(color) } : undefined;
    },
  });
}
