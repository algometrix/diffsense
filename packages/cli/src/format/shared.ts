// Small pure helpers both renderers use, so text and markdown agree on what a row says.
import { MAX_ROUTE_HOPS, SHORT_SHA, type CallEdge, type ContractChange, type Report, type RouteArgument, type ServiceCall, type ServiceRoute, type Unrecognised, type UnrecognisedReason } from "@diffsense/engine";

/** The views a command can show. `report` shows all of them. */
export type Section = "units" | "calls" | "services" | "data" | "contracts" | "unrecognised";

export const ALL_SECTIONS: readonly Section[] = ["units", "calls", "services", "data", "contracts", "unrecognised"];

/** Fixed section titles. The text renderer adds the row count. */
export const SECTION_TITLE: Record<Section, string> = {
  units: "Changed units",
  calls: "Changed calls",
  services: "Outside services",
  data: "Data",
  contracts: "Contracts",
  unrecognised: "Unrecognised",
};

/** Call edges that are new or removed; unchanged edges are not part of the change. */
export function changedEdges(report: Report): CallEdge[] {
  return report.call_edges.filter((edge) => edge.change !== "unchanged");
}

/** `?` for an unresolved call, `~` for a possible one, else `+` (new) or `-` (removed). */
export function edgeMarker(edge: CallEdge): string {
  if (edge.certainty === "unresolved") return "?";
  if (edge.certainty === "possible") return "~";
  return edge.change === "removed" ? "-" : "+";
}

export function whenText(call: { guards: readonly string[] }): string {
  return call.guards.length === 0 ? "always" : call.guards.join(" > ");
}

/** "GET /tickets", or whichever of the two is known. */
export function requestText(call: ServiceCall): string {
  return [call.method, call.path].filter((part): part is string => part !== null).join(" ") || "(unknown request)";
}

export function tagsText(tags: readonly string[]): string {
  return tags.length === 0 ? "" : `[${tags.join(", ")}]`;
}

export function contractSubject(contract: ContractChange): string {
  return contract.unit ?? `${contract.file}:${contract.line}`;
}

export function orDash(value: string | null): string {
  return value === null || value === "" ? "-" : value;
}

// C0 controls, DEL, C1 controls, and the bidi override and isolate characters.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Report content comes from a repo nobody has vetted, so it must not reach a terminal or a markdown viewer as
 * control characters. Each unsafe character is shown as a visible escape; a tab becomes one space.
 */
export function printable(value: string): string {
  return value.replace(UNSAFE, (char) => {
    if (char === "\t") return " ";
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    const code = char.charCodeAt(0);
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

/** One argument as written, with what a bare local name was last assigned to when the engine found it. */
export function argumentText(arg: RouteArgument): string {
  return arg.expanded === null || arg.expanded === arg.text
    ? arg.text
    : `${arg.text} [expanded: ${arg.expanded}]`;
}

export function routeCallText(route: ServiceRoute): string {
  return `${route.call}(${route.args.map(argumentText).join(", ")})`;
}

/** Each reach as "GET path (confirmed)": the certainty word is printed for every reach, not only for the route. */
export function routeReachText(route: ServiceRoute): string {
  const reaches = route.reaches.map((reach) => {
    const request = [reach.method, reach.path ?? reach.service].filter((p) => p !== null).join(" ");
    const written = reach.path_as_written === undefined ? "" : ` [as written: ${reach.path_as_written}]`;
    return `${request}${written} (${reach.certainty})`;
  });
  const stopped = route.truncated ? [`(search stopped after ${MAX_ROUTE_HOPS} hops)`] : [];
  return [...reaches, ...stopped].join(", ");
}

/** "(possible)": how sure the engine is that the entry point reaches the call. */
export function callCertaintyText(call: ServiceCall): string {
  return `(${call.certainty})`;
}

/** "timeout: 5" when the call sets a timeout, else "". */
export function timeoutText(call: ServiceCall): string {
  return call.timeout === null ? "" : `timeout: ${call.timeout}`;
}

export function routeMarker(route: ServiceRoute): string {
  return route.change === "removed" ? "-" : "+";
}

export const ROUTES_HEADING = "Through helper functions";

export const NOT_IN_CHANGE = "file not in the change";

/**
 * The report with every section's rows reordered so rows from source files come before rows from test files
 * (a unit's `is_test`; a file with no reported unit counts as source). The order inside each group is kept.
 */
export function sourceFirst(report: Report): Report {
  const testFiles = new Set(report.units.filter((unit) => unit.is_test).map((unit) => unit.file));
  const testUnits = new Set(report.units.filter((unit) => unit.is_test).map((unit) => unit.id));
  const byFile = <T extends { file: string }>(rows: T[]): T[] => stableSplit(rows, (row) => testFiles.has(row.file));
  return {
    ...report,
    units: byFile(report.units),
    call_edges: stableSplit(report.call_edges, (edge) => testUnits.has(edge.from)),
    services: report.services.map((service) => ({ ...service, before: byFile(service.before), after: byFile(service.after) })),
    service_routes: byFile(report.service_routes),
    data: report.data.map((table) => ({ ...table, use: byFile(table.use) })),
    contracts: byFile(report.contracts),
    unrecognised: byFile(report.unrecognised),
  };
}

function stableSplit<T>(rows: T[], isTest: (row: T) => boolean): T[] {
  return [...rows.filter((row) => !isTest(row)), ...rows.filter(isTest)];
}

/** Entries about the setup file, which steers this tool, in the order they are shown first. */
const SETUP_FILE_REASONS: ReadonlyArray<UnrecognisedReason> = ["config-changed"];

/** Unrecognised entries with those about the setup file first, so the reader sees them before anything else. */
export function unrecognisedInOrder(report: Report): Unrecognised[] {
  const items = report.unrecognised;
  const first = SETUP_FILE_REASONS.flatMap((reason) => items.filter((item) => item.reason === reason));
  return [...first, ...items.filter((item) => !SETUP_FILE_REASONS.includes(item.reason))];
}

/** Lines printed before every section: where the base came from when a setup file, not the caller, chose it. */
export function baseNotices(report: Report): string[] {
  const source = report.base_source;
  if (source === null) return [];
  const file = source.from === "reviewed-commit" ? "the setup file of the reviewed commit" : "the setup file given with --config";
  return [`Note: base "${source.ref}" (${source.sha.slice(0, SHORT_SHA)}) was taken from ${file}`];
}

/** The columns and conditions of a data use, as printed. */
export function useShape(columns: readonly string[], condition: readonly string[]): string {
  const where = condition.length === 0 ? "" : `  where: ${condition.join(" and ")}`;
  return `columns: ${columns.join(", ")}${where}`;
}

export const NO_DIRECT_CHANGE = "No direct call changed.";

/** "0 direct, 18 through helper functions": both counts, so an empty direct list is not read as no change. */
export function servicesCountText(direct: number, routes: number): string {
  return `${direct} direct, ${routes} through helper functions`;
}
