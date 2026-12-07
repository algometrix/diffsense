// Local assignments of a unit: which expression each local name was last bound to.
import type { SyntaxNode } from "../../parse.js";
import type { CallFact, FileFacts } from "../../rulepack.js";
import type { Unit } from "../../units.js";
import { bodyOf, squash, walkOwnCode } from "./calls.js";
import { bindingCounts, bindsValue, buildScopes, ownScope } from "./scopes.js";
import { squashSource } from "./sql.js";

/** Local name to the expression assigned to it. */
export type LocalAssignments = Map<string, SyntaxNode>;

/** `name = expr`, `name = await expr` and `with expr as name` inside the unit; the last assignment of a name wins. */
export function localAssignments(unit: Unit): LocalAssignments {
  const locals: LocalAssignments = new Map();
  const body = bodyOf(unit.node);
  if (!body) return locals;
  walkOwnCode(body, (node) => {
    if (node.type === "assignment") bind(locals, node.childForFieldName("left"), node.childForFieldName("right"));
    else if (node.type === "as_pattern" && node.parent?.type === "with_item") {
      bind(locals, withTarget(node), node.namedChildren[0]);
    }
  });
  return locals;
}

/** localAssignments as plain source text, which stays valid after the tree is disposed. */
export function localAssignmentTexts(unit: Unit): Record<string, string> {
  return Object.fromEntries([...localAssignments(unit)].map(([name, value]) => [name, squash(value.text)]));
}

/** The annotation of each annotated local of the unit; a name annotated in two ways is left out. */
export function localAnnotations(unit: Unit): Record<string, string> {
  const types = new Map<string, Set<string>>();
  const body = bodyOf(unit.node);
  if (!body) return {};
  walkOwnCode(body, (node) => {
    const left = node.type === "assignment" ? node.childForFieldName("left") : null;
    const type = left?.type === "identifier" ? node.childForFieldName("type") : null;
    if (left && type) types.set(left.text, (types.get(left.text) ?? new Set()).add(squash(type.text)));
  });
  return Object.fromEntries([...types].flatMap(([name, found]) => (found.size === 1 ? [[name, [...found][0]!]] : [])));
}

/**
 * Local names that may not hold their last assigned value where they are used: bound more than once in the unit's
 * own scope, a parameter included (a rebinding to literal None and a bare annotation do not count), or with an
 * attribute assigned (`name.attr = ...`).
 */
export function unsettledLocals(unit: Unit): Set<string> {
  const scopes = buildScopes(unit.node);
  const counts = bindingCounts(scopes, ownScope(scopes, unit), bindsValue);
  const rebound = [...counts].filter(([, count]) => count > 1).map(([name]) => name);
  return new Set([...rebound, ...attributeWritten(unit)]);
}

/** Local names with an attribute assigned or augmented in the unit's own code (`name.attr = ...`). */
function attributeWritten(unit: Unit): string[] {
  const names: string[] = [];
  const body = bodyOf(unit.node);
  if (!body) return names;
  walkOwnCode(body, (node) => {
    if (node.type !== "assignment" && node.type !== "augmented_assignment") return;
    const left = node.childForFieldName("left");
    const object = left?.type === "attribute" ? left.childForFieldName("object") : null;
    if (object?.type === "identifier") names.push(object.text);
  });
  return names;
}

/** The target of `with expr as target`. Tree-sitter wraps it in an `as_pattern_target` node with one child. */
function withTarget(asPattern: SyntaxNode): SyntaxNode | null | undefined {
  return asPattern.childForFieldName("alias")?.namedChildren[0];
}

function bind(locals: LocalAssignments, target: SyntaxNode | null | undefined, value: SyntaxNode | null | undefined): void {
  if (!target || !value || target.type !== "identifier") return;
  locals.set(target.text, value.type === "await" ? (value.namedChildren[0] ?? value) : value);
}

/** One write of a local name inside the unit, in source order. */
interface Write {
  node: SyntaxNode;
  value: string;
  /** "+" for `+=` and so on; null for a plain assignment. */
  operator: string | null;
}

const LOOPS = new Set(["for_statement", "while_statement"]);

/**
 * For each argument of `call` that is a bare local name (or `key=name`), the values that name can hold at the call,
 * read from the unit's own assignments in source order: a later assignment that runs on every path to the call
 * replaces the earlier ones; one in a branch the call is not in adds an alternative; an augmented assignment
 * extends each value (`'/x' + '/y'`); an assignment after the call in a loop around both adds an alternative.
 * Alternatives are joined with " | ". Null for an argument that is not such a name, or that no earlier
 * assignment binds (a parameter, a module name).
 */
