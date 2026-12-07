// Reads SQL text: which tables a statement reads or writes, with which columns and clauses, and what a DDL
// statement changes in a table's structure. Works on plain text; it knows nothing of Python or syntax trees.
import type { DataOp } from "../../report.js";

/** One read or write a SQL text makes. */
export interface SqlOp {
  op: Exclude<DataOp, "dynamic">;
  /** "unknown" when the statement names no table. */
  table: string;
  columns: string[];
  /** The WHERE clause first, then every other clause as written, so nothing is hidden. */
  condition: string[];
  /** The whole statement with layout, comments and letter case taken out: equal keys mean equal SQL. */
  key: string;
}

/** One structure change a DDL statement makes. */
export interface DdlChange {
  op: string;
  table: string;
  column: string | null;
  index: string | null;
  nullable: boolean | null;
  detail: string | null;
}

interface Token {
  text: string;
  /** Lower-case text for keywords and names; quoted text and parameters as written. */
  key: string;
  start: number;
  end: number;
}

/** A statement, or a part of one: its tokens and the text they point into. */
interface Part {
  sql: string;
  tokens: Token[];
}

// In order: comments; quoted text (doubled quotes inside); dollar-quoted bodies; `%(name)s`, `:name`, `$1`, `%s`; a `{part}` filled in later; names; `::` and the like.
const TOKEN =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"(?:\.(?:"[^"]*"|[\w$]+))*|\$(\w*)\$[\s\S]*?\$\1\$|%\(\w+\)s|%s|\$\d+|:[A-Za-z_]\w*|\{[^{}\n]*\}|[\w]+(?:\.(?:"[^"]*"|[\w$]+|\*))*|::|[<>!=|]+|\S/g;
const PARAMETER = /^(%\(\w+\)s|%s|\$\d+|:[A-Za-z_]\w*|\?)$/;

function tokensOf(sql: string): Token[] {
  const tokens: Token[] = [];
  for (const match of sql.matchAll(TOKEN)) {
    const text = match[0];
    if (text.startsWith("--") || text.startsWith("/*")) continue;
    const key = /^['"$%:]/.test(text) ? text : text.toLowerCase();
    tokens.push({ text, key, start: match.index, end: match.index + text.length });
  }
  return tokens;
}

const textOf = ({ sql, tokens }: Part): string =>
  tokens.length === 0 ? "" : sql.slice(tokens[0]!.start, tokens.at(-1)!.end).replace(/(^|\s)--[^\n]*(\n|$)/g, " ").replace(/\s+/g, " ").trim();
const keyOf = (part: Part): string => part.tokens.map((token) => token.key).join(" ");
const within = (part: Part, from: number, to?: number): Part => ({ sql: part.sql, tokens: part.tokens.slice(from, to) });

/** Position after the parenthesis that closes the one at `open`. */
function closing(tokens: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i]!.key === "(") depth++;
    else if (tokens[i]!.key === ")" && --depth === 0) return i + 1;
  }
  return tokens.length;
}

/** The parts between top-level `separator` tokens; empty parts are left out. */
function splitAt(part: Part, separator: string): Part[] {
  const parts: Part[] = [];
  let from = 0;
  for (let i = 0; i < part.tokens.length; i++) {
    if (part.tokens[i]!.key === "(") i = closing(part.tokens, i) - 1;
    else if (part.tokens[i]!.key === separator) {
      parts.push(within(part, from, i));
      from = i + 1;
    }
  }
  parts.push(within(part, from));
  return parts.filter(({ tokens }) => tokens.length > 0);
}

