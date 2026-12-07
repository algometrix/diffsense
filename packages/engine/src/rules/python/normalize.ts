// Reduces one Python unit (function, method or class) to a normalized tree.
// Every rule removes or rewrites only what cannot change what the program does; anything not covered is
// kept as written, so two trees are equal only when the programs are equivalent under these rules:
//  1. Comments, layout, redundant parentheses and line positions are not part of the tree.
//  2. `pass` and bare constant expression statements (the docstring among them) are dropped.
//  3. Names resolve with Python's scope rules (see scopes.ts).
//  4. A function or comprehension local becomes `#v<N>`, numbered by first appearance in the unit. Generated keys
//     start with `#`, which no Python identifier can, so they never collide with a name kept as spelled.
//  5. A positional-only parameter, `*args` and `**kwargs` become `#p<position>`; other parameters keep their spelling.
//     (inspect.signature can still observe these renamed names; the comparison accepts that.)
//  6. Module-level names, builtins, attribute names, keyword argument names and class-body names keep their spelling.
//  7. If the unit can observe its own local names (eval, exec, locals, bare vars or dir, frames), nothing in it is renamed.
//  8. An annotation on a local variable is dropped; parameter and return annotations are kept.
//  9. A literal keeps its type and value; string prefix case and quote style do not matter; an f-string keeps its parts.
// 10. Decorators are part of the unit's tree.
// A comma is layout, except a trailing comma after a single element where the grammar allows a one-element
// tuple (`a[i,]`, `return x,`, `case (x,):`): that is kept as a `trailing_comma` marker.
//
// The unit's own name and nested definitions: the unit's own name is not part of its tree, so a renamed
// function can still match its old self (a top-level function that calls itself by name refers to `<self>`).
// A nested function or class is a unit of its own; in its parent's tree it is only a placeholder node that
// carries its name, its binding, and its capture list: every binding of an enclosing function scope that the
// nested definition (or anything inside it) reads or rebinds, as `{ kind, key, mode }` with `mode` "read" or
// "write" (rebinding through nonlocal, del or augmented assignment), sorted and de-duplicated.
// Meaning: equal parent fingerprints mean the parent's own code and its interaction with nested definitions
// are the same; nested bodies are compared as their own units. So the parent does not change when only a
// nested body changes in a way that touches no enclosing binding, and does change when a nested definition is
// added, removed or renamed, or starts or stops reading or rebinding one of the enclosing function's names.
import type { SyntaxNode } from "../../parse.js";
import { blockNode, type NormConst, type NormNode, type NormRef, type NormValue } from "../../norm.js";
import { buildScopes, importBinding, type ScopeTable } from "./scopes.js";
import { definitionOf, importTimeDecoratorArguments, isDefinitionStatement } from "./syntax.js";

export interface NormalizedUnit {
  norm: NormNode;
  /** Each rule that was not applied, and why. */
  notes: string[];
}

/** What a top-level function's references to its own name become. */
export const SELF_REFERENCE = "<self>";

/** Anonymous tokens that carry no meaning once the tree has structure. */
const LAYOUT_TOKENS = new Set(["(", ")", ",", ";"]);
/**
 * Nodes where a trailing comma after one element changes nothing (call arguments, parameters, displays,
 * imports, del targets, sequence and class patterns). Everywhere else a lone trailing comma makes a tuple.
 */
const COMMA_INSENSITIVE = new Set([
  "argument_list",
  "parameters",
  "lambda_parameters",
  "list",
  "set",
  "dictionary",
  "import_statement",
  "import_from_statement",
  "delete_statement",
  "list_pattern",
  "dict_pattern",
  "class_pattern",
]);
const SKIPPED_NODES = new Set(["comment", "line_continuation"]);
const CLASS_CELL = "__class__";
/** Expressions that are a constant, so a statement made of only one has no effect. */
const CONSTANT_EXPRESSIONS = new Set(["integer", "float", "true", "false", "none", "ellipsis"]);

export function normalizeUnit(unitNode: SyntaxNode): NormalizedUnit {
  const definition = definitionOf(unitNode);
  const table = buildScopes(unitNode);
  const reflection = table.reflectionWithin(unitNode);
  const normalizer = new Normalizer(table, unitNode, definition, reflection === null);
  return {
    norm: normalizer.root(),
    notes: reflection === null ? [] : [`locals not renamed: unit ${reflection}`],
  };
}