export function expandedArguments(unit: Unit, call: SyntaxNode): Array<string | null> {
  const list = call.childForFieldName("arguments");
  if (list?.type !== "argument_list") return list ? [null] : [];
  const body = bodyOf(unit.node);
  return list.namedChildren
    .filter((arg) => arg.type !== "comment")
    .map((arg) => {
      const name = arg.type === "identifier" ? arg : arg.type === "keyword_argument" ? arg.childForFieldName("value") : null;
      if (!body || name?.type !== "identifier") return null;
      const values = reachingValues(writesOf(body, name.text), call);
      if (values.length === 0) return null;
      const prefix = arg.type === "keyword_argument" ? `${arg.childForFieldName("name")!.text}=` : "";
      return `${prefix}${values.join(" | ")}`;
    });
}

/** The values local `name` can hold at `at` (see expandedArguments); [] when no earlier assignment in the unit binds it. */
export function valuesAt(unit: Unit, name: string, at: SyntaxNode): string[] {
  const body = bodyOf(unit.node);
  return body ? reachingValues(writesOf(body, name), at) : [];
}

/** A string literal, f-strings included: a constant worth showing in place of its name. */
const STRING_TEXT = /^[rRbBuUfF]{0,2}(["'])(?!\1\1).*\1$/s;

/**
 * The expanded arguments, with a bare name (or `key=NAME`) that is a module-level string constant given its value.
 * Only a name the file binds once and no function around the call binds.
 */
export function withConstants(unit: Unit, call: CallFact, expanded: Array<string | null>, file: FileFacts): Array<string | null> {
  return expanded.map((value, i) => {
    const [, key = "", name = ""] = /^(\w+=)?([A-Za-z_]\w*)$/.exec(call.args[i] ?? "") ?? [];
    if (value !== null || name === "") return value;
    const constant = moduleString(unit, name, file);
    return constant === null ? null : `${key}${constant}`;
  });
}

/** The string literal a module-level name holds, when it is bound once and hidden by no local name; null otherwise. */
export function moduleString(unit: Unit, name: string, file: FileFacts): string | null {
  const bindings = Object.hasOwn(file.moduleBindings, name) ? file.moduleBindings[name]! : [];
  if (bindings.length !== 1 || (file.bindingLines[name]?.length ?? 1) !== 1 || !STRING_TEXT.test(bindings[0]!)) return null;
  if (unit.kind === "module") return bindings[0]!;
  const scopes = buildScopes(unit.node);
  return bindingCounts(scopes, ownScope(scopes, unit), () => true).has(name) ? null : bindings[0]!;
}

function writesOf(body: SyntaxNode, name: string): Write[] {
  const writes: Write[] = [];
  walkOwnCode(body, (node) => {
    if (node.type !== "assignment" && node.type !== "augmented_assignment") return;
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (left?.type !== "identifier" || left.text !== name || !right) return;
    const value = squashSource((right.type === "await" ? (right.namedChildren[0] ?? right) : right).text);
    const operator = node.type === "augmented_assignment" ? (node.childForFieldName("operator")?.text ?? "+=").replace(/=$/, "") : null;
    writes.push({ node, value, operator });
  });
  return writes;
}

function reachingValues(writes: Write[], call: SyntaxNode): string[] {
  let values: string[] = [];
  const apply = (write: Write, always: boolean): void => {
    const next = write.operator === null ? [write.value] : values.map((value) => `${value} ${write.operator} ${write.value}`);
    values = always ? next : [...values, ...next];
  };
  for (const write of writes.filter((w) => w.node.startIndex < call.startIndex)) apply(write, runsBefore(write.node, call));
  for (const write of writes.filter((w) => w.node.startIndex > call.startIndex && inSameLoop(w.node, call))) apply(write, false);
  return [...new Set(values)];
}

/** The statement list that holds the write also holds the call, so the write runs on every path to it. */
function runsBefore(write: SyntaxNode, call: SyntaxNode): boolean {
  let block = write.parent;
  while (block !== null && block.type !== "block") block = block.parent;
  return block !== null && contains(block, call);
}

/** A loop around the write that also holds the call: the write can run before a later pass over the call. */
function inSameLoop(write: SyntaxNode, call: SyntaxNode): boolean {
  for (let node = write.parent; node !== null; node = node.parent) {
    if (node.type === "function_definition") return false;
    if (LOOPS.has(node.type) && contains(node, call)) return true;
  }
  return false;
}

function contains(outer: SyntaxNode, inner: SyntaxNode): boolean {
  return inner.startIndex >= outer.startIndex && inner.endIndex <= outer.endIndex;
}
