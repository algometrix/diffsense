// Python scope analysis on tree-sitter nodes: which scope owns each name reference.
// Renaming is only safe for names nobody outside a function can observe, so the normalizer asks,
// for every name, whether it is a parameter, a function or comprehension local, a class-body name,
// or a module or builtin name. The rules follow CPython's symbol table.
import type { SyntaxNode } from "../../parse.js";
import type { RefKind } from "../../norm.js";
import type { Unit } from "../../units.js";
import { definitionOf, stringValue } from "./syntax.js";

type ScopeKind = "module" | "class" | "function" | "comprehension";

interface Param {
  position: number;
  /** A caller can pass it by name, so its spelling is part of the function's interface. */
  keywordCallable: boolean;
}

interface Scope {
  id: number;
  /** The node that introduces the scope (null for the synthetic module scope), and its source range. */
  node: SyntaxNode | null;
  start: number;
  end: number;
  kind: ScopeKind;
  parent: Scope | null;
  bound: Set<string>;
  declaredGlobal: Set<string>;
  declaredNonlocal: Set<string>;
  params: Map<string, Param>;
  /** Why this scope can observe its own local names, or null. */
  reflection: string | null;
}

export interface Resolution {
  kind: RefKind;
  /** The owner allows renaming and, for a parameter, callers cannot pass it by name. */
  renameable: boolean;
  /** Position of a parameter in its signature; -1 for any other name. */
  index: number;
  /** Id of the owning function or comprehension scope; -1 for global and class names. */
  scope: number;
}

export type UseKind = "read" | "write" | "declaration";

/** One place a name is bound (assigned, deleted, augmented, imported, defined, a parameter). */
export interface Binding {
  name: string;
  node: SyntaxNode;
  /** The scope the binding lands in: "module" (also through `global`), else the id of its function, class or comprehension scope. */
  owner: "module" | number;
}

export interface ScopeTable {
  /** True for an identifier that names a variable (not an attribute, keyword or import path). */
  isVariable(node: SyntaxNode): boolean;
  resolve(nameNode: SyntaxNode): Resolution;
  /** Id of the scope a function, lambda, class or comprehension node introduces. */
  scopeOf(node: SyntaxNode): number;
  /** How the identifier uses its variable: read, write (bind, delete, augment) or a global/nonlocal declaration. */
  useKind(node: SyntaxNode): UseKind;
  /**
   * Index of a local (not a parameter) of a function or comprehension scope, numbered by first
   * appearance in that scope's own code (nested definitions count only by their name). The order does
   * not depend on nested bodies and survives a consistent rename. Null when the name never appears there.
   */
  bindingIndex(scope: number, name: string): number | null;
  /** Function and comprehension scopes from `inner` up to `owner` (class bodies not counted); 0 when equal. */
  functionDepth(inner: number, owner: number): number;
  /** Ids of the scopes introduced by `node` or anything inside it. */
  scopesWithin(node: SyntaxNode): Set<number>;
  /** The first reason, in source order, that code inside `node` can observe local names; else null. */
  reflectionWithin(node: SyntaxNode): string | null;
  /** Every binding of every name in the analysed code, in source order. */
  bindings(): Binding[];
}

const IDENTIFIERS = new Set(["identifier", "keyword_identifier"]);
const COMPREHENSIONS = new Set([
  "list_comprehension",
  "set_comprehension",
  "dictionary_comprehension",
  "generator_expression",
]);
/** Target forms whose parts are each targets. */
const TARGET_GROUPS = new Set([
  "pattern_list",
  "tuple_pattern",
  "list_pattern",
  "tuple",
  "list",
  "expression_list",
  "parenthesized_expression",
  "list_splat_pattern",
  "list_splat",
  "as_pattern_target",
]);
/** Builtins through which a function observes its own local names, whether called or passed around. */
const REFLECTIVE_NAMES = new Set(["eval", "exec", "locals"]);
/** Builtins that observe local names only when called with no argument. */
const REFLECTIVE_BARE_CALLS = new Set(["vars", "dir"]);
/** Attributes that reach a frame's local variables or a code object's local names. */
const REFLECTIVE_ATTRIBUTES = new Set(["f_locals", "_getframe", "currentframe", "co_varnames", "co_cellvars", "co_freevars"]);
/** Strings that reach the above through getattr and similar calls. */
const REFLECTIVE_STRINGS = new Set([...REFLECTIVE_NAMES, ...REFLECTIVE_ATTRIBUTES]);

