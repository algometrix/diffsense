// The call graph of one function as a list of paths: each way it gets run, from what starts it to the function,
// then what it calls. Pure: built from a report, or from calls the editor found.
import type { CallEdge, CallPlace, Report, ReportUnit } from "../../engine/src/report.js";
import type { CodeLine } from "./lineDiff.js";
import { KIND_WORDS } from "./review.js";
import { callerName, callPlaces, fileOf, startOf, unitLocation, UNRESOLVED_PREFIX, type SourceLocation } from "./tree.js";

export type Start = ReturnType<typeof startOf>;

/** One function on a path, and the line where it calls the next one. */
export interface Hop {
  id: string;
  name: string;
  owner: string;
  call: SourceLocation;
  /** The call to the next function was added on this branch. */
  isNew: boolean;
  isCertain: boolean;
}

/** One way the function gets run: `hops[0]` is called first (by `starts`, when known); the last hop calls the function. */
export interface RunPath {
  starts: Start[];
  hops: Hop[];
}

export interface Callee { name: string; place: string; change: CallEdge["change"]; isCertain: boolean; location?: SourceLocation }

/** A call to a library, or to code that was not found in the repository. */
export interface OtherCall { text: string; change: CallEdge["change"] }

export interface CallGraph {
  id: string;
  name: string;
  owner: string;
  /** What the branch did to it; null when it did not change it. */
  status: ReportUnit["status"] | null;
  isRemoved: boolean;
  location?: SourceLocation;
  /** What starts the function itself, with no caller in between. */
  starts: Start[];
  paths: RunPath[];
  /** Paths left out because there are too many to read; `hiddenIsLowerBound` when the search stopped early. */
  hiddenPaths: number;
  hiddenIsLowerBound: boolean;
  callees: Callee[];
  otherCalls: OtherCall[];
  tests: Array<{ name: string; location: SourceLocation }>;
  /** What kind of change the branch made to it, in words: "a condition changed". Empty when it did not change. */
  changes: string[];
  /** Facts the analysis found about the change: "boundary: 20 -> 30 (line 41)". */
  details: string[];
  /** Its code: the change as kept, removed and added lines when it changed. Empty when not read. */
  code: CodeLine[];
  /** report: the analysis of this branch. editor: the editor's language server, for a function the branch did not change. */
  source: "report" | "editor";
  /** The search for callers stopped at a limit, so callers further out may be missing. */
  isCut: boolean;
}

/** More paths than this cannot be read at a glance; the list in the side bar has every caller. */
const MAX_PATHS = 40;
/** The search stops after this many paths: callers that fan out can make the count grow without end. */
const MAX_FOUND = 400;
/** A longer chain of calls is cut here; its first hop then has no start. */
const MAX_HOPS = 12;

/** Where a kind of start sorts: what a person triggers first, the rest after. */
const START_ORDER: Record<Start["kind"], number> = { "API request": 0, "Background job": 1, Command: 2, "Entry point": 3 };
const NO_START_RANK = 4;

/** Who calls whom, as `pathsTo` needs it. Test code is left out by the caller. */
export interface CallsTo {
  placesTo: (id: string) => CallPlace[];
  startsOf: (id: string) => Start[];
  isNewCall: (from: string, to: string) => boolean;
}

export interface FoundPaths { paths: RunPath[]; hidden: number; hiddenIsLowerBound: boolean }

/**
 * Every way `unitId` gets run, read from the outside in. A path ends at a function that something outside starts
 * (an API request, a job, a command), or at one nothing calls. A function that is started from outside and also
 * called by another one ends a path and goes on into longer ones. Loops are cut where they close.
 */
export function pathsTo(unitId: string, calls: CallsTo): FoundPaths {
  const found: RunPath[] = [];
  const callersOf = (id: string, seen: Set<string>): CallPlace[] => uniqueCallers(calls.placesTo(id)).filter((place) => !seen.has(place.from));
  const walk = (id: string, below: Hop[], seen: Set<string>): void => {
    for (const place of callersOf(id, seen)) {
      if (found.length >= MAX_FOUND) return;
      const hops = [toHop(place, calls), ...below];
      const upSeen = new Set([...seen, place.from]);
      const goesFurther = hops.length < MAX_HOPS && callersOf(place.from, upSeen).length > 0;
      const starts = calls.startsOf(place.from);
      if (starts.length > 0 || !goesFurther) found.push({ starts, hops });
      if (goesFurther) walk(place.from, hops, upSeen);
    }
  };
  walk(unitId, [], new Set([unitId]));
  const sorted = found.sort(byStart);
  return { paths: sorted.slice(0, MAX_PATHS), hidden: Math.max(0, sorted.length - MAX_PATHS), hiddenIsLowerBound: found.length >= MAX_FOUND };
}

