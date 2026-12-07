// Python unit extraction: functions, methods, nested functions and classes.
import type { SyntaxNode, Tree } from "../../parse.js";
import { fingerprint } from "../../norm.js";
import { unitId, type Unit } from "../../units.js";
import { normalizeUnit } from "./normalize.js";
import { DEFINITIONS, definitionOf, importTimeDecoratorArguments, isDefinitionStatement } from "./syntax.js";

type Scope = { name: string; kind: "function" | "class" };


/** The qualified name of a file's module-level code. `<` cannot start a Python name, so it never collides. */
export const MODULE_UNIT = "<module>";

export function extractUnits(tree: Tree, file: string): Unit[] {
  const units: Unit[] = [];
  const seen = new Map<string, number>();
  collect(tree.rootNode, [], file, units, seen);
  const module = moduleUnit(tree.rootNode, file);
  return module === null ? units : [module, ...units];
}

/**
 * The file's module-level code as one unit: every top-level statement that is not a function or class definition
 * (the bodies of top-level if, try, with and for included), and the arguments of decorators that run at import
 * time and hold a call. Null when the file has neither.
 */
function moduleUnit(root: SyntaxNode, file: string): Unit | null {
  const statements = root.namedChildren.filter((child) => child.type !== "comment" && !isDefinitionStatement(child));
  if (statements.length === 0 && importTimeDecoratorArguments(root).length === 0) return null;
  const text = moduleText(root);
  const { norm, notes } = normalizeUnit(root);
  return {
    id: unitId(file, MODULE_UNIT),
    file,
    qualifiedName: MODULE_UNIT,
    kind: "module",
    node: root,
    range: { start: 1, end: Math.max(1, root.endPosition.row + (root.endPosition.column === 0 ? 0 : 1)) },
    normalized: text.code.join(" "),
    docNormalized: text.docs.join("\n"),
    norm,
    fingerprint: fingerprint(norm),
    normNotes: notes,
  };
}


/** Code tokens and comments of the module-level code; definitions (and the comments inside them) are left out. */
function moduleText(root: SyntaxNode): { code: string[]; docs: string[] } {
  const code: string[] = [];
  const docs: string[] = [];
  const first = root.namedChildren.find((child) => child.type !== "comment");
  const docstring = first?.type === "expression_statement" && isStringExpression(first.namedChildren[0]) ? first : null;
  const walk = (node: SyntaxNode): void => {
    if (node.type === "comment" || node.id === docstring?.id) {
      docs.push(node.text);
      return;
    }
    if (isDefinitionStatement(node)) return;
    if (node.childCount === 0) {
      code.push(node.text);
      return;
    }
    node.children.forEach(walk);
  };
  root.children.forEach(walk);
  importTimeDecoratorArguments(root).forEach(walk);
  return { code, docs };
}

function isStringExpression(node: SyntaxNode | undefined): boolean {
  return node !== undefined && (node.type === "string" || node.type === "concatenated_string");
}

function collect(node: SyntaxNode, scopes: Scope[], file: string, units: Unit[], seen: Map<string, number>): void {
  for (const child of node.children) {
    const definition = isDefinitionStatement(child) ? definitionOf(child) : null;
    if (!definition) {
      collect(child, scopes, file, units, seen);
      continue;
    }
    const name = definition.childForFieldName("name")?.text ?? "";
    const kind = definition.type === "class_definition" ? "class" : "function";
    const qualifiedName = [...scopes.map((s) => s.name), name].join(".");
    units.push(buildUnit(child, definition, file, uniqueId(file, qualifiedName, seen), qualifiedName, scopes, kind));
    collect(definition, [...scopes, { name, kind }], file, units, seen);
  }
}


/** A conditional redefinition (if/else branches) gets a "#n" suffix so no unit is dropped. */
function uniqueId(file: string, qualifiedName: string, seen: Map<string, number>): string {
  const base = unitId(file, qualifiedName);
  const count = (seen.get(base) ?? 0) + 1;
  seen.set(base, count);
  return count === 1 ? base : `${base}#${count}`;
}

function buildUnit(
  node: SyntaxNode,
  definition: SyntaxNode,
  file: string,
  id: string,
  qualifiedName: string,
  scopes: Scope[],
  kind: "function" | "class",
): Unit {
  const insideClass = scopes.length > 0 && scopes[scopes.length - 1]!.kind === "class";
  const text = unitText(node, definition);
  const { norm, notes } = normalizeUnit(node);
  return {
    id,
    file,
    qualifiedName,
    kind: kind === "function" && insideClass ? "method" : kind,
    node,
    range: { start: node.startPosition.row + 1, end: node.endPosition.row + 1 },
    normalized: text.code.join(" "),
    docNormalized: text.docs.join("\n"),
    norm,
    fingerprint: fingerprint(norm),
    normNotes: notes,
  };
}

/** Code tokens and doc text of one unit, leaving out its own name and any nested definitions. */
function unitText(root: SyntaxNode, definition: SyntaxNode): { code: string[]; docs: string[] } {
  const code: string[] = [];
  const docs: string[] = [];
  const ownName = definition.childForFieldName("name");
  const docstring = docstringOf(definition);

  const isNestedDefinition = (node: SyntaxNode): boolean =>
    node.id !== root.id &&
    node.id !== definition.id &&
    isDefinitionStatement(node);

  const walk = (node: SyntaxNode): void => {
    if (node.id === ownName?.id) return;
    if (node.type === "comment" || node.id === docstring?.id) {
      docs.push(node.text);
      return;
    }
    if (isNestedDefinition(node)) return;
    if (node.childCount === 0) {
      code.push(node.text);
      return;
    }
    node.children.forEach(walk);
  };
  walk(root);
  return { code, docs };
}

/** The leading string statement of a function or class body, if any. */
function docstringOf(definition: SyntaxNode): SyntaxNode | null {
  const first = definition.childForFieldName("body")?.namedChildren[0];
  if (!first || first.type !== "expression_statement") return null;
  const expr = first.namedChildren[0];
  if (!expr || (expr.type !== "string" && expr.type !== "concatenated_string")) return null;
  return first;
}
