// What a Python unit exposes to the outside: routes, jobs, commands, config keys, log lines and metrics.
import type { Config } from "../../config.js";
import { globMatch } from "../../glob.js";
import { MAX_TEXT } from "../../limits.js";
import type { SyntaxNode } from "../../parse.js";
import type { CallFact, EntryPoint, FieldFact, FileFacts, RouteFact, RouteSource, UnitFacts } from "../../rulepack.js";
import { callKey } from "../../rulepack.js";
import type { Unit } from "../../units.js";
import { bodyOf, squash, walkOwnCode } from "./calls.js";
import { definitionOf, stringValue } from "./syntax.js";

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const ROUTE_DECORATORS = new Set([...HTTP_METHODS, "route", "api_route", "websocket"]);
/** Receiver names that mark an HTTP application object, e.g. `app`, `stock_router`, `v1_api`. */
const APP_SUFFIXES = ["app", "router", "api", "blueprint", "bp", "routes"];
const LOG_METHODS = new Set(["debug", "info", "warning", "error", "exception", "critical"]);
const METRIC_TYPES = new Set(["Counter", "Histogram", "Gauge", "Summary"]);
const ENV_LOOKUPS = new Set(["os.environ.get", "os.getenv"]);

type SurfaceFacts = Pick<UnitFacts, "decorators" | "routes" | "configKeys" | "logLines" | "metrics" | "fields">;

/** Reads the unit's decorators, config lookups, log calls and metric definitions. Call while the tree is alive. */
export function extractSurface(unit: Unit, calls: CallFact[], inTest = false): SurfaceFacts {
  const decorators = decoratorNodes(unit);
  const registered = inTest ? [] : [...calls.flatMap((call) => registeredRoute(call, unit, calls)), ...tableRoutes(unit)];
  return {
    decorators: decorators.map((d) => squash(d.text).replace(/^@\s*/, "")),
    routes: [...decorators.flatMap(routesOf), ...registered],
    configKeys: configKeysOf(unit),
    logLines: calls.filter(isLogCall).map((call) => squash(call.args[0]!).slice(0, MAX_TEXT)),
    metrics: calls.flatMap(metricName),
    ...(unit.kind === "class" ? { fields: fieldsOf(unit) } : {}),
  };
}

// ---- routes ----

function decoratorNodes(unit: Unit): SyntaxNode[] {
  return unit.node.type === "decorated_definition" ? unit.node.namedChildren.filter((n) => n.type === "decorator") : [];
}

function routesOf(decorator: SyntaxNode): RouteFact[] {
  const call = decorator.namedChildren[0];
  const callee = call?.type === "call" ? call.childForFieldName("function") : null;
  if (!call || callee?.type !== "attribute") return [];
  const verb = callee.childForFieldName("attribute")!.text;
  if (!ROUTE_DECORATORS.has(verb) && verb !== "view") return [];
  const args = argumentNodes(call);
  const pathNode = args.find((a) => a.type !== "keyword_argument") ?? keywordValue(args, "path");
  if (!pathNode) return [];
  const receiver = squash(callee.childForFieldName("object")!.text);
  if (!looksLikeRoutePath(pathNode) && !isAppReceiver(receiver)) return [];
  const path = pathText(pathNode);
  const line = decorator.startPosition.row + 1;
  const source: RouteSource = { path: pathSource(pathNode), router: receiver, registered: false, prefix: null, handler: null };
  return routeMethods(verb, keywordValue(args, "methods")).map((method) => ({ method, path, line, source }));
}

/** The expression still to be read through constants; null for a literal and for a table lookup, shown by its key. */
function pathSource(node: SyntaxNode): string | null {
  return stringValue(node) !== null || pathText(node) !== squash(node.text) ? null : squash(node.text);
}

/**
 * Routes made by a call that names the handler: `app.router.add_get(path, handler)`, `add_route(method, path,
 * handler)` (a local helper of that name too) and `web.get(path, handler)`. The path must be a literal or a constant:
 * in a loop over a table or inside a forwarding helper the arguments are variables, and the table or the caller
 * gives the route instead.
 */
