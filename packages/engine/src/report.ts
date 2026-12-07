export type Certainty = "confirmed" | "possible" | "unresolved";
/** How sure a reach through the call graph is: a path of resolved edges only, so never `unresolved`. */
export type ReachCertainty = Exclude<Certainty, "unresolved">;
export type CertaintySource = "engine" | "language_server";
/** Which version of the code a location is in. */
export type Side = "base" | "head";
/**
 * Every change kind, in the order a unit's `kinds` lists them. decorator: the decorators changed (alone or with
 * the body). import: the import statements of the file's module-level code changed; `details` lists each one
 * added and removed. call-target: the unit's text is the same but a call in it now resolves to a different unit (an
 * import or re-export elsewhere changed); `details` names the old and new targets.
 */
export const CHANGE_KINDS = [
  "signature", "condition", "comparison", "boundary", "error-handling", "return-value",
  "call-added", "call-removed", "constant",
  "moved", "renamed", "rename-only", "layout-only", "docs-only",
  "decorator", "import", "call-target",
] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];
/** A database operation; `dynamic` when the engine cannot tell which. */
export type DataOp = "select" | "insert" | "update" | "delete" | "dynamic";
export type UnitStatus = "added" | "removed" | "changed" | "moved" | "renamed";
export interface LineRange { start: number; end: number } // 1-based, inclusive
export interface CallerRef { id: string; changed: boolean; certainty: Certainty; certainty_source: CertaintySource }
export interface ReportUnit {
  id: string; // "<repo path>::<Class.>name"; "<repo path>::<module>" for the file's module-level code
  /**
   * The unit's file is a test file: named like one by the rule pack (Python: `test_*.py`, `*_test.py`,
   * `conftest.py`), or inside a folder named like one of `tests.roots` (default `tests`, `test`) at any depth.
   */
  is_test: boolean;
  status: UnitStatus; kinds: ChangeKind[]; file: string;
  details: string[]; // human-readable facts from classifyChange, e.g. "boundary: 20 -> 30 (line 41)"; [] when none
  lines: { base: LineRange | null; head: LineRange | null };
  /** Reserved: always [] in schema 1. */
  callers: CallerRef[];
  /** Reserved: always [] in schema 1. */
  tests: string[];
  /**
   * Present on an added or removed unit whose body most likely came from, or went to, another unit with no
   * behaviour change. A strong hint from matching statements, never a proof. Absent in reports written before
   * this field existed, and on every unit it does not apply to.
   */
  origin?: UnitOrigin;
}
/**
 * How an added or removed unit likely relates to another unit.
 * extracted-from: an added unit whose statements were taken out of `unit`, a changed caller that now calls it.
 * inlined-into: a removed unit whose statements now sit inside `unit`, a changed caller that no longer calls it.
 * renamed-from: an added unit whose body nearly equals that of `unit`, a removed unit with another name (an exact
 * match is reported as status `renamed` instead).
 */
export type OriginKind = "extracted-from" | "inlined-into" | "renamed-from";
export interface UnitOrigin {
  kind: OriginKind;
  /** The other unit's id: at head for extracted-from and inlined-into, at base for renamed-from. */
  unit: string;
  /**
   * From 0 to 1, rounded to two decimals: the share of this unit's statements found in the other unit, or for
   * renamed-from the share of the longer of the two bodies that both have in common.
   */
  similarity: number;
}
/**
 * `from` is the id the calling unit is reported under (its head id when it was renamed or moved). `to` is the
 * target's id in the version the edge comes from: at base for a removed edge, at head otherwise.
 */
export interface CallEdge { from: string; to: string; change: "new" | "removed" | "unchanged"; certainty: Certainty; certainty_source: CertaintySource }
export interface ServiceCall {
  service: string; method: string | null; path: string | null; guards: string[]; unit: string; file: string; line: number; timeout: string | null; tags: string[];
  /**
   * How sure the engine is that the entry point reaches this call: the weakest edge on the best path from the
   * entry point (best: the path whose weakest edge is strongest). A call made in the entry point's own unit, or
   * in a changed unit no entry point reaches, is `confirmed`. A call whose method and path the rules could only
   * partly read (urlopen given a request object the unit assigns twice or changes after building) is at most
   * `possible`.
   */
  certainty: ReachCertainty;
}
export interface ServiceChange { entry_point: string; service: string; before: ServiceCall[]; after: ServiceCall[] }
export interface DataStructureChange { op: string; column: string | null; index: string | null; nullable: boolean | null; detail: string | null; file: string; line: number }
export interface DataUse {
  op: DataOp; columns: string[]; condition: string[]; unit: string; file: string; line: number;
  change: "new" | "removed" | "changed";
  /** The base side's columns and condition; present only when change is "changed" (the other fields are head's). */
  before?: { columns: string[]; condition: string[] };
  /** Present when the table is "unknown" but the engine has candidates: "table is one of: <file>::<Class> (<table>), ...". */
  detail?: string;
}
/**
 * One argument of a call as written, and, for a bare local name (or `key=name`), the values the assignments before
 * the call can give it: joined with " | " when a branch or loop allows more than one, an augmented assignment
 * written as ` + <value>`. Null for any other argument.
 */
