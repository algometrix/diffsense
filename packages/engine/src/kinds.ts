// Labels a changed unit with the kinds of change it contains (view 2 of the report).
// The normalized tree is the source for condition, comparison, boundary, return-value and constant, so a renamed
// local never creates a false kind. Signature, calls and error handling come from the rule pack's UnitFacts.
import {
  BLOCK,
  diffStatements,
  fingerprint,
  keyWithLocalLocalNumbers,
  normEqual,
  renumberLocals,
  type NormConst,
  type NormNode,
  type NormValue,
  type StatementChange,
} from "./norm.js";
import type { SyntaxNode } from "./parse.js";
import { CHANGE_KINDS, type ChangeKind } from "./report.js";
import type { FieldFact, UnitFacts } from "./rulepack.js";
import { beforeAfter, defaultText, fieldChange, HIDDEN, looksSecret, maskSecrets, safeText } from "./secrets.js";
import type { Unit, UnitPair } from "./units.js";
import { statementAt, valueChanges } from "./valuechange.js";

export interface Classification {
  kinds: ChangeKind[];
  details: string[];
}

const NONE: Classification = { kinds: [], details: [] };

export function classifyChange(
  pair: UnitPair,
  baseFacts: UnitFacts | null,
  headFacts: UnitFacts | null,
): Classification {
  if (pair.status === "added" || pair.status === "removed") return NONE;
  const { base, head, status } = pair;
  if (status === "moved" || status === "renamed") return { kinds: [status], details: [] };
  if (base.fingerprint !== "" && base.fingerprint === head.fingerprint) return textOnlyKind(base, head);

  const kinds = new Set<ChangeKind>();
  const details: string[] = [];
  const baseTree = asNode(base.norm);
  const headTree = asNode(head.norm);
  const treeKinds = baseTree && headTree ? classifyTrees(baseTree, headTree, base.kind === "module", (line) => headerText(head, line)) : null;
  if (treeKinds) {
    treeKinds.kinds.forEach((kind) => kinds.add(kind));
    details.push(...treeKinds.details);
  }
  if (baseFacts && headFacts) {
    const facts = factKinds(baseFacts, headFacts);
    facts.kinds.forEach((kind) => kinds.add(kind));
    details.push(...facts.details);
  }
  if (baseTree && headTree && countNodes(baseTree, "try_statement") !== countNodes(headTree, "try_statement")) {
    kinds.add("error-handling");
  }
  const fields = baseFacts && headFacts ? fieldDetails(baseFacts, headFacts) : [];
  details.push(...fields);
  // The fields of a class say what changed better than "a constant changed".
  if (fields.length === 0 && treeKinds?.constantsDiffer && !SUPPRESS_CONSTANT.some((kind) => kinds.has(kind))) kinds.add("constant");
  // Top-level code is settings and wiring, so its values are always shown; a function's only when no other kind explains it.
  const needsValues = kinds.size === 0 || kinds.has("constant") || base.kind === "module";
  if (fields.length === 0 && treeKinds && needsValues) details.push(...valueDetails(base, head, treeKinds.unexplained));

  return { kinds: CHANGE_KINDS.filter((kind) => kinds.has(kind)), details };
}

const MAX_VALUE_DETAILS = 8;

/** The changed values of the statements no other detail explains, at most a few. */
function valueDetails(base: Unit, head: Unit, changes: StatementChange[]): string[] {
  const isValue = (type: string): boolean => type === "expression_statement" || type === "assignment";
  const all = changes.flatMap((change): string[] => {
    const before = change.baseLine === null ? null : statementAt(base.node, change.baseLine);
    const after = change.headLine === null ? null : statementAt(head.node, change.headLine);
    if ([before, after].some((node) => node !== null && /import/.test(node.type))) return []; // listed as imports
    if (before && after) return valueChanges(before, after).map((text) => `${text} (line ${change.headLine})`);
    // An added or removed call is listed as one; a new or dropped value is listed here.
    const only = before ?? after;
    if (!only || !isValue(only.type) || only.namedChildren[0]?.type === "call") return [];
    return [`${after ? "added" : "removed"}: ${statementText(only)} (line ${change.headLine ?? change.baseLine})`];
  });
  const unique = [...new Set(all)];
  if (unique.length <= MAX_VALUE_DETAILS) return unique;
  return [...unique.slice(0, MAX_VALUE_DETAILS), `and ${unique.length - MAX_VALUE_DETAILS} more changed values`];
}

