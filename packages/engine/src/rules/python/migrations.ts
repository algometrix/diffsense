// Structure facts: Alembic migrations (what changes in a table's structure) and the tables a file defines
// (`Table("name", ...)` and classes with `__tablename__`) with their columns.
import type { SyntaxNode, Tree } from "../../parse.js";
import type { MigrationFact, TableFact } from "../../rulepack.js";
import { argumentText, squash, walkOwnCode } from "./calls.js";
import { literalValue, readMigrationSql, stringExpression, unwrapText } from "./sql.js";

/** Methods that send a statement: DB-API cursors, SQLAlchemy connections, asyncpg and the `databases` library. */
export const EXECUTE_NAMES = new Set([
  "execute", "executemany", "execute_many", "fetch", "fetchrow", "fetchval", "fetchone", "fetchall",
  "fetch_one", "fetch_all", "fetch_val", "iterate", "scalar", "scalars",
]);
const NOT_A_CHANGE = new Set(["batch_alter_table", "get_bind", "f"]);
/** Constraint operations: the table is the second positional argument (or this keyword), the first is the constraint name. */
const CONSTRAINT_TABLE_KEYWORDS: Record<string, string> = {
  create_foreign_key: "source_table",
  drop_constraint: "table_name",
  create_unique_constraint: "table_name",
  create_check_constraint: "table_name",
  create_primary_key: "table_name",
};

interface OpArguments {
  positional: SyntaxNode[];
  keywords: Map<string, SyntaxNode>;
}

type MigrationFields = Partial<MigrationFact> & Pick<MigrationFact, "table" | "op" | "line">;

/** Facts from the calls to `op.<name>(...)` inside the top-level `def upgrade()` of an Alembic migration. */
export function extractMigrations(tree: Tree, _file: string): MigrationFact[] {
  const upgrade = tree.rootNode.namedChildren.find(
    (node) => node.type === "function_definition" && node.childForFieldName("name")?.text === "upgrade",
  );
  const body = upgrade?.childForFieldName("body");
  if (!body) return [];
  const batchTables = batchAlterTables(body);
  const binds = bindAliases(body);
  const facts: MigrationFact[] = [];
  walkOwnCode(body, (node) => {
    if (node.type !== "call") return;
    const callee = node.childForFieldName("function");
    if (callee?.type !== "attribute") return;
    const receiver = callee.childForFieldName("object")!.text;
    const name = callee.childForFieldName("attribute")!.text;
    const batchTable = batchTables.get(receiver);
    const isBind = binds.has(receiver) || squash(receiver) === "op.get_bind()";
    const isOperation = (receiver === "op" && !NOT_A_CHANGE.has(name)) || (isBind && EXECUTE_NAMES.has(name)) || batchTable !== undefined;
    if (!isOperation) return;
    for (const values of loopValues(node)) facts.push(...migrationFacts(name, node, batchTable ?? null, values));
  });
  return facts;
}

/** Local names bound to `op.get_bind()`. */
function bindAliases(body: SyntaxNode): Set<string> {
  const aliases = new Set<string>();
  walkOwnCode(body, (node) => {
    if (node.type !== "assignment") return;
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (left?.type === "identifier" && right && squash(right.text) === "op.get_bind()") aliases.add(left.text);
  });
  return aliases;
}

/** `with op.batch_alter_table("t") as batch_op:` gives batch_op -> "t". */
function batchAlterTables(body: SyntaxNode): Map<string, string> {
  const tables = new Map<string, string>();
  walkOwnCode(body, (node) => {
    if (node.type !== "as_pattern" || node.parent?.type !== "with_item") return;
    const call = node.namedChildren[0];
    const alias = node.childForFieldName("alias")?.namedChildren[0] ?? node.childForFieldName("alias");
    if (call?.type !== "call" || call.childForFieldName("function")?.text !== "op.batch_alter_table" || !alias) return;
    tables.set(alias.text, nameOf(operationArguments(call).positional[0]));
  });
  return tables;
}