/**
 * Analyzes the scopes a unit can see. The walk starts at the outermost function that encloses the
 * unit (or the unit itself), so a closure variable resolves to its real owner. Names bound outside
 * that function resolve as module or builtin names, whose spelling is kept.
 */
export function buildScopes(unitNode: SyntaxNode): ScopeTable {
  const builder = new Builder();
  builder.build(analysisRoot(unitNode));
  return builder.table();
}

function analysisRoot(unitNode: SyntaxNode): SyntaxNode {
  let root = unitNode;
  for (let node = unitNode.parent; node; node = node.parent) {
    if (node.type === "function_definition") root = node;
  }
  if (root !== unitNode && root.parent?.type === "decorated_definition") return root.parent;
  return root;
}

interface Use {
  scope: Scope;
  name: string;
  kind: UseKind;
  node: SyntaxNode;
}

interface Reflection {
  start: number;
  end: number;
  reason: string;
}

class Builder {
  private nextId = 0;
  private readonly uses = new Map<number, Use>();
  private readonly scopes = new Map<number, Scope>();
  private readonly reflections: Reflection[] = [];

  build(root: SyntaxNode): void {
    this.visit(root, this.newScope("module", null, null));
  }

  table(): ScopeTable {
    const { uses, scopes, reflections } = this;
    return {
      isVariable: (node) => uses.has(node.id),
      resolve: (nameNode) => {
        const use = uses.get(nameNode.id);
        if (!use) throw new Error(`not a variable reference: ${nameNode.type} "${nameNode.text}"`);
        return resolveUse(use);
      },
      useKind: (node) => {
        const use = uses.get(node.id);
        if (!use) throw new Error(`not a variable reference: ${node.type} "${node.text}"`);
        return use.kind;
      },
      bindingIndex: (scope, name) => this.ownBindings(this.scopeById(scope)).get(name) ?? null,
      functionDepth: (inner, owner) => {
        let depth = 0;
        for (let scope: Scope | null = this.scopeById(inner); scope; scope = scope.parent) {
          if (scope.id === owner) return depth;
          if (scope.kind !== "class") depth++;
        }
        throw new Error(`scope ${owner} does not enclose scope ${inner}`);
      },
      scopesWithin: (node) =>
        new Set(
          [...scopes.values()]
            .filter((scope) => scope.start >= node.startIndex && scope.end <= node.endIndex)
            .map((scope) => scope.id),
        ),
      scopeOf: (node) => {
        const scope = scopes.get(node.id);
        if (!scope) throw new Error(`node introduces no scope: ${node.type}`);
        return scope.id;
      },
      reflectionWithin: (node) =>
        reflections.find((r) => r.start >= node.startIndex && r.end <= node.endIndex)?.reason ?? null,
      bindings: () =>
        [...uses]
          .filter(([, use]) => use.kind === "write")
          .map(([, use]) => use)
          .map((use) => ({ name: use.name, node: use.node, owner: bindingOwner(use) }))
          .sort((a, b) => a.node.startIndex - b.node.startIndex),
    };
  }

  private readonly bindingOrders = new Map<number, Map<string, number>>();

  private scopeById(id: number): Scope {
    const scope = [...this.scopes.values()].find((s) => s.id === id);
    if (!scope) throw new Error(`unknown scope ${id}`);
    return scope;
  }

  /** The scope's own locals in order of first appearance in its own code (see ScopeTable.bindingIndex). */
  private ownBindings(scope: Scope): Map<string, number> {
    const cached = this.bindingOrders.get(scope.id);
    if (cached) return cached;
    const order = new Map<string, number>();
    const record = (node: SyntaxNode): void => {
      const use = this.uses.get(node.id);
      if (!use || order.has(use.name) || scope.params.has(use.name)) return;
      if (ownerOf(use.scope, use.name) === scope) order.set(use.name, order.size);
    };
    const walk = (node: SyntaxNode): void => {
      if (IDENTIFIERS.has(node.type)) return record(node);
      if (node.type === "decorated_definition") return walk(node.childForFieldName("definition") ?? node);
      if (node.type === "function_definition" || node.type === "class_definition") {
        const name = node.childForFieldName("name");
        if (name) record(name);
        return;
      }
      node.namedChildren.forEach(walk);
    };
    const root = scope.node;
    if (root?.type === "function_definition") {
      const body = root.childForFieldName("body");
      if (body) walk(body);
    } else if (root?.type === "lambda") {
      const body = root.childForFieldName("body");
      if (body) walk(body);
    } else if (root) {
      root.namedChildren.forEach(walk);
    }
    this.bindingOrders.set(scope.id, order);
    return order;
  }

