// Runs inside a real VS Code and uses the extension as a person would: load, read the report, step through the
// changes, look at the lines above a function, show a call graph. VS Code loads this through
// --extensionTestsPath; see host-check.sh. Writes one JSON line to $HOST_CHECK_OUT.
const { appendFileSync } = require("node:fs");
const vscode = require("vscode");

const WAIT_MS = 120_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, check) {
  for (const end = Date.now() + WAIT_MS; Date.now() < end; await pause(250)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`timed out: ${what}`);
}

/** Opens the report JSON through the extension's own command; undefined while the analysis is running. */
async function openReport() {
  const pending = vscode.commands.executeCommand("diffsense.openJson");
  await Promise.race([pending, pause(1500)]);
  const document = vscode.window.activeTextEditor?.document;
  if (document?.languageId !== "json") return undefined;
  return JSON.parse(document.getText());
}

exports.run = async () => {
  const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const result = { folder, ok: false };
  try {
    const extension = vscode.extensions.getExtension("AshishNagar.diffsense-review");
    await extension.activate();
    // The longest time this thread could not run anything else while the engine worked.
    let last = Date.now();
    result.longestBlockMs = 0;
    const ticker = setInterval(() => {
      result.longestBlockMs = Math.max(result.longestBlockMs, Date.now() - last - 20);
      last = Date.now();
    }, 20);
    const start = Date.now();
    await vscode.commands.executeCommand("diffsense.show");
    const report = await until("report", openReport);
    clearInterval(ticker);
    result.loadMs = Date.now() - start;
    Object.assign(result, { base: report.base, head: report.head, units: report.units.length, edges: report.call_edges.length });
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    for (const mode of ["diffsense.showFiles", "diffsense.showAnalysis"]) {
      await vscode.commands.executeCommand(mode);
      await vscode.commands.executeCommand("diffsense.next");
      const tab = await until(`${mode}: a compare opens`, () => {
        const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        return input instanceof vscode.TabInputTextDiff ? input : undefined;
      });
      const [left, right] = [await vscode.workspace.openTextDocument(tab.original), await vscode.workspace.openTextDocument(tab.modified)];
      if (left.getText() === right.getText()) throw new Error(`${mode}: both sides of ${tab.modified.path} are equal`);
      result[mode] = tab.modified.path.replace(folder, "");
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    }
    const unit = report.units.find((u) => u.lines.head && !u.id.endsWith("::<module>")) ?? report.units.find((u) => u.lines.head);
    if (unit) {
      const root = process.env.HOST_CHECK_ROOT || folder;
      const uri = vscode.Uri.joinPath(vscode.Uri.file(root), unit.file);
      await vscode.window.showTextDocument(uri);
      const lenses = await vscode.commands.executeCommand("vscode.executeCodeLensProvider", uri, 1000);
      result.lenses = lenses.filter((lens) => lens.command?.command.startsWith("diffsense.")).length;
      if (result.lenses === 0) throw new Error(`no line above the changed functions of ${unit.file}`);
      await vscode.commands.executeCommand("diffsense.showCallGraph", { unitId: unit.id });
    }
    result.ok = true;
  } catch (error) {
    result.error = error.message;
  }
  appendFileSync(process.env.HOST_CHECK_OUT, `${JSON.stringify(result)}\n`);
};