class Normalizer {
  private readonly locals = new Map<string, string>();
  private readonly paramScopes = new Map<number, number>();
  private readonly unitScope: number;
  /** Scopes introduced by the unit or anything inside it; any other owner is an enclosing function. */
  private readonly ownScopes: Set<number>;
  private readonly selfName: string | null;

  constructor(
    private readonly table: ScopeTable,
    private readonly unitNode: SyntaxNode,
    private readonly definition: SyntaxNode,
    private readonly renaming: boolean,
  ) {
    // Module-level code has no scope node of its own; nothing in it is a parameter of the unit.
    this.unitScope = definition.type === "module" ? -1 : table.scopeOf(definition);
    this.ownScopes = table.scopesWithin(unitNode);
    const topLevel = unitNode.parent?.type === "module";
    this.selfName =
      topLevel && definition.type === "function_definition" ? (definition.childForFieldName("name")?.text ?? null) : null;
  }

  /** The unit's own node: its decorators, its header without its name, and its body. */
  root(): NormNode {
    if (this.definition.type === "module") return this.moduleRoot();
    const decorators = this.unitNode.namedChildren.filter((c) => c.type === "decorator").map((d) => this.value(d));
    const node = this.generic(this.definition, new Set(["name", "body"]));
    const body = this.definition.childForFieldName("body");
    node.fields.decorators = decorators;
    node.fields.body = body ? this.block(body) : blockNode([], node.line);
    node.line = line(this.unitNode);
    return node;
  }

  /**
   * Module-level code: every top-level statement except function and class definitions (units of their own), and
   * the arguments of decorators that run at import time and hold a call.
   */
  private moduleRoot(): NormNode {
    const statements = this.definition.namedChildren
      .filter((child) => !isDefinitionStatement(child))
      .flatMap((child) => this.statement(child) ?? []);
    const decoratorArguments = importTimeDecoratorArguments(this.definition).map((args) => this.value(args));
    return makeNode(this.definition, { body: blockNode(statements, 1), decorator_arguments: decoratorArguments }, "module");
  }

  private value(node: SyntaxNode): NormValue {
    switch (node.type) {
      case "identifier":
      case "keyword_identifier":
        return this.table.isVariable(node) ? this.ref(node) : node.text;
      case "parenthesized_expression":
        return this.parenthesized(node);
      case "block":
        return this.block(node);
      case "assignment":
        return this.assignment(node);
      case "import_statement":
      case "import_from_statement":
        return this.importStatement(node);
      case "type_alias_statement":
        return this.typeAlias(node);
      case "string":
      case "concatenated_string":
        return stringLiteral(node, (child) => this.value(child));
      case "integer":
      case "float":
        return numberLiteral(node);
      case "true":
      case "false":
        return constant("bool", node.type === "true" ? "True" : "False");
      case "none":
        return constant("none", "None");
      case "ellipsis":
        return constant("ellipsis", "...");
      case "format_specifier":
        return this.formatSpecifier(node);
      case "interpolation":
        return this.interpolation(node);
      default:
        if (isDefinitionStatement(node)) return this.placeholder(node);
        return this.generic(node);
    }
  }

  /** Fields keyed by grammar field name; unnamed children go under "children", kept tokens under "tokens". */
  private generic(node: SyntaxNode, omit: ReadonlySet<string> = new Set()): NormNode {
    const fields: Record<string, NormValue[]> = {};
    node.children.forEach((child, i) => {
      if (SKIPPED_NODES.has(child.type)) return;
      const field = node.fieldNameForChild(i);
      if (field !== null && omit.has(field)) return;
      if (!child.isNamed) {
        if (!LAYOUT_TOKENS.has(child.type)) (fields[field ?? "tokens"] ??= []).push(child.type);
        return;
      }
      (fields[field ?? "children"] ??= []).push(this.value(child));
    });
    if (node.childCount === 0) return makeNode(node, { text: node.text });
    if (hasLoneTrailingComma(node)) fields.trailing_comma = ["one-element"];
    return makeNode(node, fields);
  }

