// Calls to outside HTTP and gRPC services, found from a unit's call facts.
import { unwrapAnnotation, valueAlternatives } from "../../annotation.js";
import { MAX_TEXT } from "../../limits.js";
import type { SyntaxNode } from "../../parse.js";
import type { ReachCertainty } from "../../report.js";
import type { CallFact, Finding, ImportFact, ModelIndex, RuleContext, ServiceFact } from "../../rulepack.js";
import { maskUrlSecrets } from "../../secrets.js";
import type { Unit } from "../../units.js";
import { argumentText, squash, walkOwnCode } from "./calls.js";
import { localAssignments, moduleString, unsettledLocals, type LocalAssignments } from "./locals.js";
import { importedName } from "./origins.js";
import { definitionOf, stringLiteralValue } from "./syntax.js";

const HTTP_LIBRARIES = new Set(["httpx", "requests", "aiohttp"]);
const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "request"]);
const CLIENT_CALL_NAMES = new Set([...HTTP_VERBS, "fetch", "send", "call"]);
const URL_ARGUMENT_NAMES = new Set(["url", "uri", "endpoint", "path"]);
const HTTP_CLIENT_CLASSES = new Set([
  "httpx.Client", "httpx.AsyncClient", "requests.Session", "requests.session", "aiohttp.ClientSession",
  "http.client.HTTPConnection", "http.client.HTTPSConnection",
]);
/** Module-level HTTP functions: the full name and the HTTP method (urlopen is GET unless given data). */
const URLOPEN = new Set(["urllib.request.urlopen"]);
/**
 * Outside systems the rules do not read as services: a call whose callee comes from one of these modules (or is
 * one of these functions) is flagged with reason outside-system.
 */
const OUTSIDE_MODULES = new Set(["redis", "kafka", "confluent_kafka", "boto3", "botocore", "pika", "smtplib", "subprocess", "socket", "paramiko", "ftplib",
  "aioredis", "asyncssh", "aio_pika", "aiokafka", "aiobotocore", "aioboto3", "nats",
]);
/** A module of an installed library with one of these words in its path holds the client of an outside system. */
const CLIENT_MODULE_WORDS = new Set(["client", "clients", "sdk", "api"]);
/** Libraries with such a word that only count and trace, and parts of a client library that hold plain data. */
const NO_CLIENT_MODULES = /^(?:prometheus_client|opentelemetry|sentry_sdk|statsd|datadog|ddtrace)\b|\b(?:exceptions?|errors?|models?|types|schemas?|enums?)\b/;
const OUTSIDE_FUNCTIONS = new Set(["os.system", "os.popen"]);
const CLIENT_RECEIVER_NAMES = new Set(["client", "session", "http", "http_client", "api", "api_client"]);
const WRAPPER_VERBS = ["get", "post", "put", "patch", "delete"];

interface Found {
  service: string;
  method: string | null;
  path: string | null;
  timeout: string | null;
  certainty: ReachCertainty;
  tags?: string[];
}

/** What other files and annotations say about the objects a unit calls. */
export interface TypeSource {
  models: ModelIndex;
  /** Imports made inside functions that the unit can see. */
  imports: ImportFact[];
  /** Annotated parameters and locals of the unit. */
  types: Record<string, string>;
}

