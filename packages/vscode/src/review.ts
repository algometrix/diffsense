// The main view: the change as a reviewer reads it. Effects outside the code first, then the changed
// functions file by file, each with a plain sentence. Pure data, no `vscode` import.
import type { ChangeKind, ContractChange, DataChange, DataUse, Report, ReportUnit, ServiceCall, ServiceRoute, UnitStatus, Unrecognised } from "../../engine/src/report.js";
import { CALL_ICONS, group, node, tinted, unitIcon, unitLocation, unrecognisedGroups, type IconTint, type SourceLocation, type TreeNode } from "./tree.js";

const MODULE_NAME = "<module>";
const UNRESOLVED = "unresolved:";

export const KIND_WORDS: Record<ChangeKind, string> = {
  signature: "parameters changed",
  condition: "a condition changed",
  comparison: "a comparison changed",
  boundary: "a limit value changed",
  "error-handling": "error handling changed",
  "return-value": "returns something different",
  "call-added": "calls something new",
  "call-removed": "stopped calling something",
  constant: "a constant changed",
  moved: "moved",
  renamed: "renamed",
  "rename-only": "only names changed",
  "layout-only": "only formatting changed",
  "docs-only": "only comments or docs changed",
  decorator: "decorator changed",
  import: "imports changed",
  "call-target": "a call now reaches different code",
};

/** What a row's colour says, from what the change did to the thing it names. */
function tintOf(isNew: boolean, isRemoved: boolean): IconTint {
  return isNew ? "added" : isRemoved ? "removed" : "changed";
}

/** `app/x.py::Ticket.save` is shown as `Ticket.save`; the file's top-level code as `(top of file)`. */
export function shortName(unitId: string): string {
  if (unitId.startsWith(UNRESOLVED)) return unitId.slice(UNRESOLVED.length);
  const at = unitId.indexOf("::");
  if (at < 0) return unitId;
  const name = unitId.slice(at + 2);
  return name === MODULE_NAME ? "(top of file)" : name;
}

/** What happened to a unit, in plain words. */
export function unitSummary(unit: ReportUnit): string {
  if (unit.status === "added") return "new";
  if (unit.status === "removed") return "deleted";
  const words = unit.kinds.map((kind) => KIND_WORDS[kind]);
  return words.length > 0 ? words.join(", ") : "changed";
}

/** A changed file as git reports it; the extension passes these so that files with no analysed code are listed too. */
export interface ListedFile {
  status: "added" | "deleted" | "renamed" | "changed";
  path: string;
  oldPath: string;
  lines: { added: number; deleted: number } | null;
  /** The changed line blocks of the file. Absent when git gave none: a report loaded from a file, a binary file. */
  hunks?: ListedHunk[];
}

/** One block of lines that differ; see `Hunk` in git.ts. */
export interface ListedHunk {
  oldStart: number;
  oldLines: string[];
  newStart: number;
  newLines: string[];
}

/** The changed line blocks inside each unit. A unit with no entry is in a file git gave no blocks for. */
type UnitHunks = Map<string, ListedHunk[]>;

type Range = { start: number; end: number } | null;
const inside = (line: number, range: Range): boolean => range !== null && line >= range.start && line <= range.end;

/** The part of a block whose lines are wanted; undefined when no line is. Blank lines alone do not count. */
function part(hunk: ListedHunk, oldWanted: (line: number) => boolean, newWanted: (line: number) => boolean): ListedHunk | undefined {
  const oldAt = hunk.oldLines.map((_, i) => hunk.oldStart + i).filter(oldWanted);
  const newAt = hunk.newLines.map((_, i) => hunk.newStart + i).filter(newWanted);
  const oldLines = oldAt.map((line) => hunk.oldLines[line - hunk.oldStart]!);
  const newLines = newAt.map((line) => hunk.newLines[line - hunk.newStart]!);
  if ([...oldLines, ...newLines].every((text) => text.trim() === "")) return undefined;
  return { oldStart: oldAt[0] ?? hunk.oldStart, oldLines, newStart: newAt[0] ?? hunk.newStart, newLines };
}

/**
 * Gives every changed line block to the units it is in, each unit only its own lines. The file's top-level code
 * spans the whole file, so it gets the lines that are in no function or class.
 */
