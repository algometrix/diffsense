// Database facts of a unit: SQL strings and SQLAlchemy query building (which table it reads or writes, which
// columns, under which conditions), and the index that tells what a name of another file stands for.
import { MAX_TEXT } from "../../limits.js";
import type { SyntaxNode, Tree } from "../../parse.js";
import type { DataOp } from "../../report.js";
import type {
  BoundValue, CallFact, ClassResolver, DataOpFact, FileFacts, Finding, ImportFact, ModelIndex, ModelTable, ModuleResolver, RuleContext, SqlTextFact,
} from "../../rulepack.js";
import { unitId, type Unit } from "../../units.js";
import { argumentText, bodyOf, guardChain, squash, walkOwnCode } from "./calls.js";
import { localAssignments, valuesAt, type LocalAssignments } from "./locals.js";
import { argumentNodes, EXECUTE_NAMES } from "./migrations.js";
import { qualifiedName } from "./services.js";
import { literalValue, readSql, squashSource, stringExpression, unwrapText } from "./sql.js";
import { definitionOf } from "./syntax.js";

export { extractMigrations, extractTables } from "./migrations.js";

type StatementOp = Exclude<DataOp, "dynamic">;
const STATEMENT_OPS = new Set<string>(["select", "insert", "update", "delete"]);
const isStatementOp = (name: string): name is StatementOp => STATEMENT_OPS.has(name);
const DJANGO_ORM_METHODS = new Set(["filter", "get", "create", "update", "delete", "all"]);
const MAX_ALIAS_DEPTH = 5;

// ---- model index ----

/** No name resolution: every name is unknown, so a model is found by its bare class name only. */
const UNRESOLVED_NAMES: ClassResolver = () => ({ classes: [], known: false });
const NO_MODULES: ModuleResolver = () => [];
const DOTTED_NAME = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/;

/**
 * Every model class that sets `__tablename__` to a string literal, keyed by file and class. A name is read
 * through the using file's imports (`resolveClasses`, the engine's call resolution); only a name that resolves
 * to nothing at all falls back to the bare class name, and a bare name shared by models of different tables is
 * ambiguous, never a guess.
 */
export function buildModelIndex(
  allFileFacts: FileFacts[],
  resolveClasses: ClassResolver = UNRESOLVED_NAMES,
  resolveModule: ModuleResolver = NO_MODULES,
): ModelIndex {
  const tables = new Map<string, string>();
  const byName = new Map<string, Array<{ model: string; table: string }>>();
  for (const file of allFileFacts) {
    for (const cls of file.classes) {
      const table = literalValue(cls.attributes["__tablename__"] ?? "");
      if (table === null) continue;
      const model = unitId(file.file, cls.qualifiedName);
      tables.set(model, table);
      byName.set(cls.name, [...(byName.get(cls.name) ?? []), { model, table }]);
    }
  }
  return {
    tableOf(file, name, localImports) {
      const resolved = resolveClasses(file, name, localImports);
      const candidates = resolved.known
        ? resolved.classes.flatMap((model) => (tables.has(model) ? [{ model, table: tables.get(model)! }] : []))
        : (byName.get(name.split(".").pop()!) ?? []);
      return modelTable(candidates);
    },
    valueOf: valueReader(allFileFacts, resolveModule),
  };
}

/** Follows a dotted name through assignments, imports and class attributes to the expression it was bound to. */
function valueReader(allFileFacts: FileFacts[], resolveModule: ModuleResolver): ModelIndex["valueOf"] {
  const files = new Map(allFileFacts.map((facts) => [facts.file, facts]));

  const read = (file: string, name: string, localImports: ImportFact[], depth: number): BoundValue | null => {
    const facts = files.get(file);
    if (!facts || depth > MAX_ALIAS_DEPTH) return null;
    const segments = name.split(".");
    // The using unit's imports already hold those of its file.
    const imports = [...new Map([...localImports, ...facts.imports].map((i) => [JSON.stringify(i), i])).values()];
    // `import a.b` binds the dotted name `a.b`: the longest imported prefix is the module.
    for (let length = segments.length - 1; length > 0; length--) {
      const prefix = segments.slice(0, length).join(".");
      const modules = imports.filter((i) => i.local === prefix).flatMap((i) => resolveModule(file, i.name === null ? i.module : joined(i.module, i.name)));
      const found = modules.length === 1 ? read(modules[0]!, segments.slice(length).join("."), [], depth + 1) : null;
      if (found) return found;
    }
    const [first, second] = segments as [string, string | undefined];
    const imported = imports.filter((i) => i.local === first && i.name !== null && i.name !== "*");
    if (imported.length > 0) {
      const modules = imported.flatMap((i) => resolveModule(file, i.module));
      const isSettled = imported.length === 1 && modules.length === 1 && facts.moduleBindings[first] === undefined;
      return isSettled ? read(modules[0]!, [imported[0]!.name, ...segments.slice(1)].join("."), [], depth + 1) : null;
    }
    const value = segments.length === 1 ? ownValue(facts, first) : segments.length === 2 ? classValue(facts, first, second!) : null;
    if (value !== null) return DOTTED_NAME.test(value) ? (read(file, value, [], depth + 1) ?? { file, text: value }) : { file, text: value };
    const stars = facts.imports.filter((i) => i.name === "*").flatMap((i) => resolveModule(file, i.module));
    const found = stars.flatMap((star) => read(star, name, [], depth + 1) ?? []);
    return found.length === 1 ? found[0]! : null;
  };
  return (file, name, localImports) => (DOTTED_NAME.test(name) ? read(file, name, localImports, 0) : null);
}