/** `NAME = value`, the value hidden when the name looks secret. */
function statementText(statement: SyntaxNode): string {
  const assignment = statement.namedChildren[0];
  const [left, right] = [assignment?.childForFieldName("left"), assignment?.childForFieldName("right")];
  return left && right ? `${safeText(left.text)} = ${safeText(right.text, [left.text])}` : safeText(statement.text);
}

/** Added, removed and changed fields of a model, dataclass or settings class. */
function fieldDetails(base: UnitFacts, head: UnitFacts): string[] {
  if (!base.fieldRole && !head.fieldRole) return [];
  const byName = (facts: UnitFacts): Map<string, FieldFact> => new Map((facts.fields ?? []).map((field) => [field.name, field]));
  const [before, after] = [byName(base), byName(head)];
  return [
    ...[...before.values()].filter((f) => !after.has(f.name)).map((f) => `field removed: ${defaultText(f)}`),
    ...[...after.values()].flatMap((field) => {
      const old = before.get(field.name);
      if (!old) return [`field added: ${defaultText(field)} (line ${field.line})`];
      if (old.annotation === field.annotation && old.default === field.default) return [];
      return [`field changed: ${fieldChange(old, field)} (line ${field.line})`];
    }),
  ];
}

/** Old and new arguments of each scheduled job (`add_job(target, ...)`) that both versions schedule once. */
function scheduleDetails(base: UnitFacts, head: UnitFacts): string[] {
  const jobs = (facts: UnitFacts): Map<string, string[]> => {
    const calls = facts.calls.filter((call) => call.name === "add_job" && call.args.length > 0);
    return new Map(calls.filter((call) => calls.filter((c) => c.args[0] === call.args[0]).length === 1).map((call) => [call.args[0]!, call.args.slice(1)]));
  };
  const before = jobs(base);
  return [...jobs(head)].flatMap(([target, now]) => {
    const was = before.get(target);
    if (!was || was.join(", ") === now.join(", ")) return [];
    return [`job ${safeText(target)} schedule: ${beforeAfter(was.join(", "), now.join(", "))}`];
  });
}

/** Kinds that already account for a changed literal. */
const SUPPRESS_CONSTANT: readonly ChangeKind[] = [
  "condition", "comparison", "boundary", "return-value", "call-added", "call-removed",
];

/** Same program (equal fingerprints): only names, comments or layout differ. */
function textOnlyKind(base: Unit, head: Unit): Classification {
  if (base.normalized !== head.normalized) return { kinds: ["rename-only"], details: [] };
  if (base.docNormalized !== head.docNormalized) return { kinds: ["docs-only"], details: [] };
  if (base.node.text !== head.node.text) return { kinds: ["layout-only"], details: [] };
  return NONE;
}

function factKinds(base: UnitFacts, head: UnitFacts): Classification {
  const kinds: ChangeKind[] = [];
  const imports = importDetails(base.importStatements, head.importStatements);
  if (imports.length > 0) kinds.push("import");
  if (base.signature !== head.signature) kinds.push("signature");
  if (base.decorators.join("\n") !== head.decorators.join("\n")) kinds.push("decorator");
  if (!sameSet(base.raises, head.raises) || !sameSet(base.catches, head.catches)) kinds.push("error-handling");
  const baseCalls = new Set(base.calls.map((call) => call.name));
  const headCalls = new Set(head.calls.map((call) => call.name));
  if ([...headCalls].some((name) => !baseCalls.has(name))) kinds.push("call-added");
  if ([...baseCalls].some((name) => !headCalls.has(name))) kinds.push("call-removed");
  return { kinds, details: [...imports, ...scheduleDetails(base, head)] };
}

/** "import added: <statement>" and "import removed: <statement>" for each import only on one side, sorted. */
function importDetails(base: string[], head: string[]): string[] {
  const before = new Set(base);
  const after = new Set(head);
  return [
    ...[...after].filter((statement) => !before.has(statement)).sort().map((statement) => `import added: ${statement}`),
    ...[...before].filter((statement) => !after.has(statement)).sort().map((statement) => `import removed: ${statement}`),
  ];
}