function hunksByUnit(report: Report, changed: ListedFile[]): UnitHunks {
  const unitsOf = new Map<string, ReportUnit[]>();
  for (const unit of report.units) unitsOf.set(unit.file, [...(unitsOf.get(unit.file) ?? []), unit]);
  const result: UnitHunks = new Map();
  for (const file of changed) {
    const units = unitsOf.get(file.path);
    if (!units || !file.hunks || file.hunks.length === 0) continue;
    const isTop = (unit: ReportUnit): boolean => unit.id.endsWith(`::${MODULE_NAME}`);
    const inner = units.filter((unit) => !isTop(unit));
    for (const unit of units) {
      const side = (which: "base" | "head") => (line: number): boolean =>
        isTop(unit) ? !inner.some((other) => inside(line, other.lines[which])) : inside(line, unit.lines[which]);
      result.set(unit.id, file.hunks.flatMap((hunk) => part(hunk, side("base"), side("head")) ?? []));
    }
  }
  return result;
}

const QUIET_KINDS: ReadonlySet<ChangeKind> = new Set(["docs-only", "layout-only", "rename-only"]);

/**
 * True for a unit that is in the report but whose behaviour is the same: only comments, formatting or names
 * differ, or its own lines do not differ at all.
 */
function isQuiet(unit: ReportUnit, hunks: UnitHunks): boolean {
  if (unit.status !== "changed") return false;
  // The engine found a difference in behaviour: the changed lines have no say in that.
  if (unit.kinds.length > 0) return unit.kinds.every((kind) => QUIET_KINDS.has(kind));
  return hunks.get(unit.id)?.length === 0;
}

/** Where the first line that differs is at head; the unit's first line when git gave no blocks for it. */
function firstChange(unit: ReportUnit, hunks: UnitHunks): SourceLocation {
  const first = hunks.get(unit.id)?.[0];
  const start = unitLocation(unit);
  if (first === undefined || unit.status !== "changed") return start;
  const line = first.newLines.length > 0 ? first.newStart : first.newStart + 1;
  return { file: unit.file, line: Math.max(line, start.line) };
}

/**
 * The functions of this code base a changed function started or stopped calling: the called function is the label,
 * a green arrow for a new call and a red cross for a removed one. A click opens the called function when it is in
 * the report. Calls with no known target are left out.
 */
function callRows(report: Report, unit: ReportUnit, location: SourceLocation): TreeNode[] {
  const units = new Map(report.units.map((u) => [u.id, u]));
  const rows = new Map<string, TreeNode>();
  for (const edge of report.call_edges) {
    if (edge.from !== unit.id || edge.change === "unchanged" || edge.to.startsWith(UNRESOLVED)) continue;
    const isNew = edge.change === "new";
    const target = units.get(edge.to);
    const note = target?.status === "added" ? ", a new function" : target?.status === "removed" ? ", a deleted function" : "";
    const key = `${edge.change} ${edge.to}`;
    if (rows.has(key)) continue;
    rows.set(key, node(`code/${unit.id}/call/${rows.size}`, shortName(edge.to), {
      description: `${isNew ? "new call" : "call removed"}${note}${edge.certainty === "possible" ? ", not certain" : ""}`,
      tooltip: isNew
        ? `NEW CALL\n${shortName(unit.id)} did not call ${shortName(edge.to)} before this change. Now it does.\n${edge.to}`
        : `CALL REMOVED\n${shortName(unit.id)} called ${shortName(edge.to)} before this change. Now it does not.\n${edge.to}`,
      location: target ? unitLocation(target) : location,
      icon: isNew ? CALL_ICONS.new : CALL_ICONS.removed,
      ...(target ? { unitId: edge.to } : {}),
    }));
  }
  return [...rows.values()];
}

function lineCountText(hunks: ListedHunk[]): string {
  const added = hunks.reduce((sum, hunk) => sum + hunk.newLines.length, 0);
  const deleted = hunks.reduce((sum, hunk) => sum + hunk.oldLines.length, 0);
  return `+${added} -${deleted}`;
}

/** The id of the row that stands for a changed function, so that other code can find that row. */
export const unitRowId = (unitId: string): string => `code/${unitId}`;