  private newScope(kind: ScopeKind, parent: Scope | null, node: SyntaxNode | null): Scope {
    const scope: Scope = {
      id: this.nextId++,
      node,
      start: node?.startIndex ?? -1,
      end: node?.endIndex ?? -1,
      kind,
      parent,
      bound: new Set(),
      declaredGlobal: new Set(),
      declaredNonlocal: new Set(),
      params: new Map(),
      reflection: null,
    };
    if (node) this.scopes.set(node.id, scope);
    return scope;
  }

  private visit(node: SyntaxNode, scope: Scope): void {
    switch (node.type) {
      case "identifier":
      case "keyword_identifier":
        return this.use(node, scope);
      case "decorated_definition":
        return this.visitChildren(node, scope);
      case "function_definition":
        this.bindField(node, "name", scope);
        return this.visitFunction(node, scope);
      case "class_definition":
        this.bindField(node, "name", scope);
        return this.visitClass(node, scope);
      case "lambda":
        return this.visitFunction(node, scope);
      case "attribute":
        return this.visitAttribute(node, scope);
      case "keyword_argument":
        return this.visitField(node, "value", scope);
      case "assignment":
        this.targetField(node, "left", scope);
        this.visitField(node, "type", scope);
        return this.visitField(node, "right", scope);
      case "augmented_assignment":
        this.targetField(node, "left", scope);
        return this.visitField(node, "right", scope);
      case "for_statement":
        this.targetField(node, "left", scope);
        return this.visitChildrenExcept(node, "left", scope);
      case "named_expression":
        return this.visitWalrus(node, scope);
      case "delete_statement":
        return node.namedChildren.forEach((child) => this.target(child, scope));
      case "as_pattern":
        return this.visitAsPattern(node, scope);
      case "global_statement":
        return this.declare(node, scope, scope.declaredGlobal);
      case "nonlocal_statement":
        return this.declare(node, scope, scope.declaredNonlocal);
      case "import_statement":
      case "import_from_statement":
        return this.visitImport(node, scope);
      case "future_import_statement":
        return;
      case "type_alias_statement":
        // The alias's own name is kept as spelled (its __name__ is observable); only the value is read.
        return this.visitField(node, "right", scope);
      case "case_clause":
        return this.visitCaseClause(node, scope);
      case "call":
        this.checkBareCall(node, scope);
        return this.visitChildren(node, scope);
      case "string":
        this.checkReflectiveString(node, scope);
        return this.visitChildren(node, scope);
      case "exec_statement":
        this.reflect(node, scope, "uses an exec statement");
        return this.visitChildren(node, scope);
      default:
        if (COMPREHENSIONS.has(node.type)) return this.visitComprehension(node, scope);
        return this.visitChildren(node, scope);
    }
  }

  private visitChildren(node: SyntaxNode, scope: Scope): void {
    for (const child of node.namedChildren) this.visit(child, scope);
  }

  private visitChildrenExcept(node: SyntaxNode, field: string, scope: Scope): void {
    node.children.forEach((child, i) => {
      if (child.isNamed && node.fieldNameForChild(i) !== field) this.visit(child, scope);
    });
  }

  private visitField(node: SyntaxNode, field: string, scope: Scope): void {
    for (const child of node.childrenForFieldName(field)) this.visit(child, scope);
  }

  private targetField(node: SyntaxNode, field: string, scope: Scope): void {
    for (const child of node.childrenForFieldName(field)) this.target(child, scope);
  }

  // Names -------------------------------------------------------------------

