// The language-neutral normalized tree of a unit, its fingerprint, and statement-level alignment of two trees.
// A norm value is plain data: it holds no parser nodes, so it outlives the tree it was built from.
import { createHash } from "node:crypto";
import { longestCommonSubsequence } from "./sequence.js";

export type RefKind = "global" | "class" | "param" | "local";
/**
 * key: the spelling, or "#v<N>" / "#p<N>" (or "#p<N>@<n>") when the name was renamed. Generated keys start
 * with "#", which no Python identifier can, so they never collide with a spelled name.
 */
export interface NormRef {
  t: "ref";
  kind: RefKind;
  key: string;
}
export interface NormConst {
  t: "const";
  type: "int" | "float" | "str" | "bytes" | "bool" | "none" | "ellipsis";
  value: string;
}
/** `line` (1-based) is for reporting only and takes no part in equality or fingerprints. */
export interface NormNode {
  t: "node";
  type: string;
  fields: Record<string, NormValue>;
  line: number;
}
export type NormValue = NormNode | NormRef | NormConst | string | null | NormValue[];

export type StatementChange =
  | { change: "added"; base: null; head: NormNode; baseLine: null; headLine: number }
  | { change: "removed"; base: NormNode; head: null; baseLine: number; headLine: null }
  | { change: "changed"; base: NormNode; head: NormNode; baseLine: number; headLine: number };

/**
 * Shared shape that rule packs build and this module reads: a statement list is a node of type
 * BLOCK whose `statements` field is an array of statement nodes, and a unit's root node keeps
 * its own statements as a BLOCK in its `body` field.
 */
export const BLOCK = "block";

export function blockNode(statements: NormNode[], line: number): NormNode {
  return { t: "node", type: BLOCK, fields: { statements }, line };
}

/** True when a unit's root has a body with no statements left after normalization. */
export function hasEmptyBody(unitRoot: NormValue): boolean {
  if (!isNode(unitRoot)) return false;
  const body = unitRoot.fields.body;
  return body !== undefined && isBlock(body) && statementsOf(body).length === 0;
}

/** sha256 hex of a stable serialisation; `line` is excluded. */
export function fingerprint(value: NormValue): string {
  return createHash("sha256").update(serialise(value)).digest("hex");
}

/** Structural equality; `line` is excluded. */
export function normEqual(a: NormValue, b: NormValue): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => normEqual(v, b[i]!));
  if (a === null || b === null || typeof a === "string" || typeof b === "string" || Array.isArray(b)) return false;
  switch (a.t) {
    case "ref":
      return b.t === "ref" && a.kind === b.kind && a.key === b.key;
    case "const":
      return b.t === "const" && a.type === b.type && a.value === b.value;
    case "node":
      return b.t === "node" && a.type === b.type && fieldsEqual(a.fields, b.fields);
  }
}

function fieldsEqual(a: Record<string, NormValue>, b: Record<string, NormValue>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => key in b && normEqual(a[key]!, b[key]!));
}

/** JSON of a line-free canonical form; field keys are sorted so construction order does not matter. */
function serialise(value: NormValue): string {
  return JSON.stringify(canonical(value));
}

