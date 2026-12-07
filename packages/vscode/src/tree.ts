// Pure rendering: turns a Report into plain tree-node data. No `vscode` import.
// The reviewed repo is untrusted, so every label, description and tooltip goes through `printable`.
import type {
  CallEdge,
  CallerRef,
  CallPlace,
  ContractChange,
  DataChange,
  Report,
  ReportUnit,
  RouteServiceCall,
  ServiceCall,
  ServiceChange,
  ServiceRoute,
  Unrecognised,
} from "../../engine/src/report.js";

export interface SourceLocation {
  /** Path relative to the repository root. */
  file: string;
  /** 1-based line. */
  line: number;
}

/** What a row is in the call graph; each has its own colour (see rowColors.ts). The text always says it too. */
export type Tone = "focus" | "callers" | "callees" | "entry" | "added" | "removed";

export interface TreeNode {
  id: string;
  label: string;
  description?: string;
  /** Plain text only. Never markdown. */
  tooltip?: string;
  location?: SourceLocation;
  /** Set on a row that stands for one unit, so that the row can offer "Show call graph". */
  unitId?: string;
  /** The command a click on this row runs; a row with a `location` opens its compare when this is not set. */
  action?: string;
  /** A codicon name, with an optional theme colour. */
  icon?: { id: string; color?: string };
  /** Repo-relative path of the folder this row stands for; the row then gets the folder icon. */
  folderPath?: string;
  /** Repo-relative path of the file this row stands for; the row then gets that file's icon. */
  filePath?: string;
  /** Colours the text of the row. */
  tone?: Tone;
  /** Show open when first drawn. Default is collapsed. */
  expanded?: boolean;
  /** Set on the row of a changed function: whether the reviewer marked it reviewed. The row then has a checkbox. */
  isReviewed?: boolean;
  children: TreeNode[];
}

// C0, DEL, C1, and the bidi embedding/override (U+202A-E) and isolate (U+2066-9) controls.
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

