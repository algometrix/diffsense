// Python facts per unit: calls with their guard chains, raised and caught errors, and the signature.
// Also per-file facts (imports, class attributes) that later call resolution reads.
import { unwrapAnnotation } from "../../annotation.js";
import type { SyntaxNode, Tree } from "../../parse.js";
import type { CallFact, ClassFacts, FileFacts, ImportFact, ParamFact, UnitFacts } from "../../rulepack.js";
import type { Unit } from "../../units.js";
import { bindingCounts, bindsValue, buildScopes, ownScope, type ScopeTable } from "./scopes.js";
import { squashSource } from "./sql.js";
import { definitionOf, importTimeDecoratorArguments } from "./syntax.js";

const RE_RAISE = "<re-raise>";
const BARE_EXCEPT = "<bare>";
const NESTED_UNITS = new Set(["function_definition", "class_definition", "decorated_definition"]);

export function extractCallFacts(
  unit: Unit,
): Pick<UnitFacts, "signature" | "params" | "imports" | "calls" | "raises" | "catches" | "rebound"> {
  const definition = definitionOf(unit.node);
  const scopes = buildScopes(unit.node);
  const facts = {
    signature: signatureOf(definition),
    params: paramsOf(definition),
    imports: visibleLocalImports(definition),
    calls: [] as CallFact[],
    raises: [] as string[],
    catches: [] as string[],
    rebound: reboundNames(scopes, unit),
  };
  const body = bodyOf(unit.node);
  if (!body) return facts;
  const scopeOf = calleeScopeReader(scopes, unit.node);
  facts.calls.push(...injectedCalls(unit, definition));
  const visit = (node: SyntaxNode): void => {
    if (node.type === "call" && !isRaisedConstructor(node)) facts.calls.push(callFact(node, unit.node, scopeOf));
    else if (node.type === "raise_statement") facts.raises.push(raisedType(node));
    else if (node.type === "except_clause" || node.type === "except_group_clause") facts.catches.push(...caughtTypes(node));
  };
  walkOwnCode(body, visit);
  // Calls in import-time decorator arguments run with the module-level code.
  if (unit.kind === "module") importTimeDecoratorArguments(unit.node).forEach((args) => walkOwnCode(args, visit));
  facts.raises = unique(facts.raises);
  facts.catches = unique(facts.catches);
  return facts;
}

/** `raise X(...)`: the constructor call is already in `raises`; calls in its arguments are still listed. */
function isRaisedConstructor(call: SyntaxNode): boolean {
  return call.parent?.type === "raise_statement" && call.parent.namedChildren[0]?.id === call.id;
}

/**
 * The source text of each construct between `node` and the unit, outermost first. A construct guards `node`
 * only when `node` runs under it, not when `node` is in its header.
 * Known limit: short-circuit operands (`a and b()`) are not modelled.
 */
export function guardChain(node: SyntaxNode, unitNode: SyntaxNode): string[] {
  const steps: string[][] = [];
  let child = node;
  for (let parent = node.parent; parent !== null; parent = parent.parent) {
    steps.push(guardsOf(parent, child));
    if (parent.id === unitNode.id) break;
    child = parent;
  }
  return steps.reverse().flat();
}

export function extractFileFacts(tree: Tree, file: string): FileFacts {
  const facts: FileFacts = {
    file,
    imports: [],
    classes: [],
    moduleAssignments: {},
    moduleBindings: {},
    mainCalls: [],
    bindingLines: {},
    starImports: [],
  };
  collectFileFacts(tree.rootNode, facts);
  facts.mainCalls = mainBlockCalls(tree.rootNode);
  for (const binding of buildScopes(tree.rootNode).bindings()) {
    if (binding.owner !== "module" || !bindsValue(binding)) continue;
    (facts.bindingLines[binding.name] ??= []).push(binding.node.startPosition.row + 1);
  }
  for (const statement of tree.rootNode.namedChildren) {
    const assignment = assignmentOf(statement);
    if (assignment) facts.moduleAssignments[assignment.name] = assignment.value;
  }
  return facts;
}