const joined = (module: string, name: string): string => (module.endsWith(".") ? `${module}${name}` : `${module}.${name}`);

/** The value a module-level name has once the module ran; null when a branch or an augmented assignment decides it. */
function ownValue(facts: FileFacts, name: string): string | null {
  const bound = facts.moduleBindings[name] ?? [];
  if (bound.length === 0 || (facts.bindingLines[name]?.length ?? 0) > bound.length) return null;
  return bound.length === 1 || bound.at(-1) === facts.moduleAssignments[name] ? bound.at(-1)! : null;
}

function classValue(facts: FileFacts, className: string, attribute: string): string | null {
  return facts.classes.find((cls) => cls.qualifiedName === className)?.attributes[attribute] ?? null;
}

function modelTable(candidates: Array<{ model: string; table: string }>): ModelTable | null {
  const distinct = [...new Set(candidates.map((candidate) => candidate.table))];
  if (distinct.length === 0) return null;
  if (distinct.length === 1) return { kind: "table", table: distinct[0]! };
  return { kind: "ambiguous", candidates: [...candidates].sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0)) };
}

// ---- queries ----

interface ChainLink {
  name: string;
  args: SyntaxNode[];
  /** Guards of the statement that added this link when it is a later rebind of the query variable. */
  guard?: string;
}

interface Chain {
  links: ChainLink[];
  outermost: SyntaxNode;
}

/** What a unit knows about names while its queries are read. */
interface Scope {
  unit: Unit;
  ctx: RuleContext;
  models: ModelIndex;
  locals: LocalAssignments;
}

export function extractDataOps(
  unit: Unit,
  calls: CallFact[],
  ctx: RuleContext,
  models: ModelIndex,
): { dataOps: DataOpFact[]; unrecognised: Finding[] } {
  const scope: Scope = { unit, ctx, models, locals: localAssignments(unit) };
  const dataOps: DataOpFact[] = [];
  const unrecognised: Finding[] = [];
  for (const call of calls) {
    const builder = builderName(call, ctx);
    const core = builder === null ? coreTable(call, scope) : null;
    if (builder !== null) {
      dataOps.push(builderOp(builder, call, scope));
    } else if (core !== null) {
      dataOps.push(coreOp(call, core, scope));
    } else if (isUnreadQuery(call, scope)) {
      const text = squash(chainOf(call.node).outermost.text).slice(0, MAX_TEXT);
      unrecognised.push({ file: unit.file, line: call.line, text, reason: "query" });
    } else if (EXECUTE_NAMES.has(call.name)) {
      dataOps.push(...stringSqlOps(call, scope));
    }
  }
  return { dataOps, unrecognised };
}

/** The builder (`select`, `insert`, `update`, `delete`) a call starts a chain with, when it comes from sqlalchemy. */
function builderName(call: CallFact, ctx: RuleContext): DataOpFact["op"] | null {
  if (call.receiver === null) {
    const imported = ctx.file.imports.find((entry) => entry.local === call.name && entry.name !== null);
    const isSqlalchemy = imported !== undefined && imported.module.split(".")[0] === "sqlalchemy";
    const name = isSqlalchemy ? imported.name! : call.name;
    return isSqlalchemy && isStatementOp(name) ? name : null;
  }
  const full = qualifiedName(call.text, ctx);
  const match = full === null ? null : /^sqlalchemy(?:\.\w+)*\.(select|insert|update|delete)$/.exec(full);
  const op = match?.[1];
  return op !== undefined && isStatementOp(op) ? op : null;
}

