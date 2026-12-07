// Small pieces shared by the extension's webview pages. Every text from the reviewed repository goes through `esc`
// before it is put in a page. Pure, no `vscode` import.
import type { Start } from "./callGraph.js";

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const esc = (text: string): string => text.replace(/[&<>"']/g, (char) => ESCAPES[char]!);

/** Long names and paths may break after a separator. */
export const breakable = (text: string): string => esc(text).replace(/([/_.])/g, "$1<wbr>");

/** The short badge of each kind of start, and its colour class. */
export const START_BADGES: Readonly<Record<Start["kind"], { text: string; tone: string }>> = {
  "API request": { text: "API", tone: "api" },
  "Background job": { text: "JOB", tone: "job" },
  Command: { text: "CMD", tone: "cmd" },
  "Entry point": { text: "START", tone: "other" },
};