function unitRow(report: Report, unit: ReportUnit, hunks: UnitHunks): TreeNode {
  const location = firstChange(unit, hunks);
  const own = unit.status === "changed" ? (hunks.get(unit.id) ?? []) : [];
  const details = unit.details.map((text, i) => node(`code/${unit.id}/detail/${i}`, text, { location }));
  const description = own.length > 0 ? `${lineCountText(own)}  ${unitSummary(unit)}` : unitSummary(unit);
  return node(
    unitRowId(unit.id),
    shortName(unit.id),
    { description, tooltip: unit.id, location, unitId: unit.id, icon: unitIcon(unit.id, unit.status) },
    // The changed lines are in the compare, not here. A new or deleted function has every call new or removed.
    unit.status === "changed" ? [...details, ...callRows(report, unit, location)] : details,
  );
}

/** The units in the order a reader goes through them: file by file, top to bottom. */
function inReadingOrder(units: ReportUnit[]): ReportUnit[] {
  const line = (unit: ReportUnit): number => unitLocation(unit).line;
  return [...units].sort((a, b) => a.file.localeCompare(b.file) || line(a) - line(b));
}

interface Folder {
  folders: Map<string, Folder>;
  files: TreeNode[];
}

function countFiles(folder: Folder): number {
  return folder.files.length + [...folder.folders.values()].reduce((sum, inner) => sum + countFiles(inner), 0);
}

/** Folder rows first, then file rows, each in name order. A chain of folders with nothing else in them is one row. */
function folderRows(folder: Folder, path: string, idPrefix: string): TreeNode[] {
  const folders = [...folder.folders].sort(([a], [b]) => a.localeCompare(b)).map(([name, inner]) => {
    let label = name;
    let full = path === "" ? name : `${path}/${name}`;
    let shown = inner;
    while (shown.files.length === 0 && shown.folders.size === 1) {
      const [[next, only]] = [...shown.folders] as [[string, Folder]];
      label = `${label}/${next}`;
      full = `${full}/${next}`;
      shown = only;
    }
    return node(
      `${idPrefix}/folder/${full}`,
      label,
      { description: count(countFiles(shown), "file", "files"), tooltip: full, folderPath: full, expanded: true },
      folderRows(shown, full, idPrefix),
    );
  });
  return [...folders, ...folder.files];
}

/** Arranges file rows as the folder tree of the repository. */
function asFolderTree(files: { path: string; row: TreeNode }[], idPrefix: string): TreeNode[] {
  const root: Folder = { folders: new Map(), files: [] };
  for (const { path, row } of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    let folder = root;
    for (const name of path.split("/").slice(0, -1)) {
      if (!folder.folders.has(name)) folder.folders.set(name, { folders: new Map(), files: [] });
      folder = folder.folders.get(name)!;
    }
    folder.files.push(row);
  }
  return folderRows(root, "", idPrefix);
}

const OPEN_FILES_LIMIT = 40;

function fileRows(report: Report, units: ReportUnit[], hunks: UnitHunks, idPrefix: string, open = true): TreeNode[] {
  const byFile = new Map<string, ReportUnit[]>();
  for (const unit of inReadingOrder(units)) byFile.set(unit.file, [...(byFile.get(unit.file) ?? []), unit]);
  const expanded = open && units.length <= OPEN_FILES_LIMIT;
  const rows = [...byFile].map(([file, inFile]) => ({
    path: file,
    row: node(
      `${idPrefix}/${file}`,
      file.slice(file.lastIndexOf("/") + 1),
      {
        description: `${inFile.length} changed`,
        tooltip: file,
        filePath: file,
        location: firstChange(inFile[0]!, hunks),
        expanded,
      },
      inFile.map((unit) => unitRow(report, unit, hunks)),
    ),
  }));
  return asFolderTree(rows, idPrefix);
}

const UNKNOWN_SERVICE = "unknown";

function serviceName(service: string): string {
  return service === UNKNOWN_SERVICE ? "an outside service" : service;
}