/** What the names bound by the loops around a call stand for in one pass: a string, or null when it cannot be read. */
type LoopValues = ReadonlyMap<string, string | null>;
const NO_LOOP: LoopValues = new Map();
/** More passes than this are not listed one by one. */
const MAX_PASSES = 100;

/**
 * One entry per pass of the `for` loops around `call`, when they go over lists of string literals (also held in a
 * module constant). A loop over anything else gives one pass in which its names have no known value.
 */
function loopValues(call: SyntaxNode): LoopValues[] {
  let passes: LoopValues[] = [NO_LOOP];
  for (let node = call.parent; node !== null && node.type !== "function_definition"; node = node.parent) {
    if (node.type !== "for_statement") continue;
    const left = node.childForFieldName("left")!;
    const names = left.type === "identifier" ? [left] : left.namedChildren;
    const rows = listElements(node.childForFieldName("right")!).map((element) => (left.type === "identifier" ? [element] : element.namedChildren));
    const readable = rows.length > 0 && rows.every((row) => row.length === names.length);
    const own = readable
      ? rows.map((row) => new Map(names.map((name, i) => [name.text, literalValue(squash(row[i]!.text))] as const)))
      : [new Map(names.map((name) => [name.text, null] as const))];
    // The inner loop's names win over the same names of an outer one.
    if (own.length * passes.length > MAX_PASSES) return [new Map([...own[0]!.keys(), ...passes[0]!.keys()].map((name) => [name, null]))];
    passes = own.flatMap((outer) => passes.map((inner) => new Map([...outer, ...inner])));
  }
  return passes;
}

/** The elements of a list, tuple or set literal, also one held in a module constant; [] when it cannot be read. */
function listElements(iterable: SyntaxNode): SyntaxNode[] {
  const value = iterable.type === "identifier" ? moduleConstant(iterable) : iterable;
  if (value === null || !["list", "tuple", "set"].includes(value.type)) return [];
  const elements = value.namedChildren.filter((child) => child.type !== "comment");
  return elements.some((element) => element.type === "list_splat") ? [] : elements;
}

function operationArguments(call: SyntaxNode): OpArguments {
  const parsed: OpArguments = { positional: [], keywords: new Map() };
  for (const arg of call.childForFieldName("arguments")?.namedChildren ?? []) {
    if (arg.type === "comment") continue;
    if (arg.type === "keyword_argument") parsed.keywords.set(arg.childForFieldName("name")!.text, arg.childForFieldName("value")!);
    else parsed.positional.push(arg);
  }
  return parsed;
}

/** A name argument as written: the string value of a literal, `op.f("ix")` as "ix", other expressions as source text. */
function nameOf(node: SyntaxNode | undefined, loop: LoopValues = NO_LOOP): string {
  if (!node) return "unknown";
  if (node.type === "identifier") {
    // A loop name is not the name of a column or table; say that its value is not known.
    if (loop.has(node.text)) return loop.get(node.text) ?? `{${node.text}}`;
    return moduleStringConstant(node) ?? node.text;
  }
  if (node.type === "string" && loop.size > 0) return filledIn(node, loop);
  const text = squash(node.text);
  const wrapped = /^op\.f\(([\s\S]*)\)$/.exec(text)?.[1];
  return literalValue(wrapped ?? text) ?? text;
}

