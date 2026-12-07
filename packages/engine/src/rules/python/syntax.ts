// Small readings of the Python syntax tree shared by the extractors: one copy of each rule.
import type { SyntaxNode } from "../../parse.js";

/** Node types that define a unit: a function (or method) and a class. */
export const DEFINITIONS: ReadonlySet<string> = new Set(["function_definition", "class_definition"]);

/** A definition, or a decorated one (whose `definition` field holds it). */
export function isDefinitionStatement(node: SyntaxNode): boolean {
  return DEFINITIONS.has(node.type) || node.type === "decorated_definition";
}

/** The function or class definition inside a decorated wrapper; the node itself otherwise. */
export function definitionOf(node: SyntaxNode): SyntaxNode {
  return node.type === "decorated_definition" ? (node.childForFieldName("definition") ?? node) : node;
}

/** The text of a plain string literal node without quotes; null for any other node, f-strings included. */
export function stringValue(node: SyntaxNode): string | null {
  if (node.type !== "string" || node.namedChildren.some((c) => c.type === "interpolation")) return null;
  return node.namedChildren
    .filter((c) => c.type === "string_content")
    .map((c) => c.text)
    .join("");
}

/** The same reading for source text kept without its node (a fact's argument text); null when it is not one. */
export function stringLiteralValue(text: string): string | null {
  const match = /^[rbuRBU]?(["'])(.*)\1$/.exec(text);
  return match ? match[2]! : null;
}

/**
 * Argument lists of decorators that run when the module is imported (on a definition that is not inside a function
 * body) and that hold a call, such as `@retry(stop=stop_after_attempt(3))`. Those calls run at import time, so they
 * belong to the module-level code. In source order.
 */
export function importTimeDecoratorArguments(root: SyntaxNode): SyntaxNode[] {
  const found: SyntaxNode[] = [];
  const visit = (node: SyntaxNode): void => {
    for (const child of node.namedChildren) {
      if (child.type === "function_definition") continue; // decorators inside a function body run per call
      if (child.type === "decorated_definition") {
        for (const decorator of child.namedChildren.filter((c) => c.type === "decorator")) {
          const call = decorator.namedChildren.find((c) => c.type === "call");
          const args = call?.childForFieldName("arguments");
          if (args && containsCall(args)) found.push(args);
        }
        const definition = definitionOf(child);
        if (definition.type === "class_definition") visit(definition);
        continue;
      }
      visit(child);
    }
  };
  visit(root);
  return found;
}

function containsCall(node: SyntaxNode): boolean {
  return node.descendantsOfType("call").length > 0;
}
