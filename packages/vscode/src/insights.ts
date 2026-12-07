// The decision core for reading a branch with too many changes: what each entry point's change is about
// (stories), which functions to read first (reading order), the same edit made in many places (edit clusters),
// which changes no test calls, and the list filters. Pure functions over a report, no `vscode` import.
import type { CallPlace, ChangeKind, DataOp, DataUse, OriginKind, ReachCertainty, Report, ReportUnit, Side, UnitOrigin } from "../../engine/src/report.js";
import type { Start } from "./callGraph.js";
import { KIND_WORDS, shortName } from "./review.js";
import { callPlaces, startOf } from "./tree.js";

// ---------------------------------------------------------------------------------------------------------------
// Bounds and weights
// ---------------------------------------------------------------------------------------------------------------

/** The walk up through callers stops after this many calls: a longer chain says little about who starts it. */
const MAX_REACH_DEPTH = 12;
/** The walk stops after this many functions: callers that fan out can make it grow without end. */
const MAX_REACH_VISITS = 2000;
/** Fewer functions than this with the same edit are not worth folding into one. */
export const MIN_CLUSTER_SIZE = 3;

/** How much a kind of change matters to a reader: what can change what the code does weighs most. */
const HIGH = 5;
const MEDIUM = 3;
const LOW = 1;
const NONE = 0;

const CHANGE_WEIGHTS: Readonly<Record<ChangeKind, number>> = {
  signature: HIGH, condition: HIGH, comparison: HIGH, boundary: HIGH, "error-handling": HIGH, "return-value": HIGH,
  "call-removed": MEDIUM, "call-target": MEDIUM, decorator: MEDIUM,
  "call-added": LOW, constant: LOW, import: LOW,
  moved: NONE, renamed: NONE, "rename-only": NONE, "layout-only": NONE, "docs-only": NONE,
};
/** A new or changed write to a table can corrupt data; a read only returns something different. */
const DATA_WRITE_WEIGHT = HIGH;
const DATA_READ_WEIGHT = MEDIUM;
const LOG_LINE_WEIGHT = LOW;
/** A new function is new behaviour; a deleted one can break every caller that still expects it. */
const NEW_FUNCTION_WEIGHT = MEDIUM;
const DELETED_FUNCTION_WEIGHT = HIGH;
/** Reached only through calls matched by name: the tool may be wrong that the entry points run it. */
const POSSIBLE_REACH_FACTOR = 0.75;
/** No test calls it, so nothing but the reader checks it. */
const UNTESTED_FACTOR = 1.5;
/** Scores are shown to people; two decimals are enough to order them. */
const SCORE_DECIMALS = 2;

export const NO_TEST_WORDS = "no test found that calls it";
export const LIKELY_NO_CHANGE_WORDS = "likely no behaviour change";

// ---------------------------------------------------------------------------------------------------------------
// Where a unit's code came from (a field older engines do not report)
// ---------------------------------------------------------------------------------------------------------------

const ORIGIN_KINDS: ReadonlySet<string> = new Set<OriginKind>(["extracted-from", "inlined-into", "renamed-from"]);
const ORIGIN_VERBS: Readonly<Record<OriginKind, string>> = { "extracted-from": "extracted from", "inlined-into": "inlined into", "renamed-from": "renamed from" };
const PERCENT = 100;

/**
 * A report is read from a file or an older engine as untyped JSON, so the field is trusted only when it has the
 * expected shape.
 */
export function originOf(unit: ReportUnit): UnitOrigin | undefined {
  return isUnitOrigin(unit.origin) ? unit.origin : undefined;
}

function isUnitOrigin(value: unknown): value is UnitOrigin {
  if (typeof value !== "object" || value === null) return false;
  const { kind, unit, similarity } = value as Record<string, unknown>;
  return typeof kind === "string" && ORIGIN_KINDS.has(kind) && typeof unit === "string" && typeof similarity === "number";
}