function toHop(place: CallPlace, calls: CallsTo): Hop {
  return {
    id: place.from, ...callerName(place.from), call: { file: place.file, line: place.line },
    isNew: calls.isNewCall(place.from, place.to), isCertain: place.certainty === "confirmed",
  };
}

/** Paths with an API request first, then jobs and commands, then those nothing known starts; shorter first within. */
function byStart(a: RunPath, b: RunPath): number {
  const rank = (path: RunPath): number => Math.min(NO_START_RANK, ...path.starts.map((start) => START_ORDER[start.kind]));
  const text = (path: RunPath): string => path.starts[0]?.text ?? path.hops[0]!.name;
  return rank(a) - rank(b) || text(a).localeCompare(text(b)) || a.hops.length - b.hops.length;
}

/** One place per calling function: the first line where it calls. */
function uniqueCallers(places: CallPlace[]): CallPlace[] {
  const first = new Map<string, CallPlace>();
  for (const place of [...places].sort((a, b) => a.line - b.line)) if (!first.has(place.from)) first.set(place.from, place);
  return [...first.values()];
}

/** What a call graph is made of, wherever it comes from: a report, or the editor's language server. */
export interface GraphInput {
  id: string;
  /** What the branch did to it; null when it did not change it. */
  status: ReportUnit["status"] | null;
  isRemoved: boolean;
  location?: SourceLocation;
  starts: Start[];
  /** Every call that leads to `id`, test code included (its places are listed apart). */
  places: CallPlace[];
  isNewCall: (from: string, to: string) => boolean;
  callees: Callee[];
  otherCalls: OtherCall[];
  source: CallGraph["source"];
  isCut: boolean;
  changes: string[];
  details: string[];
  code: CodeLine[];
}

export function graphOf(input: GraphInput): CallGraph {
  const callsTo = groupBy(input.places.filter((place) => !place.is_test), (place) => place.to);
  const startsOf = new Map(input.places.map((place) => [place.from, place.entry_points.map(startOf)]));
  const found = pathsTo(input.id, {
    placesTo: (id) => callsTo.get(id) ?? [],
    startsOf: (id) => startsOf.get(id) ?? [],
    isNewCall: input.isNewCall,
  });
  return {
    id: input.id, ...callerName(input.id), status: input.status, isRemoved: input.isRemoved,
    ...(input.location ? { location: input.location } : {}),
    starts: input.starts,
    paths: found.paths, hiddenPaths: found.hidden, hiddenIsLowerBound: found.hiddenIsLowerBound,
    callees: input.callees, otherCalls: input.otherCalls,
    tests: input.places.filter((place) => place.is_test && place.to === input.id).map((place) => ({ name: callerName(place.from).name, location: { file: place.file, line: place.line } })),
    source: input.source,
    isCut: input.isCut,
    changes: input.changes,
    details: input.details,
    code: input.code,
  };
}

export function buildCallGraph(report: Report, unitId: string): CallGraph {
  const units = new Map(report.units.map((unit) => [unit.id, unit]));
  const unit = units.get(unitId);
  const isRemoved = unit?.status === "removed";
  const added = new Set(report.call_edges.filter((edge) => edge.change === "new").map((edge) => `${edge.from} ${edge.to}`));
  const calls = report.call_edges.filter((edge) => edge.from === unitId);
  return graphOf({
    id: unitId, status: unit?.status ?? null, isRemoved,
    ...(unit ? { location: unitLocation(unit) } : {}),
    starts: (report.entry_points?.[unitId] ?? []).map(startOf),
    places: callPlaces(report, units).filter((place) => place.side === (isRemoved ? "base" : "head")),
    isNewCall: (from, to) => added.has(`${from} ${to}`),
    callees: calls.filter((edge) => !edge.to.startsWith(UNRESOLVED_PREFIX)).map((edge) => {
      const target = units.get(edge.to);
      return { name: callerName(edge.to).name, place: fileOf(edge.to), change: edge.change, isCertain: edge.certainty === "confirmed", ...(target ? { location: unitLocation(target) } : {}) };
    }),
    otherCalls: calls.filter((edge) => edge.to.startsWith(UNRESOLVED_PREFIX)).map((edge) => ({ text: edge.to.slice(UNRESOLVED_PREFIX.length), change: edge.change })),
    source: "report",
    isCut: false,
    changes: (unit?.kinds ?? []).map((kind) => KIND_WORDS[kind]),
    details: unit?.details ?? [],
    code: [],
  });
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}