function canonical(value: NormValue): unknown {
  if (value === null || typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(canonical);
  switch (value.t) {
    case "ref":
      return { r: value.kind, k: value.key };
    case "const":
      return { c: value.type, v: value.value };
    case "node": {
      const fields = Object.keys(value.fields)
        .sort()
        .map((key) => [key, canonical(value.fields[key]!)]);
      return { n: value.type, f: fields };
    }
  }
}

/**
 * The innermost statements that differ between two unit trees, in tree order.
 * Statement lists are aligned by longest common subsequence on fingerprints, so one inserted
 * statement is reported once. In each gap between aligned statements, a base and a head statement
 * at the same position with the same type are paired as `changed`, and their nested statement
 * lists are compared in turn. A difference outside any statement list of the unit (its signature
 * or decorators) is reported as a change of the unit's root.
 */
export function diffStatements(base: NormNode, head: NormNode, keyOf: StatementKey = serialise): StatementChange[] {
  const inner: StatementChange[] = [];
  const rootDiffers = compare(base, head, inner, keyOf);
  return rootDiffers ? [changed(base, head), ...inner] : inner;
}

/** The text two statements are aligned by: equal keys make an anchor that is never reported. */
export type StatementKey = (statement: NormNode) => string;

/**
 * An alignment key that does not depend on where the unit's other statements put a local first: the locals
 * (`#v<N>`) of the statement are numbered again from 0 in their order inside it. Adding an unrelated local
 * before a statement then leaves that statement's key unchanged.
 */
export const keyWithLocalLocalNumbers: StatementKey = (statement) => serialise(renumberLocals(statement));

/** The value with each renamed local (`#v<N>`) renumbered by first appearance inside the value. */
export function renumberLocals(value: NormValue): NormValue {
  const numbers = new Map<string, string>();
  const visit = (v: NormValue): NormValue => {
    if (v === null || typeof v === "string") return v;
    if (Array.isArray(v)) return v.map(visit);
    if (v.t === "ref") {
      if (v.kind !== "local" || !v.key.startsWith("#v")) return v;
      if (!numbers.has(v.key)) numbers.set(v.key, `#v${numbers.size}`);
      return { ...v, key: numbers.get(v.key)! };
    }
    if (v.t === "const") return v;
    const fields: Record<string, NormValue> = {};
    for (const [key, field] of Object.entries(v.fields)) fields[key] = visit(field);
    return { ...v, fields };
  };
  return visit(value);
}

/**
 * A key that also ignores what the unit's variables are called and whether they are locals or parameters: each one
 * becomes `#x<N>`, numbered by first appearance inside the statement. Code moved between a caller and a helper
 * (a caller's local passed in as the helper's parameter) then keeps its key.
 */
export const keyWithLooseVariables: StatementKey = (statement) => serialise(renumberVariables(statement));

/** The value with every local and parameter reference renamed to `#x<N>`, numbered by first appearance. */
function renumberVariables(value: NormValue): NormValue {
  const numbers = new Map<string, string>();
  const visit = (v: NormValue): NormValue => {
    if (v === null || typeof v === "string") return v;
    if (Array.isArray(v)) return v.map(visit);
    if (v.t === "const") return v;
    if (v.t === "ref") {
      if (v.kind !== "local" && v.kind !== "param") return v;
      const original = `${v.kind}:${v.key}`;
      if (!numbers.has(original)) numbers.set(original, `#x${numbers.size}`);
      return { t: "ref", kind: "local", key: numbers.get(original)! };
    }
    const fields: Record<string, NormValue> = {};
    for (const [key, field] of Object.entries(v.fields)) fields[key] = visit(field);
    return { ...v, fields };
  };
  return visit(value);
}

/** The statements directly in a unit root's body; [] when the root has no body. */
export function bodyStatements(unitRoot: NormValue): NormNode[] {
  if (!isNode(unitRoot)) return [];
  const body = unitRoot.fields.body;
  return body !== undefined && isBlock(body) ? statementsOf(body) : [];
}

/** Every statement inside the value at any depth: a statement inside an `if` or a loop as well as the `if` itself. */
export function allStatements(value: NormValue): NormNode[] {
  if (value === null || typeof value === "string") return [];
  if (Array.isArray(value)) return value.flatMap(allStatements);
  if (!isNode(value)) return [];
  if (value.type !== BLOCK) return Object.values(value.fields).flatMap(allStatements);
  return statementsOf(value).flatMap((statement) => [statement, ...allStatements(statement)]);
}

/**
 * Compares two values, pushing the changes found inside nested statement lists to `out`.
 * Returns true when the values also differ outside those lists.
 */
function compare(a: NormValue, b: NormValue, out: StatementChange[], keyOf: StatementKey): boolean {
  if (normEqual(a, b)) return false;
  if (isBlock(a) && isBlock(b)) {
    out.push(...alignStatements(statementsOf(a), statementsOf(b), keyOf));
    return false;
  }
  if (isNode(a) && isNode(b) && a.type === b.type) {
    const keys = new Set([...Object.keys(a.fields), ...Object.keys(b.fields)]);
    let differs = false;
    for (const key of keys) {
      if (!(key in a.fields) || !(key in b.fields)) differs = true;
      else if (compare(a.fields[key]!, b.fields[key]!, out, keyOf)) differs = true;
    }
    return differs;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    let differs = false;
    a.forEach((item, i) => {
      if (compare(item, b[i]!, out, keyOf)) differs = true;
    });
    return differs;
  }
  return true;
}

function alignStatements(base: NormNode[], head: NormNode[], keyOf: StatementKey): StatementChange[] {
  const baseKeys = base.map(keyOf);
  const headKeys = head.map(keyOf);
  const changes: StatementChange[] = [];
  let i = 0;
  let j = 0;
  for (const [mi, mj] of [...longestCommonSubsequence(baseKeys, headKeys), [base.length, head.length]] as const) {
    changes.push(...diffGap(base.slice(i, mi), head.slice(j, mj), keyOf));
    i = mi + 1;
    j = mj + 1;
  }
  return changes;
}

/**
 * Unmatched statements between two aligned anchors. Statements of the same node type pair up first, in order (a
 * longest common subsequence of their types), so one statement inserted in front does not shift every pairing
 * after it; the rest are removed or added.
 */
function diffGap(base: NormNode[], head: NormNode[], keyOf: StatementKey): StatementChange[] {
  const changes: StatementChange[] = [];
  let i = 0;
  let j = 0;
  const sameType = longestCommonSubsequence(base.map((s) => s.type), head.map((s) => s.type));
  for (const [mi, mj] of [...sameType, [base.length, head.length]] as const) {
    for (const b of base.slice(i, mi)) changes.push({ change: "removed", base: b, head: null, baseLine: b.line, headLine: null });
    for (const h of head.slice(j, mj)) changes.push({ change: "added", base: null, head: h, baseLine: null, headLine: h.line });
    if (mi < base.length && mj < head.length) changes.push(...diffPairedStatements(base[mi]!, head[mj]!, keyOf));
    i = mi + 1;
    j = mj + 1;
  }
  return changes;
}

function diffPairedStatements(base: NormNode, head: NormNode, keyOf: StatementKey): StatementChange[] {
  const inner: StatementChange[] = [];
  const ownDiffers = compare(base, head, inner, keyOf);
  return ownDiffers ? [changed(base, head), ...inner] : inner;
}

function changed(base: NormNode, head: NormNode): StatementChange {
  return { change: "changed", base, head, baseLine: base.line, headLine: head.line };
}

function isNode(value: NormValue): value is NormNode {
  return value !== null && typeof value === "object" && !Array.isArray(value) && value.t === "node";
}

function isBlock(value: NormValue): value is NormNode {
  return isNode(value) && value.type === BLOCK;
}

function statementsOf(block: NormNode): NormNode[] {
  const statements = block.fields.statements;
  return Array.isArray(statements) ? statements.filter(isNode) : [];
}