  /**
   * `f"{expr=}"` prints the expression's source text (whitespace included) before its value, as Python's
   * ast records it, so that text is part of the tree.
   */
  private interpolation(node: SyntaxNode): NormNode {
    const result = this.generic(node);
    const equals = node.children.find((c) => !c.isNamed && c.type === "=");
    const open = node.children[0];
    if (!equals || open?.type !== "{") return result;
    const text = node.text;
    let end = equals.endIndex - node.startIndex;
    while (end < text.length && /\s/.test(text[end]!)) end++;
    result.fields.self_documenting = text.slice(open.endIndex - node.startIndex, end);
    return result;
  }

  private parenthesized(node: SyntaxNode): NormValue {
    const inner = node.namedChildren.filter((c) => !SKIPPED_NODES.has(c.type));
    if (inner.length !== 1) return this.generic(node);
    return this.value(inner[0]!);
  }

  private block(node: SyntaxNode): NormNode {
    const statements: NormNode[] = [];
    for (const child of node.namedChildren) {
      const statement = this.statement(child);
      if (statement) statements.push(statement);
    }
    return blockNode(statements, line(node));
  }

  /** A statement, or null when it has no effect (rule 2). */
  private statement(node: SyntaxNode): NormNode | null {
    if (SKIPPED_NODES.has(node.type) || node.type === "pass_statement") return null;
    if (node.type !== "expression_statement") return asNode(this.value(node), node);
    const parts = node.namedChildren.filter((c) => !SKIPPED_NODES.has(c.type));
    if (parts.length === 1 && isConstantExpression(parts[0]!)) return null;
    // An assignment is its own kind of statement, so alignment never pairs it with a call.
    if (parts.length === 1 && (parts[0]!.type === "assignment" || parts[0]!.type === "augmented_assignment")) {
      return asNode(this.value(parts[0]!), node);
    }
    return this.generic(node);
  }

  /** Rule 8: `x: int = v` in a function is `x = v`; a bare `x: int` there only declares `x` local. */
  private assignment(node: SyntaxNode): NormNode {
    const annotated = node.childForFieldName("type") !== null;
    const left = node.childForFieldName("left");
    const localAnnotation = annotated && left !== null && IDENTIFIER_TYPES.has(left.type) && insideFunction(node);
    if (!localAnnotation) return this.generic(node);
    if (node.childForFieldName("right") === null) {
      return makeNode(node, { target: [this.value(left)] }, "declare_local");
    }
    const withoutAnnotation = this.generic(node, new Set(["type"]));
    const tokens = withoutAnnotation.fields.tokens;
    if (Array.isArray(tokens)) withoutAnnotation.fields.tokens = tokens.filter((t) => t !== ":");
    return withoutAnnotation;
  }

  /** Imported module and member names keep their spelling; only the bound name is a reference. */
  private importStatement(node: SyntaxNode): NormNode {
    const fields: Record<string, NormValue> = {};
    const module = node.childForFieldName("module_name");
    if (module) fields.module = module.text;
    fields.names = node.childrenForFieldName("name").map((entry) => {
      const binding = importBinding(entry);
      const name = entry.type === "aliased_import" ? (entry.childForFieldName("name")?.text ?? "") : entry.text;
      // `import a.b` binds `a`; `import a.b as c` binds the module a.b, so the alias form is kept.
      const form = entry.type === "aliased_import" ? "as" : null;
      return makeNode(entry, { name, form, binding: binding ? this.value(binding) : null }, "import_name");
    });
    if (node.namedChildren.some((c) => c.type === "wildcard_import")) fields.wildcard = "*";
    return makeNode(node, fields);
  }

  /** `type T = ...`: the alias keeps its spelling, since its __name__ is observable. */
  private typeAlias(node: SyntaxNode): NormNode {
    return makeNode(node, {
      name: node.childForFieldName("left")?.text ?? "",
      value: node.childrenForFieldName("right").map((r) => this.value(r)),
    });
  }

