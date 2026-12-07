// The unit model (functions, methods, classes) and pairing of units across two versions.
import type { SyntaxNode } from "./parse.js";
import { hasEmptyBody, type NormValue } from "./norm.js";
import type { LineRange } from "./report.js";

export interface Unit {
  /** "<file>::<qualified name>", e.g. "app/repo.py::Repo.save". */
  id: string;
  file: string;
  qualifiedName: string;
  /** "module": the file's module-level code (every top-level statement but definitions), id "<file>::<module>". */
  kind: "function" | "method" | "class" | "module";
  /**
   * The definition node, or its decorated_definition wrapper when decorators are present.
   * Valid only while its tree is alive; the caller that parsed the tree owns disposal (disposeTree).
   */
  node: SyntaxNode;
  range: LineRange;
  /** Body text with comments, docstrings, layout and the unit's own name removed. */
  normalized: string;
  /** Comments and docstrings only. */
  docNormalized: string;
  /** Normalized tree of the unit (plain data: it stays valid after the tree is disposed). */
  norm: NormValue | null;
  /** sha256 of norm; "" until norm is computed. */
  fingerprint: string;
  /** Normalization rules that were not applied to this unit, and why. */
  normNotes: string[];
}

/** One unit across the two versions: only an added unit lacks a base side, only a removed one lacks a head side. */
export type UnitPair =
  | { id: string; status: "added"; base: null; head: Unit }
  | { id: string; status: "removed"; base: Unit; head: null }
  | { id: string; status: "changed" | "moved" | "renamed"; base: Unit; head: Unit }
  | { id: string; status: "unchanged"; base: Unit; head: Unit };

/** A pair the report lists. */
export type ChangedPair = Exclude<UnitPair, { status: "unchanged" }>;

export const isChanged = (pair: UnitPair): pair is ChangedPair => pair.status !== "unchanged";

/** The unit a pair is shown as: its head side, or its base side when it was removed. */
export function shownUnit(pair: UnitPair): Unit {
  return pair.status === "removed" ? pair.base : pair.head;
}

/** A pair with both sides (changed, moved, renamed or unchanged). */
export type BothSides = Extract<UnitPair, { base: Unit; head: Unit }>;

export const hasBothSides = (pair: UnitPair): pair is BothSides => pair.base !== null && pair.head !== null;

/** Base unit id to head unit id for every unit present on both sides (a moved or renamed unit changes id). */
export function headIdsOf(pairs: readonly UnitPair[]): Map<string, string> {
  return new Map(pairs.filter(hasBothSides).map((pair) => [pair.base.id, pair.head.id]));
}

/** The id of a unit: "<file>::<qualified name>". */
export function unitId(file: string, qualifiedName: string): string {
  return `${file}::${qualifiedName}`;
}

/** The file part of a unit id. */
export function fileOfUnitId(id: string): string {
  return id.slice(0, id.lastIndexOf("::"));
}

/**
 * Fingerprint when present, otherwise normalized text; "" means the unit cannot be matched by body.
 * An empty body (no statements left after normalization) is never matched: two unrelated stubs
 * would otherwise pair as a rename.
 */
function bodyKey(unit: Unit): string {
  if (unit.norm !== null && hasEmptyBody(unit.norm)) return "";
  return unit.fingerprint !== "" ? unit.fingerprint : unit.normalized;
}

function rewriteId(unit: Unit, renamedFiles: Map<string, string>): string {
  const newFile = renamedFiles.get(unit.file);
  if (newFile === undefined) return unit.id;
  return unitId(newFile, unit.id.slice(unit.file.length + 2)); // keeps a "#n" suffix
}

function pairById(base: Unit, head: Unit): UnitPair {
  const same = base.normalized === head.normalized && base.docNormalized === head.docNormalized;
  return { id: head.id, status: same ? "unchanged" : "changed", base, head };
}

/** Matches old units to new units. `renamedFiles` maps old path -> new path. */
export function pairUnits(base: Unit[], head: Unit[], renamedFiles: Map<string, string>): UnitPair[] {
  const headById = new Map(head.map((unit) => [unit.id, unit]));
  const pairedHeads = new Set<Unit>();
  const matched = new Map<Unit, UnitPair>(); // keyed by head unit
  const leftoverBase: Unit[] = [];

  for (const unit of base) {
    const target = headById.get(rewriteId(unit, renamedFiles));
    if (!target || pairedHeads.has(target)) {
      leftoverBase.push(unit);
      continue;
    }
    pairedHeads.add(target);
    matched.set(target, pairById(unit, target));
  }

  const removed: UnitPair[] = [];
  for (const unit of leftoverBase) {
    const key = bodyKey(unit);
    const candidates = key === "" ? [] : head.filter((h) => !pairedHeads.has(h) && bodyKey(h) === key);
    const target = candidates.find((h) => h.qualifiedName === unit.qualifiedName) ?? candidates[0];
    if (!target) {
      removed.push({ id: unit.id, status: "removed", base: unit, head: null });
      continue;
    }
    pairedHeads.add(target);
    const moved = target.qualifiedName === unit.qualifiedName && target.file !== unit.file;
    matched.set(target, { id: target.id, status: moved ? "moved" : "renamed", base: unit, head: target });
  }

  const pairs = head.map(
    (unit) => matched.get(unit) ?? { id: unit.id, status: "added" as const, base: null, head: unit },
  );
  return [...pairs, ...removed];
}
