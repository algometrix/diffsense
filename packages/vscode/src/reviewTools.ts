// The buttons at the top of the Changes list: the headline features, one click away. Pure, no `vscode` import.
import type { Progress } from "./reviewState.js";
import { node, type TreeNode } from "./tree.js";

/** What the buttons need to know about the review that is loaded. */
export interface ReviewToolsState {
  /** Functions the analysis found changed, and how many of them are marked reviewed. */
  progress: Progress;
  /** How many changes the active filters hide. */
  hidden: number;
}

const tool = (id: string, label: string, icon: string, action: string, description: string, tooltip: string): TreeNode =>
  node(`tools/${id}`, label, { icon: { id: icon }, action, description, tooltip });

/** One row per headline feature, in the order a reviewer uses them. */
export function reviewTools({ progress, hidden }: ReviewToolsState): TreeNode[] {
  const left = progress.total - progress.reviewed;
  const next = left === 0
    ? tool("next", "Every change is reviewed", "pass-filled", "diffsense.openOverview", "open the overview", "All changed functions are marked reviewed.")
    : tool("next", "Go to the next change", "arrow-down", "diffsense.next", `${left} of ${progress.total} left to review`, "Opens the next change (Alt+]). Alt+Enter marks it reviewed and moves on.");
  return [
    tool("overview", "Open branch overview", "dashboard", "diffsense.openOverview", "what this branch does, what to read first", "What each API request, job and command now does differently, the changes to read first, and the same edit made in many places."),
    next,
    tool("summary", "Copy summary for PR", "copy", "diffsense.copySummary", "markdown for the PR description", "Copies a summary of the branch, as markdown, for the pull request description."),
    tool("filter", "Filter changes...", "filter", "diffsense.filter", hidden === 0 ? "hide tests, moves, import-only..." : `${hidden} hidden`, "Hide changes that need less attention: tests, moves and renames, same behaviour, import-only, log-only, unreached."),
  ];
}