  /** The literal text and nested `{expr}` parts of a format spec, in order. */
  private formatSpecifier(node: SyntaxNode): NormNode {
    const parts: NormValue[] = [];
    let offset = 0;
    const text = node.text;
    for (const child of node.namedChildren) {
      const start = child.startIndex - node.startIndex;
      if (start > offset) parts.push(text.slice(offset, start));
      parts.push(this.value(child));
      offset = child.endIndex - node.startIndex;
    }
    if (offset < text.length) parts.push(text.slice(offset));
    return makeNode(node, { parts });
  }

  private placeholder(node: SyntaxNode): NormNode {
    const definition = definitionOf(node);
    const name = definition.childForFieldName("name");
    const type = definition.type === "class_definition" ? "nested_class" : "nested_function";
    return makeNode(
      node,
      { name: name?.text ?? "", binding: name ? this.value(name) : null, captures: this.captures(node) },
      type,
    );
  }

  /** Bindings of enclosing function scopes that a nested definition reads or rebinds, in the parent's keys. */
  private captures(nested: SyntaxNode): NormNode[] {
    const ownScopes = this.table.scopesWithin(nested);
    const entries = new Map<string, NormNode>();
    const walk = (node: SyntaxNode): void => {
      if (IDENTIFIER_TYPES.has(node.type) && this.table.isVariable(node)) this.addCapture(node, ownScopes, nested, entries);
      node.namedChildren.forEach(walk);
    };
    walk(nested);
    return [...entries.keys()].sort().map((key) => entries.get(key)!);
  }

  private addCapture(node: SyntaxNode, ownScopes: Set<number>, nested: SyntaxNode, into: Map<string, NormNode>): void {
    const use = this.table.useKind(node);
    if (use === "declaration") return;
    const resolution = this.table.resolve(node);
    if (resolution.kind !== "local" && resolution.kind !== "param") return;
    if (ownScopes.has(resolution.scope)) return;
    // The nested definition's own name is bound in the parent; it is the placeholder's binding, not a capture.
    if (node.parent?.id === definitionOf(nested).id && node.parent.childForFieldName("name")?.id === node.id) return;
    const renamed = this.renaming && resolution.renameable;
    const key = renamed ? this.bindingKey(resolution.scope, resolution.kind, resolution.index, node.text) : node.text;
    const ref = reference(resolution.kind, key);
    const mode = use === "write" ? "write" : "read";
    const id = `${ref.kind}\u0000${ref.key}\u0000${mode}`;
    if (!into.has(id)) into.set(id, makeNode(nested, { kind: ref.kind, key: ref.key, mode }, "capture"));
  }

  // Names -------------------------------------------------------------------

  private ref(node: SyntaxNode): NormRef {
    const resolution = this.table.resolve(node);
    const name = node.text;
    if (resolution.kind === "global") return reference("global", name === this.selfName ? SELF_REFERENCE : name);
    // `__class__` is the cell zero-argument super() reads: a local of that name changes what super() does.
    if (!this.renaming || !resolution.renameable || name === CLASS_CELL) return reference(resolution.kind, name);
    if (!this.ownScopes.has(resolution.scope)) {
      return reference(resolution.kind, this.bindingKey(resolution.scope, resolution.kind, resolution.index, name));
    }
    if (resolution.kind === "param") return reference("param", this.paramKey(resolution.scope, resolution.index));
    return reference("local", this.localKey(resolution.scope, name));
  }

  /** Rule 4: numbered by first appearance in the unit, per binding (scope and name). */
  private localKey(scope: number, name: string): string {
    const binding = `${scope}:${name}`;
    let key = this.locals.get(binding);
    if (key === undefined) {
      key = `#v${this.locals.size}`;
      this.locals.set(binding, key);
    }
    return key;
  }

  /**
   * The key of a binding owned by the unit's own scope or an enclosing function, independent of the order in
   * which this unit reads it: `#o<depth>:<index>` for a local (`index` is its first appearance in the owner's
   * own code) and `#o<depth>:p<position>` for a parameter, where `depth` counts function scopes from the unit's
   * own scope (0) out to the owner. A nested unit thus tells `return n` from `return m` for two locals of its
   * parent, and stays equal when the parent renames them consistently. Captures use it too, so reordering the
   * reads inside a nested body does not renumber the parent. A name the owner never shows keeps its spelling.
   */
  private bindingKey(scope: number, kind: NormRef["kind"], index: number, name: string): string {
    const depth = this.table.functionDepth(this.unitScope, scope);
    if (kind === "param") return `#o${depth}:p${index}`;
    const order = this.table.bindingIndex(scope, name);
    return order === null ? name : `#o${depth}:${order}`;
  }

