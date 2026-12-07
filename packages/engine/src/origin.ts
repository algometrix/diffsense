// Likely origins of added and removed units: code extracted into a new function, a function inlined into its
// caller, or a function renamed with small edits. They are found by matching statements, so each one is a strong
// hint for the reviewer, never a proof that behaviour is unchanged.
import { allStatements, bodyStatements, keyWithLooseVariables, type NormNode } from "./norm.js";
import type { CallEdge, LineRange, OriginKind, ReportUnit, UnitOrigin } from "./report.js";
import type { UnitPair, Unit } from "./units.js";

/**
 * The share of statements that must match. At 0.8 a five-statement body may hold one statement of its own (the
 * `return` a new helper needs, say); with two, it holds enough new logic that calling it a move would mislead.
 */
export const MIN_SIMILARITY = 0.8;
/** A body with fewer statements matches by chance too easily: a lone `return x` is in many functions. */
export const MIN_STATEMENTS = 2;

/** An origin found for one unit of the report, with the sentence its `details` gets. */
export interface LikelyOrigin {
  /** The id the unit is reported under. */
  id: string;
  status: "added" | "removed";
  origin: UnitOrigin;
  detail: string;
}

type AddedPair = Extract<UnitPair, { status: "added" }>;
type RemovedPair = Extract<UnitPair, { status: "removed" }>;
type EditedPair = Extract<UnitPair, { status: "changed" | "moved" | "renamed" }>;

/** How many times each statement key occurs. */
type StatementBag = ReadonlyMap<string, number>;

/** A function or method with enough statements to be matched, and the keys of its own body's statements. */
interface Matchable {
  unit: Unit;
  keys: string[];
}

interface Candidate {
  other: Unit;
  /** The id the report gives `other`. */
  otherId: string;
  similarity: number;
}

const isAdded = (pair: UnitPair): pair is AddedPair => pair.status === "added";
const isRemoved = (pair: UnitPair): pair is RemovedPair => pair.status === "removed";
const isEdited = (pair: UnitPair): pair is EditedPair =>
  pair.status === "changed" || pair.status === "moved" || pair.status === "renamed";

/**
 * Origins of the added and removed units among `pairs`. Extraction and inlining need call graph evidence (a new or
 * removed call edge from a changed caller), so they are decided first; the units they explain take no part in
 * the search for renames.
 */
export function findLikelyOrigins(pairs: readonly UnitPair[], edges: readonly CallEdge[]): LikelyOrigin[] {
  const editedById = new Map(pairs.filter(isEdited).map((pair) => [pair.id, pair]));
  const added = pairs.filter(isAdded);
  const removed = pairs.filter(isRemoved);
  const extracted = added.flatMap((pair) => extractionOf(pair, callersOf(pair.id, "new", edges, editedById)));
  const inlined = removed.flatMap((pair) => inliningOf(pair, callersOf(pair.id, "removed", edges, editedById)));
  const extractedIds = new Set(extracted.map((found) => found.id));
  const inlinedIds = new Set(inlined.map((found) => found.id));
  const renamed = renamesAmong(
    added.filter((pair) => !extractedIds.has(pair.id)),
    removed.filter((pair) => !inlinedIds.has(pair.id)),
  );
  return [...extracted, ...inlined, ...renamed];
}

/** The units with their likely origin set and described; every other unit is returned as it was. */
export function withLikelyOrigins(units: readonly ReportUnit[], origins: readonly LikelyOrigin[]): ReportUnit[] {
  const byUnit = new Map(origins.map((found) => [`${found.status} ${found.id}`, found]));
  return units.map((unit) => {
    const found = byUnit.get(`${unit.status} ${unit.id}`);
    if (found === undefined) return unit;
    return { ...unit, origin: found.origin, details: [...unit.details, found.detail] };
  });
}

// ---- the three searches ----

/** An added unit whose statements were removed from a changed caller that now calls it. */
function extractionOf(pair: AddedPair, callers: EditedPair[]): LikelyOrigin[] {
  const helper = matchable(pair.head);
  if (helper === null) return [];
  const best = bestCandidate(callers.map((caller) => ({
    other: caller.base,
    otherId: caller.id,
    similarity: shareFound(helper.keys, statementsGone(caller)),
  })));
  return best === null ? [] : [likelyOrigin(pair.id, "added", "extracted-from", best)];
}

/** A removed unit whose statements were added to a changed caller that no longer calls it. */
function inliningOf(pair: RemovedPair, callers: EditedPair[]): LikelyOrigin[] {
  const helper = matchable(pair.base);
  if (helper === null) return [];
  const best = bestCandidate(callers.map((caller) => ({
    other: caller.head,
    otherId: caller.id,
    similarity: shareFound(helper.keys, statementsArrived(caller)),
  })));
  return best === null ? [] : [likelyOrigin(pair.id, "removed", "inlined-into", best)];
}

/**
 * Added and removed units with different names and nearly the same body, paired one to one. The most similar
 * pairs are taken first, so a unit goes to its closest match when several qualify.
 */