function registeredRoute(call: CallFact, unit: Unit, calls: CallFact[]): RouteFact[] {
  const args = argumentNodes(call.node);
  const positional = args.filter((a) => a.type !== "keyword_argument");
  const isAddRoute = /^_*add_route$/.test(call.name);
  const added = /^add_(get|post|put|patch|delete|head|options|view)$/.exec(call.name)?.[1];
  const web = call.receiver === "web" && (HTTP_METHODS.has(call.name) || call.name === "view" || call.name === "route") ? call.name : undefined;
  if (!isAddRoute && added === undefined && web === undefined) return [];
  const withMethod = isAddRoute || web === "route";
  const methodNode = withMethod ? (keywordValue(args, "method") ?? positional.shift()) : null;
  const method = withMethod ? methodOf(methodNode ?? null) : verbOf((added ?? web)!);
  const pathNode = keywordValue(args, "path") ?? positional.shift();
  const handlerNode = keywordValue(args, "handler") ?? positional.shift();
  if (method === null || !pathNode || !handlerNode || !isPathExpression(pathNode)) return [];
  if (!withMethod && web === undefined && !looksLikeRoutePath(pathNode) && !isAppReceiver(call.receiver ?? "")) return [];
  const owner = call.receiver?.replace(/\.router$/, "") ?? null;
  const mounts = calls.filter((c) => c.name === "add_subapp" && c.args[1] === owner);
  const prefix = mounts.length === 1 && owner !== null && !/^(self|cls)\./.test(owner) ? mounts[0]!.args[0]! : null;
  const handler = handlerSource(handlerNode);
  if (handler?.made === "named" && isAddRoute && call.receiver === null) handler.made = "maybe-factory";
  return [registeredFact(method, pathNode, handlerNode, handler, prefix)];
}

function registeredFact(method: string, pathNode: SyntaxNode, handlerNode: SyntaxNode, handler: RouteSource["handler"], prefix: string | null): RouteFact {
  const source: RouteSource = { path: pathSource(pathNode), router: null, registered: true, prefix, handler: handler ?? { text: squash(handlerNode.text).slice(0, MAX_TEXT), made: "named" } };
  return { method, path: pathText(pathNode), line: pathNode.startPosition.row + 1, source };
}

/**
 * Entries of route tables: `(method, path, handler)` tuples directly inside a list or tuple. Other 3-tuples are not
 * routes: the first item must be an HTTP method, the second a path or a constant, the third a name or a factory call.
 */
function tableRoutes(unit: Unit): RouteFact[] {
  const body = bodyOf(unit.node);
  const routes: RouteFact[] = [];
  if (!body) return routes;
  walkOwnCode(body, (node) => {
    if (node.type !== "tuple") return;
    const items = node.namedChildren.filter((c) => c.type !== "comment");
    if (items.length < 3) return;
    const [methodNode, pathNode, handlerNode] = items as [SyntaxNode, SyntaxNode, SyntaxNode];
    const method = methodOf(methodNode);
    const handler = handlerSource(handlerNode);
    if (method === null || handler === null || !isPathExpression(pathNode)) return;
    if (stringValue(pathNode) !== null && !looksLikeRoutePath(pathNode)) return;
    if (node.parent?.type !== "list" && node.parent?.type !== "tuple") return; // last: reading a parent is slow
    routes.push(registeredFact(method, pathNode, handlerNode, handler, null));
  });
  return routes;
}

const verbOf = (verb: string): string => (verb === "view" ? "ANY" : verb.toUpperCase());

/** "GET", "*" or a constant such as METHOD_GET, hdrs.METH_ANY; null for anything else (a loop variable, say). */
function methodOf(node: SyntaxNode | null): string | null {
  if (!node) return null;
  const literal = stringValue(node);
  if (literal === "*") return "ANY";
  if (literal !== null) return HTTP_METHODS.has(literal.toLowerCase()) ? literal.toUpperCase() : null;
  const name = /^(?:\w+\.)*METH(?:OD)?_([A-Z]+)$/.exec(node.text)?.[1];
  return name !== undefined && (name === "ANY" || HTTP_METHODS.has(name.toLowerCase())) ? name : null;
}