/** Replaces each control or bidi character with a visible escape such as `\x1b` or `‮`. */
export function printable(text: string): string {
  return text.replace(UNPRINTABLE, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16)}`;
  });
}

export type NodeExtras = Partial<Omit<TreeNode, "id" | "label" | "children">>;

export function node(id: string, label: string, rest: NodeExtras = {}, children: TreeNode[] = []): TreeNode {
  const { description, tooltip, ...others } = rest;
  return {
    id,
    label: printable(label),
    children,
    ...others,
    ...(description !== undefined ? { description: printable(description) } : {}),
    // A tooltip may have several lines: line breaks stay, every other control character is made visible.
    ...(tooltip !== undefined ? { tooltip: tooltip.split("\n").map(printable).join("\n") } : {}),
  };
}

export function messageNode(text: string): TreeNode {
  return node("message", text);
}

export function group(
  id: string,
  label: string,
  children: TreeNode[],
  extras: NodeExtras & { count?: number } = {},
): TreeNode {
  const { count = children.length, ...rest } = extras;
  return node(id, label, { description: String(count), ...rest }, children);
}

function unitLabel(unit: ReportUnit): string {
  return isModuleLevel(unit.id) ? `${unit.file} (module level)` : unit.id;
}

function labelFor(id: string, units: Map<string, ReportUnit>): string {
  const unit = units.get(id);
  return unit ? unitLabel(unit) : id;
}

export function unitLocation(unit: ReportUnit): SourceLocation {
  return { file: unit.file, line: unit.lines.head?.start ?? unit.lines.base?.start ?? 1 };
}

function callerNode(parent: string, caller: CallerRef): TreeNode {
  return node(`${parent}/caller/${caller.id}`, `called by ${caller.id}`, {
    description: `${caller.certainty}${caller.changed ? ", changed" : ""}`,
  });
}

function unitNode(unit: ReportUnit): TreeNode {
  const id = `unit/${unit.id}`;
  const location = unitLocation(unit);
  const details = unit.details.map((text, i) => node(`${id}/detail/${i}`, text, { location }));
  const callers = unit.callers.map((c) => callerNode(id, c));
  return node(
    id,
    unitLabel(unit),
    { description: [unit.status, ...unit.kinds].join(", "), location, tooltip: unit.id, unitId: unit.id },
    [...details, ...callers],
  );
}

/** Source first (expanded), tests after (collapsed). Rows with no known unit count as source. */
function splitByTests(
  id: string,
  items: { isTest: boolean; node: TreeNode }[],
): TreeNode[] {
  const source = items.filter((i) => !i.isTest).map((i) => i.node);
  const tests = items.filter((i) => i.isTest).map((i) => i.node);
  return [
    group(`${id}/source`, "Source", source, { expanded: true }),
    group(`${id}/tests`, "Tests", tests),
  ];
}

function contractNode(c: ContractChange, i: number): TreeNode {
  const before = c.before ?? "(none)";
  const after = c.after ?? "(none)";
  return node(`contract/${i}`, `${c.kind}: ${c.unit ?? c.file}`, {
    description: `${before} -> ${after}`,
    location: { file: c.file, line: c.line },
  });
}

function edgeNode(edge: CallEdge, i: number, units: Map<string, ReportUnit>): TreeNode {
  // A removed edge's `to` is a base-side id, so it may match no head unit: open the caller instead.
  const target = edge.change === "removed" ? units.get(edge.from) : (units.get(edge.to) ?? units.get(edge.from));
  return node(`edge/${i}`, `-> ${labelFor(edge.to, units)}`, {
    description: `${edge.change}, ${edge.certainty} (${edge.certainty_source})`,
    tooltip: `${edge.from} -> ${edge.to}`,
    ...(target ? { location: unitLocation(target) } : {}),
  });
}

/** One node per calling unit; new and removed edges first, unchanged ones in a collapsed child. */
function graphNodes(report: Report, units: Map<string, ReportUnit>): TreeNode[] {
  const byCaller = new Map<string, TreeNode[]>();
  const counts = new Map<string, Record<CallEdge["change"], number>>();
  const unchangedByCaller = new Map<string, TreeNode[]>();
  report.call_edges.forEach((edge, i) => {
    const leaf = edgeNode(edge, i, units);
    const bucket = edge.change === "unchanged" ? unchangedByCaller : byCaller;
    bucket.set(edge.from, [...(bucket.get(edge.from) ?? []), leaf]);
    const c = counts.get(edge.from) ?? { new: 0, removed: 0, unchanged: 0 };
    c[edge.change] += 1;
    counts.set(edge.from, c);
  });
  const items = [...counts.keys()].map((from) => {
    const c = counts.get(from)!;
    const unchanged = unchangedByCaller.get(from) ?? [];
    const unit = units.get(from);
    const id = `graph/${from}`;
    const unchangedGroup =
      unchanged.length > 0
        ? [node(`${id}/unchanged`, `unchanged (${unchanged.length})`, {}, unchanged)]
        : [];
    return {
      isTest: unit?.is_test === true,
      node: node(
        id,
        labelFor(from, units),
        {
          description: `${c.new} new, ${c.removed} removed, ${c.unchanged} unchanged`,
          tooltip: from,
          unitId: from,
          ...(unit ? { location: unitLocation(unit) } : {}),
        },
        [...(byCaller.get(from) ?? []), ...unchangedGroup],
      ),
    };
  });
  return splitGraph(items);
}

/** Graph: source units sit directly in the group; tests go in a collapsed "Tests" sub-group. */
function splitGraph(items: { isTest: boolean; node: TreeNode }[]): TreeNode[] {
  const source = items.filter((i) => !i.isTest).map((i) => i.node);
  const tests = items.filter((i) => i.isTest).map((i) => i.node);
  return tests.length > 0 ? [...source, group("graph/tests", "Tests", tests)] : source;
}

function certaintyWord(certainty: string | undefined): string {
  return certainty ?? "certainty not reported";
}

function target(method: string | null, path: string | null): string {
  return [method, path].filter((p): p is string => p !== null).join(" ") || "(no path)";
}

function callNode(id: string, side: "before" | "after", call: ServiceCall): TreeNode {
  const guards = call.guards.length > 0 ? `, guards: ${call.guards.join("; ")}` : "";
  return node(id, `${side}: ${target(call.method ?? "?", call.path)}`, {
    description: `${certaintyWord(call.certainty)}, from ${call.unit}${guards}`,
    location: { file: call.file, line: call.line },
  });
}

function serviceNode(change: ServiceChange, i: number): TreeNode {
  const id = `service/${i}`;
  const calls = [
    ...change.before.map((c, j) => callNode(`${id}/b${j}`, "before", c)),
    ...change.after.map((c, j) => callNode(`${id}/a${j}`, "after", c)),
  ];
  return node(
    id,
    `${change.entry_point} -> ${change.service}`,
    { description: `${change.before.length} before, ${change.after.length} after` },
    calls,
  );
}

export function dataNode(change: DataChange, i: number): TreeNode {
  const id = `data/${i}`;
  const structure = change.structure.map((s, j) =>
    node(`${id}/s${j}`, `${s.op} ${s.column ?? s.index ?? ""}`.trim(), {
      description: [s.nullable === null ? null : s.nullable ? "nullable" : "not null", s.detail]
        .filter((p): p is string => p !== null)
        .join(", "),
      location: { file: s.file, line: s.line },
    }),
  );
  const uses = change.use.map((u, j) => {
    const location = { file: u.file, line: u.line };
    const side = (name: string, columns: string[], condition: string[], key: string): TreeNode =>
      node(`${id}/u${j}/${key}`, `${name}: ${u.op} ${columns.join(", ")}`.trim(), {
        description: condition.length > 0 ? `where ${condition.join(" and ")}` : "no condition",
        location,
      });
    const sides =
      u.change === "changed" && u.before
        ? [side("before", u.before.columns, u.before.condition, "before"), side("after", u.columns, u.condition, "after")]
        : [];
    const detail = u.detail !== undefined ? [node(`${id}/u${j}/detail`, u.detail, { location })] : [];
    return node(`${id}/u${j}`, `${u.op} ${u.columns.join(", ")}`.trim(), {
      description: `${u.change} in ${u.unit}`,
      ...(u.condition.length > 0 ? { tooltip: `where ${u.condition.join(" and ")}` } : {}),
      location,
    }, [...sides, ...detail]);
  });
  return node(
    id,
    change.table,
    { description: `${change.structure.length} structure, ${change.use.length} use` },
    [...structure, ...uses],
  );
}

const MAX_LABEL = 100;

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string): string {
  return text.length <= MAX_LABEL ? text : `${text.slice(0, MAX_LABEL - 3)}...`;
}

function reachNode(id: string, r: RouteServiceCall): TreeNode {
  const asWritten = r.path_as_written !== undefined ? `path as written in the called unit: ${r.path_as_written}; ` : "";
  return node(id, `reaches ${r.service}: ${target(r.method ?? "?", r.path)}`, {
    description: `${r.hops} ${r.hops === 1 ? "hop" : "hops"}, ${r.certainty}`,
    tooltip: `${asWritten}${r.unit}`,
    location: { file: r.file, line: r.line },
  });
}

function routeNode(route: ServiceRoute, i: number): TreeNode {
  const id = `route/${i}`;
  const args = route.args.map((a) => oneLine(a.expanded ?? a.text)).join(", ");
  const full = `${route.call}(${args})`;
  const location = { file: route.file, line: route.line };
  const guards =
    route.guards.length > 0 ? [node(`${id}/guards`, `guards: ${route.guards.join(" > ")}`, { location })] : [];
  const entries = route.entry_points.map((e, j) => node(`${id}/entry/${j}`, `entry point: ${e}`));
  const reaches = route.reaches.map((r, j) => reachNode(`${id}/reach/${j}`, r));
  const truncated = route.truncated === true ? [node(`${id}/truncated`, "search stopped at the hop limit")] : [];
  return node(id, truncate(oneLine(full)), {
    description: `${route.change}, ${route.certainty}`,
    tooltip: `${full} | ${route.unit} -> ${route.target}`,
    location,
  }, [...guards, ...entries, ...reaches, ...truncated]);
}

function unrecognisedNode(u: Unrecognised, i: number): TreeNode {
  const parts = [`not understood: ${u.reason}`, ...(u.side ? [`${u.side} side`] : []), ...(u.text ? [u.file] : [])];
  return node(`unrecognised/${i}`, u.text || u.file, {
    description: parts.join(", "),
    // line 0 means the whole file was skipped
    location: { file: u.file, line: Math.max(1, u.line) },
  });
}

const FIRST_REASON = "config-changed";
const SETUP_FILE = ".diffsense.yml";
const SHORT_SHA = 7;

/** A line for the reader when a setup file, and not the caller, chose the base. Nothing to open for a --config file. */
function baseNote(report: Report): TreeNode[] {
  const source = report.base_source;
  if (source === null) return [];
  const where = source.from === "reviewed-commit" ? "the setup file of the reviewed commit" : "the setup file given with --config";
  return [
    node("header/note", `base "${source.ref}" (${source.sha.slice(0, SHORT_SHA)}) was taken from ${where}`, {
      ...(source.from === "reviewed-commit" ? { location: { file: SETUP_FILE, line: 1 } } : {}),
    }),
  ];
}
const LAST_REASON = "unsupported-language";

function reasonRank(reason: string): number {
  return reason === FIRST_REASON ? -1 : reason === LAST_REASON ? 1 : 0;
}

/** Groups by reason (any reason the type holds). config-changed first, unsupported-language last and collapsed. */
export function unrecognisedGroups(items: Unrecognised[]): TreeNode[] {
  const inChange = new Map<string, TreeNode[]>();
  const outside: TreeNode[] = [];
  items.forEach((u, i) => {
    const leaf = unrecognisedNode(u, i);
    if (u.in_change === false) {
      outside.push(leaf);
      return;
    }
    inChange.set(u.reason, [...(inChange.get(u.reason) ?? []), leaf]);
  });
  const reasons = [...inChange.keys()].sort((a, b) => reasonRank(a) - reasonRank(b));
  const groups = reasons.map((reason) => {
    const children = inChange.get(reason) ?? [];
    return group(`unrecognised/reason/${reason}`, reason, children, { expanded: reason !== LAST_REASON });
  });
  return outside.length > 0
    ? [...groups, group("unrecognised/outside", "Not part of this change", outside)]
    : groups;
}

/** Builds the top-level nodes. Empty views are kept (count 0) so the user sees they were checked. */
export function buildTree(report: Report): TreeNode[] {
  const units = new Map(report.units.map((u) => [u.id, u]));
  const notUnderstood = report.unrecognised;
  const notes = baseNote(report);
  const header = node("header", `${report.base}..${report.head}`, {
    description:
      `${report.units.length} units, ${report.contracts.length} contracts, ` +
      `${report.services.length} services, ${report.service_routes.length} service routes, ` +
      `${report.data.length} tables, ${notUnderstood.length} not understood`,
    tooltip: `${report.repo} (${report.language.join(", ")})`,
    ...(notes.length > 0 ? { expanded: true } : {}),
  }, notes);
  const kindItems = report.units.map((u) => ({ isTest: u.is_test === true, node: unitNode(u) }));
  return [
    header,
    group("kinds", "Change kinds", splitByTests("kinds", kindItems), { count: report.units.length }),
    group("contracts", "Contracts", report.contracts.map(contractNode)),
    group("graph", "Changed call graph", graphNodes(report, units), { count: report.call_edges.length }),
    group(
      "services",
      "Outside services",
      [
        ...report.services.map(serviceNode),
        group("routes", "Through helper functions", report.service_routes.map(routeNode)),
      ],
      { count: report.services.length + report.service_routes.length },
    ),
    group("data", "Data", report.data.map(dataNode)),
    group("unrecognised", "Not understood", unrecognisedGroups(report.unrecognised), {
      count: notUnderstood.length,
    }),
  ];
}

const MODULE_SUFFIX = "::<module>";

/** True for the id of a file's top-level code (`tickets.py::<module>`), which is no function. */
export const isModuleLevel = (unitId: string): boolean => unitId.endsWith(MODULE_SUFFIX);

/**
 * The reported unit that holds `line` of `file` on the given side: the smallest one, so a method wins over its
 * file's module-level unit. Undefined when no reported unit covers the line.
 */
export function unitAt(report: Report, file: string, line: number, side: "base" | "head"): ReportUnit | undefined {
  const holds = (unit: ReportUnit): boolean => {
    const range = unit.lines[side];
    return unit.file === file && range !== null && range.start <= line && line <= range.end;
  };
  const size = (unit: ReportUnit): number => {
    const range = unit.lines[side];
    const lines = range ? range.end - range.start : 0;
    return isModuleLevel(unit.id) ? Number.MAX_SAFE_INTEGER : lines;
  };
  return report.units.filter(holds).sort((a, b) => size(a) - size(b))[0];
}

export const UNRESOLVED_PREFIX = "unresolved:";
const GRAPH_DEPTH = 4;

const CHANGE_COLORS = {
  added: "gitDecoration.addedResourceForeground",
  removed: "gitDecoration.deletedResourceForeground",
  changed: "gitDecoration.modifiedResourceForeground",
  moved: "gitDecoration.renamedResourceForeground",
  renamed: "gitDecoration.renamedResourceForeground",
} as const;

export type IconTint = keyof typeof CHANGE_COLORS;

/** A codicon in the colour of what happened: green for new, red for removed, amber for changed. No tint, no colour. */
export function tinted(id: string, tint?: IconTint): { id: string; color?: string } {
  return tint === undefined ? { id } : { id, color: CHANGE_COLORS[tint] };
}

/**
 * The icon of a unit by what it is: the file's top-level code, a test, a method, a class or a function. Python
 * names tell which: a dotted name is a method, a capital first letter is a class.
 */
export function unitIcon(unitId: string, tint?: IconTint): { id: string; color?: string } {
  const at = unitId.indexOf("::");
  const name = at < 0 ? unitId : unitId.slice(at + 2);
  const last = name.slice(name.lastIndexOf(".") + 1);
  const shape =
    name === "<module>" ? "symbol-file"
    : last.startsWith("test_") ? "beaker"
    : name.includes(".") ? "symbol-method"
    : /^[A-Z]/.test(name) ? "symbol-class"
    : "symbol-function";
  return tinted(shape, tint);
}

/** Icons of a call: an outgoing arrow, green when the change added the call; a struck circle when it removed it. */
export const CALL_ICONS = {
  new: tinted("call-outgoing", "added"),
  removed: tinted("circle-slash", "removed"),
  unchanged: tinted("call-outgoing"),
} as const;

/** `app/x.py::Ticket.save` as `Ticket.save`; a call with no known target as it is written. */
export function plainName(id: string): string {
  if (id.startsWith(UNRESOLVED_PREFIX)) return id.slice(UNRESOLVED_PREFIX.length);
  const at = id.indexOf("::");
  const name = at < 0 ? id : id.slice(at + 2);
  return name === "<module>" ? "(top of file)" : name;
}

export function fileOf(id: string): string {
  const at = id.indexOf("::");
  return at < 0 ? "" : id.slice(0, at);
}

/** What a reader needs to know about the function at the other end of a call. */
function targetNote(id: string, units: Map<string, ReportUnit>): string {
  if (id.startsWith(UNRESOLVED_PREFIX)) return "library or unknown code";
  const unit = units.get(id);
  const status = unit === undefined ? "not changed" : unit.status === "added" ? "new function" : unit.status === "removed" ? "deleted function" : "changed too";
  return `${status}  ${fileOf(id)}`;
}

const CALL_TITLES: Record<CallEdge["change"], string> = { new: "NEW CALL", removed: "CALL REMOVED", unchanged: "CALL NOT CHANGED" };

/** The hover text of a call: what the change did to it, in a full sentence, then the full names. */
function callTooltip(edge: CallEdge): string {
  const from = plainName(edge.from);
  const to = plainName(edge.to);
  const sentence = {
    new: `${from} did not call ${to} before this change. Now it does.`,
    removed: `${from} called ${to} before this change. Now it does not.`,
    unchanged: `${from} called ${to} before this change and still does.`,
  }[edge.change];
  const doubt = edge.certainty === "confirmed" ? "" : "\nThe tool is not certain which code this call reaches.";
  return `${CALL_TITLES[edge.change]}\n${sentence}${doubt}\nfrom: ${edge.from}\nto: ${edge.to}`;
}

interface GraphContext {
  report: Report;
  units: Map<string, ReportUnit>;
}

/** One function a unit calls. A reported target opens to its own calls, so the tree can be followed downwards. */
function calleeNode(id: string, edge: CallEdge, context: GraphContext, path: string[]): TreeNode {
  const { units } = context;
  const target = units.get(edge.to);
  const from = units.get(edge.from);
  const location = target ? unitLocation(target) : from ? unitLocation(from) : undefined;
  const deeper = target !== undefined && path.length < GRAPH_DEPTH && !path.includes(edge.to);
  return node(
    id,
    plainName(edge.to),
    {
      description: targetNote(edge.to, units),
      tooltip: callTooltip(edge),
      icon: CALL_ICONS[edge.change],
      ...(edge.change === "new" ? { tone: "added" as const } : edge.change === "removed" ? { tone: "removed" as const } : {}),
      ...(target ? { unitId: edge.to } : {}),
      ...(location ? { location } : {}),
    },
    deeper ? callGroups(id, edge.to, context, [...path, edge.to]) : [],
  );
}

/** The calls of one unit in three groups: added by this change, removed by it, and kept. Empty groups are left out. */
function callGroups(idPrefix: string, unitId: string, context: GraphContext, path: string[]): TreeNode[] {
  const edges = context.report.call_edges.filter((edge) => edge.from === unitId);
  const isKnown = (edge: CallEdge): boolean => !edge.to.startsWith(UNRESOLVED_PREFIX);
  const rows = (change: CallEdge["change"]): TreeNode[] =>
    edges
      .filter((edge) => edge.change === change && isKnown(edge))
      .map((edge, i) => calleeNode(`${idPrefix}/${change}/${i}`, edge, context, path));
  const other = edges.filter((edge) => !isKnown(edge)).map((edge, i) => calleeNode(`${idPrefix}/other/${i}`, edge, context, path));
  return [
    group(`${idPrefix}/new`, "New calls (added by this change)", rows("new"), { expanded: true, tooltip: "Calls this function did not make before the change.", icon: tinted("diff-added", "added") }),
    group(`${idPrefix}/removed`, "Calls removed by this change", rows("removed"), { expanded: true, tooltip: "Calls this function made before the change and does not make now.", icon: tinted("diff-removed", "removed") }),
    group(`${idPrefix}/unchanged`, "Calls it had before and still has", rows("unchanged"), { tooltip: "Calls the change did not touch.", icon: { id: "dash" } }),
    group(`${idPrefix}/other`, "Calls to libraries or code that was not found", other, { icon: { id: "library" } }),
  ].filter((g) => g.children.length > 0);
}

export const STATUS_WORDS: Record<ReportUnit["status"], string> = { added: "new function", removed: "deleted function", changed: "changed", moved: "moved", renamed: "renamed" };

const CALLER_DEPTH = 10;
/** With more callers than this at one step, the rows start closed. */
const OPEN_CALLERS = 5;

/** The call places of a report; for a report without them, the calls of its changed functions. */
export function callPlaces(report: Report, units: Map<string, ReportUnit>): CallPlace[] {
  if (report.callers) return report.callers;
  return report.call_edges.flatMap((edge) => {
    const from = units.get(edge.from);
    if (!from || edge.change === "removed" || edge.certainty === "unresolved") return [];
    return [{ from: edge.from, to: edge.to, ...unitLocation(from), side: "head" as const, certainty: edge.certainty, is_test: from.is_test, entry_points: [] }];
  });
}

interface CallerContext {
  units: Map<string, ReportUnit>;
  callsTo: Map<string, CallPlace[]>;
  /** "<from> <to>" of the calls this change added. */
  added: Set<string>;
}

/** `Ticket.save` as `save`: the side bar is narrow, so the function comes first and its class after the place. */
export function callerName(id: string): { name: string; owner: string } {
  const full = plainName(id);
  const dot = full.lastIndexOf(".");
  return { name: full.slice(dot + 1), owner: full.slice(0, Math.max(0, dot)) };
}

/** What starts a function from outside, in words: "GET /tickets" is an API request. */
export function startOf(label: string): { kind: "API request" | "Background job" | "Command" | "Entry point"; text: string } {
  if (/^[A-Z]+ \//.test(label)) return { kind: "API request", text: label };
  const named = /^(job|command) (.+)$/.exec(label);
  return named ? { kind: named[1] === "job" ? "Background job" : "Command", text: named[2]! } : { kind: "Entry point", text: label };
}

/** One place that calls a function. A click opens that line; under the row is who calls this caller. */
function placeNode(id: string, place: CallPlace, context: CallerContext, path: string[], open: boolean): TreeNode {
  const unit = context.units.get(place.from);
  const isNew = context.added.has(`${place.from} ${place.to}`);
  const { name, owner } = callerName(place.from);
  const notes = [
    ...place.entry_points.map(startOf).map((start) => `${start.kind}: ${start.text}`),
    `${place.file.slice(place.file.lastIndexOf("/") + 1)}:${place.line}`,
    ...(isNew ? ["new call"] : []),
    ...(place.certainty === "possible" ? ["not certain"] : []),
    ...(owner === "" ? [] : [owner]),
  ];
  const deeper = path.length < CALLER_DEPTH && !path.includes(place.from) && !place.is_test;
  return node(
    id,
    // Rows under a row are its callers, the reverse of how a tree is usually read, so each one says it.
    `${place.side === "base" ? "was called by" : "called by"} ${name}`,
    {
      description: notes.join("  "),
      tooltip: `${plainName(place.from)} ${place.side === "base" ? "called" : "calls"} ${plainName(place.to)}${place.side === "base" ? " before this change" : ""}\n${place.file}:${place.line}${place.entry_points.map((label) => `\nstarted by ${startOf(label).kind}: ${startOf(label).text}`).join("")}${place.certainty === "possible" ? "\nMatched by name: the tool is not certain that this call reaches it." : ""}`,
      location: { file: place.file, line: place.line },
      icon: place.entry_points.length > 0 ? { id: "globe", color: "charts.orange" } : isNew ? tinted("call-incoming", "added") : { id: "call-incoming", color: "charts.blue" },
      ...(place.entry_points.length > 0 ? { tone: "entry" as const } : isNew ? { tone: "added" as const } : {}),
      expanded: open,
      ...(unit ? { unitId: place.from } : {}),
    },
    deeper ? callerRows(id, place.from, context, [...path, place.from]) : [],
  );
}

/** Who calls a unit in the code that runs; callers the tool is sure of come first. */
function callerRows(idPrefix: string, unitId: string, context: CallerContext, path: string[]): TreeNode[] {
  const places = (context.callsTo.get(unitId) ?? []).filter((place) => !place.is_test);
  const sorted = [...places].sort((a, b) => Number(a.certainty === "possible") - Number(b.certainty === "possible"));
  return sorted.map((place, i) => placeNode(`${idPrefix}/${i}`, place, context, path, places.length <= OPEN_CALLERS));
}

/**
 * The call graph of one unit: the unit itself on top, the places that call it (each opens to who calls that), what it
 * calls, split by what the change did to each call, and the tests that call it.
 */
export function callGraphTree(report: Report, unitId: string): TreeNode[] {
  const units = new Map(report.units.map((u) => [u.id, u]));
  const unit = units.get(unitId);
  const callsTo = new Map<string, CallPlace[]>();
  // Who calls it now; for a removed function, who called it.
  const isRemoved = unit?.status === "removed";
  const side = isRemoved ? "base" : "head";
  for (const place of callPlaces(report, units).filter((place) => place.side === side)) callsTo.set(place.to, [...(callsTo.get(place.to) ?? []), place]);
  const added = new Set(report.call_edges.filter((edge) => edge.change === "new").map((edge) => `${edge.from} ${edge.to}`));
  const context: CallerContext = { units, callsTo, added };
  const callers = callerRows("callgraph/in", unitId, context, [unitId]);
  const tests = (callsTo.get(unitId) ?? []).filter((place) => place.is_test);
  const calls = callGroups("callgraph/out", unitId, { report, units }, [unitId]);
  const none = (id: string, text: string): TreeNode[] => [node(id, text, { icon: { id: "info" } })];
  const gone = report.call_edges.filter((edge) => edge.to === unitId && edge.change === "removed").map((edge, i) => {
    const from = units.get(edge.from);
    return node(`callgraph/gone/${i}`, callerName(edge.from).name, {
      description: fileOf(edge.from), tooltip: callTooltip(edge), icon: CALL_ICONS.removed, tone: "removed",
      ...(from ? { unitId: edge.from, location: unitLocation(from) } : {}),
    });
  });
  const testGroup = group(
    "callgraph/tests",
    `Tests that ${isRemoved ? "called" : "call"} ${callerName(unitId).name}`,
    tests.map((place, i) => placeNode(`callgraph/tests/${i}`, place, context, [unitId], false)),
    { count: tests.length, icon: { id: "beaker" } },
  );
  const { name, owner } = callerName(unitId);
  const start = unit ? unitLocation(unit) : undefined;
  const place = start ? `${start.file.slice(start.file.lastIndexOf("/") + 1)}:${start.line}` : fileOf(unitId);
  const focus = node("callgraph/unit", name, {
    description: [unit ? STATUS_WORDS[unit.status] : "", place, owner].filter((part) => part !== "").join("  "),
    tooltip: `The call graph below is about this function:\n${unitId}`,
    icon: { id: "target", color: "charts.yellow" },
    tone: "focus",
    ...(start ? { location: start } : {}),
  });
  return [
    focus,
    group("callgraph/in", isRemoved ? `Who called ${name} before this change` : `Who calls ${name}`, callers.length > 0 ? callers : none("callgraph/in/none", "No call to it was found in this repository (tests left out)"), {
      count: callers.length,
      expanded: true,
      tone: "callers",
      icon: { id: "call-incoming", color: "charts.blue" },
      tooltip: `Every place in this repository that ${isRemoved ? "called" : "calls"} ${name}${isRemoved ? " before this change" : ""}. Under each one is who ${isRemoved ? "called" : "calls"} that, up to the endpoint or job. A click opens the line of the call.`,
    }),
    // For a removed function every call is gone: the group above lists them.
    ...(gone.length > 0 && !isRemoved ? [group("callgraph/gone", `Stopped calling ${name}`, gone, { expanded: true, tone: "removed", icon: tinted("call-incoming", "removed") })] : []),
    group("callgraph/out", `What ${name} ${isRemoved ? "called" : "calls"}`, calls.length > 0 ? calls : none("callgraph/out/none", "No call to code in this repository was found"), {
      count: report.call_edges.filter((edge) => edge.from === unitId && edge.change !== "removed").length,
      expanded: true,
      tone: "callees",
      icon: { id: "call-outgoing", color: "charts.purple" },
    }),
    ...(tests.length > 0 ? [testGroup] : []),
  ];
}
