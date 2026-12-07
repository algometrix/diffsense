// Which changed functions a reviewer has marked reviewed, per branch. A mark remembers what the change looked like
// when it was made (a fingerprint), so a later commit that changes the function again clears it. The decisions are
// pure functions; `ReviewStore` is a thin layer over the editor's per-workspace storage.
import { createHash } from "node:crypto";
import type { ReportUnit } from "../../engine/src/report.js";
import { unitRowId, type ChangeStop } from "./review.js";
import type { TreeNode } from "./tree.js";

/** Storage that keeps values between sessions, such as VS Code's `workspaceState`. */
export interface KeyValueStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** Names one branch of one repository; marks made on one branch never show on another. */
export type BranchKey = string & { readonly brand: "BranchKey" };

export function branchKey(repoRoot: string, headRef: string): BranchKey {
  return JSON.stringify([repoRoot, headRef]) as BranchKey;
}

/** A short digest of what the branch changed in a function. */
export type Fingerprint = string & { readonly brand: "Fingerprint" };

/** The marks of one branch: a unit id, and the fingerprint its change had when it was marked. */
export type ReviewMarks = Readonly<Record<string, Fingerprint>>;

const LINE_REF = /\s*\(line \d+\)/g;

/**
 * What the change to a function is: its status, kinds, facts and how many lines it spans at head. Line numbers are
 * left out, so an edit elsewhere in the file that only shifts the function keeps the mark.
 */
export function fingerprintOf(unit: ReportUnit): Fingerprint {
  const head = unit.lines.head;
  const span = head === null ? null : head.end - head.start;
  const facts = unit.details.map((detail) => detail.replace(LINE_REF, ""));
  const digest = createHash("sha256").update(JSON.stringify([unit.status, unit.kinds, facts, span])).digest("hex");
  return digest as Fingerprint;
}

/** The fingerprint of each unit of an analysis, by unit id: worked out once, read on every redraw. */
export type Fingerprints = ReadonlyMap<string, Fingerprint>;

export function fingerprintsOf(units: readonly ReportUnit[]): Fingerprints {
  return new Map(units.map((unit) => [unit.id, fingerprintOf(unit)]));
}

/** The units whose mark still matches their change. */
export function reviewedIds(marks: ReviewMarks, fingerprints: Fingerprints): ReadonlySet<string> {
  return new Set([...fingerprints].filter(([id, fingerprint]) => marks[id] === fingerprint).map(([id]) => id));
}

/** The marks that still hold for a new analysis: a function changed again, or no longer changed, loses its mark. */
export function reconcile(marks: ReviewMarks, fingerprints: Fingerprints): ReviewMarks {
  const holding = reviewedIds(marks, fingerprints);
  return Object.fromEntries(Object.entries(marks).filter(([id]) => holding.has(id)));
}

/** The marks with the units `unitIds` marked reviewed, or not. Ids the analysis does not have are left alone. */
export function withReviewed(marks: ReviewMarks, unitIds: readonly string[], fingerprints: Fingerprints, isReviewed: boolean): ReviewMarks {
  const known = unitIds.flatMap((id) => {
    const fingerprint = fingerprints.get(id);
    return fingerprint === undefined ? [] : [[id, fingerprint] as const];
  });
  const ids = new Set(known.map(([id]) => id));
  const kept = Object.entries(marks).filter(([id]) => !ids.has(id));
  return Object.fromEntries([...kept, ...(isReviewed ? known : [])]);
}

/** One change to the marks: units marked reviewed, units unmarked, or every mark cleared. */
export type MarksEdit =
  | { readonly kind: "set"; readonly reviewed: readonly string[]; readonly unreviewed: readonly string[] }
  | { readonly kind: "clear" };

export function applyEdit(marks: ReviewMarks, edit: MarksEdit, fingerprints: Fingerprints): ReviewMarks {
  switch (edit.kind) {
    case "clear":
      return {};
    case "set":
      return withReviewed(withReviewed(marks, edit.reviewed, fingerprints, true), edit.unreviewed, fingerprints, false);
  }
}

/**
 * Which function a "mark reviewed" request is about: one named by id (a hover link, an overview row, a Changes row),
 * the row selected in the Changes list, or the function under the cursor (else the change shown last).
 */
export type MarkTarget =
  | { readonly kind: "unit"; readonly unitId: string }
  | { readonly kind: "tree-selection" }
  | { readonly kind: "cursor" };

/** The keybinding of the Changes list sends `{ from: "tree" }`; every other caller sends a unit id or nothing. */
const TREE_REQUEST = "tree";

export function parseMarkRequest(raw: unknown): MarkTarget {
  if (typeof raw !== "object" || raw === null) return { kind: "cursor" };
  const { unitId, from } = raw as Record<string, unknown>;
  if (typeof unitId === "string") return { kind: "unit", unitId };
  return from === TREE_REQUEST ? { kind: "tree-selection" } : { kind: "cursor" };
}

export interface Progress { readonly reviewed: number; readonly total: number }

/** How far the review is: the changed functions of code that runs, tests left out. */
export function progressOf(reviewed: ReadonlySet<string>, units: readonly ReportUnit[]): Progress {
  const source = units.filter((unit) => !unit.is_test);
  return { reviewed: source.filter((unit) => reviewed.has(unit.id)).length, total: source.length };
}

/**
 * The index of the first stop after `from` that is not reviewed, going round past the end; undefined when every
 * stop is reviewed. `from` is -1 before the first stop.
 */
export function nextUnreviewed(stops: readonly ChangeStop[], from: number, isReviewed: (unitId: string) => boolean): number | undefined {
  for (let step = 1; step <= stops.length; step++) {
    const index = (from + step + stops.length) % stops.length;
    if (!isReviewed(stops[index]!.unitId)) return index;
  }
  return undefined;
}

/** The Changes list with a checkbox on the row of each changed function, ticked when it is reviewed. */
export function withReviewBoxes(rows: readonly TreeNode[], reviewed: ReadonlySet<string>): TreeNode[] {
  return rows.map((row) => {
    const children = withReviewBoxes(row.children, reviewed);
    const { unitId } = row;
    const isUnitRow = unitId !== undefined && row.id === unitRowId(unitId);
    return isUnitRow ? { ...row, children, isReviewed: reviewed.has(unitId) } : { ...row, children };
  });
}

/** Stored values may come from an older version or be edited by hand: anything but a map of strings is dropped. */
export function parseMarks(value: unknown): ReviewMarks {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, Fingerprint] => typeof entry[1] === "string"));
}

const MARKS_KEY_PREFIX = "diffsense.reviewed:";

/**
 * The marks of each branch, one storage key per branch, read and written whole. Changes run one after another, each
 * reading what the one before wrote, so two quick clicks never lose a mark.
 */
export class ReviewStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly state: KeyValueStore) {}

  marks(branch: BranchKey): ReviewMarks {
    return parseMarks(this.state.get(MARKS_KEY_PREFIX + branch));
  }

  /** Runs `edit` on the branch's marks once every earlier change is written. A branch with no marks left frees its key. */
  change(branch: BranchKey, edit: (marks: ReviewMarks) => ReviewMarks): Promise<void> {
    const run = this.queue.then(async () => {
      const next = edit(this.marks(branch));
      await this.state.update(MARKS_KEY_PREFIX + branch, Object.keys(next).length === 0 ? undefined : next);
    });
    // A failed write is reported to its caller; the queue goes on for the next one.
    this.queue = run.catch(() => undefined);
    return run;
  }
}