export function extractServices(
  unit: Unit,
  calls: CallFact[],
  ctx: RuleContext,
  source?: TypeSource,
): { services: ServiceFact[]; unrecognised: Finding[] } {
  const unitName = unit.qualifiedName.split(".").pop()!;
  const wrappers = new Map(ctx.config.services.flatMap((s) => s.wrappers.map((w) => [w, s.name] as const)));
  if (wrappers.has(unitName)) return { services: [], unrecognised: [] };

  const locals = localAssignments(unit);
  const requestLocals = { locals, unsettled: unsettledLocals(unit) };
  const clients = clientScope(unit, locals, ctx);
  const selfBuilt = selfConstructed(definitionOf(unit.node));
  const retries = calls.some((call) => call.name === unitName && (call.receiver === null || call.receiver === "self"));
  const services: ServiceFact[] = [];
  const unrecognised: Finding[] = [];
  const texts = urlTexts(unit, calls, requestLocals, ctx);
  for (const call of calls) {
    const origins = onceOnly(() => receiverOrigins(call, unit, locals, ctx, source));
    const found =
      libraryCall(call, clients, origins, texts, ctx) ?? urlopenCall(call, requestLocals, ctx) ?? grpcCall(call, locals, selfBuilt, ctx) ?? wrapperCall(call, locals, wrappers);
    if (found) {
      const path = found.path === null ? null : maskUrlSecrets(found.path);
      services.push({ ...found, path, call: call.text, guards: call.guards, line: call.line, tags: [...(retries ? ["retries"] : []), ...(found.tags ?? [])] });
      continue;
    }
    if (isOutsideSystemCall(call, locals, selfBuilt, ctx) || publishesWithKey(call) || origins().some(isOutsideOrigin)) {
      unrecognised.push({ file: unit.file, line: call.line, text: outsideText(call), reason: "outside-system" });
      continue;
    }
    if (looksLikeClientCall(call) || looksLikeUnknownClient(call)) {
      unrecognised.push({ file: unit.file, line: call.line, text: maskUrlSecrets(squash(call.node.text)).slice(0, MAX_TEXT), reason: "client-call" });
    }
  }
  return { services, unrecognised };
}

// ---- rule 1: library calls ----

/** What is known about a receiver that is an HTTP client: the arguments its constructor had (none when unknown). */
interface ClientInfo {
  args: string[];
}

/** Where a receiver may have been given its HTTP client: locals, annotated parameters, `self.<attr>` of the class. */
interface ClientScope {
  locals: LocalAssignments;
  parameters: Set<string>;
  selfAttributes: Map<string, ClientInfo>;
}

function libraryCall(call: CallFact, scope: ClientScope, origins: () => string[], texts: UrlTexts, ctx: RuleContext): Found | null {
  const target = httpTarget(call, scope, origins, ctx);
  if (target === null) return null;
  const option = (name: string): string | null => keywordArgument(call.args, name) ?? keywordArgument(target.client?.args ?? [], name);
  const verify = option("verify");
  return {
    ...(target.verb === "send" ? sentRequest(call, texts) : requestOf(target.verb, call.args, texts.of(call))),
    timeout: option("timeout"),
    tags: verify === null ? [] : [`verify=${verify}`],
  };
}

/** What a call of an HTTP verb asks for. `request(method="POST", url=u)` and `request("POST", u)` read the same. */
function requestOf(verb: string, args: string[], readable: string[]): Pick<Found, "service" | "method" | "path" | "certainty"> {
  const isRequest = verb === "request";
  const method = isRequest ? requestMethod(keywordArgument(args, "method") ?? positionalArguments(args)[0]) : verb.toUpperCase();
  return { ...httpFound(urlArgument(readable, isRequest ? 1 : 0), method), certainty: "confirmed" };
}

/** `client.send(request)`: the request a local holds (`client.build_request("POST", u)`, `httpx.Request("POST", u)`). */
function sentRequest(call: CallFact, texts: UrlTexts): Pick<Found, "service" | "method" | "path" | "certainty"> {
  const name = positionalArguments(call.args)[0] ?? keywordArgument(call.args, "request") ?? "";
  const built = texts.requests.get(name);
  if (built === undefined) return { ...httpFound(null, null), certainty: "confirmed" };
  return requestOf("request", built.args, built.readable);
}

/** The arguments of a unit's calls with URLs readable: locals and module string constants replaced by their values. */
interface UrlTexts {
  of(call: CallFact): string[];
  /** Local name to the arguments of the request object it was built with, for locals assigned once. */
  requests: Map<string, { args: string[]; readable: string[] }>;
}

const REQUEST_BUILDERS = /(?:^|\.)(?:build_request|Request)$/;