/** `\n`, `\t`, quotes and line continuations as the Python literal means them. */
function unescaped(sql: string): string {
  return sql.replace(/\\(?:([nrt])|(['"\\])|\s)/g, (_all, space: string | undefined, quoted: string | undefined) => (space ? "\n" : (quoted ?? " ")));
}

function statements(sql: string): Part[] {
  const text = unescaped(sql);
  return splitAt({ sql: text, tokens: tokensOf(text) }, ";");
}

/** Every read and write in a SQL text, in order; [] when it has none (DDL, SET, text that is no SQL). */
export function readSql(sql: string): SqlOp[] {
  return statements(sql).flatMap((statement) => readStatement(statement));
}

function readStatement(statement: Part): SqlOp[] {
  let part = statement;
  if (part.tokens[0]?.key === "explain") part = within(part, part.tokens.findIndex((t, i) => i > 0 && ["with", ...MAIN_WORDS].includes(t.key)));
  // `(SELECT ...) UNION (SELECT ...)`: the first one names the table, the key covers all.
  while (part.tokens[0]?.key === "(") part = within(part, 1);
  if (part.tokens[0]?.key === "with") return readWith(part);
  const op = readMain(part);
  return op === null ? [] : [{ ...op, key: keyOf(statement) }];
}

const MAIN_WORDS = ["select", "insert", "update", "delete", "truncate"];

/**
 * `WITH x AS (...) <statement>`: the statement after the WITH list is what it does. A WITH query that writes, or
 * reads a table of its own, is an operation of its own; any other one is a clause of the main statement.
 */
function readWith(part: Part): SqlOp[] {
  const queries: Array<{ name: string; text: string; key: string; ops: SqlOp[] }> = [];
  let at = part.tokens[1]?.key === "recursive" ? 2 : 1;
  while (at < part.tokens.length) {
    const start = at;
    const name = part.tokens[at]!.key;
    let open = at + 1;
    while (open < part.tokens.length && part.tokens[open]!.key !== "as") open = part.tokens[open]!.key === "(" ? closing(part.tokens, open) : open + 1;
    while (open < part.tokens.length && part.tokens[open]!.key !== "(") open++;
    const end = closing(part.tokens, open);
    const whole = within(part, start, end);
    queries.push({ name, text: textOf(whole), key: keyOf(whole), ops: readStatement(within(part, open + 1, end - 1)) });
    at = end;
    if (part.tokens[at]?.key !== ",") break;
    at++;
  }
  const main = readMain(within(part, at));
  if (main === null) return queries.flatMap((query) => query.ops);
  const named = new Map(queries.map((query) => [query.name, query]));
  const realTable = (name: string, depth = 0): string => {
    const query = named.get(name.toLowerCase());
    if (query === undefined || depth > queries.length) return name;
    return query.ops.length === 0 ? "unknown" : realTable(query.ops[0]!.table, depth + 1);
  };
  const table = realTable(main.table);
  const isOwn = (op: SqlOp): boolean => op.op !== "select" || (op.table !== "unknown" && op.table !== table && !named.has(op.table.toLowerCase()));
  const clauses = queries.filter((query) => !query.ops.some(isOwn));
  return [
    ...queries.flatMap((query) => query.ops.filter(isOwn)),
    {
      ...main,
      table,
      condition: [...main.condition, ...clauses.map((query) => `with ${query.text}`)],
      key: [...clauses.map((query) => query.key), main.key].join(" , "),
    },
  ];
}

const CLAUSE_STARTS = new Set([
  "from", "where", "group", "order", "having", "limit", "offset", "fetch", "for", "window", "returning", "set", "values", "using",
  "join", "left", "right", "inner", "full", "cross", "natural", "union", "intersect", "except", "select", "default",
]);
/** After these the rest is another query: kept as one clause. */
const REST = new Set(["union", "intersect", "except", "select"]);
const JOINS = new Set(["join", "left", "right", "inner", "full", "cross", "natural"]);

interface Clause {
  word: string;
  /** With its keyword. */
  part: Part;
}

/** The clauses of a statement after its first `from` tokens. */
function clausesOf(part: Part, from: number): Clause[] {
  const starts: number[] = [];
  for (let i = from; i < part.tokens.length; i++) {
    const { key } = part.tokens[i]!;
    const next = part.tokens[i + 1]?.key;
    if (key === "(") {
      i = closing(part.tokens, i) - 1;
      continue;
    }
    const isConflict = key === "on" && (next === "conflict" || next === "duplicate");
    // `left(name, 3)` is a function; a join word after another one is the same join; `IS DISTINCT FROM` is a comparison.
    const isFunction = (key === "left" || key === "right") && next === "(";
    const continuesJoin = JOINS.has(key) && JOINS.has(part.tokens[i - 1]?.key ?? "");
    const isComparison = key === "from" && part.tokens[i - 1]?.key === "distinct" && i - 1 > from;
    const joinUsing = key === "using" && starts.length > 0 && JOINS.has(part.tokens[starts.at(-1)!]!.key);
    const inConflict = starts.length > 0 && part.tokens[starts.at(-1)!]!.key === "on" && key !== "returning";
    if (!isConflict && (!CLAUSE_STARTS.has(key) || isFunction || continuesJoin || isComparison || joinUsing || inConflict)) continue;
    starts.push(i);
    if (REST.has(key)) break;
  }
  return starts.map((start, n) => ({ word: part.tokens[start]!.key, part: within(part, start, starts[n + 1]) }));
}

function readMain(part: Part): SqlOp | null {
  const { tokens } = part;
  const word = tokens[0]?.key;
  const key = keyOf(part);
  if (word === "select" && tokens.length > 1) return { ...readSelect(part), key };
  if (word === "insert" && tokens[1]?.key === "into") return { ...readInsert(part), key };
  if (word === "update") return readUpdate(part, key);
  if (word === "delete" && tokens[1]?.key === "from") {
    const table = tableAt(tokens, 2);
    return { op: "delete", table: table ?? "unknown", columns: [], condition: conditions(clausesOf(part, 2)), key };
  }
  if (word === "truncate") return { op: "delete", table: tableAt(tokens, tokens[1]?.key === "table" ? 2 : 1) ?? "unknown", columns: [], condition: ["truncate"], key };
  return null;
}

function readSelect(part: Part): Omit<SqlOp, "key"> {
  const clauses = clausesOf(part, 1);
  const firstClause = clauses[0] ? part.tokens.indexOf(clauses[0].part.tokens[0]!) : part.tokens.length;
  let from = 1;
  const condition: string[] = [];
  if (part.tokens[1]?.key === "distinct") {
    from = part.tokens[2]?.key === "on" ? closing(part.tokens, 3) : 2;
    condition.push(textOf(within(part, 1, from)).toLowerCase());
  } else if (part.tokens[1]?.key === "all") from = 2;
  const columns = splitAt(within(part, from, firstClause), ",").map(textOf);
  const sources = clauses.filter(({ word }) => word === "from" || JOINS.has(word));
  const table = sources.map(({ part: source }) => sourceTable(source)).find((name) => name !== null) ?? nestedTable(part) ?? "unknown";
  return { op: "select", table, columns, condition: [...conditions(clauses, table), ...condition] };
}

/** The first table a FROM or JOIN clause names; null for functions and for text that is no name. */
function sourceTable(clause: Part): string | null {
  const start = clause.tokens.findIndex(({ key }) => key === "from" || key === "join") + 1;
  for (const item of splitAt(within(clause, start), ",")) {
    const table = item.tokens[0]?.key === "(" ? nestedTable(item) : tableAt(item.tokens, 0);
    if (table !== null) return table;
  }
  return null;
}

/** The table of the first `(SELECT ...)` inside, as in `SELECT EXISTS (SELECT 1 FROM bots)`. */
function nestedTable(part: Part): string | null {
  for (let i = 0; i + 1 < part.tokens.length; i++) {
    if (part.tokens[i]!.key !== "(" || part.tokens[i + 1]!.key !== "select") continue;
    const { table } = readSelect(within(part, i + 1, closing(part.tokens, i) - 1));
    if (table !== "unknown") return table;
  }
  return null;
}

/** The table name at `at`, without quotes; null for a function call such as `unnest(...)`, a parameter or a symbol. */
function tableAt(tokens: Token[], at: number): string | null {
  let i = at;
  while (tokens[i]?.key === "only" || tokens[i]?.key === "lateral" || (tokens[i]?.key === "if" || tokens[i]?.key === "not" || tokens[i]?.key === "exists")) i++;
  const token = tokens[i];
  if (!token || !/^["A-Za-z_]/.test(token.text) || tokens[i + 1]?.key === "(") return null;
  return unquoted(token.text);
}

function readInsert(part: Part): Omit<SqlOp, "key"> {
  const { tokens } = part;
  const name = tokens[2] && /^["A-Za-z_]/.test(tokens[2].text) ? unquoted(tokens[2].text) : "unknown";
  let at = 3;
  if (tokens[at]?.key === "as") at += 2;
  let columns: string[] = [];
  if (tokens[at]?.key === "(" && tokens[at + 1]?.key !== "select") {
    const end = closing(tokens, at);
    columns = splitAt(within(part, at + 1, end - 1), ",").map(textOf);
    at = end;
  }
  const clauses = clausesOf(part, at).filter(({ word, part: clause }) => word !== "values" || !clause.tokens.slice(1).every((t) => PARAMETER.test(t.text) || /^[(),]$/.test(t.text)));
  return { op: "insert", table: name, columns, condition: conditions(clauses) };
}

function readUpdate(part: Part, key: string): SqlOp | null {
  const clauses = clausesOf(part, 1);
  const set = clauses.find(({ word }) => word === "set");
  if (!set) return null; // `update the record` is a sentence, `FOR UPDATE` never starts a statement
  const columns = splitAt(within(set.part, 1), ",").map(assignedColumn);
  const others = clauses.filter((clause) => clause !== set);
  return { op: "update", table: tableAt(part.tokens, 1) ?? "unknown", columns, condition: conditions(others), key };
}

/** `status` for `status = %s`; the whole assignment when the statement itself gives the value. */
function assignedColumn(assignment: Part): string {
  const { tokens } = assignment;
  const isParameter = tokens.length === 3 && tokens[1]!.key === "=" && PARAMETER.test(tokens[2]!.text);
  return isParameter ? tokens[0]!.text.replace(/"/g, "") : textOf(assignment);
}

/** The WHERE clause without its keyword, then the others as written; a plain `FROM <table>` is already told. */
function conditions(clauses: Clause[], table?: string): string[] {
  const where = clauses.filter(({ word }) => word === "where").map(({ part }) => textOf(within(part, 1)));
  const others = clauses.filter(({ word, part }) => {
    if (word === "where") return false;
    return !(word === "from" && table !== undefined && bare(part.tokens[1]) === table && part.tokens.length <= 4 && part.tokens.every(({ text }) => /^["\w]/.test(text)));
  });
  return [...where, ...others.map(({ part }) => textOf(part))];
}

// ---- structure changes ----

const NO_FIELDS = { column: null, index: null, nullable: null, detail: null };

/** What each statement of a migration's SQL changes; a statement that is no known DDL gives one `execute` entry. */
export function readMigrationSql(sql: string): DdlChange[] {
  const parts = statements(sql);
  return parts.flatMap((part) => {
    const ddl = readDdl(part);
    if (ddl.length > 0) return ddl;
    const detail = textOf(part);
    const ops = readStatement(part);
    return [{ ...NO_FIELDS, op: "execute", table: ops.at(-1)?.table ?? "unknown", detail }];
  });
}

/** Position of the first token at or after `at` that is no `IF [NOT] EXISTS`, `ONLY` or `CONCURRENTLY`. */
function afterOptions(tokens: Token[], at: number): number {
  let i = at;
  while (["if", "not", "exists", "only", "concurrently"].includes(tokens[i]?.key ?? "")) i++;
  return i;
}

/** A name without quotes, and without the schema every PostgreSQL name is in by default. */
const unquoted = (name: string): string => name.replace(/"/g, "").replace(/^public\./i, "");
const bare = (token: Token | undefined): string => (token ? unquoted(token.text) : "unknown");

function readDdl(part: Part): DdlChange[] {
  const { tokens } = part;
  const [verb] = tokens.map((token) => token.key);
  if (verb === "truncate") return [{ ...NO_FIELDS, op: "truncate_table", table: bare(tokens[afterOptions(tokens, tokens[1]?.key === "table" ? 2 : 1)]) }];
  const object = tokens.slice(1, 4).findIndex(({ key }) => key === "table" || key === "index") + 1;
  if (object === 0 || !["create", "alter", "drop"].includes(verb ?? "")) return [];
  const at = afterOptions(tokens, object + 1);
  if (tokens[object]!.key === "index") return indexChange(part, verb!, at);
  if (verb === "create") return [{ ...NO_FIELDS, op: "create_table", table: bare(tokens[at]), detail: textOf(within(part, at + 1)) || null }];
  if (verb === "drop") {
    return splitAt(within(part, at), ",").map((item) => ({ ...NO_FIELDS, op: "drop_table", table: bare(item.tokens[0]), detail: textOf(within(item, 1)) || null }));
  }
  return splitAt(within(part, at + 1), ",").map((action) => ({ ...NO_FIELDS, table: bare(tokens[at]), ...alterAction(action) }));
}

function indexChange(part: Part, verb: string, at: number): DdlChange[] {
  const { tokens } = part;
  if (verb === "drop") return [{ ...NO_FIELDS, op: "drop_index", table: "unknown", index: bare(tokens[at]) }];
  if (verb !== "create") return [];
  const on = tokens.findIndex((token, i) => i >= at && token.key === "on");
  if (on < 0) return [];
  const table = afterOptions(tokens, on + 1);
  const unique = tokens[1]?.key === "unique" ? "unique " : "";
  return [{ ...NO_FIELDS, op: "create_index", table: bare(tokens[table]), index: on > at ? bare(tokens[at]) : null, detail: `${unique}${textOf(within(part, table + 1))}` || null }];
}

const NOT_A_COLUMN = new Set(["constraint", "primary", "unique", "foreign", "check", "exclude", "index", "key", "partition"]);

/** One action of ALTER TABLE: `ADD COLUMN a int`, `DROP CONSTRAINT c`, `ALTER COLUMN a SET NOT NULL`, `RENAME TO b`. */
function alterAction(action: Part): Partial<DdlChange> & { op: string } {
  const { tokens } = action;
  const verb = tokens[0]?.key;
  const object = tokens[1]?.key ?? "";
  const other = { op: "alter_table", detail: textOf(action) };
  if (verb === "rename") {
    if (object === "to") return { op: "rename_table", detail: `renamed to ${bare(tokens[2])}` };
    const at = object === "column" ? 2 : 1;
    return tokens[at + 1]?.key === "to" ? { op: "rename_column", column: bare(tokens[at]), detail: `renamed to ${bare(tokens[at + 2])}` } : other;
  }
  if (verb !== "add" && verb !== "drop" && verb !== "alter") return other;
  if (NOT_A_COLUMN.has(object)) return object === "constraint" && verb !== "alter" ? { op: `${verb}_constraint`, detail: textOf(within(action, 2)) } : other;
  const at = afterOptions(tokens, object === "column" ? 2 : 1);
  if (!tokens[at]) return other;
  const rest = within(action, at + 1);
  const text = keyOf(rest);
  const nullable = /\bdrop not null\b/.test(text) ? true : /\bnot null\b/.test(text) ? false : null;
  return { op: `${verb}_column`, column: bare(tokens[at]), nullable, detail: textOf(rest) || null };
}

// ---- SQL in Python source ----

/** What a piece of source text is when it is made of string literals: their joined value, or "dynamic" when built at run time. */
export type StringExpression = { kind: "literal"; value: string } | { kind: "dynamic" };

const STRING_START = /^([A-Za-z]{0,2})("""|'''|"|')/;

/**
 * Reads `text` as one or more adjacent string literals, optionally followed by `% x`, `+ x` or `.format(...)`.
 * Returns null when `text` does not start with a string literal.
 */
export function stringExpression(text: string): StringExpression | null {
  let rest = text.trim().replace(/^\(\s*(?=[A-Za-z]{0,2}["'])/, "");
  const values: string[] = [];
  let interpolated = false;
  for (;;) {
    const start = STRING_START.exec(rest);
    if (!start) break;
    const [opening, prefix, quote] = start;
    const isRaw = prefix!.toLowerCase().includes("r");
    let end = opening.length;
    while (end < rest.length && !rest.startsWith(quote!, end)) end += !isRaw && rest[end] === "\\" ? 2 : 1;
    if (end >= rest.length) return null; // unterminated: not a plain literal
    values.push(rest.slice(opening.length, end));
    interpolated ||= prefix!.toLowerCase().includes("f");
    rest = rest.slice(end + quote!.length).trimStart();
  }
  if (values.length === 0) return null;
  if (interpolated || /^\)?\s*(%|\+|\.format\()/.test(rest)) return { kind: "dynamic" };
  return { kind: "literal", value: values.join("") };
}

/** The value of a plain string literal, else null. */
export function literalValue(text: string): string | null {
  const parsed = stringExpression(text);
  return parsed?.kind === "literal" ? parsed.value : null;
}

/** `text("...")` and `sa.text("...")` give the inner expression; anything else is returned unchanged. */
export function unwrapText(expression: string): string {
  return /^(?:\w+\.)*text\(([\s\S]*)\)$/.exec(expression)?.[1]!.trim() ?? expression;
}

/**
 * Source text on one line, for text that may hold SQL: `-- comments` are taken out of triple-quoted strings first,
 * because without its line end a comment would swallow the rest of the statement.
 */
export function squashSource(text: string): string {
  const plain = /"""|'''/.test(text) ? text.replace(/(^|\s|["'])--[^\n]*\n/g, "$1\n") : text;
  return plain.replace(/\s+/g, " ").trim();
}