const MAIN_RUNNERS = /^(asyncio\.run|anyio\.run|[\w.]+\.run_until_complete)$/;
const BARE_NAME = /^[A-Za-z_]\w*$/;

/**
 * Names of functions a module-level `if __name__ == "__main__":` block may start: callees that are a bare name,
 * and a bare name passed to asyncio.run, anyio.run or run_until_complete. Chained callees (`C().go`) give none.
 */
function mainBlockCalls(root: SyntaxNode): string[] {
  const callees: string[] = [];
  for (const statement of root.namedChildren) {
    const block = statement.type === "if_statement" && isMainGuard(statement) ? statement.childForFieldName("consequence") : null;
    if (!block) continue;
    walkOwnCode(block, (node) => {
      if (node.type !== "call") return;
      const callee = squash(node.childForFieldName("function")!.text);
      if (BARE_NAME.test(callee)) callees.push(callee);
      const first = node.childForFieldName("arguments")?.namedChildren[0];
      if (MAIN_RUNNERS.test(callee) && first && BARE_NAME.test(first.text)) callees.push(first.text);
    });
  }
  return unique(callees);
}

function isMainGuard(ifStatement: SyntaxNode): boolean {
  const condition = squash(ifStatement.childForFieldName("condition")?.text ?? "").replace(/^\((.*)\)$/, "$1");
  return /^(__name__ == ["']__main__["']|["']__main__["'] == __name__)$/.test(condition);
}

/**
 * Names bound more than once in the definition's own scope or in an enclosing function's scope. Module-level
 * code has none here: its names are module names, counted in FileFacts.bindingLines.
 */
function reboundNames(scopes: ScopeTable, unit: Unit): string[] {
  if (unit.kind === "module") return [];
  const owners = new Set([ownScope(scopes, unit)]);
  for (let node = definitionOf(unit.node).parent; node !== null; node = node.parent) {
    if (node.type === "function_definition") owners.add(scopes.scopeOf(node));
  }
  const rebound = [...owners].flatMap((owner) => [...bindingCounts(scopes, owner, bindsValue)].filter(([, count]) => count > 1));
  return unique(rebound.map(([name]) => name)).sort();
}

// ---- units ----

/** Imports in the own code of each enclosing function (outermost first) and of the definition itself. */
function visibleLocalImports(definition: SyntaxNode): ImportFact[] {
  const scopes = [definition];
  for (let node = definition.parent; node !== null; node = node.parent) {
    if (node.type === "function_definition") scopes.unshift(node);
  }
  return scopes.flatMap((scope) => {
    const imports: ImportFact[] = [];
    const body = scope.childForFieldName("body");
    if (body) walkOwnCode(body, (node) => imports.push(...importsOf(node)));
    return imports;
  });
}

/** For the module unit: the text of every import statement in its own code, in order; [] for any other unit. */
export function importStatementsOf(unit: Unit): string[] {
  if (unit.kind !== "module") return [];
  const statements: string[] = [];
  walkOwnCode(unit.node, (node) => {
    if (node.type === "import_statement" || node.type === "import_from_statement" || node.type === "future_import_statement") {
      statements.push(squash(node.text));
    }
  });
  return statements;
}

/** The import facts of one statement; [] for any other node. */
function importsOf(node: SyntaxNode): ImportFact[] {
  if (node.type === "import_statement") return plainImports(node);
  if (node.type === "import_from_statement") return fromImports(node);
  return [];
}

/**
 * The node whose own code (walkOwnCode) is the unit's code: a function's or class's body, or the module node
 * itself for module-level code (walkOwnCode leaves the definitions out).
 */
export function bodyOf(unitNode: SyntaxNode): SyntaxNode | null {
  if (unitNode.type === "module") return unitNode;
  return definitionOf(unitNode).childForFieldName("body");
}

function paramsOf(definition: SyntaxNode): ParamFact[] {
  return (definition.childForFieldName("parameters")?.namedChildren ?? []).flatMap(paramOf);
}

function paramOf(node: SyntaxNode): ParamFact[] {
  const annotation = node.childForFieldName("type");
  const annotationText = annotation ? squash(annotation.text) : null;
  switch (node.type) {
    case "identifier":
    case "list_splat_pattern":
    case "dictionary_splat_pattern":
      return [{ name: squash(node.text), annotation: null }];
    case "typed_parameter":
      return [{ name: squash(node.namedChildren[0]!.text), annotation: annotationText }];
    case "default_parameter":
    case "typed_default_parameter":
      return [{ name: node.childForFieldName("name")!.text, annotation: annotationText }];
    default:
      return []; // the bare "*" and "/" separators, comments
  }
}

function signatureOf(definition: SyntaxNode): string {
  const parameters = definition.childForFieldName("parameters");
  if (!parameters) return "";
  const returnType = definition.childForFieldName("return_type");
  const params = squash(parameters.text).replace(/^\(\s+/, "(").replace(/,?\s*\)$/, ")");
  return returnType ? `${params} -> ${squash(returnType.text)}` : params;
}

/** Visits every node of a unit's own code, leaving out nested functions and classes (they are units of their own). */
export function walkOwnCode(node: SyntaxNode, visit: (node: SyntaxNode) => void): void {
  for (const child of node.children) {
    if (NESTED_UNITS.has(child.type)) continue;
    visit(child);
    walkOwnCode(child, visit);
  }
}

// ---- calls ----

function callFact(node: SyntaxNode, unitNode: SyntaxNode, scopeOf: (callee: SyntaxNode) => CallFact["scope"]): CallFact {
  const callee = node.childForFieldName("function")!;
  const isAttribute = callee.type === "attribute";
  return {
    text: squash(callee.text),
    receiver: isAttribute ? squash(callee.childForFieldName("object")!.text) : null,
    name: isAttribute ? callee.childForFieldName("attribute")!.text : squash(callee.text),
    args: argumentsOf(node),
    line: node.startPosition.row + 1,
    guards: guardChain(node, unitNode),
    scope: scopeOf(callee),
    node,
  };
}

/** Names FastAPI (and libraries with the same interface) gives a dependency: `Depends(get_db)`, `Security(auth)`. */
const INJECTORS = new Set(["Depends", "Security"]);
const DOTTED_NAME = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/;

/**
 * The framework calls a dependency provider each time it calls the handler, so each provider is a call of the
 * handler: `Depends(x)` in a parameter's default or annotation and in a decorator's `dependencies=[...]`. `Depends()`
 * without a provider builds the parameter's type.
 */
function injectedCalls(unit: Unit, definition: SyntaxNode): CallFact[] {
  if (definition.type !== "function_definition") return [];
  const found: CallFact[] = [];
  const read = (within: SyntaxNode, type: string | null): void => {
    const calls = [...(within.type === "call" ? [within] : []), ...within.descendantsOfType("call")];
    for (const call of calls.filter((node, i) => calls.findIndex((other) => other.id === node.id) === i)) {
      if (!INJECTORS.has(call.childForFieldName("function")!.text.split(".").pop()!)) continue;
      const args = argumentsOf(call);
      const provider = args.map((arg) => arg.replace(/^dependency=/, "")).find((arg) => DOTTED_NAME.test(arg)) ?? (args.length === 0 ? type : null);
      if (provider === null || !DOTTED_NAME.test(provider)) continue;
      const receiver = provider.includes(".") ? provider.slice(0, provider.lastIndexOf(".")) : null;
      found.push({
        text: provider, receiver, name: provider.split(".").pop()!, args: [], line: call.startPosition.row + 1,
        guards: [], scope: "module", node: call,
      });
    }
  };
  for (const parameter of definition.childForFieldName("parameters")?.namedChildren ?? []) {
    const annotation = parameter.childForFieldName("type");
    const type = annotation === null ? null : (unwrapAnnotation(squash(annotation.text))[0] ?? null);
    for (const part of [annotation, parameter.childForFieldName("value")]) if (part) read(part, type);
  }
  const decorators = unit.node.type === "decorated_definition" ? unit.node.namedChildren.filter((c) => c.type === "decorator") : [];
  for (const keyword of decorators.flatMap((decorator) => decorator.descendantsOfType("keyword_argument"))) {
    if (keyword.childForFieldName("name")?.text === "dependencies") read(keyword, null);
  }
  return found;
}

/** The node a callee starts with: `a` for `a.b`, `a().b`, `a[0].b` and `a.b().c`. */
function leadingName(callee: SyntaxNode): SyntaxNode {
  let node = callee;
  for (;;) {
    const inner =
      node.type === "attribute" ? node.childForFieldName("object")
      : node.type === "call" ? node.childForFieldName("function")
      : node.type === "subscript" ? node.childForFieldName("value")
      : null;
    if (!inner) return node;
    node = inner;
  }
}

/** Reads, from the unit's scope table, what the first name of a callee refers to (see CallFact.scope). */
function calleeScopeReader(table: ScopeTable, unitNode: SyntaxNode): (callee: SyntaxNode) => CallFact["scope"] {
  const ownScope = unitNode.type === "module" ? -1 : table.scopeOf(definitionOf(unitNode));
  return (callee) => {
    const root = leadingName(callee);
    if (!table.isVariable(root)) return null;
    const resolution = table.resolve(root);
    if (resolution.kind === "global") return "module";
    if (resolution.kind === "param" && resolution.scope === ownScope) return "param";
    return "local";
  };
}

function argumentsOf(call: SyntaxNode): string[] {
  const list = call.childForFieldName("arguments");
  if (!list) return [];
  if (list.type !== "argument_list") return [squash(list.text)]; // a lone generator expression
  return list.namedChildren.filter((arg) => arg.type !== "comment").map(argumentText);
}

export function argumentText(arg: SyntaxNode): string {
  if (arg.type !== "keyword_argument") return squash(arg.text);
  return `${arg.childForFieldName("name")!.text}=${squash(arg.childForFieldName("value")!.text)}`;
}

// ---- guards ----

/** The guards `parent` puts on `child`, outermost first; empty when `child` is not in a guarded part of `parent`. */
function guardsOf(parent: SyntaxNode, child: SyntaxNode): string[] {
  const isField = (field: string): boolean => child.id === parent.childForFieldName(field)?.id;
  switch (parent.type) {
    case "if_statement":
      return isField("consequence") ? [`if ${condition(parent)}`] : [];
    case "elif_clause": {
      const earlier = earlierConditions(parent);
      return isField("consequence") ? [...earlier, `if ${condition(parent)}`] : earlier;
    }
    case "else_clause":
      return elseGuards(parent);
    case "conditional_expression":
      return conditionalGuards(parent, child);
    case "list_comprehension":
    case "set_comprehension":
    case "dictionary_comprehension":
    case "generator_expression":
      return comprehensionGuards(parent, child);
    case "lambda":
      return isField("body") ? ["lambda"] : [];
    case "except_clause":
    case "except_group_clause":
      return child.type === "block" ? [exceptGuard(parent)] : [];
    case "finally_clause":
      return ["finally"];
    case "for_statement":
      return isField("body")
        ? [`for ${squash(parent.childForFieldName("left")!.text)} in ${squash(parent.childForFieldName("right")!.text)}`]
        : [];
    case "while_statement":
      return isField("body") ? [`while ${condition(parent)}`] : [];
    case "with_statement":
      return isField("body") ? [`with ${withItems(parent)}`] : [];
    case "case_clause":
      return child.type === "block" ? [caseGuard(parent)] : [];
    default:
      return [];
  }
}

function condition(node: SyntaxNode): string {
  return squash(node.childForFieldName("condition")!.text);
}

const negated = (conditionText: string): string => `not (${conditionText})`;

/** The conditions of an if-chain's branches in order, up to (not including) `stop`; all of them when `stop` is null. */
function chainConditions(ifStatement: SyntaxNode, stop: SyntaxNode | null): string[] {
  const conditions = [condition(ifStatement)];
  for (const branch of ifStatement.childrenForFieldName("alternative")) {
    if (branch.id === stop?.id || branch.type !== "elif_clause") break;
    conditions.push(condition(branch));
  }
  return conditions;
}

/** `not (<cond>)` for every branch before this elif. */
function earlierConditions(elif: SyntaxNode): string[] {
  return chainConditions(elif.parent!, elif).map(negated);
}

function elseGuards(clause: SyntaxNode): string[] {
  const owner = clause.parent!;
  if (owner.type === "try_statement") return ["try-else"];
  if (owner.type === "for_statement") return ["for-else"];
  if (owner.type === "while_statement") return ["while-else"];
  return chainConditions(owner, clause).map(negated);
}

/** `a if c else b`: a runs under `if c`, b under `not (c)`, c itself unconditionally. */
function conditionalGuards(expression: SyntaxNode, child: SyntaxNode): string[] {
  const [whenTrue, test, whenFalse] = expression.namedChildren;
  if (!test) return [];
  if (child.id === whenTrue?.id) return [`if ${squash(test.text)}`];
  if (child.id === whenFalse?.id) return [negated(squash(test.text))];
  return [];
}

/** The `for` and `if` clauses before `child` apply to it; the element expression sees all of them. */
function comprehensionGuards(comprehension: SyntaxNode, child: SyntaxNode): string[] {
  const clauses = comprehension.namedChildren.filter((c) => c.type === "for_in_clause" || c.type === "if_clause");
  const isClause = clauses.some((c) => c.id === child.id);
  return clauses
    .filter((clause) => !isClause || clause.startIndex < child.startIndex)
    .map((clause) =>
      clause.type === "for_in_clause"
        ? `for ${squash(clause.childForFieldName("left")!.text)} in ${squash(clause.childForFieldName("right")!.text)}`
        : `if ${squash(clause.namedChildren.find((c) => c.type !== "comment")!.text)}`,
    );
}

function exceptGuard(clause: SyntaxNode): string {
  const header = exceptHeader(clause);
  return header === "" ? "except" : `except ${header}`;
}

/** The first node of an except clause that is neither its block nor a comment. */
function exceptHeaderNode(clause: SyntaxNode): SyntaxNode | undefined {
  return clause.namedChildren.find((child) => child.type !== "block" && child.type !== "comment");
}

/** The exception expression of an except clause as written, without the `as name` part. */
function exceptHeader(clause: SyntaxNode): string {
  const first = exceptHeaderNode(clause);
  const expression = first?.type === "as_pattern" ? first.namedChildren[0] : first;
  return expression ? squash(expression.text) : "";
}

function withItems(statement: SyntaxNode): string {
  const clause = statement.namedChildren.find((child) => child.type === "with_clause");
  return clause ? squash(clause.text) : "";
}

function caseGuard(clause: SyntaxNode): string {
  const patterns = clause.namedChildren.filter((child) => child.type === "case_pattern").map((p) => squash(p.text));
  const guard = clause.childForFieldName("guard");
  return `case ${patterns.join(", ")}${guard ? ` ${squash(guard.text)}` : ""}`;
}

// ---- errors ----

function raisedType(statement: SyntaxNode): string {
  const exception = statement.namedChildren[0];
  if (!exception) return RE_RAISE;
  const target = exception.type === "call" ? exception.childForFieldName("function")! : exception;
  return squash(target.text);
}

function caughtTypeNodes(clause: SyntaxNode): SyntaxNode[] {
  const first = exceptHeaderNode(clause);
  if (!first) return [];
  const expression = first.type === "as_pattern" ? first.namedChildren[0] : first;
  if (!expression) return [];
  return expression.type === "tuple" ? expression.namedChildren : [expression];
}

function caughtTypes(clause: SyntaxNode): string[] {
  const types = caughtTypeNodes(clause).map((node) => squash(node.text));
  return types.length === 0 ? [BARE_EXCEPT] : types;
}

// ---- file facts ----

/** Classes anywhere; imports and bindings only outside function and class bodies (those bind names of the module). */
function collectFileFacts(node: SyntaxNode, facts: FileFacts, inDefinition = false): void {
  for (const child of node.namedChildren) {
    if (!inDefinition) {
      facts.imports.push(...importsOf(child));
      if (child.type === "import_from_statement" && child.namedChildren.some((c) => c.type === "wildcard_import")) {
        facts.starImports.push({ module: child.childForFieldName("module_name")?.text ?? "", line: child.startPosition.row + 1 });
      }
      const binding = assignmentOf(child);
      if (binding) (facts.moduleBindings[binding.name] ??= []).push(binding.value);
    }
    if (child.type === "class_definition") facts.classes.push(classFacts(child));
    const entersDefinition = child.type === "class_definition" || child.type === "function_definition";
    collectFileFacts(child, facts, inDefinition || entersDefinition);
  }
}

function plainImports(statement: SyntaxNode): ImportFact[] {
  return statement.childrenForFieldName("name").map((entry) => {
    if (entry.type !== "aliased_import") return { local: entry.text, module: entry.text, name: null };
    const module = entry.childForFieldName("name")!.text;
    return { local: entry.childForFieldName("alias")!.text, module, name: null };
  });
}

function fromImports(statement: SyntaxNode): ImportFact[] {
  const module = statement.childForFieldName("module_name")?.text ?? "";
  const imports: ImportFact[] = [];
  for (const entry of statement.namedChildren) {
    if (entry.type === "wildcard_import") imports.push({ local: "*", module, name: "*" });
    if (!statement.childrenForFieldName("name").some((n) => n.id === entry.id)) continue;
    if (entry.type !== "aliased_import") imports.push({ local: entry.text, module, name: entry.text });
    else {
      const name = entry.childForFieldName("name")!.text;
      imports.push({ local: entry.childForFieldName("alias")!.text, module, name });
    }
  }
  return imports;
}

function classFacts(definition: SyntaxNode): ClassFacts {
  const bases = (definition.childForFieldName("superclasses")?.namedChildren ?? [])
    .filter((arg) => arg.type !== "keyword_argument" && arg.type !== "comment")
    .map((arg) => squash(arg.text));
  const statements = definition.childForFieldName("body")?.namedChildren ?? [];
  const attributes: Record<string, string> = {};
  const attributeTypes: Record<string, string> = {};
  for (const statement of statements) {
    const assignment = assignmentOf(statement);
    if (assignment) attributes[assignment.name] = assignment.value;
    const declared = declaredType(statement);
    if (declared) attributeTypes[declared.name] = declared.type;
  }
  const methods = statements.map(definitionOf).filter((node) => node.type === "function_definition");
  const selfWrites = methods.flatMap(selfAttributeWrites);
  for (const write of selfWrites) if (write.type) attributeTypes[write.attribute] = write.type;
  return {
    name: definition.childForFieldName("name")!.text,
    qualifiedName: qualifiedNameOf(definition),
    bases,
    attributes,
    attributeTypes,
    attributeWrites: writtenValues(selfWrites),
    initParams: initParameterCopies(methods, selfWrites),
    initParamTypes: initParameterTypes(methods),
  };
}

/** Names of the enclosing classes and functions and the definition's own name, joined with dots. */
function qualifiedNameOf(definition: SyntaxNode): string {
  const names = [definition.childForFieldName("name")!.text];
  for (let node = definition.parent; node !== null; node = node.parent) {
    if (node.type === "class_definition" || node.type === "function_definition") names.unshift(node.childForFieldName("name")!.text);
  }
  return names.join(".");
}

/** `name: Type` or `name: Type = value` as a class-body statement. */
function declaredType(statement: SyntaxNode): { name: string; type: string } | null {
  const assignment = statement.type === "expression_statement" ? statement.namedChildren[0] : null;
  if (assignment?.type !== "assignment") return null;
  const left = assignment.childForFieldName("left");
  const type = assignment.childForFieldName("type");
  if (left?.type !== "identifier" || !type) return null;
  return { name: left.text, type: squash(type.text) };
}

interface SelfWrite {
  method: string;
  attribute: string;
  /** The assigned value; null when the target is part of a tuple or an augmented assignment. */
  value: SyntaxNode | null;
  type: string | null;
}

/** Every `<first parameter>.<attr> = ...` (also augmented and tuple targets) in the method's own code. */
function selfAttributeWrites(method: SyntaxNode): SelfWrite[] {
  const receiver = paramsOf(method)[0]?.name;
  const body = method.childForFieldName("body");
  if (!receiver || !body) return [];
  const methodName = method.childForFieldName("name")!.text;
  const writes: SelfWrite[] = [];
  const isSelfAttribute = (node: SyntaxNode): boolean =>
    node.type === "attribute" && node.childForFieldName("object")?.type === "identifier" && node.childForFieldName("object")!.text === receiver;
  walkOwnCode(body, (node) => {
    if (node.type !== "assignment" && node.type !== "augmented_assignment") return;
    const left = node.childForFieldName("left");
    if (!left) return;
    if (isSelfAttribute(left)) {
      const type = node.childForFieldName("type");
      const value = node.type === "assignment" ? node.childForFieldName("right") : null;
      writes.push({ method: methodName, attribute: left.childForFieldName("attribute")!.text, value, type: type ? squash(type.text) : null });
      return;
    }
    for (const target of left.namedChildren.filter(isSelfAttribute)) {
      writes.push({ method: methodName, attribute: target.childForFieldName("attribute")!.text, value: null, type: null });
    }
  });
  return writes;
}

function writtenValues(writes: SelfWrite[]): Record<string, string[]> {
  const values: Record<string, string[]> = {};
  for (const write of writes) (values[write.attribute] ??= []).push(write.value ? squash(write.value.text) : "");
  return values;
}

function initParameterTypes(methods: SyntaxNode[]): Record<string, string> {
  const init = methods.find((method) => method.childForFieldName("name")!.text === "__init__");
  return Object.fromEntries((init ? paramsOf(init) : []).flatMap(({ name, annotation }) => (annotation === null ? [] : [[name, annotation]])));
}

/** Attributes whose only write in the class is `self.<attr> = <parameter>` inside __init__. */
function initParameterCopies(methods: SyntaxNode[], writes: SelfWrite[]): Record<string, string> {
  const init = methods.find((method) => method.childForFieldName("name")!.text === "__init__");
  const initParams = new Set((init ? paramsOf(init) : []).slice(1).map((param) => param.name));
  const copies: Record<string, string> = {};
  const counts = new Map<string, number>();
  for (const write of writes) counts.set(write.attribute, (counts.get(write.attribute) ?? 0) + 1);
  for (const write of writes) {
    const value = write.value;
    if (write.method !== "__init__" || counts.get(write.attribute) !== 1 || value?.type !== "identifier") continue;
    if (initParams.has(value.text)) copies[write.attribute] = value.text;
  }
  return copies;
}

/** `NAME = value` (optionally annotated) as a statement; null for anything else. */
function assignmentOf(statement: SyntaxNode): { name: string; value: string } | null {
  if (statement.type !== "expression_statement") return null;
  const assignment = statement.namedChildren[0];
  if (assignment?.type !== "assignment") return null;
  const left = assignment.childForFieldName("left");
  const right = assignment.childForFieldName("right");
  if (left?.type !== "identifier" || !right) return null;
  return { name: left.text, value: squashSource(right.text) };
}

// ---- helpers ----

export function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}