function urlTexts(unit: Unit, calls: CallFact[], { locals, unsettled }: RequestLocals, ctx: RuleContext): UrlTexts {
  const settledLiteral = (name: string): string | null => {
    const local = locals.get(name);
    if (local) return local.type === "string" && !unsettled.has(name) ? squash(local.text) : null;
    return moduleString(unit, name, ctx.file);
  };
  const of = (call: CallFact): string[] =>
    call.args.map((arg, i) => {
      const [, key = "", value = ""] = /^(\w+=(?!=))?(.*)$/s.exec(call.expanded?.[i] ?? arg)!;
      return key + foldConstants(value, settledLiteral);
    });
  const requests = new Map<string, { args: string[]; readable: string[] }>();
  for (const [name, value] of locals) {
    const built = calls.find((call) => call.node.id === value.id);
    if (built && !unsettled.has(name) && REQUEST_BUILDERS.test(built.text)) requests.set(name, { args: built.args, readable: of(built) });
  }
  return { of, requests };
}

const STRING_PARTS = /^([rbufRBUF]{0,2})(["'])(.*)\2$/s;

/** `f"{BASE}/v1"`, `BASE + "/v1"` and `URL.format(x)` with the string constants they name written in; any other text as it is. */
function foldConstants(text: string, literalOf: (name: string) => string | null): string {
  const contentOf = (name: string): string | null => {
    const literal = STRING_PARTS.exec(literalOf(name) ?? "");
    return literal && !/f/i.test(literal[1]!) ? literal[3]! : null;
  };
  const whole = STRING_PARTS.exec(text);
  if (whole) {
    if (!/f/i.test(whole[1]!)) return text;
    const filled = whole[3]!.replace(/(?<!\{)\{([A-Za-z_]\w*)\}(?!\})/g, (found, name: string) => contentOf(name) ?? found);
    return filled === whole[3] ? text : `${whole[1]}${whole[2]}${filled}${whole[2]}`;
  }
  const template = /^([A-Za-z_]\w*)\.format\(.*\)$/s.exec(text)?.[1];
  if (template !== undefined) return contentOf(template) === null ? text : literalOf(template)!;
  const [, first = "", rest = ""] = /^([A-Za-z_]\w*) ?\+ ?(.+)$/s.exec(text) ?? [];
  const start = first === "" ? null : contentOf(first);
  if (start === null) return text;
  const tail = STRING_PARTS.exec(rest);
  return tail && !rest.slice(1, -1).includes(tail[2]!) ? `${tail[1]}${tail[2]}${start}${tail[3]}${tail[2]}` : `"${start}" + ${rest}`;
}

function onceOnly<T>(compute: () => T): () => T {
  let value: { is: T } | null = null;
  return () => (value ??= { is: compute() }).is;
}

/**
 * Full names of the outside classes the receiver can be, read from annotations and from what repo classes in any
 * file give their attributes: `self.session` set by a base class, `state.session` with `state: AppState`.
 */
function receiverOrigins(call: CallFact, unit: Unit, locals: LocalAssignments, ctx: RuleContext, source: TypeSource | undefined): string[] {
  if (!source?.models.outsideTypesOf || call.receiver === null || !/^[A-Za-z_][\w.]*$/.test(call.receiver)) return [];
  const [root, ...path] = call.receiver.split(".") as [string, ...string[]];
  const ask = (type: string): string[] => source.models.outsideTypesOf!(unit.file, type, path, source.imports);
  if (call.scope === "module") return moduleConstructors(root, ctx).flatMap(ask);
  if (Object.hasOwn(source.types, root)) return unwrapAnnotation(source.types[root]!).flatMap(ask);
  if (root === "self" && unit.kind === "method") return path.length === 0 ? [] : ask(unit.qualifiedName.slice(0, unit.qualifiedName.lastIndexOf(".")));
  const built = constructorOf(root, locals);
  return built === null ? [] : ask(built.callee);
}

/** The HTTP verb a call performs and the client it goes through, or null when the call is not an HTTP library call. */
function httpTarget(call: CallFact, scope: ClientScope, origins: () => string[], ctx: RuleContext): { verb: string; client: ClientInfo | null } | null {
  if (call.receiver === null) {
    // `from requests import get` (maybe under an alias): the imported name is the verb.
    const full = qualifiedName(call.name, ctx);
    const [library, verb] = full === null ? [] : full.split(".");
    if (!library || !HTTP_LIBRARIES.has(library) || !HTTP_VERBS.has(verb) || full!.split(".").length !== 2) return null;
    return { verb, client: null };
  }
  if (!HTTP_VERBS.has(call.name) && call.name !== "send") return null;
  const receiverModule = qualifiedName(call.receiver, ctx);
  if (receiverModule !== null && HTTP_LIBRARIES.has(receiverModule)) return call.name === "send" ? null : { verb: call.name, client: null };
  const chained = chainedConstructor(call.node);
  if (chained !== null) return isClientClass(chained.callee, ctx) ? { verb: call.name, client: { args: chained.args } } : null;
  const client = clientOf(call.receiver, scope, ctx) ?? (origins().some((origin) => HTTP_CLIENT_CLASSES.has(origin)) ? { args: [] } : null);
  return client === null ? null : { verb: call.name, client };
}

/** The constructor call a method is called on directly, as in `httpx.Client().post(u)`; null otherwise. */
function chainedConstructor(call: SyntaxNode): Constructed | null {
  const receiver = call.childForFieldName("function")?.childForFieldName("object");
  return receiver?.type === "call" ? callConstructor(receiver) : null;
}

function clientOf(receiver: string, scope: ClientScope, ctx: RuleContext): ClientInfo | null {
  const built = constructorOf(receiver, scope.locals);
  if (built) return isClientClass(built.callee, ctx) ? { args: built.args } : null;
  if (scope.parameters.has(receiver)) return { args: [] };
  const attribute = /^self\.(\w+)$/.exec(receiver)?.[1];
  return attribute === undefined ? null : (scope.selfAttributes.get(attribute) ?? null);
}

/** `name` with its import resolved to the full dotted name: `AC` from `from httpx import AsyncClient as AC` gives "httpx.AsyncClient". */
export function qualifiedName(dotted: string, ctx: RuleContext): string | null {
  return importedName(dotted, ctx.file.imports);
}

function isClientClass(dotted: string, ctx: RuleContext): boolean {
  const full = qualifiedName(dotted, ctx);
  return full !== null && HTTP_CLIENT_CLASSES.has(full);
}

/** `requests.request("post", u)` gives POST; a method that is not a string literal stays as written. */
function requestMethod(first: string | undefined): string | null {
  if (first === undefined) return null;
  return stringLiteralValue(first)?.toUpperCase() ?? first;
}

/** Parameters of the unit, and `self.<attr>` of its class, that hold an HTTP client. */
function clientScope(unit: Unit, locals: LocalAssignments, ctx: RuleContext): ClientScope {
  const definition = definitionOf(unit.node);
  return { locals, parameters: annotatedClientParameters(definition, ctx), selfAttributes: selfClients(definition, ctx) };
}

/**
 * Names of parameters whose annotation names an HTTP client class (`session: aiohttp.ClientSession`), also
 * inside Optional, Union, `X | None` and quotes.
 */
function annotatedClientParameters(definition: SyntaxNode, ctx: RuleContext): Set<string> {
  const names = new Set<string>();
  for (const parameter of definition.childForFieldName("parameters")?.namedChildren ?? []) {
    const annotation = parameter.childForFieldName("type")?.text;
    if (annotation === undefined || !unwrapAnnotation(squash(annotation)).some((type) => isClientClass(type, ctx))) continue;
    const name = parameter.type === "typed_parameter" ? parameter.namedChildren[0] : parameter.childForFieldName("name");
    if (name?.type === "identifier") names.add(name.text);
  }
  return names;
}

/** `self.<attr> = <client class>(...)` or `self.<attr> = <annotated client parameter>` in any method of the unit's class. */
function selfClients(definition: SyntaxNode, ctx: RuleContext): Map<string, ClientInfo> {
  const owner = enclosingClass(definition);
  if (!owner) return new Map();
  return perClass(CLIENTS_CACHE, owner, () => readSelfClients(owner, ctx));
}

function readSelfClients(owner: SyntaxNode, ctx: RuleContext): Map<string, ClientInfo> {
  const attributes = new Map<string, ClientInfo>();
  for (const member of owner.childForFieldName("body")?.namedChildren ?? []) {
    const method = definitionOf(member);
    const body = method.type === "function_definition" ? method.childForFieldName("body") : null;
    if (!body) continue;
    const parameters = annotatedClientParameters(method, ctx);
    walkOwnCode(body, (node) => {
      if (node.type !== "assignment") return;
      const left = node.childForFieldName("left");
      const right = node.childForFieldName("right");
      if (left?.type !== "attribute" || left.childForFieldName("object")?.text !== "self" || !right) return;
      const info = clientFrom(right, parameters, ctx);
      if (info) attributes.set(left.childForFieldName("attribute")!.text, info);
    });
  }
  return attributes;
}

function clientFrom(value: SyntaxNode, parameters: Set<string>, ctx: RuleContext): ClientInfo | null {
  // `client or httpx.AsyncClient()` and `client if client else httpx.AsyncClient()`: any client among the values.
  if (value.type === "boolean_operator" || value.type === "conditional_expression" || value.type === "parenthesized_expression" || value.type === "await") {
    const found = value.namedChildren.map((child) => clientFrom(child, parameters, ctx)).filter((info) => info !== null);
    return found.find((info) => info.args.length > 0) ?? found[0] ?? null;
  }
  if (value.type === "identifier") return parameters.has(value.text) ? { args: [] } : null;
  const built = value.type === "call" ? callConstructor(value) : null;
  return built && isClientClass(built.callee, ctx) ? { args: built.args } : null;
}

function enclosingClass(definition: SyntaxNode): SyntaxNode | null {
  for (let node = definition.parent; node !== null; node = node.parent) {
    if (node.type === "class_definition") return node;
  }
  return null;
}

const URLLIB_REQUEST = "urllib.request.Request";
/** Argument node types that are a URL written out (a string, an f-string, a concatenation). */
const URL_EXPRESSIONS = new Set(["string", "concatenated_string", "binary_operator"]);

/**
 * `urllib.request.urlopen(x)`. When x is a `Request(...)` (written in the call or held by a local built from
 * one), the method is its `method=` (a string literal; other text as written), else POST when it carries data,
 * else GET, and the path is the Request's URL. A local the unit assigns more than once, or changes an attribute
 * of, may hold another request when urlopen runs: its method is null and the call only `possible`. When x is a
 * URL written out, GET, or POST when urlopen is given data. When x is anything else (a parameter or a name the
 * rules cannot read), the method is null: never a guessed GET.
 */
function urlopenCall(call: CallFact, locals: RequestLocals, ctx: RuleContext): Found | null {
  const full = qualifiedName(call.receiver === null ? call.name : `${call.receiver}.${call.name}`, ctx);
  if (full === null || !URLOPEN.has(full)) return null;
  const timeout = keywordArgument(call.args, "timeout");
  const first = firstArgumentNode(call.node, "url");
  const request = first === null ? null : requestBuilt(first, locals, ctx);
  if (request !== null) return { ...httpFound(request.url, request.method), timeout, certainty: request.certainty };
  const url = urlArgument(call.args, 0);
  if (first === null || !URL_EXPRESSIONS.has(first.type)) return { ...httpFound(url, null), timeout, certainty: "confirmed" };
  return { ...httpFound(url, sendsData(call.args) ? "POST" : "GET"), timeout, certainty: "confirmed" };
}

function httpFound(url: string | null, method: string | null): Pick<Found, "service" | "method" | "path"> {
  return { service: url === null ? "unknown" : (hostOf(url) ?? "unknown"), method, path: url };
}

/** Data is sent when a second positional argument or `data=` is given (urlopen and Request alike). */
function sendsData(args: string[]): boolean {
  const positional = args.filter((arg) => !/^\w+=/.test(arg));
  return positional.length > 1 || keywordArgument(args, "data") !== null;
}

/** The first positional argument node of a call, or the one passed as `<keyword>=`. */
function firstArgumentNode(call: SyntaxNode, keyword: string): SyntaxNode | null {
  const args = (call.childForFieldName("arguments")?.namedChildren ?? []).filter((arg) => arg.type !== "comment");
  const named = args.find((arg) => arg.type === "keyword_argument" && arg.childForFieldName("name")?.text === keyword);
  if (named) return named.childForFieldName("value");
  return args.find((arg) => arg.type !== "keyword_argument" && !arg.type.endsWith("splat")) ?? null;
}

/** A unit's local assignments, and the locals among them that may not hold their last value (`unsettledLocals`). */
interface RequestLocals {
  locals: LocalAssignments;
  unsettled: Set<string>;
}

/** A request read for sure has its method; one from an unsettled local has none and is only possible. */
type RequestRead =
  | { url: string | null; method: string; certainty: "confirmed" }
  | { url: string | null; method: null; certainty: "possible" };

/**
 * The URL and method of a `Request(...)` call, or of a local name built from one; null for anything else. An
 * unsettled local gives the URL of its last assignment, no method, and `possible`.
 */
function requestBuilt(value: SyntaxNode, { locals, unsettled }: RequestLocals, ctx: RuleContext): RequestRead | null {
  const node = value.type === "identifier" ? (locals.get(value.text) ?? null) : value;
  if (node?.type !== "call") return null;
  const built = callConstructor(node);
  if (built === null || qualifiedName(built.callee, ctx) !== URLLIB_REQUEST) return null;
  const url = urlArgument(built.args, 0);
  if (value.type === "identifier" && unsettled.has(value.text)) return { url, method: null, certainty: "possible" };
  const method = keywordArgument(built.args, "method");
  const chosen = method === null ? (sendsData(built.args) ? "POST" : "GET") : (stringLiteralValue(method)?.toUpperCase() ?? method);
  return { url, method: chosen, certainty: "confirmed" };
}

// ---- outside systems that are not services ----

/**
 * The callee comes from an outside-system module: directly (`subprocess.run`), through a chain (`Redis().publish`),
 * or through a name built by one: a local of the unit, a module-level name (when the unit does not bind that name
 * itself), or a `self.<attr>` set in any method of the class.
 */
function isOutsideSystemCall(call: CallFact, locals: LocalAssignments, selfBuilt: Map<string, Constructed>, ctx: RuleContext): boolean {
  // `Redis()` inside `Redis().publish(...)`: the outer call is the one flagged.
  if (call.node.parent?.type === "attribute" && call.node.parent.childForFieldName("object")?.id === call.node.id) return false;
  const callee = squash(call.node.childForFieldName("function")?.text ?? "");
  const head = /^[A-Za-z_][\w.]*/.exec(callee)?.[0] ?? "";
  const [root = "", attribute] = head.split(".");
  const builders = [
    constructorOf(root, locals)?.callee,
    ...(call.scope === "module" ? moduleConstructors(root, ctx) : []),
    root === "self" && attribute !== undefined ? selfBuilt.get(attribute)?.callee : undefined,
  ].filter((builder): builder is string => builder !== undefined);
  const origins = (builders.length > 0 ? builders : [head]).map((name) => qualifiedName(name, ctx));
  return origins.some((origin) => origin !== null && (OUTSIDE_FUNCTIONS.has(origin) || OUTSIDE_MODULES.has(origin.split(".")[0]!)));
}

/** An outside class that talks to another system: of a listed module, or of a library's client module. */
function isOutsideOrigin(origin: string): boolean {
  const modules = origin.split(".").slice(0, -1).join(".");
  if (OUTSIDE_MODULES.has(origin.split(".")[0]!)) return true;
  return !NO_CLIENT_MODULES.test(modules) && modules.split(/[._]/).some((word) => CLIENT_MODULE_WORDS.has(word));
}

const ROUTING_KEY = /\brouting_key=((?:[^,()"']|"[^"]*"|'[^']*'|\([^()]*\))+)/;

/** The `routing_key=...` a call passes, also inside `Message(routing_key=...)` and in a local that holds the message. */
function routingKeyOf(call: CallFact): string | null {
  const texts = [...call.args, ...(call.expanded ?? []).filter((text) => text !== null)];
  return texts.map((text) => ROUTING_KEY.exec(text)?.[0]).find((found) => found !== undefined) ?? null;
}

/** `x.publish(...)` with a routing key: a message to a broker. */
function publishesWithKey(call: CallFact): boolean {
  return call.name === "publish" && call.receiver !== null && routingKeyOf(call) !== null;
}

/** The call as written; one that does not show its routing key, which says where the message goes, is given it. */
function outsideText(call: CallFact): string {
  const text = maskUrlSecrets(squash(call.node.text));
  const key = routingKeyOf(call);
  const shown = key === null || text.slice(0, MAX_TEXT).includes(key);
  return (shown ? text : `${call.text}(${key}, ...)`).slice(0, MAX_TEXT);
}

const CONSTRUCTOR_TEXT = /^([A-Za-z_][\w.]*)\s*\(/;

/** Callees of the calls a module-level name is bound to, from every module-level binding of it. */
function moduleConstructors(name: string, ctx: RuleContext): string[] {
  return (ctx.file.moduleBindings[name] ?? []).flatMap(valueAlternatives).flatMap((text) => {
    const callee = CONSTRUCTOR_TEXT.exec(text.trim())?.[1];
    return callee === undefined ? [] : [callee];
  });
}

// ---- rule 2: gRPC stubs ----

interface Constructed {
  callee: string;
  args: string[];
}

/**
 * Per-class readings, computed once per class and syntax tree: every method unit of a class asks for the same
 * class-wide answer, so reading it per unit costs (methods x class size). Keyed weakly by the tree, so a disposed
 * tree's entries go with it.
 */
type ClassCache<T> = WeakMap<object, Map<number, T>>;
const CONSTRUCTED_CACHE: ClassCache<Map<string, Constructed>> = new WeakMap();
const CLIENTS_CACHE: ClassCache<Map<string, ClientInfo>> = new WeakMap();

function perClass<T>(cache: ClassCache<T>, owner: SyntaxNode, compute: () => T): T {
  const byClass = cache.get(owner.tree) ?? new Map<number, T>();
  cache.set(owner.tree, byClass);
  const known = byClass.get(owner.id);
  if (known !== undefined) return known;
  const value = compute();
  byClass.set(owner.id, value);
  return value;
}

/** `self.<attr> = <call>(...)` in any method of the unit's class: the attribute and the call that built it. */
function selfConstructed(definition: SyntaxNode): Map<string, Constructed> {
  const owner = enclosingClass(definition);
  if (!owner) return new Map();
  return perClass(CONSTRUCTED_CACHE, owner, () => readSelfConstructed(owner));
}

function readSelfConstructed(owner: SyntaxNode): Map<string, Constructed> {
  const built = new Map<string, Constructed>();
  for (const member of owner.childForFieldName("body")?.namedChildren ?? []) {
    const method = definitionOf(member);
    const body = method.type === "function_definition" ? method.childForFieldName("body") : null;
    if (!body) continue;
    walkOwnCode(body, (node) => {
      if (node.type !== "assignment") return;
      const left = node.childForFieldName("left");
      const right = node.childForFieldName("right");
      if (left?.type !== "attribute" || left.childForFieldName("object")?.text !== "self" || right?.type !== "call") return;
      const constructor = callConstructor(right);
      if (constructor) built.set(left.childForFieldName("attribute")!.text, constructor);
    });
  }
  return built;
}

function grpcCall(
  call: CallFact,
  locals: LocalAssignments,
  selfBuilt: Map<string, Constructed>,
  ctx: RuleContext,
): Found | null {
  if (call.receiver === null) return null;
  const attribute = /^self\.(\w+)$/.exec(call.receiver)?.[1];
  const constructor = constructorOf(call.receiver, locals) ?? (attribute === undefined ? null : (selfBuilt.get(attribute) ?? null));
  if (!constructor) return null;
  const segments = constructor.callee.split(".");
  const stubClass = segments[segments.length - 1];
  if (!stubClass.endsWith("Stub") || !definedInGrpcModule(segments, ctx)) return null;
  return {
    service: stubClass.slice(0, -"Stub".length),
    method: "gRPC",
    path: `${stubClass}/${call.name}`,
    timeout: keywordArgument(call.args, "timeout"),
    certainty: "confirmed",
  };
}

/** `ticketing_pb2_grpc.TicketingStub` (qualified), or `TicketingStub` imported from a `*_pb2_grpc` module. */
function definedInGrpcModule(segments: string[], ctx: RuleContext): boolean {
  if (segments.length > 1) return segments[segments.length - 2].endsWith("_pb2_grpc");
  const imported = ctx.file.imports.find((entry) => entry.name !== null && entry.local === segments[0]);
  return imported !== undefined && imported.module.split(".").pop()!.endsWith("_pb2_grpc");
}

// ---- rule 3: configured wrappers ----

function wrapperCall(call: CallFact, locals: LocalAssignments, wrappers: Map<string, string>): Found | null {
  const service = wrappers.get(call.name);
  if (service === undefined) return null;
  const url = urlArgument(call.args, 0);
  return {
    service,
    method: WRAPPER_VERBS.find((verb) => call.name.toLowerCase().includes(verb))?.toUpperCase() ?? null,
    path: url === null ? null : (builtPathKey(url, locals) ?? url),
    timeout: keywordArgument(call.args, "timeout"),
    certainty: "confirmed",
  };
}

/** `url = x.make_url("items")` and an argument `url` give "items". */
function builtPathKey(argument: string, locals: LocalAssignments): string | null {
  const assigned = locals.get(argument);
  if (assigned?.type !== "call") return null;
  const first = assigned.childForFieldName("arguments")?.namedChildren[0];
  if (first?.type !== "string") return null;
  return stringLiteralValue(squash(first.text));
}

// ---- rule 5: unrecognised ----

function looksLikeClientCall(call: CallFact): boolean {
  if (!CLIENT_CALL_NAMES.has(call.name)) return false;
  return call.args.some((arg) => {
    const keyword = /^(\w+)=/.exec(arg);
    return URL_ARGUMENT_NAMES.has(keyword ? keyword[1] : arg);
  });
}

/** `self.client.post(u)` or `session.get(u)` where the receiver is named like an HTTP client but is not known to be one. */
function looksLikeUnknownClient(call: CallFact): boolean {
  if (!HTTP_VERBS.has(call.name) || call.args.length === 0 || call.receiver === null) return false;
  const last = call.receiver.split(".").pop()!.replace(/^_+/, "").toLowerCase();
  return CLIENT_RECEIVER_NAMES.has(last);
}

// ---- arguments ----

/** The `url=` argument, else the positional argument at `position` (keyword arguments do not count as positional). */
function urlArgument(args: string[], position: number): string | null {
  const keyword = keywordArgument(args, "url");
  if (keyword !== null) return keyword;
  return positionalArguments(args)[position] ?? null;
}

function positionalArguments(args: string[]): string[] {
  return args.filter((arg) => !/^\w+=(?!=)/.test(arg));
}

function keywordArgument(args: string[], name: string): string | null {
  const prefix = `${name}=`;
  const found = args.find((arg) => arg.startsWith(prefix));
  return found === undefined ? null : found.slice(prefix.length);
}

/** The host of a URL written out, also in an f-string that fills in only what follows it; one host for all alternatives. */
function hostOf(urlText: string): string | null {
  const hosts = new Set(urlText.split(" | ").map((text) => {
    const value = STRING_PARTS.exec(text)?.[3] ?? "";
    const host = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/:?#@]+)/i.exec(value)?.[1];
    return host === undefined || host.includes("{") ? null : host;
  }));
  return hosts.size === 1 ? [...hosts][0]! : null;
}

// ---- constructors ----

/** The call that built a local name (`client` from `httpx.AsyncClient(...)`): its callee text and arguments. */
function constructorOf(receiver: string, locals: LocalAssignments): { callee: string; args: string[] } | null {
  const assigned = locals.get(receiver);
  return assigned?.type === "call" ? callConstructor(assigned) : null;
}

function callConstructor(call: SyntaxNode): { callee: string; args: string[] } | null {
  const callee = call.childForFieldName("function");
  const list = call.childForFieldName("arguments");
  if (!callee) return null;
  const args = (list?.type === "argument_list" ? list.namedChildren : []).filter((a) => a.type !== "comment").map(argumentText);
  return { callee: squash(callee.text), args };
}