/** `f"ix_{name}"` with the loop's value put in; as written when a part of it is not known. */
function filledIn(node: SyntaxNode, loop: LoopValues): string {
  const text = squash(node.text);
  if (!/^[fF]["']/.test(text)) return literalValue(text) ?? text;
  const filled = text.replace(/\{(\w+)\}/g, (whole, name: string) => loop.get(name) ?? whole);
  return filled.includes("{") ? text : (literalValue(filled.slice(1)) ?? text);
}

/**
 * The value of `NAME = "text"` when that is the one module-level binding of the name in this file and the
 * enclosing function does not assign the name itself; null otherwise.
 */
function moduleStringConstant(name: SyntaxNode): string | null {
  const value = moduleConstant(name);
  return value?.type === "string" || value?.type === "concatenated_string" ? literalValue(squash(value.text)) : null;
}

/** The expression of the one module-level binding of a name, under the same rule. */
function moduleConstant(name: SyntaxNode): SyntaxNode | null {
  const values: SyntaxNode[] = [];
  for (const statement of name.tree.rootNode.namedChildren) {
    const assignment = statement.type === "expression_statement" ? statement.namedChildren[0] : null;
    if (assignment?.type !== "assignment" || assignment.childForFieldName("left")?.text !== name.text) continue;
    const value = assignment.childForFieldName("right");
    if (value) values.push(value);
  }
  return values.length !== 1 || assignedInFunction(name) ? null : values[0]!;
}

function assignedInFunction(name: SyntaxNode): boolean {
  let owner = name.parent;
  while (owner !== null && owner.type !== "function_definition") owner = owner.parent;
  const body = owner?.childForFieldName("body");
  if (!body) return false;
  let assigned = false;
  walkOwnCode(body, (node) => {
    if (node.type === "assignment" && node.childForFieldName("left")?.text === name.text) assigned = true;
  });
  return assigned;
}

/** `batchTable` is the table when the call is made through `op.batch_alter_table(...) as batch_op`. */
function migrationFacts(opName: string, call: SyntaxNode, batchTable: string | null, loop: LoopValues): MigrationFact[] {
  const args = operationArguments(call);
  const line = call.startPosition.row + 1;
  if (EXECUTE_NAMES.has(opName)) return executeFacts(opName, args, loop).map((fact) => ({ ...fact, line }));
  const name = (node: SyntaxNode | undefined): string => nameOf(node, loop);
  // Operations that take the table as their first argument; with a batch alias the table is already known.
  const table = batchTable ?? name(args.positional[0] ?? args.keywords.get("table_name"));
  const rest = batchTable === null ? args.positional.slice(1) : args.positional;
  const fields = migrationFields(opName, call, args, rest, table, batchTable, name);
  return [{ column: null, index: null, nullable: null, detail: null, line, ...fields, op: opName }];
}

function migrationFields(
  opName: string,
  call: SyntaxNode,
  args: OpArguments,
  rest: SyntaxNode[],
  table: string,
  batchTable: string | null,
  nameOf: (node: SyntaxNode | undefined) => string,
): Omit<MigrationFields, "op" | "line"> {
  const constraintKeyword = CONSTRAINT_TABLE_KEYWORDS[opName];
  if (constraintKeyword !== undefined) {
    const tableNode = args.keywords.get(constraintKeyword) ?? args.positional[1];
    return { table: batchTable ?? (tableNode ? nameOf(tableNode) : "unknown"), detail: allArguments(call) };
  }
  switch (opName) {
    case "add_column":
      return addColumn(table, rest[0], nameOf);
    case "drop_column":
      return { table, column: nameOf(rest[0] ?? args.keywords.get("column_name")) };
    case "alter_column":
      return { table, column: nameOf(rest[0]), nullable: booleanOf(args.keywords.get("nullable")), detail: keywordText(args) };
    case "create_index": {
      const [name, ...others] = args.positional;
      const columns = batchTable === null ? others[1] : others[0];
      const tableName = batchTable ?? nameOf(others[0]);
      return { table: tableName, index: nameOf(name), detail: indexDetail(columns, args.keywords.get("postgresql_where"), nameOf) };
    }
    case "drop_index": {
      const tableNode = args.keywords.get("table_name") ?? args.positional[1];
      return { table: batchTable ?? (tableNode ? nameOf(tableNode) : "unknown"), index: nameOf(args.positional[0]) };
    }
    case "create_table":
    case "drop_table":
      return { table };
    case "rename_table": {
      const [oldName, newName] = [args.keywords.get("old_table_name") ?? args.positional[0], args.keywords.get("new_table_name") ?? args.positional[1]];
      return { table: oldName ? nameOf(oldName) : "unknown", detail: newName ? `renamed to ${nameOf(newName)}` : null };
    }
    default:
      return { table: batchTable ?? "unknown", detail: allArguments(call) };
  }
}

function allArguments(call: SyntaxNode): string | null {
  const written = argumentNodes(call).map(argumentText);
  return written.length === 0 ? null : written.join(", ");
}

/** `op.execute(...)` and `bind.execute(...)`: what the SQL does, when it is a plain string or a module constant holding one. */
function executeFacts(opName: string, args: OpArguments, loop: LoopValues): Array<Omit<MigrationFact, "line">> {
  const unread = { table: "unknown", op: opName, column: null, index: null, nullable: null, detail: null };
  const sql = args.positional[0] ?? args.keywords.get("sqltext") ?? args.keywords.get("statement");
  if (!sql) return [unread];
  const inner = (node: SyntaxNode): SyntaxNode => (isTextCall(node) ? (operationArguments(node).positional[0] ?? node) : node);
  const argument = inner(sql);
  const constant = argument.type === "identifier" ? moduleConstant(argument) : null;
  const text = sqlValue(constant === null ? argument : inner(constant), loop);
  if (text === null) return [{ ...unread, detail: squash(sql.text) }];
  const changes = readMigrationSql(text);
  return changes.length === 0 ? [{ ...unread, detail: squash(text) }] : changes.map((change) => (change.op === "execute" ? { ...change, op: opName } : change));
}

function sqlValue(node: SyntaxNode, loop: LoopValues): string | null {
  if (node.type === "string" && loop.size > 0 && /^[fF]/.test(node.text)) {
    const filled = filledIn(node, loop);
    return filled === squash(node.text) ? null : filled;
  }
  const parsed = stringExpression(node.text);
  return parsed?.kind === "literal" ? parsed.value : null;
}

const isTextCall = (node: SyntaxNode): boolean => node.type === "call" && /(^|\.)text$/.test(node.childForFieldName("function")!.text);

function addColumn(table: string, column: SyntaxNode | undefined, nameOf: (node: SyntaxNode | undefined) => string): Omit<MigrationFields, "op" | "line"> {
  const isColumnCall = column?.type === "call" && /(^|\.)Column$/.test(column.childForFieldName("function")!.text);
  if (!column || !isColumnCall) return { table, detail: column ? squash(column.text) : null };
  const inner = operationArguments(column);
  return { table, column: nameOf(inner.positional[0]), nullable: booleanOf(inner.keywords.get("nullable")) };
}

function booleanOf(node: SyntaxNode | undefined): boolean | null {
  if (node?.type === "true") return true;
  if (node?.type === "false") return false;
  return null;
}

/** `[shipped_at] where shipped_at IS NOT NULL` for an index on one column with a partial-index condition. */
function indexDetail(columns: SyntaxNode | undefined, where: SyntaxNode | undefined, nameOf: (node: SyntaxNode) => string): string | null {
  const parts: string[] = [];
  if (columns) {
    const names = columns.type === "list" ? columns.namedChildren.map((column) => nameOf(column)).join(", ") : squash(columns.text);
    parts.push(`[${names}]`);
  }
  if (where) parts.push(`where ${whereText(where)}`);
  return parts.length === 0 ? null : parts.join(" ");
}

function whereText(where: SyntaxNode): string {
  const text = squash(where.text);
  return literalValue(unwrapText(text)) ?? text;
}

function keywordText(args: OpArguments): string | null {
  const parts = [...args.keywords].map(([name, value]) => `${name}=${squash(value.text)}`);
  return parts.length === 0 ? null : parts.join(", ");
}

// ---- table definitions ----

/** Every `Table("name", metadata, ...)` at module level and every class with `__tablename__`, with its columns. */
export function extractTables(tree: Tree): TableFact[] {
  const tables: TableFact[] = [];
  const visit = (node: SyntaxNode): void => {
    for (const child of node.namedChildren) {
      if (child.type === "function_definition") continue;
      const table = child.type === "class_definition" ? modelTable(child) : child.type === "call" ? coreTable(child) : null;
      if (table) tables.push(table);
      else visit(child);
    }
  };
  visit(tree.rootNode);
  return tables;
}

function coreTable(call: SyntaxNode): TableFact | null {
  if (!/(^|\.)Table$/.test(call.childForFieldName("function")!.text)) return null;
  const [name, , ...items] = operationArguments(call).positional;
  const table = stringName(name);
  if (table === null) return null;
  const columns = items.flatMap((item) => (item.type === "call" ? [columnOf(item, null, item)] : [])).filter((column) => column !== null);
  return { table, line: call.startPosition.row + 1, columns };
}

function modelTable(definition: SyntaxNode): TableFact | null {
  const assignments = (definition.childForFieldName("body")?.namedChildren ?? []).flatMap((statement) => {
    const assignment = statement.type === "expression_statement" ? statement.namedChildren[0] : undefined;
    const left = assignment?.type === "assignment" ? assignment.childForFieldName("left") : null;
    return left?.type === "identifier" ? [{ name: left.text, assignment: assignment! }] : [];
  });
  const named = assignments.find(({ name }) => name === "__tablename__");
  const table = stringName(named?.assignment.childForFieldName("right") ?? undefined);
  if (table === null) return null;
  const columns = assignments.flatMap(({ name, assignment }) => {
    const value = assignment.childForFieldName("right");
    const type = assignment.childForFieldName("type");
    if (value?.type === "call") return [columnOf(value, name, assignment)];
    // `name: Mapped[str]` alone is a column; with any other value it is not known to be one.
    return value === null && type && /(^|\.)Mapped\[/.test(type.text) ? [{ name, definition: squash(type.text), nullable: null, line: lineOf(assignment) }] : [];
  });
  return { table, line: lineOf(definition), columns: columns.filter((column) => column !== null) };
}

const lineOf = (node: SyntaxNode): number => node.startPosition.row + 1;

/** A string literal or a module constant holding one. */
function stringName(node: SyntaxNode | undefined): string | null {
  if (!node) return null;
  return node.type === "identifier" ? moduleStringConstant(node) : literalValue(squash(node.text));
}

/** `Column("name", ...)`, or `attribute = Column(...)` / `mapped_column(...)` named by its attribute; null for any other call. */
function columnOf(call: SyntaxNode, attribute: string | null, statement: SyntaxNode): TableFact["columns"][number] | null {
  if (!/(^|\.)(Column|mapped_column)$/.test(call.childForFieldName("function")!.text)) return null;
  const args = operationArguments(call);
  const written = stringName(args.positional[0] ?? args.keywords.get("name"));
  const name = written ?? attribute;
  if (name === null) return null;
  const parts = argumentNodes(call).filter((arg) => written === null || arg.id !== args.positional[0]?.id).map(argumentText);
  const type = statement.type === "assignment" ? statement.childForFieldName("type") : null;
  const definition = [...(type ? [squash(type.text)] : []), ...parts].join(", ");
  return { name, definition, nullable: booleanOf(args.keywords.get("nullable")), line: lineOf(statement) };
}

export function argumentNodes(call: SyntaxNode): SyntaxNode[] {
  const list = call.childForFieldName("arguments");
  if (list?.type !== "argument_list") return list ? [list] : [];
  return list.namedChildren.filter((arg) => arg.type !== "comment");
}