/** Query shapes the rules do not read: a builder not from sqlalchemy, legacy Core `table.update()`, `session.query`, Django `objects`. */
function isUnreadQuery(call: CallFact, scope: Scope): boolean {
  if (call.receiver === null) return isStatementOp(call.name) && builderName(call, scope.ctx) === null;
  if (isStatementOp(call.name) && /(table|__table__)$/.test(call.receiver)) return true;
  const last = call.receiver.split(".").pop()!;
  if (call.name === "query" && /session|^db$/i.test(last)) return true;
  if (SESSION_WRITES.has(call.name) && /(session|db)$/i.test(last)) return call.name !== "delete" || !isHttpDelete(call, scope);
  if (DOCUMENT_WRITE.test(call.name) && call.receiver.includes(".")) return true;
  if (call.name === "save" && isModelInstance(call.receiver, scope)) return true;
  return DJANGO_ORM_METHODS.has(call.name) && /(^|\.)objects$/.test(call.receiver);
}

/** ORM session writes: `session.add(u)`, `db.delete(u)` (receiver named or ending in session or db). */
const SESSION_WRITES = new Set(["add", "commit", "delete", "merge"]);

const HTTP_CLIENT = /\b(aiohttp|httpx|requests)\b|ClientSession\b|AsyncClient\b/;
const HTTP_KEYWORDS = /^(url|headers|params|json|data|timeout|auth|ssl|cookies|verify)=/;

/**
 * `session.delete(url)`: an HTTP client also has sessions. Something must say it is one: what is deleted is a URL,
 * a request keyword, a response used as `async with`, the receiver's name or type, or a file that imports an HTTP
 * library and no SQLAlchemy.
 */