/** A literal, a constant (its last name in capitals), or an expression that builds a string from them. */
function isPathExpression(node: SyntaxNode): boolean {
  if (node.type === "string" || node.type === "concatenated_string") return true;
  if (node.type === "identifier" || node.type === "attribute") return /^_*[A-Z][A-Z0-9_]*$/.test(node.text.split(".").at(-1)!);
  if (node.type === "binary_operator") return node.namedChildren.every(isPathExpression);
  if (node.type === "parenthesized_expression") return node.namedChildren.length === 1 && isPathExpression(node.namedChildren[0]!);
  return node.type === "call" && /^["'][^"']*["']\.format$/.test(node.childForFieldName("function")!.text);
}

function handlerSource(node: SyntaxNode): RouteSource["handler"] {
  if (node.type === "identifier" || node.type === "attribute") return { text: squash(node.text), made: "named" };
  if (node.type !== "call") return null;
  return { text: squash(node.childForFieldName("function")!.text), made: "factory" };
}

/** A path literal that is empty or starts with a slash. */
function looksLikeRoutePath(node: SyntaxNode): boolean {
  const literal = stringValue(node);
  return literal !== null && (literal === "" || literal.startsWith("/"));
}

/** The last name of the receiver, lower-cased, is or ends with `app`, `router`, `api`, `blueprint`, `bp` or `routes`. */
function isAppReceiver(receiver: string): boolean {
  const last = receiver.split(".").at(-1)!.toLowerCase();
  return APP_SUFFIXES.some((suffix) => last.endsWith(suffix));
}

/** HTTP verbs give themselves; `route` and `api_route` read `methods=[...]` (GET without it, ANY when it is not a list of literals). */
function routeMethods(verb: string, methods: SyntaxNode | null): string[] {
  if (HTTP_METHODS.has(verb)) return [verb.toUpperCase()];
  if (verb === "websocket") return ["WEBSOCKET"];
  if (verb === "view") return ["ANY"];
  if (!methods) return ["GET"];
  const literals = methods.type === "list" || methods.type === "tuple" ? methods.namedChildren.map(stringValue) : [];
  const allLiterals = literals.length > 0 && literals.every((m): m is string => m !== null);
  return allLiterals ? literals.map((m) => m.toUpperCase()) : ["ANY"];
}

/** A string literal gives its text; `TABLE["key"]` gives the key; anything else gives the source text. */
function pathText(node: SyntaxNode): string {
  const literal = stringValue(node);
  if (literal !== null) return literal;
  const key = node.type === "subscript" ? node.childForFieldName("subscript") : null;
  const keyLiteral = key ? stringValue(key) : null;
  return keyLiteral ?? squash(node.text);
}

// ---- config keys, log lines, metrics ----

function configKeysOf(unit: Unit): string[] {
  const body = bodyOf(unit.node);
  const keys: string[] = [];
  if (!body) return keys;
  walkOwnCode(body, (node) => {
    const key = environKey(node) ?? settingsKey(node);
    if (key !== null && !keys.includes(key)) keys.push(key);
  });
  return keys;
}

const SETTINGS_NAMES = new Set(["conf", "config", "settings", "cfg"]);