export interface RouteArgument { text: string; expanded: string | null }
/** An outside-service call a service route reaches. */
export interface RouteServiceCall {
  service: string; method: string | null; path: string | null;
  /** The unit that makes the service call. */
  unit: string; file: string; line: number;
  /** Call edges from the calling unit to `unit`: 1 when the called unit makes the service call itself. */
  hops: number;
  /**
   * Present when `path` was the called unit's own parameter name: `path` then holds the argument this route's
   * call passes for it, and this field the name as written in the called unit.
   */
  path_as_written?: string;
  /**
   * The weakest edge certainty on the best route to this call (the call's own edge included), and at most
   * `possible` when the rules could only partly read the call (see ServiceCall.certainty).
   */
  certainty: Certainty;
}
/**
 * A call that is new or removed in an added or changed unit and that reaches outside-service calls through
 * other units (for example a new call to an unchanged HTTP wrapper method). The services view compares call
 * sites only, so these calls are listed here. A call whose expanded argument text differs between base and head
 * is listed twice: `removed` with the base text and `new` with the head text.
 */
export interface ServiceRoute {
  change: "new" | "removed";
  /** The calling unit (its head id, also for a removed call in a renamed unit). */
  unit: string;
  /** Where the call is written: at head for a new call, at base for a removed one. */
  file: string; line: number;
  /** The callee as written, e.g. "self.http_get". */
  call: string;
  args: RouteArgument[];
  guards: string[];
  /** The unit the call goes to. */
  target: string;
  /** Labels of the entry points that reach the calling unit in that version, sorted. */
  entry_points: string[];
  /** Sorted by hops, then file, line. */
  reaches: RouteServiceCall[];
  /**
   * True when the search stopped after MAX_ROUTE_HOPS (8) call edges while a unit further on makes a service
   * call; those calls are not in `reaches`.
   */
  truncated: boolean;
  /** The weakest certainty among `reaches`: the route is only as sure as its least sure reach. */
  certainty: Certainty; certainty_source: CertaintySource;
}
export interface DataChange { table: string; structure: DataStructureChange[]; use: DataUse[] }
export interface ContractChange { kind: "signature" | "raises" | "route" | "config-key" | "log-line" | "metric"; unit: string | null; before: string | null; after: string | null; file: string; line: number }
/** Why an entry is in `unrecognised`; each reason is described on `Unrecognised`. */
export type UnrecognisedReason =
  | "parse-error" | "client-call" | "query" | "binary" | "not-a-file" | "too-large" | "unsupported-language" | "extract-error"
  | "config-changed" | "no-unit-change" | "outside-system";
/**
 * Something the engine saw and could not read. `line` is 0 when the whole file was skipped.
 * parse-error: a syntax error at `line`. client-call / query: a call the rule pack does not understand.
 * binary: content that is not UTF-8 text. not-a-file: a symlink or submodule where a file was. too-large: over the
 * per-file size limit. unsupported-language: a changed file no rule pack reads. extract-error: an extractor failed
 * on this file or unit; `text` names the unit, or is "" for the whole file. config-changed: the change edits the
 * setup file that steers this tool (between base and head, or against the default branch).
 * no-unit-change: a changed source file in which the engine found no changed unit
 * and nothing else to report; `line` is its first changed line. outside-system: a call into an outside system the
 * rules do not read as a service (redis, kafka, boto3, smtplib, subprocess, socket, os.system and others).
 */
export interface Unrecognised {
  /** Repo-relative path. */
  file: string;
  line: number; text: string;
  reason: UnrecognisedReason;
  /**
   * Which version `file` and `line` are in. An entry seen on both sides is listed once, on the head side; a
   * base-only entry is something the change removed.
   */
  side: Side;
  /** False when the file is not part of the change (an unchanged file with a syntax error, say). */
  in_change: boolean;
}
/**
 * Where the base came from when the caller gave no --base and a setup file named one: the reviewed commit's own
 * setup file, or the one given with --config (`path` as given, which may lie outside the repo). `sha` is the full
 * commit id the ref resolved to.
 */
export type BaseSource =
  | { from: "reviewed-commit"; ref: string; sha: string }
  | { from: "config-flag"; path: string; ref: string; sha: string };
/**
 * One place in the code that calls a changed unit, or calls a unit that leads to one. Callers are looked for in the
 * whole repository, so `from` can be a unit the change does not touch.
 */
export interface CallPlace {
  from: string; to: string;
  /** The version the call is in. Calls at base are listed only to show who called a removed unit. */
  side: Side;
  file: string; line: number;
  certainty: ReachCertainty;
  /** The calling unit is test code. Callers of tests are not looked for. */
  is_test: boolean;
  /** What starts the calling unit from outside: "POST /tickets", "job refresh". Empty when nothing known does. */
  entry_points: string[];
}
export interface Report {
  /** What starts a unit of `units` from outside ("POST /tickets", "job refresh"), by unit id; a removed unit as it was at base. */
  entry_points?: Record<string, string[]>;
  /** The files named in `services`, `service_routes` and `unrecognised` that hold test code. */
  test_files?: string[];
  schema: 1; repo: string; base: string; head: string;
  /** Where the base came from when the caller gave no --base and a setup file named one; else null. */
  base_source: BaseSource | null;
  language: string[];
  units: ReportUnit[]; call_edges: CallEdge[]; services: ServiceChange[]; service_routes: ServiceRoute[]; data: DataChange[];
  contracts: ContractChange[];
  /** Absent in a report written before this field existed. */
  callers?: CallPlace[];
  /** Reserved: always [] in schema 1. */
  field_traces: never[];
  /** Reserved: always [] in schema 1. */
  tour: string[];
  unrecognised: Unrecognised[];
}