function originWords(origin: UnitOrigin): string {
  return `${ORIGIN_VERBS[origin.kind]} ${shortName(origin.unit)} (${Math.round(origin.similarity * PERCENT)}% alike)`;
}

// ---------------------------------------------------------------------------------------------------------------
// Which units can be set aside
// ---------------------------------------------------------------------------------------------------------------

/** Kinds that leave behaviour as it was (the same set the review's quiet group uses). */
const QUIET_KINDS: ReadonlySet<ChangeKind> = new Set(["docs-only", "layout-only", "rename-only"]);
/** Kinds that only move code or change its name; the code itself runs the same. */
const MOVE_KINDS: ReadonlySet<ChangeKind> = new Set([...QUIET_KINDS, "moved", "renamed"]);
const MOVE_STATUSES: ReadonlySet<ReportUnit["status"]> = new Set(["moved", "renamed"]);

const isQuietUnit = (unit: ReportUnit): boolean =>
  unit.status === "changed" && unit.kinds.length > 0 && unit.kinds.every((kind) => QUIET_KINDS.has(kind));

const isMoveOnly = (unit: ReportUnit): boolean =>
  (MOVE_STATUSES.has(unit.status) || unit.kinds.length > 0) && unit.kinds.every((kind) => MOVE_KINDS.has(kind));