  private use(node: SyntaxNode, scope: Scope, kind: UseKind = "read"): void {
    this.uses.set(node.id, { scope, name: node.text, kind, node });
    this.checkReflectiveName(node, scope);
  }

  /** Binds the identifier in `field`, when error recovery left one there. */
  private bindField(node: SyntaxNode, field: string, scope: Scope): void {
    const name = node.childForFieldName(field);
    if (name && IDENTIFIERS.has(name.type)) this.bind(name, scope);
  }

  private bind(node: SyntaxNode, scope: Scope): void {
    scope.bound.add(node.text);
    this.use(node, scope, "write");
  }

  /** An assignment, for, with, except or del target: names in it are bound, the rest is read. */
  private target(node: SyntaxNode, scope: Scope): void {
    if (IDENTIFIERS.has(node.type)) return this.bind(node, scope);
    if (TARGET_GROUPS.has(node.type)) {
      for (const child of node.namedChildren) this.target(child, scope);
      return;
    }
    this.visit(node, scope);
  }

  private declare(node: SyntaxNode, scope: Scope, into: Set<string>): void {
    for (const name of node.namedChildren.filter((c) => IDENTIFIERS.has(c.type))) {
      into.add(name.text);
      this.use(name, scope, "declaration");
    }
  }

  /** An assignment expression binds in the nearest scope that is not a comprehension. */
  private visitWalrus(node: SyntaxNode, scope: Scope): void {
    this.visitField(node, "value", scope);
    const name = node.childForFieldName("name");
    if (!name) return;
    let owner = scope;
    while (owner.kind === "comprehension" && owner.parent) owner = owner.parent;
    owner.bound.add(name.text);
    this.use(name, scope, "write");
  }

  private visitAttribute(node: SyntaxNode, scope: Scope): void {
    this.visitField(node, "object", scope);
    const name = node.childForFieldName("attribute")?.text ?? "";
    if (REFLECTIVE_ATTRIBUTES.has(name)) this.reflect(node, scope, `reads .${name}`);
    else if (REFLECTIVE_NAMES.has(name)) this.reflect(node, scope, `refers to .${name}`);
  }

  /** `with x as y` and `except E as e`: the value is read, the alias is a target. */
  private visitAsPattern(node: SyntaxNode, scope: Scope): void {
    node.children.forEach((child, i) => {
      if (!child.isNamed) return;
      if (node.fieldNameForChild(i) === "alias") this.target(child, scope);
      else this.visit(child, scope);
    });
  }

  private visitImport(node: SyntaxNode, scope: Scope): void {
    if (node.namedChildren.some((c) => c.type === "wildcard_import")) this.reflect(node, scope, "uses a star import");
    for (const name of node.childrenForFieldName("name")) {
      const binding = importBinding(name);
      if (binding) this.bind(binding, scope);
    }
  }

  // Scopes ------------------------------------------------------------------

  /** A def or lambda: defaults and annotations are evaluated in the enclosing scope, the body in its own. */
  private visitFunction(node: SyntaxNode, scope: Scope): void {
    const inner = this.newScope("function", scope, node);
    const parameters = node.childForFieldName("parameters");
    const names = parameters ? this.readParameters(parameters, scope) : [];
    this.visitField(node, "return_type", scope);
    // Type parameters (def f[T]) are left unresolved: their names keep their spelling.
    names.forEach(({ node: name, param }) => {
      inner.params.set(name.text, param);
      this.bind(name, inner);
    });
    this.visitField(node, "body", inner);
  }

  /** Parameter name nodes in order, visiting each default and annotation in `outer`. */
  private readParameters(parameters: SyntaxNode, outer: Scope): Array<{ node: SyntaxNode; param: Param }> {
    const items = parameters.namedChildren;
    const slash = items.findIndex((c) => c.type === "positional_separator");
    const result: Array<{ node: SyntaxNode; param: Param }> = [];
    items.forEach((item, i) => {
      for (const field of ["value", "type"]) this.visitField(item, field, outer);
      const name = parameterName(item);
      if (!name) return;
      // Keyword-only and positional-or-keyword parameters can be passed by name; the rest cannot.
      const variadic = name.parent?.type === "list_splat_pattern" || name.parent?.type === "dictionary_splat_pattern";
      result.push({ node: name, param: { position: result.length, keywordCallable: !variadic && i >= slash } });
    });
    return result;
  }