/** A bare name (a helper's `url` parameter) says nothing to the reader; only a written path or URL is shown. */
function isWrittenPath(path: string | null): path is string {
  return path !== null && /[/:.'"{]/.test(path);
}

function requestText(method: string | null, path: string | null): string {
  return [method ?? "?", ...(isWrittenPath(path) ? [path] : [])].join(" ");
}

interface OutsideCall {
  isNew: boolean;
  label: string;
  detail: string;
  unit: string;
  file: string;
  line: number;
}

/**
 * Calls the changed code makes itself: the requests a changed function gained or lost. An unchanged function that
 * some entry point now reaches is listed by the call that reaches it, not as a change of its own.
 */
function directCalls(report: Report): OutsideCall[] {
  const changed = new Set(report.units.filter((unit) => ["added", "removed", "changed"].includes(unit.status)).map((unit) => unit.id));
  const text = (call: ServiceCall): string => `${requestText(call.method, call.path)}${call.timeout === null ? "" : ` timeout ${call.timeout}`}`;
  const key = (call: ServiceCall): string => JSON.stringify([call.unit, call.method, call.path, call.timeout]);
  return report.services.flatMap((change) => {
    const before = new Set(change.before.map(key));
    const after = new Set(change.after.map(key));
    const row = (isNew: boolean) => (call: ServiceCall): OutsideCall => ({
      isNew,
      label: `${shortName(call.unit)} ${isNew ? "now calls" : "no longer calls"} ${serviceName(change.service)}: ${text(call)}`,
      detail: call.certainty === "confirmed" ? "" : "not certain",
      unit: call.unit, file: call.file, line: call.line,
    });
    return [
      ...change.after.filter((call) => changed.has(call.unit) && !before.has(key(call))).map(row(true)),
      ...change.before.filter((call) => changed.has(call.unit) && !after.has(key(call))).map(row(false)),
    ];
  });
}

const requestsOf = (route: ServiceRoute): string =>
  [...new Set(route.reaches.map((reach) => requestText(reach.method, reach.path)))].join(", ");

/**
 * Calls that reach an outside service through helper functions: one row per calling function and helper. The engine
 * lists a call whose arguments changed as removed and new; when both make the same requests, nothing was gained or lost.
 */
function callsThroughHelpers(report: Report): OutsideCall[] {
  // The request as the engine has it, not as shown: a helper's URL can be a local whose value changed.
  const effect = (route: ServiceRoute): string => JSON.stringify([
    route.unit, route.target, route.reaches.map((reach) => [reach.service, reach.method, reach.path]), route.args.map((arg) => arg.expanded).filter((value) => value !== null),
  ]);
  const changesOf = new Map<string, Set<string>>();
  for (const route of report.service_routes) changesOf.set(effect(route), (changesOf.get(effect(route)) ?? new Set()).add(route.change));
  return report.service_routes
    .filter((route) => route.reaches.length > 0 && changesOf.get(effect(route))!.size === 1)
    .map((route) => {
      const services = [...new Set(route.reaches.map((reach) => serviceName(reach.service)))].join(", ");
      const requests = requestsOf(route);
      const isNew = route.change === "new";
      return {
        isNew,
        label: `${shortName(route.unit)} ${isNew ? "now reaches" : "no longer reaches"} ${services} through ${shortName(route.target)}`,
        detail: `${requests}${route.certainty === "confirmed" ? "" : ", not certain"}`,
        unit: route.unit, file: route.file, line: route.line,
      };
    });
}

function serviceRows(report: Report, testUnits: Set<string>): TreeNode[] {
  // A service call can be in a function that did not change, which the report has no unit (and no `is_test`) for.
  const testFiles = new Set(report.test_files);
  const rows = new Map<string, TreeNode>();
  for (const call of [...directCalls(report), ...callsThroughHelpers(report)]) {
    if (rows.has(call.label) || testUnits.has(call.unit) || testFiles.has(call.file)) continue;
    rows.set(
      call.label,
      node(`effects/service/${rows.size}`, call.label, {
        description: call.detail,
        tooltip: call.unit,
        location: { file: call.file, line: call.line },
        unitId: call.unit,
        icon: tinted("cloud", tintOf(call.isNew, !call.isNew)),
      }),
    );
  }
  return [...rows.values()];
}

/** What one contract entry says, as a sentence: "f now logs", "New endpoint", "f no longer raises". */
function contractLabel(contract: ContractChange, where: string): { label: string; description: string } {
  const { kind, before, after } = contract;
  if (before !== null && after !== null) {
    const what = { signature: "parameters changed", raises: "raises different errors", route: "endpoint changed", "config-key": "config value changed", "log-line": "log message changed", metric: "metric changed" }[kind];
    return { label: `${where}: ${what}`, description: `${before}  ->  ${after}` };
  }
  const isNew = after !== null;
  const text = after ?? before ?? "";
  if (kind === "route") return { label: `${isNew ? "New endpoint" : "Endpoint removed"}: ${text}`, description: where };
  const verb = {
    signature: isNew ? "now takes" : "no longer takes",
    raises: isNew ? "can now raise" : "no longer raises",
    "config-key": isNew ? "now reads config" : "no longer reads config",
    "log-line": isNew ? "now logs" : "no longer logs",
    metric: isNew ? "now records" : "no longer records",
  }[kind];
  return { label: `${where} ${verb}: ${text}`, description: "" };
}

/**
 * A new function's log lines, errors and parameters are part of the new function, not a change to something that
 * existed: only its endpoint and the config it needs are listed. The same holds for a deleted function.
 */
function isContractChange(contract: ContractChange, statusOf: Map<string, UnitStatus>): boolean {
  if (contract.kind === "route" || contract.kind === "config-key" || contract.unit === null) return true;
  const status = statusOf.get(contract.unit);
  return status !== "added" && status !== "removed";
}

const CONTRACT_ICONS: Record<ContractChange["kind"], string> = {
  signature: "symbol-parameter",
  raises: "error",
  route: "link",
  "config-key": "gear",
  "log-line": "output",
  metric: "graph",
};

function contractRow(contract: ContractChange, i: number): TreeNode {
  const where = contract.unit ? shortName(contract.unit) : contract.file;
  const { label, description } = contractLabel(contract, where);
  return node(`effects/contract/${i}`, label, {
    description,
    tooltip: `${where}\nbefore: ${contract.before ?? "(nothing)"}\nafter: ${contract.after ?? "(nothing)"}`,
    location: { file: contract.file, line: contract.line },
    ...(contract.unit ? { unitId: contract.unit } : {}),
    icon: tinted(CONTRACT_ICONS[contract.kind], tintOf(contract.before === null, contract.after === null)),
  });
}

const DATA_VERBS: Record<DataUse["op"], string> = {
  select: "reads rows",
  insert: "adds rows",
  update: "updates rows",
  delete: "deletes rows",
  dynamic: "runs a query",
};

const DATA_ICONS: Record<DataUse["op"], string> = { select: "search", insert: "add", update: "edit", delete: "trash", dynamic: "database" };

function dataUseRow(use: DataUse, id: string): TreeNode {
  const how = use.change === "new" ? "now" : use.change === "removed" ? "no longer" : "differently:";
  const columns = use.columns.filter((column) => column !== "?").join(", ");
  const condition = use.condition.length > 0 ? `where ${use.condition.join(" and ")}` : "";
  // Top-level code holds the text of a query that functions run; it does not run it.
  const isConstant = use.unit.endsWith(`::${MODULE_NAME}`);
  const what = { new: "New", removed: "Deleted", changed: "Changed" }[use.change];
  const label = isConstant ? `${what} query at the top of ${use.file.slice(use.file.lastIndexOf("/") + 1)}: ${DATA_VERBS[use.op]}` : `${shortName(use.unit)} ${how} ${DATA_VERBS[use.op]}`;
  return node(id, label, {
    description: [columns, condition].filter((part) => part !== "").join("  "),
    tooltip: use.unit,
    location: { file: use.file, line: use.line },
    unitId: use.unit,
    icon: tinted(DATA_ICONS[use.op], tintOf(use.change === "new", use.change === "removed")),
  });
}

/** One table: its structure changes (migrations, models), then the source code that uses it differently. */
function tableRow(change: DataChange, i: number, testUnits: Set<string>): TreeNode | undefined {
  const structure = change.structure.map((s, j) =>
    node(`effects/data/${i}/s${j}`, `${s.op} ${s.column ?? s.index ?? ""}`.trim(), {
      description: [s.nullable === null ? null : s.nullable ? "nullable" : "not null", s.detail].filter((p): p is string => p !== null).join(", "),
      location: { file: s.file, line: s.line },
    }),
  );
  const uses = change.use.filter((use) => !testUnits.has(use.unit)).map((use, j) => dataUseRow(use, `effects/data/${i}/u${j}`));
  const children = [...structure, ...uses];
  if (children.length === 0) return undefined;
  // The engine names the table by what the query is built on; an expression there is not a table name.
  const label = /^\w+(\.\w+)*$/.test(change.table) && change.table !== "unknown" ? `Table ${change.table}` : "A query on a table that was not identified";
  return node(`effects/data/${i}`, label, { icon: { id: "table" }, description: structure.length > 0 ? "structure changed" : "" }, children);
}

function effectGroups(report: Report): TreeNode[] {
  const statusOf = new Map(report.units.map((unit) => [unit.id, unit.status]));
  const testUnits = new Set(report.units.filter((unit) => unit.is_test).map((unit) => unit.id));
  const services = serviceRows(report, testUnits);
  const tables = report.data.map((change, i) => tableRow(change, i, testUnits)).filter((row): row is TreeNode => row !== undefined);
  const contracts = report.contracts
    .filter((contract) => isContractChange(contract, statusOf) && !(contract.unit !== null && testUnits.has(contract.unit)));
  const [parameters, visible] = [contracts.filter((c) => c.kind === "signature"), contracts.filter((c) => c.kind !== "signature")];
  return [
    group("effects/services", "Calls to other services", services, { icon: { id: "cloud" } }),
    group("effects/data", "Database", tables, { icon: { id: "database" } }),
    group("effects/contracts", "Endpoints, errors and log messages", visible.map(contractRow), { icon: { id: "megaphone" } }),
    group("effects/parameters", "Parameters of existing functions", parameters.map((c, i) => contractRow(c, visible.length + i)), { icon: { id: "symbol-parameter" } }),
  ].filter((g) => g.children.length > 0);
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Files the change touches in which the report has no function: config, docs, other languages. */
function otherFileRows(report: Report, files: ListedFile[]): { path: string; row: TreeNode }[] {
  const analysed = new Set(report.units.map((unit) => unit.file));
  return files
    .filter((file) => !analysed.has(file.path))
    .map((file) => {
      const what = file.status === "renamed" ? `renamed from ${file.oldPath}` : file.status;
      return {
        path: file.path,
        row: node(`files/${file.path}`, file.path.slice(file.path.lastIndexOf("/") + 1), {
          description: what,
          tooltip: file.path,
          filePath: file.path,
          location: { file: file.path, line: 1 },
        }),
      };
    });
}

/** Tests are apart and closed: what could not be read there says nothing about the code that runs. */
function unreadRows(source: Unrecognised[], tests: Unrecognised[]): TreeNode[] {
  const inTests = tests.map((item, i) =>
    node(`unread/tests/${i}`, `${item.file}:${item.line}`, { description: item.text, location: { file: item.file, line: Math.max(1, item.line) } }));
  return [...unrecognisedGroups(source), ...(inTests.length > 0 ? [group("unread/tests", "In tests", inTests)] : [])];
}

/** `hidden` holds the ids of units the reviewer's filters hide; they are left out of every list. */
export function buildReview(report: Report, changed: ListedFile[] = [], hidden: ReadonlySet<string> = new Set()): TreeNode[] {
  const hunks = hunksByUnit(report, changed);
  const listed = report.units.filter((unit) => !hidden.has(unit.id));
  const real = listed.filter((unit) => !isQuiet(unit, hunks));
  const quiet = listed.filter((unit) => isQuiet(unit, hunks));
  const source = real.filter((unit) => !unit.is_test);
  const tests = real.filter((unit) => unit.is_test);
  const otherFiles = new Set(changed.map((file) => file.path));
  const notRead = report.unrecognised.filter((item) => !(item.reason === "unsupported-language" && otherFiles.has(item.file)));
  const testFiles = new Set(report.test_files);
  const [unreadTests, unread] = [notRead.filter((item) => testFiles.has(item.file)), notRead.filter((item) => !testFiles.has(item.file))];
  const files = new Set(source.map((unit) => unit.file)).size;
  const effects = effectGroups(report);
  const title = node("review/title", `${count(source.length, "function", "functions")} changed in ${count(files, "file", "files")}`, {
    description: `${report.base} compared with ${report.head}`,
    tooltip: "Click a row to compare it with the base. Right-click a function for its call graph.",
    icon: { id: "git-compare" },
  });
  const sections = [
    group("effects", "Effects outside this code", effects, { expanded: true, icon: { id: "zap" } }),
    group("code", "Changed code", fileRows(report, source, hunks, "code/file"), { count: source.length, expanded: true, icon: { id: "code" } }),
    group("tests", "Changed tests", fileRows(report, tests, hunks, "tests/file"), { count: tests.length, icon: { id: "beaker" } }),
    group("quiet", "Same behaviour: only comments, formatting or names differ", fileRows(report, quiet, hunks, "quiet/file", false), { count: quiet.length, icon: { id: "eye-closed" } }),
    group("files", "Other changed files", asFolderTree(otherFileRows(report, changed), "files"), { icon: { id: "files" } }),
    group("unread", "Could not analyse", unreadRows(unread, unreadTests), { count: unread.filter((item) => item.in_change).length, icon: { id: "question" } }),
  ];
  return [title, ...sections.filter((section) => section.children.length > 0)];
}

export interface ChangeStop {
  /** What the stop is called in the status bar: a unit id, or a file path in the plain view. */
  unitId: string;
  file: string;
  line: number;
}

/**
 * Every function whose behaviour can differ, in reading order, source before tests: the stops of "next change"
 * and "previous change". Each stop is the first line that differs.
 */
export function changeStops(report: Report, changed: ListedFile[] = [], hidden: ReadonlySet<string> = new Set()): ChangeStop[] {
  const hunks = hunksByUnit(report, changed);
  const real = report.units.filter((unit) => !hidden.has(unit.id) && !isQuiet(unit, hunks));
  const stop = (unit: ReportUnit): ChangeStop => ({ unitId: unit.id, ...firstChange(unit, hunks) });
  return [
    ...inReadingOrder(real.filter((unit) => !unit.is_test)),
    ...inReadingOrder(real.filter((unit) => unit.is_test)),
  ].map(stop);
}

const STATUS_LETTERS: Record<ListedFile["status"], string> = { added: "A", deleted: "D", renamed: "R", changed: "M" };

function lineText(lines: ListedFile["lines"]): string {
  return lines === null ? "" : `+${lines.added} -${lines.deleted}`;
}

/**
 * The plain view: every changed file as git sees it, one row each. When a report is given, a file's row opens to
 * the functions that changed in it.
 */
export function buildFileList(files: ListedFile[], comparing: string, report?: Report): TreeNode[] {
  const added = files.reduce((sum, file) => sum + (file.lines?.added ?? 0), 0);
  const deleted = files.reduce((sum, file) => sum + (file.lines?.deleted ?? 0), 0);
  const title = node("files/title", `${count(files.length, "file", "files")} changed`, {
    description: `+${added} -${deleted}   ${comparing}`,
    tooltip: "Click a file to compare it with the base.",
    icon: { id: "git-compare" },
  });
  const hunks = report ? hunksByUnit(report, files) : new Map();
  const rows = files.map((file) => {
    const from = file.status === "renamed" ? `from ${file.oldPath}` : "";
    const units = report ? inReadingOrder(report.units.filter((unit) => unit.file === file.path && !isQuiet(unit, hunks))) : [];
    return {
      path: file.path,
      row: node(
        `files/${file.path}`,
        file.path.slice(file.path.lastIndexOf("/") + 1),
        {
          description: [STATUS_LETTERS[file.status], lineText(file.lines), from].filter((part) => part !== "").join("  "),
          tooltip: `${file.path} (${file.status})`,
          filePath: file.path,
          location: { file: file.path, line: file.hunks?.[0]?.newStart ?? 1 },
        },
        (report ? units : []).map((unit) => unitRow(report!, unit, hunks)),
      ),
    };
  });
  return [title, ...asFolderTree(rows, "files")];
}

/** Every changed file, in the order the plain view lists them: the stops of "next" and "previous" there. */
export function fileStops(files: ListedFile[]): ChangeStop[] {
  return files.map((file) => ({ unitId: file.path, file: file.path, line: file.hunks?.[0]?.newStart ?? 1 }));
}