/** Why the unit likely runs as before; undefined when its behaviour may differ. */
function likelyNoChange(unit: ReportUnit): string | undefined {
  const origin = originOf(unit);
  if (origin) return originWords(origin);
  if (isQuietUnit(unit)) return "only comments, formatting or names differ";
  if (isMoveOnly(unit)) return "only moved or renamed";
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Reach: which entry points and tests lead to a unit
// ---------------------------------------------------------------------------------------------------------------

export interface Reach {
  /** Every entry point that leads to the unit ("POST /tickets"), with the surest way there. */
  readonly entryPoints: ReadonlyMap<string, ReachCertainty>;
  /** The tests that call the unit, directly or through other functions. */
  readonly tests: readonly string[];
  /** The walk stopped at a bound, so more callers may exist. */
  readonly isCut: boolean;
}

interface CallIndex {
  readonly callersOf: (id: string, side: Side) => readonly CallPlace[];
  /** What starts the function itself from outside. */
  readonly startsOf: (id: string) => readonly string[];
}

function callIndex(report: Report): CallIndex {
  const places = callPlaces(report, new Map(report.units.map((unit) => [unit.id, unit])));
  const byTarget = groupBy(places, (place) => `${place.side} ${place.to}`);
  const starts = new Map<string, Set<string>>();
  const addStarts = (id: string, labels: readonly string[]): void => {
    starts.set(id, new Set([...(starts.get(id) ?? []), ...labels]));
  };
  for (const [id, labels] of Object.entries(report.entry_points ?? {})) addStarts(id, labels);
  for (const place of places) addStarts(place.from, place.entry_points);
  return {
    callersOf: (id, side) => byTarget.get(`${side} ${id}`) ?? [],
    startsOf: (id) => [...(starts.get(id) ?? [])],
  };
}

const CERTAINTY_RANK: Readonly<Record<ReachCertainty, number>> = { possible: 0, confirmed: 1 };
const weaker = (a: ReachCertainty, b: ReachCertainty): ReachCertainty => (CERTAINTY_RANK[a] <= CERTAINTY_RANK[b] ? a : b);
const isSurer = (candidate: ReachCertainty, known: ReachCertainty | undefined): boolean =>
  known === undefined || CERTAINTY_RANK[candidate] > CERTAINTY_RANK[known];

/**
 * Walks up from a unit through who calls it, breadth first. A function is walked again only when a surer way to
 * it turns up, which happens at most once, so loops end. Test callers are collected and not walked further.
 */
function reachOf(unit: ReportUnit, index: CallIndex): Reach {
  // A deleted function's callers are the ones that called it before the change.
  const side: Side = unit.status === "removed" ? "base" : "head";
  const surest = new Map<string, ReachCertainty>([[unit.id, "confirmed"]]);
  const entryPoints = new Map<string, ReachCertainty>();
  const tests = new Set<string>();
  let frontier = [unit.id];
  let visits = 0;
  for (let depth = 0; frontier.length > 0; depth++) {
    if (depth > MAX_REACH_DEPTH || visits >= MAX_REACH_VISITS) return { entryPoints, tests: [...tests].sort(), isCut: true };
    const next: string[] = [];
    for (const id of frontier) {
      visits++;
      const certainty = surest.get(id)!;
      for (const label of index.startsOf(id)) if (isSurer(certainty, entryPoints.get(label))) entryPoints.set(label, certainty);
      for (const place of index.callersOf(id, side)) {
        if (place.is_test) { tests.add(place.from); continue; }
        const via = weaker(certainty, place.certainty);
        if (!isSurer(via, surest.get(place.from))) continue;
        surest.set(place.from, via);
        next.push(place.from);
      }
    }
    frontier = next;
  }
  return { entryPoints, tests: [...tests].sort(), isCut: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Facts the change has outside the code: outside calls and database use
// ---------------------------------------------------------------------------------------------------------------

export type CallChange = "new" | "removed";
export interface OutsideCallFact { readonly unit: string; readonly service: string; readonly request: string; readonly change: CallChange }

export type DataAccess = "read" | "write";
export interface DataFact { readonly unit: string; readonly table: string; readonly access: DataAccess; readonly change: DataUse["change"] }

/** A query the engine could not name the table of may still write: `dynamic` counts as a write. */
const ACCESS_OF: Readonly<Record<DataOp, DataAccess>> = { select: "read", insert: "write", update: "write", delete: "write", dynamic: "write" };
const UNKNOWN_TABLE = "unknown";
const UNKNOWN_SERVICE = "unknown";

/** Shown for an address the code builds at run time from a variable the tool cannot read. */
const UNKNOWN_ADDRESS = "(address built at run time)";
/** Longer address text is cut: a card line must stay one glance long. */
const MAX_ADDRESS_LENGTH = 48;

/** An address that is a path and nothing else: no code around it. */
const PLAIN_PATH = /^\/[^\s()"'+]*$/;
/** The first quoted text in an address built by code. */
const FIRST_QUOTED = /["']([^"']+)["']/;

const shortened = (text: string): string => (text.length > MAX_ADDRESS_LENGTH ? `${text.slice(0, MAX_ADDRESS_LENGTH)}…` : text);

/**
 * The address of an outside call, short enough to read: a plain path as it is, the first quoted text of an address
 * built by code (`make_url("tickets") + f"&page={n}"` gives "tickets", `f"/receipts/{receipt_id}"` its path), and a
 * bare variable as not known.
 */
export function addressWords(path: string): string {
  if (PLAIN_PATH.test(path)) return shortened(path);
  const quoted = FIRST_QUOTED.exec(path)?.[1];
  return quoted === undefined ? UNKNOWN_ADDRESS : shortened(quoted);
}

const requestText = (method: string | null, path: string | null): string => [method ?? "?", ...(path === null ? [] : [addressWords(path)])].join(" ");
const serviceName = (service: string): string => (service === UNKNOWN_SERVICE ? "an outside service" : service);
export const tableName = (table: string): string => (table === UNKNOWN_TABLE ? "an unidentified table" : table);

/** Test code that calls services or databases says nothing about what the branch does when it runs. */
function isTestCode(report: Report): (unit: string, file?: string) => boolean {
  const testUnits = new Set(report.units.filter((unit) => unit.is_test).map((unit) => unit.id));
  const testFiles = new Set(report.test_files ?? []);
  return (unit, file) => testUnits.has(unit) || (file !== undefined && testFiles.has(file));
}

/**
 * Outside calls a changed function gained or lost, made by itself or through helpers. A helper call whose arguments
 * changed is listed by the engine as removed and new; both are kept, since the request text may differ.
 */
export function outsideCalls(report: Report): readonly OutsideCallFact[] {
  const isTest = isTestCode(report);
  const changed = new Set(report.units.map((unit) => unit.id));
  const direct = report.services.flatMap((service) => {
    const key = (call: (typeof service.after)[number]): string => JSON.stringify([call.unit, call.method, call.path]);
    const [before, after] = [new Set(service.before.map(key)), new Set(service.after.map(key))];
    const fact = (change: CallChange) => (call: (typeof service.after)[number]): OutsideCallFact =>
      ({ unit: call.unit, service: serviceName(service.service), request: requestText(call.method, call.path), change });
    return [
      ...service.after.filter((call) => !before.has(key(call))).map(fact("new")),
      ...service.before.filter((call) => !after.has(key(call))).map(fact("removed")),
    ].filter((call) => changed.has(call.unit));
  });
  const throughHelpers = report.service_routes.flatMap((route) =>
    route.reaches.map((reach): OutsideCallFact => ({ unit: route.unit, service: serviceName(reach.service), request: requestText(reach.method, reach.path), change: route.change })));
  const kept = [...direct, ...throughHelpers].filter((call) => !isTest(call.unit));
  return uniqueBy(kept, (call) => JSON.stringify([call.unit, call.service, call.request, call.change]));
}

/** Every changed use of a table by code that runs, one per function, table, access and change. */
export function dataFacts(report: Report): readonly DataFact[] {
  const isTest = isTestCode(report);
  const facts = report.data.flatMap((change) => change.use
    .filter((use) => !isTest(use.unit, use.file))
    .map((use): DataFact => ({ unit: use.unit, table: change.table, access: ACCESS_OF[use.op], change: use.change })));
  return uniqueBy(facts, (fact) => JSON.stringify([fact.unit, fact.table, fact.access, fact.change]));
}

const DATA_CHANGE_WORDS: Readonly<Record<DataUse["change"], (access: DataAccess) => string>> = {
  new: (access) => `new DB ${access}`,
  removed: (access) => `DB ${access} removed`,
  changed: (access) => `changed DB ${access}`,
};
export const dataFactWords = (fact: DataFact): string => `${DATA_CHANGE_WORDS[fact.change](fact.access)} on table ${tableName(fact.table)}`;
export const callFactWords = (fact: OutsideCallFact): string =>
  `${fact.change === "new" ? "new outside call" : "outside call removed"}: ${fact.request}`;

// ---------------------------------------------------------------------------------------------------------------
// One analysis shared by every view
// ---------------------------------------------------------------------------------------------------------------

interface Analysis {
  readonly report: Report;
  /** The changed functions of code that runs, in report order. */
  readonly source: readonly ReportUnit[];
  readonly reach: ReadonlyMap<string, Reach>;
  readonly calls: readonly OutsideCallFact[];
  readonly data: readonly DataFact[];
}

function analyse(report: Report): Analysis {
  const index = callIndex(report);
  return {
    report,
    source: report.units.filter((unit) => !unit.is_test),
    reach: new Map(report.units.map((unit) => [unit.id, reachOf(unit, index)])),
    calls: outsideCalls(report),
    data: dataFacts(report),
  };
}

const NO_REACH: Reach = { entryPoints: new Map(), tests: [], isCut: false };
const reachIn = (analysis: Analysis, id: string): Reach => analysis.reach.get(id) ?? NO_REACH;

// ---------------------------------------------------------------------------------------------------------------
// 1. Stories: the change grouped by what starts it
// ---------------------------------------------------------------------------------------------------------------

export type StoryStart =
  | { readonly kind: "entry-point"; readonly label: string; readonly start: Start }
  | { readonly kind: "unreached" };

export interface StoryUnit {
  readonly id: string;
  /** How many stories this function is in: a function many entry points reach is shared code. */
  readonly sharedBy: number;
}

export interface StoryCounts { readonly functions: number; readonly tables: number; readonly services: number }

export interface Story {
  readonly startedBy: StoryStart;
  readonly units: readonly StoryUnit[];
  readonly counts: StoryCounts;
  /** Plain facts about the story's changes: "new outside call: GET /x", "2 conditions changed". */
  readonly brief: readonly string[];
}

/** What a person triggers first, then jobs and commands; changes nothing starts come last. */
const START_RANK: Readonly<Record<Start["kind"], number>> = { "API request": 0, "Background job": 1, Command: 2, "Entry point": 3 };
const UNREACHED_RANK = 4;

/** Kinds worth counting in a brief, in the order they are told, with the words for one and for many. */
const BRIEF_KINDS: ReadonlyArray<readonly [ChangeKind, string, string]> = [
  ["signature", "signature changed", "signatures changed"],
  ["condition", "condition changed", "conditions changed"],
  ["comparison", "comparison changed", "comparisons changed"],
  ["boundary", "limit value changed", "limit values changed"],
  ["error-handling", "error handling change", "error handling changes"],
  ["return-value", "return value changed", "return values changed"],
];

export function stories(report: Report): readonly Story[] {
  return storiesOf(analyse(report));
}

/** Functions that likely run as before are left out: a story tells what the branch makes the code do differently. */
function storiesOf(analysis: Analysis): readonly Story[] {
  const members = new Map<string, string[]>();
  const unreached: string[] = [];
  for (const unit of analysis.source.filter((candidate) => likelyNoChange(candidate) === undefined)) {
    const labels = [...reachIn(analysis, unit.id).entryPoints.keys()];
    if (labels.length === 0) unreached.push(unit.id);
    for (const label of labels) members.set(label, [...(members.get(label) ?? []), unit.id]);
  }
  const sharedBy = (id: string): number => Math.max(1, reachIn(analysis, id).entryPoints.size);
  const story = (startedBy: StoryStart, ids: readonly string[]): Story => storyOf(analysis, startedBy, ids, sharedBy);
  const reached = [...members].map(([label, ids]) => story({ kind: "entry-point", label, start: startOf(label) }, ids));
  const rest = unreached.length > 0 ? [story({ kind: "unreached" }, unreached)] : [];
  return [...reached.sort(byStart), ...rest];
}

function storyOf(analysis: Analysis, startedBy: StoryStart, ids: readonly string[], sharedBy: (id: string) => number): Story {
  const inStory = new Set(ids);
  const calls = analysis.calls.filter((call) => inStory.has(call.unit));
  const data = analysis.data.filter((fact) => inStory.has(fact.unit));
  const units = analysis.source.filter((unit) => inStory.has(unit.id));
  return {
    startedBy,
    units: [...ids].sort().map((id) => ({ id, sharedBy: sharedBy(id) })),
    counts: { functions: ids.length, tables: new Set(data.map((fact) => fact.table)).size, services: new Set(calls.map((call) => call.service)).size },
    brief: [
      ...unique(calls.map(callFactWords)),
      ...unique(data.map(dataFactWords)),
      ...kindCounts(units),
      ...notAnalysed(analysis.report, units),
    ],
  };
}

function kindCounts(units: readonly ReportUnit[]): string[] {
  return BRIEF_KINDS.flatMap(([kind, one, many]) => {
    const n = units.filter((unit) => unit.kinds.includes(kind)).length;
    return n === 0 ? [] : [`${n} ${n === 1 ? one : many}`];
  });
}

/** What the engine could not read in the story's files: the reader has to check those parts by hand. */
function notAnalysed(report: Report, units: readonly ReportUnit[]): string[] {
  const files = new Set(units.map((unit) => unit.file));
  const n = report.unrecognised.filter((item) => item.in_change && files.has(item.file)).length;
  return n === 0 ? [] : [`not analysed: ${n}`];
}

function storyRank(start: StoryStart): number {
  return start.kind === "unreached" ? UNREACHED_RANK : START_RANK[start.start.kind];
}

function byStart(a: Story, b: Story): number {
  const label = (story: Story): string => (story.startedBy.kind === "entry-point" ? story.startedBy.label : "");
  return storyRank(a.startedBy) - storyRank(b.startedBy) || label(a).localeCompare(label(b));
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Reading order: which functions to read first, and why
// ---------------------------------------------------------------------------------------------------------------

export type ReadingStanding = "review" | "likely-no-change";

interface Ranked {
  readonly id: string;
  readonly score: number;
  /** Why it is where it is, in plain words. */
  readonly reasons: readonly string[];
}

/** A function to read, or one set aside with the one reason it likely runs as before. */
export type RankedUnit =
  | (Ranked & { readonly standing: Extract<ReadingStanding, "review"> })
  | (Ranked & { readonly standing: Extract<ReadingStanding, "likely-no-change">; readonly why: string });

interface Weighed { readonly points: number; readonly reason: string }

export function readingOrder(report: Report): readonly RankedUnit[] {
  return readingOrderOf(analyse(report));
}

function readingOrderOf(analysis: Analysis): readonly RankedUnit[] {
  const ranked = analysis.source.map((unit) => rank(analysis, unit));
  const standingRank = (unit: RankedUnit): number => (unit.standing === "review" ? 0 : 1);
  return ranked.sort((a, b) => standingRank(a) - standingRank(b) || b.score - a.score || a.id.localeCompare(b.id));
}

function rank(analysis: Analysis, unit: ReportUnit): RankedUnit {
  const sameBehaviour = likelyNoChange(unit);
  if (sameBehaviour !== undefined) return { id: unit.id, score: NONE, standing: "likely-no-change", why: sameBehaviour, reasons: [LIKELY_NO_CHANGE_WORDS, sameBehaviour] };
  const weighed = weighChange(analysis, unit);
  const reach = reachIn(analysis, unit.id);
  const factors = reachFactors(reach);
  const points = weighed.reduce((sum, part) => sum + part.points, 0);
  const score = factors.reduce((product, factor) => product * factor.points, points);
  return {
    id: unit.id,
    score: roundTo(score, SCORE_DECIMALS),
    standing: "review",
    reasons: [...weighed, ...factors].map((part) => part.reason).filter((reason) => reason !== ""),
  };
}

/** What the change itself did, before who reaches it is counted. */
function weighChange(analysis: Analysis, unit: ReportUnit): Weighed[] {
  const byStatus: Weighed[] = unit.status === "added" ? [{ points: NEW_FUNCTION_WEIGHT, reason: "new function" }]
    : unit.status === "removed" ? [{ points: DELETED_FUNCTION_WEIGHT, reason: "deleted function" }] : [];
  const byKind = unit.kinds.filter((kind) => CHANGE_WEIGHTS[kind] > NONE).map((kind) => ({ points: CHANGE_WEIGHTS[kind], reason: KIND_WORDS[kind] }));
  const accesses = new Set(analysis.data.filter((fact) => fact.unit === unit.id).map((fact) => fact.access));
  const byData: Weighed[] = [
    ...(accesses.has("write") ? [{ points: DATA_WRITE_WEIGHT, reason: "writes to the database differently" }] : []),
    ...(accesses.has("read") ? [{ points: DATA_READ_WEIGHT, reason: "reads the database differently" }] : []),
  ];
  const logs = analysis.report.contracts.some((contract) => contract.kind === "log-line" && contract.unit === unit.id);
  const byLogs: Weighed[] = logs ? [{ points: LOG_LINE_WEIGHT, reason: "log message changed" }] : [];
  return [...byStatus, ...byKind, ...byData, ...byLogs];
}

/** Multipliers from who runs the function: more entry points, less sure reach, and no test each say something. */
function reachFactors(reach: Reach): Weighed[] {
  const entries = reach.entryPoints.size;
  const onlyPossible = entries > 0 && [...reach.entryPoints.values()].every((certainty) => certainty === "possible");
  return [
    { points: Math.max(1, entries), reason: entries === 0 ? "" : `reached from ${entries} ${entries === 1 ? "entry point" : "entry points"}` },
    ...(onlyPossible ? [{ points: POSSIBLE_REACH_FACTOR, reason: "reached only through calls the tool is not sure of" }] : []),
    ...(reach.tests.length === 0 ? [{ points: UNTESTED_FACTOR, reason: NO_TEST_WORDS }] : []),
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Edit clusters: the same mechanical edit in many functions
// ---------------------------------------------------------------------------------------------------------------

export interface ClusterOutlier {
  readonly id: string;
  /** The normalised facts it has that the cluster's edit does not, and the reverse. */
  readonly differs: readonly string[];
}

export interface EditCluster {
  readonly kinds: readonly ChangeKind[];
  /** The facts of the edit with line numbers and numbers taken out, sorted. */
  readonly details: readonly string[];
  readonly members: readonly string[];
  /** Functions with nearly the same edit: one fact differs. They are the ones worth a look. */
  readonly outliers: readonly ClusterOutlier[];
}

const LINE_REF = /\s*\(line \d+\)/g;
const NUMBER = /\b\d+(?:\.\d+)?\b/g;
const NUMBER_MARK = "#";

/** "boundary: 20 -> 30 (line 41)" becomes "boundary: # -> #": the same edit at another place or value. */
export function normaliseDetail(detail: string): string {
  return detail.replace(LINE_REF, "").replace(NUMBER, NUMBER_MARK).trim();
}

interface EditShape { readonly id: string; readonly kinds: readonly ChangeKind[]; readonly details: readonly string[]; readonly key: string }

function shapeOf(unit: ReportUnit): EditShape {
  const details = unique(unit.details.map(normaliseDetail)).sort();
  return { id: unit.id, kinds: unit.kinds, details, key: JSON.stringify([unit.kinds, details]) };
}

export function editClusters(report: Report): readonly EditCluster[] {
  const shapes = report.units.filter((unit) => !unit.is_test && unit.kinds.length > 0).map(shapeOf);
  const groups = [...groupBy(shapes, (shape) => shape.key).values()];
  const clusters = groups.filter((group) => group.length >= MIN_CLUSTER_SIZE).sort((a, b) => b.length - a.length);
  const clustered = new Set(clusters.flat().map((shape) => shape.id));
  const loose = shapes.filter((shape) => !clustered.has(shape.id));
  const outliersOf = new Map<EditShape[], ClusterOutlier[]>(clusters.map((cluster) => [cluster, []]));
  for (const shape of loose) {
    const near = clusters.find((cluster) => differsByOneFact(cluster[0]!, shape));
    if (near) outliersOf.get(near)!.push({ id: shape.id, differs: symmetricDifference(near[0]!.details, shape.details) });
  }
  return clusters.map((cluster) => ({
    kinds: cluster[0]!.kinds,
    details: cluster[0]!.details,
    members: cluster.map((shape) => shape.id).sort(),
    outliers: outliersOf.get(cluster)!,
  }));
}

/** Same kinds, and one fact added, dropped or replaced. */
function differsByOneFact(edit: EditShape, other: EditShape): boolean {
  if (JSON.stringify(edit.kinds) !== JSON.stringify(other.kinds)) return false;
  const differs = symmetricDifference(edit.details, other.details).length;
  const sameCount = edit.details.length === other.details.length;
  return differs === 1 || (differs === 2 && sameCount);
}

function symmetricDifference(a: readonly string[], b: readonly string[]): string[] {
  const [inA, inB] = [new Set(a), new Set(b)];
  return [...a.filter((item) => !inB.has(item)), ...b.filter((item) => !inA.has(item))];
}

// ---------------------------------------------------------------------------------------------------------------
// 4. Which changes a test calls
// ---------------------------------------------------------------------------------------------------------------

export type TestReach =
  | { readonly kind: "untested"; readonly id: string }
  | { readonly kind: "tested"; readonly id: string; readonly tests: readonly string[] };

/**
 * For each changed function of code that runs, the tests that call it directly or through other functions. A test
 * that calls it is not proof the change is checked, so this is worded as calls, not as coverage.
 */
export function testReach(report: Report): readonly TestReach[] {
  return testReachOf(analyse(report));
}

function testReachOf(analysis: Analysis): readonly TestReach[] {
  return analysis.source.map((unit): TestReach => {
    const tests = reachIn(analysis, unit.id).tests;
    return tests.length === 0 ? { kind: "untested", id: unit.id } : { kind: "tested", id: unit.id, tests };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// 5. Filters for the list of changed functions
// ---------------------------------------------------------------------------------------------------------------

export const FILTERS = ["tests", "moves", "quiet", "imports", "logs", "unreached"] as const;
export type Filter = (typeof FILTERS)[number];

export interface FilterResult {
  readonly shown: readonly ReportUnit[];
  /** How many of the given units each filter hides when it is on, whether or not it is on now. */
  readonly hiddenCount: Readonly<Record<Filter, number>>;
}

/** A log message change shows up as calls added or removed and new text; nothing else may differ. */
const LOG_NOISE_KINDS: ReadonlySet<ChangeKind> = new Set(["call-added", "call-removed", "constant"]);

type FilterTest = (unit: ReportUnit, analysis: Analysis) => boolean;

const FILTER_TESTS: Readonly<Record<Filter, FilterTest>> = {
  tests: (unit) => unit.is_test,
  moves: (unit) => originOf(unit) !== undefined || (isMoveOnly(unit) && !isQuietUnit(unit)),
  quiet: (unit) => isQuietUnit(unit),
  imports: (unit) => unit.kinds.length > 0 && unit.kinds.every((kind) => kind === "import"),
  logs: (unit, analysis) => isLogOnly(unit, analysis.report),
  unreached: (unit, analysis) => reachIn(analysis, unit.id).entryPoints.size === 0,
};

function isLogOnly(unit: ReportUnit, report: Report): boolean {
  const contracts = report.contracts.filter((contract) => contract.unit === unit.id);
  return contracts.length > 0
    && contracts.every((contract) => contract.kind === "log-line")
    && unit.kinds.every((kind) => LOG_NOISE_KINDS.has(kind));
}

export function applyFilters(units: readonly ReportUnit[], active: ReadonlySet<Filter>, report: Report): FilterResult {
  const analysis = analyse(report);
  const matches = (filter: Filter, unit: ReportUnit): boolean => FILTER_TESTS[filter](unit, analysis);
  const hiddenCount = Object.fromEntries(FILTERS.map((filter) => [filter, units.filter((unit) => matches(filter, unit)).length])) as Record<Filter, number>;
  const shown = units.filter((unit) => ![...active].some((filter) => matches(filter, unit)));
  return { shown, hiddenCount };
}

// ---------------------------------------------------------------------------------------------------------------
// Everything at once, sharing one walk of the call graph
// ---------------------------------------------------------------------------------------------------------------

export interface Insights {
  readonly stories: readonly Story[];
  readonly readingOrder: readonly RankedUnit[];
  readonly clusters: readonly EditCluster[];
  readonly testReach: readonly TestReach[];
  readonly outsideCalls: readonly OutsideCallFact[];
  readonly dataFacts: readonly DataFact[];
  /** Which entry points and tests lead to each unit, by unit id. */
  readonly reach: ReadonlyMap<string, Reach>;
}

export function insightsOf(report: Report): Insights {
  const analysis = analyse(report);
  return {
    stories: storiesOf(analysis),
    readingOrder: readingOrderOf(analysis),
    clusters: editClusters(report),
    testReach: testReachOf(analysis),
    outsideCalls: analysis.calls,
    dataFacts: analysis.data,
    reach: analysis.reach,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...new Map(items.map((item) => [key(item), item] as const)).values()];
}

const unique = (items: readonly string[]): string[] => [...new Set(items)];

const roundTo = (value: number, decimals: number): number => Number(value.toFixed(decimals));