  private visitClass(node: SyntaxNode, scope: Scope): void {
    this.visitField(node, "superclasses", scope);
    const inner = this.newScope("class", scope, node);
    this.visitField(node, "body", inner);
  }

  /** The first iterable is evaluated in the enclosing scope; everything else in the comprehension's own. */
  private visitComprehension(node: SyntaxNode, scope: Scope): void {
    const clauses = node.namedChildren.filter((c) => c.type === "for_in_clause" || c.type === "if_clause");
    const inner = this.newScope("comprehension", scope, node);
    clauses.forEach((clause, i) => {
      if (clause.type === "if_clause") return this.visitChildren(clause, inner);
      this.visitField(clause, "right", i === 0 ? scope : inner);
      this.targetField(clause, "left", inner);
    });
    this.visitField(node, "body", inner);
  }

  // Match statements --------------------------------------------------------

  private visitCaseClause(node: SyntaxNode, scope: Scope): void {
    node.children.forEach((child, i) => {
      if (!child.isNamed) return;
      if (child.type === "case_pattern" && node.fieldNameForChild(i) === null) this.pattern(child, scope);
      else this.visit(child, scope);
    });
  }

  /** Capture names in a pattern are bound; value patterns (a.b) and class names are read. */
  private pattern(node: SyntaxNode, scope: Scope): void {
    switch (node.type) {
      case "dotted_name": {
        const parts = node.namedChildren.filter((c) => IDENTIFIERS.has(c.type));
        if (parts.length === 1) return this.bind(parts[0]!, scope);
        return this.use(parts[0]!, scope);
      }
      case "class_pattern":
        return node.namedChildren.forEach((child, i) => {
          if (i === 0 && child.type === "dotted_name") this.use(child.namedChildren[0]!, scope);
          else this.pattern(child, scope);
        });
      case "keyword_pattern":
        // The first identifier is an attribute name of the matched class.
        return node.namedChildren.slice(1).forEach((child) => this.pattern(child, scope));
      case "as_pattern":
      case "splat_pattern":
        return node.namedChildren.forEach((child) =>
          IDENTIFIERS.has(child.type) ? this.bind(child, scope) : this.pattern(child, scope),
        );
      case "dict_pattern":
        return node.children.forEach((child, i) => {
          if (!child.isNamed) return;
          if (node.fieldNameForChild(i) === "key") this.visit(child, scope);
          else this.pattern(child, scope);
        });
      case "case_pattern":
      case "union_pattern":
      case "list_pattern":
      case "tuple_pattern":
        return node.namedChildren.forEach((child) => this.pattern(child, scope));
      default:
        return this.visit(node, scope);
    }
  }

  // Reflection --------------------------------------------------------------

  private checkReflectiveName(node: SyntaxNode, scope: Scope): void {
    const name = node.text;
    if (!REFLECTIVE_NAMES.has(name) && !REFLECTIVE_BARE_CALLS.has(name)) return;
    const call = calleeOf(node);
    if (REFLECTIVE_NAMES.has(name)) {
      this.reflect(node, scope, call ? `calls ${name}()` : `refers to ${name} without calling it`);
      return;
    }
    if (!call) this.reflect(node, scope, `refers to ${name} without calling it`);
    else if (argumentCount(call) === 0) this.reflect(node, scope, `calls ${name}() with no argument`);
  }

  private checkBareCall(call: SyntaxNode, scope: Scope): void {
    const fn = call.childForFieldName("function");
    if (fn?.type !== "attribute" || argumentCount(call) !== 0) return;
    const name = fn.childForFieldName("attribute")?.text ?? "";
    if (REFLECTIVE_BARE_CALLS.has(name)) this.reflect(call, scope, `calls .${name}() with no argument`);
  }

  private checkReflectiveString(node: SyntaxNode, scope: Scope): void {
    const text = stringValue(node);
    if (text !== null && REFLECTIVE_STRINGS.has(text)) this.reflect(node, scope, `names ${text} in a string`);
  }