interface TreeKinds {
  kinds: ChangeKind[];
  details: string[];
  constantsDiffer: boolean;
  /** Statement changes that no comparison or boundary detail describes. */
  unexplained: StatementChange[];
}

/** The source from `line` to the end of a block's first line (`if ...:`), at most a few lines. */
function headerText(unit: Unit, line: number): string {
  const lines = unit.node.text.split("\n").slice(Math.max(0, line - 1 - unit.node.startPosition.row)).slice(0, MAX_HEADER_LINES);
  const end = lines.findIndex((text) => /:\s*(?:#.*)?$/.test(text));
  return lines.slice(0, end < 0 ? lines.length : end + 1).join(" ");
}

const MAX_HEADER_LINES = 5;

/** Compared values carry no names, so the source line says whether a text next to it is a secret: `if password == "x"`. */
function findingText(text: string, source: string): string {
  return text.includes('"') && looksSecret(source) ? HIDDEN : maskSecrets(text);
}

/**
 * Condition and return-value come only from the statements the alignment reports (changed, added, removed), each
 * read with its locals numbered inside itself, so a local added elsewhere in the unit never shifts them. For the
 * removed and added statements, the conditions and returns of all removed ones are compared with those of all
 * added ones as multisets, so a block that only moved (reported removed and added) adds neither kind.
 */
function classifyTrees(base: NormNode, head: NormNode, isModule: boolean, sourceAt: (headLine: number) => string): TreeKinds {
  const returnsOf = (statement: NormValue): Map<string, number> => returnTexts(statement, isModule);
  const kinds = new Set<ChangeKind>();
  const details: string[] = [];
  const removed = { conditions: new Map<string, number>(), returns: new Map<string, number>() };
  const added = { conditions: new Map<string, number>(), returns: new Map<string, number>() };

  const unexplained: StatementChange[] = [];
  for (const change of diffStatements(base, head, keyWithLocalLocalNumbers)) {
    unexplained.push(change);
    if (change.change !== "changed") {
      const [side, statement] = change.change === "added" ? [added, change.head] : [removed, change.base];
      addAll(side.conditions, conditionTexts(statement));
      addAll(side.returns, returnsOf(statement));
      continue;
    }
    const [was, now] = [shallow(change.base), shallow(change.head)];
    const findings = explain(was, now, false);
    if (findings !== null && findings.length > 0) {
      unexplained.pop();
      for (const finding of findings) {
        kinds.add(finding.kind);
        details.push(`${finding.kind}: ${findingText(finding.text, sourceAt(change.headLine))} (line ${change.headLine})`);
      }
    } else if (!sameMultiset(conditionTexts(was), conditionTexts(now))) {
      kinds.add("condition");
    }
    if (!sameMultiset(returnsOf(was), returnsOf(now))) kinds.add("return-value");
  }
  if (!sameMultiset(removed.conditions, added.conditions)) kinds.add("condition");
  if (!sameMultiset(removed.returns, added.returns)) kinds.add("return-value");

  return {
    kinds: [...kinds],
    details,
    unexplained,
    constantsDiffer: !sameMultiset(literalTexts(base.fields.body ?? null), literalTexts(head.fields.body ?? null)),
  };
}

// ---- comparison and boundary: parallel walk of one changed statement pair ----

interface Finding {
  kind: "comparison" | "boundary";
  text: string;
}

/**
 * Accounts for every difference between two statements (nested statement lists already removed) as a
 * comparison or boundary change. Returns null as soon as some difference is not one of those, because
 * the rule is "while the rest is normEqual".
 */
function explain(a: NormValue, b: NormValue, inPattern: boolean): Finding[] | null {
  if (normEqual(a, b)) return [];
  const notChange = explainNot(a, b);
  if (notChange) return [notChange];
  if (isConst(a) && isConst(b)) return inPattern ? [boundary(a, b)] : null;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length ? explainAll(a.map((item, i) => [item, b[i]!] as const), inPattern) : null;
  }
  if (!isNode(a) || !isNode(b) || a.type !== b.type) return null;
  if (a.type === "comparison_operator") return explainComparison(a, b);
  if (a.type === "boolean_operator") return explainBoolean(a, b, inPattern);
  return explainFields(a, b, a.type === "case_pattern" || inPattern);
}

function explainAll(pairs: ReadonlyArray<readonly [NormValue, NormValue]>, inPattern: boolean): Finding[] | null {
  const findings: Finding[] = [];
  for (const [x, y] of pairs) {
    const found = explain(x, y, inPattern);
    if (found === null) return null;
    findings.push(...found);
  }
  return findings;
}

function explainFields(a: NormNode, b: NormNode, inPattern: boolean): Finding[] | null {
  const keys = Object.keys(a.fields);
  if (keys.length !== Object.keys(b.fields).length || keys.some((key) => !(key in b.fields))) return null;
  return explainAll(keys.map((key) => [a.fields[key]!, b.fields[key]!] as const), inPattern);
}

/** `not x` against `x`. */
function explainNot(a: NormValue, b: NormValue): Finding | null {
  const wrapped = (value: NormValue): NormValue | null =>
    isNode(value) && value.type === "not_operator" ? singleOf(value.fields.argument) : null;
  const inner = wrapped(a);
  if (inner !== null && normEqual(inner, b)) return { kind: "comparison", text: "not removed" };
  const other = wrapped(b);
  if (other !== null && normEqual(a, other)) return { kind: "comparison", text: "not added" };
  return null;
}

function explainBoolean(a: NormNode, b: NormNode, inPattern: boolean): Finding[] | null {
  const operandsEqual = normEqual(a.fields.left ?? null, b.fields.left ?? null) && normEqual(a.fields.right ?? null, b.fields.right ?? null);
  if (operandsEqual && !normEqual(a.fields.operator ?? null, b.fields.operator ?? null)) {
    return [{ kind: "comparison", text: `${operatorText(a)} -> ${operatorText(b)}` }];
  }
  return explainFields(a, b, inPattern);
}

function explainComparison(a: NormNode, b: NormNode): Finding[] | null {
  const baseOperands = arrayOf(a.fields.children);
  const headOperands = arrayOf(b.fields.children);
  if (!normEqual(a.fields.operators ?? null, b.fields.operators ?? null)) {
    const operandsEqual = normEqual(baseOperands, headOperands);
    return operandsEqual ? [{ kind: "comparison", text: `${operatorText(a)} -> ${operatorText(b)}` }] : null;
  }
  if (baseOperands.length !== headOperands.length) return null;
  const membership = operatorText(a).includes("in");
  const findings: Finding[] = [];
  for (let i = 0; i < baseOperands.length; i++) {
    const x = baseOperands[i]!;
    const y = headOperands[i]!;
    const found = membership && isCollection(x) && isCollection(y) ? explainMembers(x, y) : explainOperand(x, y);
    if (found === null) return null;
    findings.push(...found);
  }
  return findings;
}

/** One comparison operand: a constant against a constant is a boundary; anything else is walked. */
function explainOperand(x: NormValue, y: NormValue): Finding[] | null {
  if (normEqual(x, y)) return [];
  if (isConst(x) && isConst(y)) return [boundary(x, y)];
  return explain(x, y, false);
}

/** The collection on the right of `in` / `not in`: constant members that changed, were added or were removed. */
function explainMembers(x: NormNode, y: NormNode): Finding[] | null {
  const baseMembers = arrayOf(x.fields.children);
  const headMembers = arrayOf(y.fields.children);
  if (baseMembers.length === headMembers.length) {
    const findings: Finding[] = [];
    for (let i = 0; i < baseMembers.length; i++) {
      const found = explainOperand(baseMembers[i]!, headMembers[i]!);
      if (found === null) return null;
      findings.push(...found);
    }
    return findings;
  }
  const allConst = [...baseMembers, ...headMembers].every(isConst);
  if (!allConst) return null;
  return [{ kind: "boundary", text: `${memberList(baseMembers)} -> ${memberList(headMembers)}` }];
}

function boundary(a: NormConst, b: NormConst): Finding {
  return { kind: "boundary", text: `${constText(a)} -> ${constText(b)}` };
}

function constText(value: NormConst): string {
  return value.type === "str" || value.type === "bytes" ? JSON.stringify(value.value) : value.value;
}

function memberList(members: NormValue[]): string {
  return `(${members.map((member) => (isConst(member) ? constText(member) : "?")).join(", ")})`;
}

function operatorText(node: NormNode): string {
  const operators = node.type === "boolean_operator" ? node.fields.operator : node.fields.operators;
  return arrayOf(operators ?? null).join(" ");
}

/** The statement without its nested statement lists, which diffStatements reports as their own changes. */
function shallow(value: NormValue): NormValue {
  if (value === null || typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(shallow);
  if (value.t !== "node") return value;
  if (value.type === BLOCK) return null;
  const fields: Record<string, NormValue> = {};
  for (const [key, field] of Object.entries(value.fields)) fields[key] = shallow(field);
  return { ...value, fields };
}

// ---- multisets of condition, return and literal texts ----

const CONDITION_STATEMENTS = new Set(["if_statement", "elif_clause", "while_statement"]);

/** Texts of every condition in a statement, its locals numbered inside the statement. */
function conditionTexts(statement: NormValue): Map<string, number> {
  const texts = new Map<string, number>();
  forEachNode(renumberLocals(statement), (node) => conditionsOf(node).forEach((condition) => count(texts, fingerprint(condition))));
  return texts;
}

function conditionsOf(node: NormNode): NormValue[] {
  if (CONDITION_STATEMENTS.has(node.type)) return [node.fields.condition ?? null];
  if (node.type === "match_statement") return [node.fields.subject ?? null];
  if (node.type === "conditional_expression") return [arrayOf(node.fields.children)[1] ?? null];
  return [];
}

/**
 * Texts of every `return` and `yield` expression in a statement, its locals numbered inside the statement. In
 * module-level code, which has no return of its own, a lambda's body counts as the value it returns.
 */
function returnTexts(statement: NormValue, withLambdas: boolean): Map<string, number> {
  const texts = new Map<string, number>();
  forEachNode(renumberLocals(statement), (node) => {
    if (node.type === "return_statement" || node.type === "yield") count(texts, fingerprint(node.fields.children ?? null));
    if (withLambdas && node.type === "lambda") count(texts, fingerprint(node.fields.body ?? null));
  });
  return texts;
}

/** Number, string and True/False/None literals in the unit's body (parameter defaults belong to the signature). */
function literalTexts(body: NormValue): Map<string, number> {
  const texts = new Map<string, number>();
  const visit = (value: NormValue): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (value === null || typeof value === "string") return;
    if (value.t === "const" && value.type !== "ellipsis") count(texts, `${value.type}:${value.value}`);
    if (value.t === "node") Object.values(value.fields).forEach(visit);
  };
  visit(body);
  return texts;
}

function countNodes(root: NormNode, type: string): number {
  let total = 0;
  forEachNode(root, (node) => {
    if (node.type === type) total++;
  });
  return total;
}

function forEachNode(value: NormValue, fn: (node: NormNode) => void): void {
  if (Array.isArray(value)) return value.forEach((item) => forEachNode(item, fn));
  if (!isNode(value)) return;
  fn(value);
  Object.values(value.fields).forEach((field) => forEachNode(field, fn));
}

// ---- small helpers ----

function count(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function addAll(into: Map<string, number>, from: Map<string, number>): void {
  from.forEach((n, key) => into.set(key, (into.get(key) ?? 0) + n));
}

function sameMultiset(a: Map<string, number>, b: Map<string, number>): boolean {
  return a.size === b.size && [...a].every(([key, n]) => b.get(key) === n);
}

function sameSet(a: string[], b: string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((item) => right.has(item));
}

function asNode(value: NormValue | null): NormNode | null {
  return isNode(value) ? value : null;
}

function isNode(value: NormValue | undefined): value is NormNode {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value) && value.t === "node";
}

function isConst(value: NormValue | undefined): value is NormConst {
  return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value) && value.t === "const";
}

function isCollection(value: NormValue): value is NormNode {
  return isNode(value) && (value.type === "tuple" || value.type === "list" || value.type === "set");
}

function arrayOf(value: NormValue | undefined): NormValue[] {
  return Array.isArray(value) ? value : [];
}

function singleOf(value: NormValue | undefined): NormValue | null {
  return Array.isArray(value) && value.length === 1 ? value[0]! : null;
}