  /**
   * Rule 5: `#p<position>` for the unit's own parameters. A parameter of a function inside the unit (a lambda)
   * gets `#p<position>@<n>`, with `n`
   * numbered by first appearance, so two scopes' parameters at the same position never share a key.
   */
  private paramKey(scope: number, position: number): string {
    if (scope === this.unitScope) return `#p${position}`;
    let ordinal = this.paramScopes.get(scope);
    if (ordinal === undefined) {
      ordinal = this.paramScopes.size + 1;
      this.paramScopes.set(scope, ordinal);
    }
    return `#p${position}@${ordinal}`;
  }
}

const IDENTIFIER_TYPES = new Set(["identifier", "keyword_identifier"]);


/**
 * A trailing comma after exactly one element, in a node where that makes a one-element tuple.
 * The comma is trailing when nothing of the same list follows it: no next child, a token (`]`, `:`),
 * or a child of another field (`case x, if x:` has the guard next, `match p,:` the body).
 */
function hasLoneTrailingComma(node: SyntaxNode): boolean {
  if (COMMA_INSENSITIVE.has(node.type)) return false;
  const kept = node.children
    .map((child, i) => ({ child, field: node.fieldNameForChild(i) }))
    .filter(({ child }) => !SKIPPED_NODES.has(child.type));
  const commas = kept.flatMap((entry, i) => (entry.child.type === "," ? [i] : []));
  if (commas.length !== 1) return false;
  const before = kept[commas[0]! - 1];
  const after = kept[commas[0]! + 1];
  // A lone starred element (`a[*i,]`, `a[*i]`) is a tuple either way.
  if (before?.child.type === "list_splat") return false;
  if (!before || !after || !after.child.isNamed) return true;
  return after.field !== before.field;
}

function line(node: SyntaxNode): number {
  return node.startPosition.row + 1;
}

function makeNode(node: SyntaxNode, fields: Record<string, NormValue>, type: string = node.type): NormNode {
  return { t: "node", type, fields, line: line(node) };
}

function reference(kind: NormRef["kind"], key: string): NormRef {
  return { t: "ref", kind, key };
}

function constant(type: NormConst["type"], value: string): NormConst {
  return { t: "const", type, value };
}

/** A statement value as a node; a bare value (never expected for a statement) is wrapped to keep it. */
function asNode(value: NormValue, node: SyntaxNode): NormNode {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && value.t === "node") return value;
  return makeNode(node, { value });
}

/** Whether an assignment is evaluated in a function body (where CPython never evaluates local annotations). */
function insideFunction(node: SyntaxNode): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "function_definition") return true;
    if (current.type === "class_definition" || current.type === "module") return false;
  }
  return false;
}

function isConstantExpression(node: SyntaxNode): boolean {
  if (node.type === "parenthesized_expression") {
    const inner = node.namedChildren.filter((c) => !SKIPPED_NODES.has(c.type));
    return inner.length === 1 && isConstantExpression(inner[0]!);
  }
  if (CONSTANT_EXPRESSIONS.has(node.type)) return true;
  if (node.type === "string") return !isTemplate(stringPrefix(node));
  if (node.type === "concatenated_string") return node.namedChildren.every((s) => s.type !== "string" || !isTemplate(stringPrefix(s)));
  return false;
}

// Literals ------------------------------------------------------------------

function numberLiteral(node: SyntaxNode): NormValue {
  const text = node.text.replace(/_/g, "");
  if (/[jJ]$/.test(text)) return makeNode(node, { value: String(Number(text.slice(0, -1))) }, "imaginary");
  if (node.type === "float") return constant("float", String(Number(text)));
  try {
    return constant("int", BigInt(text.replace(/[lL]$/, "")).toString());
  } catch {
    return constant("int", text);
  }
}