  /** Marks `scope` and every enclosing scope as reflective. A nested locals() also exposes captured outer names. */
  private reflect(node: SyntaxNode, scope: Scope, reason: string): void {
    this.reflections.push({ start: node.startIndex, end: node.endIndex, reason });
    for (let current: Scope | null = scope; current; current = current.parent) {
      current.reflection ??= reason;
    }
  }
}

/** The name a parameter binds, or null for a separator. */
function parameterName(item: SyntaxNode): SyntaxNode | null {
  if (IDENTIFIERS.has(item.type)) return item;
  switch (item.type) {
    case "default_parameter":
    case "typed_default_parameter":
      return item.childForFieldName("name");
    case "typed_parameter":
      return parameterName(item.namedChildren[0]!);
    case "list_splat_pattern":
    case "dictionary_splat_pattern":
      return item.namedChildren.find((c) => IDENTIFIERS.has(c.type)) ?? null;
    default:
      return null;
  }
}

/** The identifier an import entry binds: the alias, or the first part of a dotted module name. */
export function importBinding(entry: SyntaxNode): SyntaxNode | null {
  if (entry.type === "aliased_import") return entry.childForFieldName("alias");
  if (entry.type === "dotted_name") return entry.namedChildren[0] ?? null;
  return null;
}

/** The call node when `node` is the function being called, else null. */
function calleeOf(node: SyntaxNode): SyntaxNode | null {
  const parent = node.parent;
  if (parent?.type !== "call" || parent.childForFieldName("function")?.id !== node.id) return null;
  return parent;
}

function argumentCount(call: SyntaxNode): number {
  const args = call.childForFieldName("arguments");
  if (!args) return 0;
  if (args.type !== "argument_list") return 1;
  return args.namedChildren.filter((c) => c.type !== "comment").length;
}

function resolveUse({ scope, name }: Use): Resolution {
  const owner = ownerOf(scope, name);
  if (!owner) return { kind: "global", renameable: false, index: -1, scope: -1 };
  if (owner.kind === "class") return { kind: "class", renameable: false, index: -1, scope: -1 };
  const renameable = owner.reflection === null;
  const param = owner.params.get(name);
  if (param) {
    return { kind: "param", renameable: renameable && !param.keywordCallable, index: param.position, scope: owner.id };
  }
  return { kind: "local", renameable, index: -1, scope: owner.id };
}

/** How many times each name is bound in `owner`, counting only the bindings `counted` accepts. */
export function bindingCounts(
  scopes: ScopeTable,
  owner: Binding["owner"],
  counted: (binding: Binding) => boolean,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const binding of scopes.bindings()) {
    if (binding.owner !== owner || !counted(binding)) continue;
    counts.set(binding.name, (counts.get(binding.name) ?? 0) + 1);
  }
  return counts;
}

/** A binding that can hold a value a later read sees: not a rebinding to literal None, not a bare annotation. */
export function bindsValue(binding: Binding): boolean {
  const parent = binding.node.parent;
  if (parent?.type !== "assignment" || parent.childForFieldName("left")?.id !== binding.node.id) return true;
  const right = parent.childForFieldName("right");
  return right !== null && right.type !== "none";
}

function bindingOwner(use: Use): Binding["owner"] {
  return ownerOf(use.scope, use.name)?.id ?? "module";
}

/** The scope that owns a unit's own names. */
export function ownScope(scopes: ScopeTable, unit: Unit): Binding["owner"] {
  if (unit.kind === "module") return "module";
  return scopes.scopeOf(definitionOf(unit.node));
}

/** The scope that owns `name` as seen from `scope`; null means module level or builtins. */
function ownerOf(scope: Scope, name: string): Scope | null {
  if (scope.kind === "module" || scope.declaredGlobal.has(name)) return null;
  if (scope.declaredNonlocal.has(name)) return freeOwner(scope.parent, name);
  if (scope.bound.has(name)) return scope;
  return freeOwner(scope.parent, name);
}

/** The enclosing binding of a free name. Class bodies are skipped, as in Python. */
function freeOwner(start: Scope | null, name: string): Scope | null {
  for (let scope = start; scope && scope.kind !== "module"; scope = scope.parent) {
    if (scope.kind === "class") continue;
    if (scope.declaredGlobal.has(name)) return null;
    if (scope.bound.has(name) && !scope.declaredNonlocal.has(name)) return scope;
  }
  return null;
}