/** "a.b" for `conf["a"]["b"]` read from an object named like a configuration; null when a key is not a literal. */
function settingsKey(node: SyntaxNode): string | null {
  // Reading a node's parent is slow in the parser, so the name is checked first.
  if (node.type !== "subscript" || !/^[\w.]*(?:conf|config|settings|cfg)\s*\[/i.test(node.text)) return null;
  const parent = node.parent;
  if (parent?.type === "subscript" && parent.childForFieldName("value")?.id === node.id) return null; // the outer one has the whole key
  if (parent?.type === "assignment" && parent.childForFieldName("left")?.id === node.id) return null;
  const keys: string[] = [];
  let at: SyntaxNode = node;
  while (at.type === "subscript") {
    const key = at.childForFieldName("subscript");
    const literal = key ? stringValue(key) : null;
    if (literal === null) return null;
    keys.unshift(literal);
    at = at.childForFieldName("value")!;
  }
  const owner = at.type === "identifier" || at.type === "attribute" ? at.text.split(".").at(-1)!.replace(/^_+/, "").toLowerCase() : "";
  return SETTINGS_NAMES.has(owner) ? keys.join(".") : null;
}

/** Annotated attributes of a class body, and plain ones with a value; not ClassVar, private names or model_config. */
function fieldsOf(unit: Unit): FieldFact[] {
  const body = definitionOf(unit.node).childForFieldName("body");
  return (body?.namedChildren ?? []).flatMap((statement) => {
    const node = statement.type === "expression_statement" ? statement.namedChildren[0] : undefined;
    const left = node?.type === "assignment" ? node.childForFieldName("left") : null;
    if (left?.type !== "identifier" || left.text.startsWith("_") || left.text === "model_config") return [];
    const annotation = node!.childForFieldName("type")?.text ?? null;
    if (annotation !== null && /\bClassVar\b/.test(annotation)) return [];
    const value = node!.childForFieldName("right");
    return [{ name: left.text, annotation: annotation === null ? null : squash(annotation), default: value ? squash(value.text) : null, line: statement.startPosition.row + 1 }];
  });
}

/** The key literal of `os.environ["K"]`, `os.environ.get("K")` or `os.getenv("K")`; null for anything else. */
function environKey(node: SyntaxNode): string | null {
  if (node.type === "subscript") {
    const key = node.childForFieldName("subscript");
    return squash(node.childForFieldName("value")?.text ?? "") === "os.environ" && key ? stringValue(key) : null;
  }
  if (node.type !== "call") return null;
  if (!ENV_LOOKUPS.has(squash(node.childForFieldName("function")!.text))) return null;
  const first = argumentNodes(node)[0];
  return first ? stringValue(first) : null;
}

/** The receiver's last name is `log` or `logging`, or contains `logger` or `reporter`. */
function isLogCall(call: CallFact): boolean {
  if (call.receiver === null || !LOG_METHODS.has(call.name) || call.args.length === 0) return false;
  const last = call.receiver.split(".").at(-1)!.toLowerCase().replace(/^_+/, "");
  return last === "log" || last === "logging" || last.includes("logger") || last.includes("reporter");
}

/** The `name=` or first string argument of a Counter, Histogram, Gauge or Summary call. */
function metricName(call: CallFact): string[] {
  if (!METRIC_TYPES.has(call.name)) return [];
  const args = argumentNodes(call.node);
  const named = keywordValue(args, "name");
  const value = named ?? args.find((a) => a.type !== "keyword_argument") ?? null;
  if (!value) return [];
  const literal = stringValue(value);
  if (literal !== null) return [literal];
  return named ? [squash(named.text)] : [];
}

// ---- syntax helpers ----

function argumentNodes(call: SyntaxNode): SyntaxNode[] {
  const list = call.childForFieldName("arguments");
  return list?.type === "argument_list" ? list.namedChildren.filter((a) => a.type !== "comment") : [];
}

function keywordValue(args: SyntaxNode[], name: string): SyntaxNode | null {
  const match = args.find((a) => a.type === "keyword_argument" && a.childForFieldName("name")?.text === name);
  return match?.childForFieldName("value") ?? null;
}


// ---- entry points ----

/** Routes, jobs, commands and configured patterns, without duplicates. Reads plain facts only. */
export function extractEntryPoints(units: Unit[], facts: Map<string, UnitFacts>, fileFacts: FileFacts[], config: Config, confirmedCalls: ReadonlyMap<string, string>): EntryPoint[] {
  const found = new Map<string, EntryPoint>();
  const add = (unit: string, kind: EntryPoint["kind"], label: string): void => {
    found.set(`${unit}|${kind}|${label}`, { unit, label, kind });
  };
  const unitsById = new Map(units.map((unit) => [unit.id, unit]));
  const filesByName = new Map(fileFacts.map((f) => [f.file, f]));

  for (const unit of units) {
    const unitFacts = facts.get(unit.id);
    if (!unitFacts) continue;
    for (const route of unitFacts.routes) {
      const handler = route.handler === undefined ? unit : unitsById.get(route.handler ?? "");
      for (const [id, method] of handler ? handlingUnits(handler, route.method, unitsById) : []) add(id, "route", `${method} ${route.path}`);
    }
    for (const id of unitFacts.jobs ?? []) add(id, "job", `job ${unitsById.get(id)?.qualifiedName ?? id}`);
    for (const decorator of unitFacts.decorators) {
      const kind = decoratorKind(decorator, filesByName.get(unit.file));
      if (kind) add(unit.id, kind, `${kind} ${unit.qualifiedName}`);
    }
    for (const call of unitFacts.calls) {
      const target = jobTarget(call, unit, units, unitsById, confirmedCalls);
      if (target) add(target.id, "job", `job ${target.qualifiedName}`);
    }
  }
  for (const file of fileFacts) {
    for (const name of file.mainCalls) {
      const matches = units.filter((u) => u.file === file.file && u.kind === "function" && u.qualifiedName === name);
      if (matches.length === 1) add(matches[0]!.id, "command", `command ${matches[0]!.qualifiedName}`);
    }
  }
  for (const pattern of config.entry_points) {
    const matcher = configuredMatcher(pattern);
    if (!matcher) continue;
    for (const unit of units) if (matcher(unit)) add(unit.id, "configured", unit.qualifiedName);
  }
  return [...found.values()];
}

/** A handler class answers each HTTP method with its method of that name; any other handler is the unit itself. */
function handlingUnits(handler: Unit, method: string, unitsById: Map<string, Unit>): Array<[string, string]> {
  if (handler.kind !== "class") return [[handler.id, method]];
  const verbs = method === "ANY" ? [...HTTP_METHODS] : [method.toLowerCase()];
  const methods = verbs.filter((verb) => unitsById.has(`${handler.id}.${verb}`));
  return methods.length === 0 ? [[handler.id, method]] : methods.map((verb) => [`${handler.id}.${verb}`, verb.toUpperCase()]);
}

/** Whether a decorator makes its function a command or a job. Bare `@task` counts only from invoke, bare `@shared_task` only from celery. */
function decoratorKind(decorator: string, file: FileFacts | undefined): "job" | "command" | null {
  const head = /^[A-Za-z_][\w.]*/.exec(decorator)?.[0];
  if (!head) return null;
  if (head.endsWith(".command")) return "command";
  if (head.endsWith(".task") || head.endsWith(".shared_task")) return "job";
  const imported = (module: string, name: string): boolean => file?.imports.some((i) => i.module === module && i.name === name && i.local === head) ?? false;
  if (imported("invoke", "task")) return "command";
  return imported("celery", "shared_task") ? "job" : null;
}

/**
 * The unit started by `create_task(<call>)` or `add_job(<name>, ...)`. A dotted target counts
 * when it is a method of the caller's own class or a call that certainly goes to one unit: a name alone also matches
 * methods of library objects. A bare target counts when exactly one unit in the file has it.
 */
function jobTarget(call: CallFact, caller: Unit, units: Unit[], unitsById: Map<string, Unit>, confirmedCalls: ReadonlyMap<string, string>): Unit | null {
  const first = call.args[0];
  if (first === undefined) return null;
  const target = call.name === "create_task" ? /^([\w.]+)\s*\(/.exec(first)?.[1] : call.name === "add_job" ? /^[\w.]+$/.exec(first)?.[0] : undefined;
  if (!target) return null;
  const own = /^self\.(\w+)$/.exec(target)?.[1];
  const ownClass = caller.qualifiedName.split(".").slice(0, -1).join(".");
  const method = own === undefined ? undefined : unitsById.get(`${caller.file}::${ownClass}.${own}`);
  if (target.includes(".")) return method ?? unitsById.get(confirmedCalls.get(callKey(caller.id, target)) ?? "") ?? null;
  const candidates = units.filter((u) => u.file === caller.file && u.qualifiedName === target);
  return candidates.length === 1 ? candidates[0]! : null;
}

/** `<path>::<qualified name>` where `*` matches any text in either part; parseConfig rejects a pattern without `::`. */
function configuredMatcher(pattern: string): ((unit: Unit) => boolean) | null {
  const split = pattern.indexOf("::");
  if (split < 0) return null;
  const path = pattern.slice(0, split);
  const name = pattern.slice(split + 2);
  return (unit) => globMatch(path, unit.file) && globMatch(name, unit.qualifiedName);
}