/** Lowercased letters before the opening quote, e.g. "rb" or "f". */
function stringPrefix(node: SyntaxNode): string {
  const start = node.namedChildren.find((c) => c.type === "string_start")?.text ?? "";
  return start.replace(/['"]+$/, "").toLowerCase();
}

/** f-strings and t-strings are built at run time from parts; other strings are constants. */
function isTemplate(prefix: string): boolean {
  return prefix.includes("f") || prefix.includes("t");
}

type Part = string | NormValue;

/**
 * Rule 9. A plain string or bytes literal (or an implicit concatenation of them) is one constant with
 * its decoded value. A literal that contains an f-string or t-string is a node whose parts are the
 * decoded literal text and each interpolation, with adjacent text merged.
 * A piece of text with a real `\N{name}` escape is kept as its source text in a `named_escape_text` node
 * (there is no Unicode name table here), so it can never equal plain text such as `\\N{name}`.
 */
function stringLiteral(node: SyntaxNode, valueOf: (child: SyntaxNode) => NormValue): NormValue {
  const pieces = node.type === "string" ? [node] : node.namedChildren.filter((c) => c.type === "string");
  const prefixes = pieces.map(stringPrefix);
  const parts: Part[] = [];
  pieces.forEach((piece, i) => parts.push(...stringParts(piece, prefixes[i]!, valueOf)));
  const merged = mergeText(parts);
  const template = prefixes.find(isTemplate);
  if (template === undefined && merged.every((p): p is string => typeof p === "string")) {
    const value = merged.length === 0 ? "" : merged[0]!;
    return constant(prefixes.some((p) => p.includes("b")) ? "bytes" : "str", value);
  }
  const asParts = merged.map((p) => (typeof p === "string" ? constant("str", p) : p));
  if (template === undefined) return makeNode(node, { parts: asParts }, "str_with_named_escapes");
  return makeNode(node, { parts: asParts }, template.includes("t") ? "tstring" : "fstring");
}

function stringParts(piece: SyntaxNode, prefix: string, valueOf: (child: SyntaxNode) => NormValue): Part[] {
  const raw = prefix.includes("r");
  const bytes = prefix.includes("b");
  const template = isTemplate(prefix);
  const parts: Part[] = [];
  for (const child of piece.namedChildren) {
    if (child.type === "string_content") {
      let text = child.text.replace(/\r\n?/g, "\n");
      if (template) text = text.replace(/\{\{/g, "{").replace(/\}\}/g, "}");
      if (raw) parts.push(text);
      else if (!bytes && hasNamedEscape(text)) parts.push(makeNode(child, { source: text }, "named_escape_text"));
      else parts.push(decodeEscapes(text, bytes));
    } else if (child.type === "interpolation") {
      parts.push(valueOf(child));
    }
  }
  return parts;
}

function mergeText(parts: Part[]): Part[] {
  const merged: Part[] = [];
  for (const part of parts) {
    const last = merged[merged.length - 1];
    if (typeof part === "string" && typeof last === "string") merged[merged.length - 1] = last + part;
    else merged.push(part);
  }
  return merged;
}

const SIMPLE_ESCAPES: Record<string, string> = {
  "\n": "",
  "\\": "\\",
  "'": "'",
  '"': '"',
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/** True when the text has a `\N{...}` escape (not an escaped backslash followed by N). */
function hasNamedEscape(text: string): boolean {
  return [...text.matchAll(/\\(\\|N\{)/g)].some((m) => m[1] === "N{");
}

/** Decodes Python escape sequences. Unknown escapes stay as written; callers handle \N{...} first. */
function decodeEscapes(text: string, bytes: boolean): string {
  return text.replace(
    /\\(\n|[\\'"abfnrtv]|[0-7]{1,3}|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})/g,
    (whole, escape: string) => {
      const simple = SIMPLE_ESCAPES[escape];
      if (simple !== undefined) return simple;
      if (/^[0-7]/.test(escape)) return String.fromCodePoint(parseInt(escape, 8));
      if (escape[0] === "x") return String.fromCodePoint(parseInt(escape.slice(1), 16));
      const codePoint = parseInt(escape.slice(1), 16);
      if (bytes || codePoint > 0x10ffff) return whole;
      return String.fromCodePoint(codePoint);
    },
  );
}