function isHttpDelete(call: CallFact, scope: Scope): boolean {
  const { file } = scope.ctx;
  const receiver = call.receiver!;
  const last = receiver.split(".").pop()!;
  if (/http|client_?session/i.test(last) || call.args.some((arg) => HTTP_KEYWORDS.test(arg))) return true;
  const target = call.args[0] ?? "";
  const values = DOTTED_NAME.test(target) && !target.includes(".") ? valuesAt(scope.unit, target, call.node) : [];
  if (/(^|[._])(url|uri|endpoint)\w*(\(.*\))?$/i.test(target) || [target, ...values].some((text) => /^[A-Za-z]{0,2}["']/.test(text))) return true;
  if (call.node.parent?.type === "as_pattern" || call.node.parent?.type === "with_item") return true;
  const declared = [
    scope.locals.get(receiver)?.text,
    parametersOf(scope.unit).find((parameter) => parameterName(parameter) === receiver)?.text,
    ...(receiver.startsWith("self.") ? file.classes.flatMap((cls) => [cls.attributeTypes[last], ...(cls.attributeWrites[last] ?? [])]) : []),
  ];
  if (declared.some((text) => text !== undefined && HTTP_CLIENT.test(text))) return true;
  const imports = (pattern: RegExp): boolean => file.imports.some((i) => pattern.test(i.module));
  return imports(/^(aiohttp|httpx|requests)\b/) && !imports(/sqlalchemy|sqlmodel/);
}

/** Document-store writes on a collection: `db.users.insert_one(...)`, `update_many`, `delete_one`, `replace_one`. */
const DOCUMENT_WRITE = /^(insert|update|delete|replace)_(one|many)$/;

/** A local bound to `Model(...)` where Model resolves to a known model class: `u = User(); u.save()`. */
function isModelInstance(receiver: string, scope: Scope): boolean {
  const assigned = scope.locals.get(receiver);
  const callee = assigned?.type === "call" ? assigned.childForFieldName("function") : null;
  if (!callee) return false;
  return scope.models.tableOf(scope.unit.file, squash(callee.text), scope.ctx.file.imports) !== null;
}

const parametersOf = (unit: Unit): SyntaxNode[] => definitionOf(unit.node).childForFieldName("parameters")?.namedChildren ?? [];
const parameterName = (node: SyntaxNode): string =>
  node.type === "identifier" ? node.text : (node.childForFieldName("name") ?? node.namedChildren[0])?.text ?? "";

/**
 * The table of `T.update()`, `self.table.insert()` and the like, when the receiver is known to be a `Table(...)`:
 * a dict and other objects have methods with the same names.
 */
function coreTable(call: CallFact, scope: Scope): TableRef | null {
  if (call.receiver === null || !isStatementOp(call.name)) return null;
  const table = resolveTable(call.receiver, scopeAt(call.node, scope));
  return table?.isCore ? table : null;
}

/** Legacy forms take the WHERE clause (`T.select(T.c.a == 1)`) or the values (`T.insert({"a": 1})`) as an argument. */
function coreOp(call: CallFact, table: TableRef, scope: Scope): DataOpFact {
  const op = call.name as StatementOp;
  const chain = chainOf(call.node);
  const args = argumentNodes(call.node);
  const isValues = (arg: SyntaxNode): boolean => op === "insert" || arg.type === "dictionary";
  const own: ChainLink[] = args.map((arg) => {
    const isKeyword = arg.type === "keyword_argument" && !/^(values|whereclause)$/.test(arg.childForFieldName("name")!.text);
    const value = arg.type === "keyword_argument" && !isKeyword ? arg.childForFieldName("value")! : arg;
    return { name: isKeyword ? "with" : isValues(value) ? "values" : "where", args: [value] };
  });
  const links = [...own, ...chain.links, ...rebindLinks(chain.outermost, scope)];
  const columns = op === "select" ? ["*"] : valueColumns(links);
  return { table: table.table, op, columns, condition: conditionsOf(links), line: call.line };
}

/** The statement `name = <chain>` that binds a query chain to a local name, or null. */
function bindingOf(outermost: SyntaxNode): { statement: SyntaxNode; name: string } | null {
  let top = outermost;
  while (top.parent?.type === "parenthesized_expression") top = top.parent;
  const statement = top.parent;
  if (statement?.type !== "assignment" || statement.childForFieldName("right")?.id !== top.id) return null;
  const left = statement.childForFieldName("left");
  return left?.type === "identifier" ? { statement, name: left.text } : null;
}

interface Assignment {
  node: SyntaxNode;
  /** The methods called on the name itself (`q = q.where(...)`); empty for a fresh assignment. */
  rebinds: ChainLink[];
}

/** Every assignment of `name` in the unit, in source order. */
function assignmentsOf(name: string, scope: Scope): Assignment[] {
  const body = bodyOf(scope.unit.node);
  const found: Assignment[] = [];
  if (!body) return found;
  walkOwnCode(body, (node) => {
    if (node.type !== "assignment" || node.childForFieldName("left")?.text !== name) return;
    const added: ChainLink[] = [];
    let current = node.childForFieldName("right");
    while (current?.type === "call" && current.childForFieldName("function")?.type === "attribute") {
      const callee = current.childForFieldName("function")!;
      added.unshift({ name: callee.childForFieldName("attribute")!.text, args: argumentNodes(current) });
      current = callee.childForFieldName("object");
    }
    const isRebind = current?.type === "identifier" && current.text === name && added.length > 0;
    found.push({ node, rebinds: isRebind ? added : [] });
  });
  return found;
}

/**
 * Links added by `q = q.where(...)` statements to the query bound to `q` at `outermost`, each marked with the guards of
 * its statement. A rebind belongs to the fresh assignment of `q` that most recently precedes it; two fresh assignments
 * in different branches of one `if` both stay live for a rebind after it.
 */
function rebindLinks(outermost: SyntaxNode, scope: Scope): ChainLink[] {
  const binding = bindingOf(outermost);
  if (binding === null) return [];
  const all = assignmentsOf(binding.name, scope);
  const fresh = all.filter((a) => a.rebinds.length === 0);
  const links: ChainLink[] = [];
  for (const rebind of all.filter((a) => a.rebinds.length > 0)) {
    const earlier = fresh.filter((f) => f.node.startIndex < rebind.node.startIndex);
    const isLive = earlier.some((f) => f.node.id === binding.statement.id) && !earlier.some((later) => shadows(later.node, binding.statement, rebind.node));
    if (!isLive) continue;
    const guards = guardChain(rebind.node, scope.unit.node);
    const guard = guards.length === 0 ? undefined : guards.join(" > ");
    links.push(...rebind.rebinds.map((link) => ({ ...link, guard })));
  }
  return links;
}

/** True when `later` is a fresh assignment after `kept` and before `rebind` that replaces `kept` (not in an exclusive branch). */
function shadows(later: SyntaxNode, kept: SyntaxNode, rebind: SyntaxNode): boolean {
  if (later.id === kept.id || later.startIndex < kept.startIndex || later.startIndex > rebind.startIndex) return false;
  return !inExclusiveBranches(later, kept);
}

const BRANCH_TYPES = new Set(["block", "else_clause", "elif_clause"]);

/** True when `a` and `b` sit in different branches of the same `if` statement, so at most one of them runs. */
function inExclusiveBranches(a: SyntaxNode, b: SyntaxNode): boolean {
  const pathOf = (node: SyntaxNode): SyntaxNode[] => {
    const path: SyntaxNode[] = [];
    for (let n: SyntaxNode | null = node; n !== null; n = n.parent) path.unshift(n);
    return path;
  };
  const [pa, pb] = [pathOf(a), pathOf(b)];
  let depth = 0;
  while (depth < pa.length && depth < pb.length && pa[depth].id === pb[depth].id) depth++;
  const common = pa[depth - 1];
  if (common?.type !== "if_statement" && common?.type !== "elif_clause") return false;
  const [branchA, branchB] = [pa[depth], pb[depth]];
  return branchA !== undefined && branchB !== undefined && BRANCH_TYPES.has(branchA.type) && BRANCH_TYPES.has(branchB.type);
}

/** The method calls chained after `start`, in order, looking through parentheses. */
function chainOf(start: SyntaxNode): Chain {
  const links: ChainLink[] = [];
  let current = start;
  for (;;) {
    let outer = current;
    while (outer.parent?.type === "parenthesized_expression") outer = outer.parent;
    const attribute = outer.parent;
    const next = attribute?.parent;
    const isMethodOnCurrent = attribute?.type === "attribute" && attribute.childForFieldName("object")?.id === outer.id;
    if (!isMethodOnCurrent || next?.type !== "call" || next.childForFieldName("function")?.id !== attribute.id) {
      return { links, outermost: current };
    }
    links.push({ name: attribute.childForFieldName("attribute")!.text, args: argumentNodes(next) });
    current = next;
  }
}

function builderOp(op: DataOpFact["op"], call: CallFact, scope: Scope): DataOpFact {
  const chain = chainOf(call.node);
  const links = [...chain.links, ...rebindLinks(chain.outermost, scope)];
  const startArgs = argumentNodes(call.node).filter((arg) => arg.type !== "keyword_argument");
  const items = op === "select" && startArgs[0]?.type === "list" ? startArgs[0].namedChildren : startArgs;
  const tableNode = op === "select" ? items[0] : startArgs[0];
  const selectFrom = links.find((link) => link.name === "select_from")?.args[0];
  const at = scopeAt(call.node, scope);
  const resolved = [...(op === "select" ? items : [tableNode]), selectFrom].flatMap((node) => (node ? [tableOf(squash(node.text), at)] : []));
  const inner = (): TableRef | undefined => [...(op === "select" ? items : []), selectFrom].flatMap((node) => (node ? tableInside(node, at) : []))[0];
  const found = resolved.find((name) => name !== null) ?? inner();
  const fact: DataOpFact = {
    table: found?.table ?? (startArgs[0] ? squash(startArgs[0].text) : "unknown"),
    op,
    columns: op === "select" ? selectColumns(items, at) : valueColumns(links),
    condition: conditionsOf(links),
    line: call.line,
  };
  return found?.detail === undefined ? fact : { ...fact, detail: found.detail };
}

function selectColumns(items: SyntaxNode[], scope: NameScope): string[] {
  const columns = items.map((item) => {
    const text = squash(item.text);
    if (resolveTable(text, scope) !== null) return "*";
    return item.type === "attribute" ? item.childForFieldName("attribute")!.text : text;
  });
  return unique(columns);
}

/** Column names given to `.values(...)`: keyword names, dict keys (also in a list of dicts); "?" when the argument is unreadable. */
function valueColumns(links: ChainLink[]): string[] {
  const columns: string[] = [];
  for (const link of links.filter((l) => l.name === "values")) {
    for (const arg of link.args) {
      columns.push(...argumentColumns(arg).map((column) => (link.guard === undefined ? column : `[${link.guard}] ${column}`)));
    }
  }
  return unique(columns);
}

function argumentColumns(arg: SyntaxNode): string[] {
  if (arg.type === "keyword_argument") return [arg.childForFieldName("name")!.text];
  if (arg.type === "dictionary_splat") return [squash(arg.text)];
  if (arg.type === "dictionary") return dictionaryKeys(arg);
  if (arg.type === "list") return arg.namedChildren.flatMap((element) => (element.type === "dictionary" ? dictionaryKeys(element) : ["?"]));
  return ["?"];
}

function dictionaryKeys(dictionary: SyntaxNode): string[] {
  return dictionary.namedChildren
    .filter((pair) => pair.type === "pair")
    .map((pair) => squash(pair.childForFieldName("key")!.text))
    .map((key) => literalValue(key) ?? key);
}

const CONDITION_METHODS = new Set(["where", "filter", "filter_by"]);
const METHOD_PREFIXES: Record<string, string> = { order_by: "order by", group_by: "group by" };

/** Each `.where`/`.filter`/`.filter_by` argument, then every other chained method as `<method> <arguments>`, so nothing is hidden. */
function conditionsOf(links: ChainLink[]): string[] {
  const marked = (link: ChainLink, text: string): string => (link.guard === undefined ? text : `[${link.guard}] ${text}`);
  const filters = links.filter((l) => CONDITION_METHODS.has(l.name)).flatMap((l) => l.args.map((a) => marked(l, argumentText(a))));
  const others = links
    .filter((l) => !CONDITION_METHODS.has(l.name) && l.name !== "values")
    .map((l) => marked(l, [METHOD_PREFIXES[l.name] ?? l.name, l.args.map(argumentText).join(", ")].filter(Boolean).join(" ")));
  return [...filters, ...others];
}

// ---- table names ----

/** A table name, with why it is "unknown" when the name may be one of several models. */
interface TableRef {
  table: string;
  detail?: string;
  /** The expression is a `Table(...)` object, not a model class: it has `select()`, `insert()`, `update()` and `delete()`. */
  isCore?: boolean;
}

/** Where a name is read: a place in the unit, or the module level of the file that defines a value. */
interface NameScope {
  file: string;
  imports: ImportFact[];
  models: ModelIndex;
  /** The place in the unit; null at the module level of another definition. */
  use: { node: SyntaxNode; scope: Scope } | null;
}

const scopeAt = (node: SyntaxNode, scope: Scope): NameScope => ({
  file: scope.unit.file,
  imports: scope.ctx.file.imports,
  models: scope.models,
  use: { node, scope },
});
const moduleScope = (file: string, models: ModelIndex): NameScope => ({ file, imports: [], models, use: null });

/** The table an expression names, or one level up when it names a column (`Model.col`, `self.table.col`). */
function tableOf(expression: string, scope: NameScope): TableRef | null {
  const direct = resolveTable(expression, scope);
  if (direct !== null || !expression.includes(".")) return direct;
  // `T.c.id` and `T.columns.id` are columns of a `Table(...)`.
  const owner = expression.slice(0, expression.lastIndexOf(".")).replace(/\.(c|columns)$/, "");
  return resolveTable(owner, scope);
}

/** The first table named inside a call or comparison: `func.count(T.c.id)`, `T.join(U, ...)`. */
function tableInside(node: SyntaxNode, scope: NameScope): TableRef[] {
  if (node.type === "string" || node.type === "keyword_argument") return [];
  if (node.type === "attribute" || node.type === "identifier") {
    const table = tableOf(squash(node.text), scope);
    if (table !== null) return [table];
  }
  for (const child of node.namedChildren) {
    const found = tableInside(child, scope);
    if (found.length > 0) return found;
  }
  return [];
}

function resolveTable(expression: string, scope: NameScope, depth = 0): TableRef | null {
  if (depth > MAX_ALIAS_DEPTH) return null;
  const literal = literalValue(expression);
  if (literal !== null) return { table: literal };
  const aliased = /^(?:(.*)\.alias\(.*\)|(?:\w+\.)*aliased\(([\w.]+).*\))$/.exec(expression);
  if (aliased) return resolveTable(aliased[1] ?? aliased[2]!, scope, depth + 1);
  const selfAttribute = /^(?:self|cls)\.(\w+)$/.exec(expression)?.[1];
  if (selfAttribute !== undefined) {
    const value = scope.use && attributeValue(scope.use.scope, selfAttribute);
    return value ? resolveTable(value, { ...scope, use: null, imports: scope.imports }, depth + 1) : null;
  }
  const model = /^(.*)\.__table__$/.exec(expression)?.[1];
  if (model !== undefined) {
    const table = resolveTable(model, scope, depth + 1);
    return table && { ...table, isCore: table.table !== "unknown" };
  }
  const defined = /^(?:\w+\.)*Table\(\s*([^,()]+?)\s*,/.exec(expression)?.[1];
  if (defined !== undefined) {
    const name = literalValue(defined) ?? literalValue(scope.models.valueOf(scope.file, defined, scope.imports)?.text ?? "");
    return name === null ? null : { table: name, isCore: true };
  }
  return DOTTED_NAME.test(expression) ? resolveName(expression, scope, depth) : null;
}

/** A local bound to one table, a model class (read through the file's imports), or a `Table("name", ...)` variable of any file. */
function resolveName(expression: string, scope: NameScope, depth: number): TableRef | null {
  const [root, ...rest] = expression.split(".") as [string, ...string[]];
  if (scope.use && scope.use.scope.unit.kind !== "module") {
    const { node, scope: unitScope } = scope.use;
    const values = valuesAt(unitScope.unit, root, node);
    const [value] = values;
    if (value !== undefined) {
      // Read at its own assignment's place would be exact; `t = t.alias()` is stopped by the depth limit.
      return values.length === 1 ? resolveTable([value, ...rest].join("."), scope, depth + 1) : null;
    }
    if (parametersOf(unitScope.unit).some((parameter) => parameterName(parameter) === root)) return null;
  }
  const model = scope.models.tableOf(scope.file, expression, scope.imports);
  if (model?.kind === "table") return { table: model.table };
  if (model?.kind === "ambiguous") {
    const candidates = model.candidates.map((candidate) => `${candidate.model} (${candidate.table})`).join(", ");
    return { table: "unknown", detail: `table is one of: ${candidates}` };
  }
  const bound = scope.models.valueOf(scope.file, expression, scope.imports);
  // A plain string variable is a name, not a table object; `table = "bots"` on a class is read by resolveTable.
  if (bound === null || bound.text === expression || literalValue(bound.text) !== null) return null;
  return resolveTable(bound.text, moduleScope(bound.file, scope.models), depth + 1);
}

/** The value of `self.<attribute>`: what the methods assign when that is one value, else the class attribute. */
function attributeValue({ unit, ctx }: Scope, attribute: string): string | null {
  const owner = unit.qualifiedName.split(".").slice(0, -1).join(".");
  const written = (ctx.file.classes.find((cls) => cls.qualifiedName === owner)?.attributeWrites[attribute] ?? []).filter((value) => value !== "None");
  if (written.length > 0) return new Set(written).size === 1 && written[0] !== "" ? written[0]! : null;
  return classAttribute(unit, ctx.file, attribute);
}

/** The text of class attribute `attribute` on the class that holds `unit`, looking through base classes of the same file. */
function classAttribute(unit: Unit, file: FileFacts, attribute: string): string | null {
  const scopes = unit.qualifiedName.split(".").slice(0, -1).reverse();
  for (const className of scopes) {
    const value = attributeOfClass(className, file, attribute, new Set());
    if (value !== null) return value;
  }
  return null;
}

function attributeOfClass(className: string, file: FileFacts, attribute: string, seen: Set<string>): string | null {
  if (seen.has(className)) return null;
  seen.add(className);
  const cls = file.classes.find((c) => c.name === className);
  if (!cls) return null;
  if (cls.attributes[attribute] !== undefined) return cls.attributes[attribute];
  for (const base of cls.bases) {
    const inherited = attributeOfClass(base, file, attribute, seen);
    if (inherited !== null) return inherited;
  }
  return null;
}

// ---- string SQL ----

const SQL_KEYWORD = /^(?:query|sql|statement|operation)=([\s\S]*)$/;

/**
 * `conn.execute("SELECT ...")` and the fetch/scalar family, also through `text(...)`, a local, a class attribute or
 * a module constant of any file. A name that can hold several statements at the call gives each of them.
 */
function stringSqlOps(call: CallFact, scope: Scope): DataOpFact[] {
  const nodes = argumentNodes(call.node);
  const first = nodes[0]?.type === "keyword_argument" ? nodes.map(argumentText).flatMap((arg) => SQL_KEYWORD.exec(arg)?.[1] ?? [])[0] : nodes[0] && squashSource(nodes[0].text);
  if (first === undefined) return [];
  const prepared = preparedOp(first, call, scope);
  if (prepared !== null) return [prepared];
  const ops = sourceTexts(first, call, scope).flatMap((text): DataOpFact[] => {
    const expression = stringExpression(text);
    if (expression === null) return [];
    if (expression.kind === "dynamic") return [{ table: "unknown", op: "dynamic", columns: [], condition: [], line: call.line, statement: text }];
    return readSql(expression.value).map(({ key, ...op }) => ({ ...op, line: call.line, statement: key }));
  });
  return [...new Map(ops.map((op) => [JSON.stringify(op), op])).values()];
}

/** `conn.execute(QUERY)` where a module, here or elsewhere, has `QUERY = T.select().where(...)` or `QUERY = select(T)...`, also as `str(...)`. */
function preparedOp(argument: string, call: CallFact, scope: Scope): DataOpFact | null {
  if (!DOTTED_NAME.test(argument) || /^(self|cls)\./.test(argument) || scope.unit.kind === "module") return null;
  const root = argument.split(".")[0]!;
  if (scope.locals.has(root) || parametersOf(scope.unit).some((parameter) => parameterName(parameter) === root)) return null;
  const bound = scope.models.valueOf(scope.unit.file, argument, scope.ctx.file.imports);
  if (bound === null) return null;
  const module = moduleScope(bound.file, scope.models);
  const onTable = /^(?:str)?\(? ?([\w.]+?) ?\.(select|insert|update|delete)\(/.exec(bound.text);
  const onFunction = onTable ? null : /^(?:str)?\(? ?(?:\w+\.)*(select|insert|update|delete)\( ?\[? ?([\w.]+)/.exec(bound.text);
  const table = onTable ? resolveTable(onTable[1]!, module) : onFunction ? tableOf(onFunction[2]!, module) : null;
  const op = onTable?.[2] ?? onFunction?.[1];
  if (table === null || op === undefined || !isStatementOp(op) || (onTable && !table.isCore)) return null;
  return { table: table.table, op, columns: [], condition: [`statement ${argument}`], line: call.line, statement: bound.text };
}

/** The texts an argument stands for: the argument itself, or what its name was bound to where the call runs. */
function sourceTexts(argument: string, call: CallFact, scope: Scope, depth = 0): string[] {
  const text = unwrapText(argument);
  // `QUERY.format(...)`, `QUERY % x`: built at run time, from a text that can still be read and compared.
  const built = /^(\w+(?:\.\w+)*?)(\.format\(.*| ?[%+] ?.*)$/.exec(text);
  if (built && depth <= MAX_ALIAS_DEPTH) {
    return sourceTexts(built[1]!, call, scope, depth + 1).flatMap((value) => (stringExpression(value) === null ? [] : [`${value} ${built[2]!.trim()}`]));
  }
  if (!DOTTED_NAME.test(text) || depth > MAX_ALIAS_DEPTH) return [text];
  const follow = (value: string): string[] => (value === argument ? [value] : sourceTexts(value, call, scope, depth + 1));
  const attribute = /^(?:self|cls)\.(\w+)$/.exec(text)?.[1];
  if (attribute !== undefined) {
    const value = attributeValue(scope, attribute);
    return value === null ? [] : follow(value);
  }
  if (!text.includes(".") && scope.unit.kind !== "module") {
    const values = valuesAt(scope.unit, text, call.node);
    if (values.length > 0) return values.flatMap(follow);
    if (parametersOf(scope.unit).some((parameter) => parameterName(parameter) === text)) return [];
  }
  const bound = scope.models.valueOf(scope.unit.file, text, scope.ctx.file.imports);
  return bound === null ? [] : [unwrapText(bound.text)];
}

/** Module-level `NAME = "SELECT ..."` and `NAME = build("SELECT ...")`: SQL that may be run where no rule sees it. */
export function extractSqlTexts(tree: Tree): SqlTextFact[] {
  return tree.rootNode.namedChildren.flatMap((statement) => {
    const assignment = statement.type === "expression_statement" ? statement.namedChildren[0] : undefined;
    const name = assignment?.type === "assignment" ? assignment.childForFieldName("left") : null;
    const value = assignment?.childForFieldName("right");
    if (name?.type !== "identifier" || !value) return [];
    const ops = stringsIn(value).flatMap((node) => {
      const text = literalValue(squashSource(node.text));
      return (text === null ? [] : readSql(text)).map(({ key, ...op }) => ({ ...op, line: name.startPosition.row + 1, statement: key }));
    });
    return ops.length === 0 ? [] : [{ name: name.text, ops }];
  });
}

/** String literals in an expression; adjacent ones are one text. */
function stringsIn(node: SyntaxNode): SyntaxNode[] {
  if (node.type === "string" || node.type === "concatenated_string") return [node];
  return node.namedChildren.flatMap(stringsIn);
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}
