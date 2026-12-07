// The call graph of a function the branch did not change, from the editor's language server (for Python, Pylance):
// the report only knows the callers of changed functions. All I/O; the graph itself is built by graphOf.
import { relative, sep } from "node:path";
import * as vscode from "vscode";
import type { CallPlace } from "../../engine/src/report.js";
import { graphOf, type CallGraph } from "./callGraph.js";
import { plainLines } from "./lineDiff.js";
import { isTestFile, routeStarts } from "./routes.js";
import { startOf } from "./tree.js";

/** Callers are asked for this many calls back from the function. */
const MAX_DEPTH = 8;
/** The search stops after this many functions: each costs a request to the language server. */
const MAX_FUNCTIONS = 150;
/** And after this long, so a slow language server cannot keep the panel waiting. */
const BUDGET_MS = 20_000;

const command = <T>(name: string, ...args: unknown[]): Thenable<T | undefined> => vscode.commands.executeCommand<T | undefined>(name, ...args);

/** The call graph of the function at `position`, or undefined when the language server finds no function there. */
export async function editorCallGraph(uri: vscode.Uri, position: vscode.Position, repoRoot: string): Promise<CallGraph | undefined> {
  const [target] = (await command<vscode.CallHierarchyItem[]>("vscode.prepareCallHierarchy", uri, position)) ?? [];
  if (!target) return undefined;
  const fileIn = (item: vscode.CallHierarchyItem): string | undefined => {
    const path = relative(repoRoot, item.uri.fsPath);
    return item.uri.scheme !== "file" || path.startsWith("..") ? undefined : path.split(sep).join("/");
  };
  const idOf = (item: vscode.CallHierarchyItem, file: string): string => {
    // Pylance writes "class InvoiceRepo (invoices.py)" for a method.
    const owner = /^class (\w+)/.exec(item.detail ?? "")?.[1];
    return `${file}::${owner ? `${owner}.` : ""}${item.name}`;
  };
  const texts = new Map<string, Promise<string[]>>();
  const linesOf = (item: vscode.CallHierarchyItem): Promise<string[]> => {
    const key = item.uri.toString();
    if (!texts.has(key)) texts.set(key, Promise.resolve(vscode.workspace.openTextDocument(item.uri)).then((doc) => doc.getText().split(/\r?\n/)));
    return texts.get(key)!;
  };
  const startsOf = async (item: vscode.CallHierarchyItem): Promise<string[]> =>
    routeStarts(await linesOf(item), item.selectionRange.start.line + 1).map((start) => start.text);

  const targetFile = fileIn(target) ?? target.uri.fsPath;
  const targetId = idOf(target, targetFile);
  const places: CallPlace[] = [];
  const seen = new Set([targetId]);
  const deadline = Date.now() + BUDGET_MS;
  let frontier = [{ item: target, id: targetId }];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0 && Date.now() < deadline; depth++) {
    const answers = await Promise.all(frontier.map(async ({ item, id }) => ({ id, calls: (await command<vscode.CallHierarchyIncomingCall[]>("vscode.provideIncomingCalls", item)) ?? [] })));
    const next: typeof frontier = [];
    for (const { id, calls } of answers) {
      for (const call of calls) {
        const file = fileIn(call.from);
        if (file === undefined || call.fromRanges.length === 0) continue;
        const from = idOf(call.from, file);
        const isTest = isTestFile(file);
        const line = Math.min(...call.fromRanges.map((range) => range.start.line)) + 1;
        places.push({ from, to: id, file, line, side: "head", certainty: "confirmed", is_test: isTest, entry_points: isTest ? [] : await startsOf(call.from) });
        if (isTest || seen.has(from) || seen.size >= MAX_FUNCTIONS) continue;
        seen.add(from);
        next.push({ item: call.from, id: from });
      }
    }
    frontier = next;
  }

  const outgoing = (await command<vscode.CallHierarchyOutgoingCall[]>("vscode.provideOutgoingCalls", target)) ?? [];
  const inRepo = outgoing.flatMap((call) => {
    const file = fileIn(call.to);
    return file === undefined ? [] : [{ name: call.to.name, place: file, change: "unchanged" as const, isCertain: true, location: { file, line: call.to.selectionRange.start.line + 1 } }];
  });
  return graphOf({
    id: targetId, status: null, isRemoved: false,
    location: { file: targetFile, line: target.selectionRange.start.line + 1 },
    starts: (await startsOf(target)).map(startOf),
    places,
    isNewCall: () => false,
    callees: uniqueBy(inRepo, (callee) => `${callee.place} ${callee.name}`),
    otherCalls: [...new Set(outgoing.filter((call) => fileIn(call.to) === undefined).map((call) => call.to.name))].map((text) => ({ text, change: "unchanged" as const })),
    source: "editor",
    isCut: frontier.length > 0,
    changes: [],
    details: [],
    code: plainLines((await linesOf(target)).slice(target.range.start.line, target.range.end.line + 1), target.range.start.line + 1),
  });
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  return [...new Map(items.map((item) => [key(item), item])).values()];
}