function renamesAmong(added: AddedPair[], removed: RemovedPair[]): LikelyOrigin[] {
  const olds = removed.flatMap((pair) => {
    const old = matchable(pair.base);
    return old === null ? [] : [{ old, id: pair.id, bag: bagOf(old.keys) }];
  });
  const options = added.flatMap((pair) => {
    const fresh = matchable(pair.head);
    if (fresh === null) return [];
    return olds
      .filter(({ old }) => old.unit.qualifiedName !== fresh.unit.qualifiedName)
      .map(({ old, id, bag }) => ({
        addedId: pair.id,
        candidate: { other: old.unit, otherId: id, similarity: sharedCount(fresh.keys, bag) / Math.max(fresh.keys.length, old.keys.length) },
      }))
      .filter(({ candidate }) => candidate.similarity >= MIN_SIMILARITY);
  });
  const takenAdded = new Set<string>();
  const takenRemoved = new Set<string>();
  const renames: LikelyOrigin[] = [];
  for (const { addedId, candidate } of options.sort((a, b) => compareCandidates(a.candidate, b.candidate) || a.addedId.localeCompare(b.addedId))) {
    if (takenAdded.has(addedId) || takenRemoved.has(candidate.otherId)) continue;
    takenAdded.add(addedId);
    takenRemoved.add(candidate.otherId);
    renames.push(likelyOrigin(addedId, "added", "renamed-from", candidate));
  }
  return renames;
}

// ---- matching statements ----

/** Changed callers with a call edge of the given change to `target`, the id it is reported under. */
function callersOf(
  target: string,
  change: "new" | "removed",
  edges: readonly CallEdge[],
  editedById: ReadonlyMap<string, EditedPair>,
): EditedPair[] {
  return edges
    .filter((edge) => edge.change === change && edge.to === target)
    .flatMap((edge) => editedById.get(edge.from) ?? []);
}

/** A function or method with at least MIN_STATEMENTS statements in its own body; null for anything else. */
function matchable(unit: Unit): Matchable | null {
  if (unit.kind !== "function" && unit.kind !== "method") return null;
  if (unit.norm === null) return null;
  const keys = bodyStatements(unit.norm).map(keyWithLooseVariables);
  return keys.length >= MIN_STATEMENTS ? { unit, keys } : null;
}

/** Statements, at any depth, that the caller had at base and no longer has at head. */
function statementsGone(caller: EditedPair): StatementBag {
  return bagMinus(everyStatementBag(caller.base), everyStatementBag(caller.head));
}

/** Statements, at any depth, that the caller has at head and did not have at base. */
function statementsArrived(caller: EditedPair): StatementBag {
  return bagMinus(everyStatementBag(caller.head), everyStatementBag(caller.base));
}

function everyStatementBag(unit: Unit): StatementBag {
  const statements: NormNode[] = unit.norm === null ? [] : allStatements(unit.norm);
  return bagOf(statements.map(keyWithLooseVariables));
}

function bagOf(keys: readonly string[]): StatementBag {
  const bag = new Map<string, number>();
  for (const key of keys) bag.set(key, (bag.get(key) ?? 0) + 1);
  return bag;
}

/** What `from` holds beyond `without`, counting repeats. */
function bagMinus(from: StatementBag, without: StatementBag): StatementBag {
  return new Map([...from].map(([key, count]): [string, number] => [key, count - (without.get(key) ?? 0)]).filter(([, count]) => count > 0));
}

/** How many of `keys` the bag holds, each occurrence in the bag used once. */
function sharedCount(keys: readonly string[], bag: StatementBag): number {
  const left = new Map(bag);
  return keys.filter((key) => {
    const count = left.get(key) ?? 0;
    if (count === 0) return false;
    left.set(key, count - 1);
    return true;
  }).length;
}

function shareFound(keys: readonly string[], bag: StatementBag): number {
  return sharedCount(keys, bag) / keys.length;
}

/** The most similar candidate at or above MIN_SIMILARITY; null when none is. */
function bestCandidate(candidates: Candidate[]): Candidate | null {
  return candidates.filter((c) => c.similarity >= MIN_SIMILARITY).sort(compareCandidates)[0] ?? null;
}

/** Most similar first; equal ones by id, so the result does not depend on input order. */
function compareCandidates(a: Candidate, b: Candidate): number {
  return b.similarity - a.similarity || a.otherId.localeCompare(b.otherId);
}

// ---- describing ----

function likelyOrigin(id: string, status: LikelyOrigin["status"], kind: OriginKind, found: Candidate): LikelyOrigin {
  const similarity = Math.round(found.similarity * 100) / 100;
  return { id, status, origin: { kind, unit: found.otherId, similarity }, detail: describe(kind, found.otherId, found.other.range, similarity) };
}

function describe(kind: OriginKind, other: string, range: LineRange, similarity: number): string {
  const match = `${Math.round(similarity * 100)}% of the statements match`;
  switch (kind) {
    case "extracted-from":
      return `extracted from ${other} (base lines ${range.start}-${range.end}), ${match}; likely no behaviour change`;
    case "inlined-into":
      return `inlined into ${other} (head lines ${range.start}-${range.end}), ${match}; likely no behaviour change`;
    case "renamed-from":
      return `renamed from ${other} (base lines ${range.start}-${range.end}) with small edits, ${match}; likely no behaviour change outside the edited statements`;
  }
}
