// What the Data view says when SQL, table objects and migrations change, on real temporary repos.
import { describe, expect, test } from "vitest";
import { buildReport, type Report } from "../src/index.js";
import { readSql } from "../src/rules/python/sql.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

async function report(base: Record<string, FileSpec>, head: Record<string, FileSpec>): Promise<Report> {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir, base: "main", head: "feature" });
}

/** "<table> <change> <op> <unit name>" for each use. */
const usesOf = (r: Report): string[] => r.data.flatMap((t) => t.use.map((u) => `${t.table} ${u.change} ${u.op} ${u.unit.split("::")[1]}`));
const structureOf = (r: Report): string[] => r.data.flatMap((t) => t.structure.map((s) => [t.table, s.op, s.column ?? s.index, s.detail].filter(Boolean).join(" | ")));
const run = (...body: string[]): string => lines("def run(cur, session, n):", ...body.map((line) => `    ${line}`));

/** The uses after `run` changes from one body to another, with extra files on both sides. */
async function change(before: string[], after: string[], files: Record<string, string> = {}, head: string[] = []): Promise<Report> {
  return report({ ...files, "m.py": lines(...head) + run(...before) }, { "m.py": lines(...head) + run(...after) });
}

describe("edited SQL text", () => {
  test("a changed WHERE, column list or value shows before and after", async () => {
    const where = await change(['cur.execute("SELECT a FROM bots WHERE id = %s")'], ['cur.execute("SELECT a FROM bots WHERE id = %s AND live")']);
    expect(where.data[0]!.use).toMatchObject([{ change: "changed", condition: ["id = %s AND live"], before: { columns: ["a"], condition: ["id = %s"] } }]);
    const columns = await change(['cur.execute("INSERT INTO bots (a) VALUES (%s)")'], ['cur.execute("INSERT INTO bots (a, b) VALUES (%s, %s)")']);
    expect(columns.data[0]!.use).toMatchObject([{ change: "changed", columns: ["a", "b"], condition: [], before: { columns: ["a"] } }]);
    const set = await change(['cur.execute("UPDATE bots SET a = 1, b = %s WHERE id = 2")'], ['cur.execute("UPDATE bots SET a = 3, b = %s WHERE id = 2")']);
    expect(set.data[0]!.use).toMatchObject([{ columns: ["a = 3", "b"], condition: ["id = 2"], before: { columns: ["a = 1", "b"] } }]);
  });

  test("layout, comments and keyword case are no change", async () => {
    const r = await change(
      ['cur.execute("SELECT a, b FROM bots WHERE id=1")'],
      ['cur.execute("""', "    -- the live ones", "    select a,", "      b", "    from bots  -- update later", "    where id = 1", '""")', "return 1"],
    );
    expect(r.data).toEqual([]);
  });

  test("a part that is in no clause, and text built at run time, show the differing text", async () => {
    const values = await change(['cur.execute("INSERT INTO t (a) VALUES (%(x)s)")'], ['cur.execute("INSERT INTO t (a) VALUES (%(y)s)")']);
    expect(values.data[0]!.use[0]!.condition.join()).toContain("%(y)s");
    expect(values.data[0]!.use[0]!.before!.condition.join()).toContain("%(x)s");
    const built = await change(['cur.execute(f"DELETE FROM t WHERE {n}")'], ['cur.execute(f"DELETE FROM t WHERE {n} AND a")']);
    expect(usesOf(built)).toEqual(["unknown changed dynamic run"]);
    expect(built.data[0]!.use[0]!.condition.join()).toContain("AND a");
  });
});

describe("SQL in a constant", () => {
  const QUERIES = lines('INSERT_X = """', "  INSERT INTO outbox (a)", "  VALUES (%s)", '"""');
  test("a constant of another module is read, by name and through the module", async () => {
    const r = await change(["pass"], ["cur.execute(INSERT_X)", "cur.execute(queries.INSERT_X)"], { "pkg/__init__.py": "", "pkg/queries.py": QUERIES }, [
      "from pkg.queries import INSERT_X", "from pkg import queries",
    ]);
    expect(usesOf(r)).toEqual(["outbox new insert run", "outbox new insert run"]);
  });

  test("changing only the constant shows at the unit that runs it, in the same file or another one", async () => {
    const other = await report(
      { "queries.py": QUERIES, "m.py": lines("from queries import INSERT_X") + run("cur.execute(INSERT_X)"), "tests/test_m.py": lines("from queries import INSERT_X") + run("cur.execute(INSERT_X)") },
      { "queries.py": QUERIES.replace("(a)", "(a, b)") },
    );
    expect(usesOf(other)).toEqual(["outbox changed insert run"]);
    const same = await report({ "m.py": QUERIES + run("cur.execute(INSERT_X)") }, { "m.py": QUERIES.replace("(a)", "(a, b)") + run("cur.execute(INSERT_X)") });
    expect(usesOf(same)).toEqual(["outbox changed insert run"]);
  });

  test("a constant filled in at run time, and a constant that holds a built query", async () => {
    const filled = await report({ "q.py": 'Q = "SELECT a FROM t ORDER BY {x}"\n', "m.py": lines("from q import Q") + run("sql = Q.format(x=n)", "cur.execute(sql)") }, { "q.py": 'Q = "SELECT a FROM t ORDER BY b, {x}"\n' });
    expect(usesOf(filled)).toEqual(["t changed select <module>", "unknown changed dynamic run"]);
    const tables = lines("import sqlalchemy as sa", 'T = sa.Table("bots", sa.MetaData())', "BY_ID = str(T.select().where(T.c.id == 1))");
    const built = await change(["pass"], ["cur.fetch_one(BY_ID)"], { "tables.py": tables }, ["from tables import BY_ID"]);
    expect(usesOf(built)).toEqual(["bots new select run"]);
  });

  test("SQL that goes through a helper shows at the module that holds it", async () => {
    const q = (order: string): string => lines('Q = build("""', `  SELECT a FROM t {where} ORDER BY ${order}`, '""")');
    const r = await report({ "q.py": q("a") }, { "q.py": q("a, b") });
    expect(r.data).toMatchObject([{ table: "t", use: [{ change: "changed", condition: ["FROM t {where}", "ORDER BY a, b"], before: { condition: ["FROM t {where}", "ORDER BY a"] } }] }]);
  });

  test("a parameter with the name of a constant is not the constant", async () => {
    const r = await change(["pass"], ["cur.execute(n)"], {}, ['n = "DELETE FROM bots"']);
    expect(r.data).toEqual([]);
  });
});

test("the `databases` library's methods run queries", async () => {
  const r = await change(['cur.execute("UPDATE t SET a = 1 RETURNING a")'], ['cur.fetch_one(query="UPDATE t SET a = 1 RETURNING a")']);
  expect(r.data).toEqual([]);
});

describe("reading statements", () => {
  const read = (sql: string): string[] => readSql(sql).map((op) => `${op.op} ${op.table}`);
  test("WITH, nested and several statements", () => {
    expect(read("WITH x AS (SELECT id FROM other WHERE a) UPDATE bots SET b = 1 FROM x WHERE bots.id = x.id")).toEqual(["select other", "update bots"]);
    expect(read("WITH gone AS (DELETE FROM a RETURNING *) INSERT INTO b SELECT * FROM gone")).toEqual(["delete a", "insert b"]);
    expect(read("WITH x AS (SELECT id FROM a) SELECT * FROM x")).toEqual(["select a"]);
    expect(read("SELECT EXISTS (SELECT 1 FROM bots WHERE a)")).toEqual(["select bots"]);
    expect(read('SELECT a FROM "public"."bots"')).toEqual(["select bots"]);
    expect(read("UPDATE a SET b = 1; DELETE FROM c")).toEqual(["update a", "delete c"]);
  });

  test("FROM in a function, and functions in FROM, are no tables", () => {
    expect(read("SELECT EXTRACT(EPOCH FROM clock_timestamp())")).toEqual(["select unknown"]);
    expect(read("SELECT TRIM(BOTH 'x' FROM a), SUBSTRING(b FROM 1) FROM bots")).toEqual(["select bots"]);
    expect(read("SELECT * FROM generate_series(1, 3) g JOIN bots ON bots.id = g")).toEqual(["select bots"]);
    expect(read("SELECT a IS DISTINCT FROM b FROM bots")).toEqual(["select bots"]);
  });

  test("text that is no read or write gives nothing", () => {
    for (const text of ["update the record", "delete", "SET LOCAL statement_timeout = 1", "CREATE TRIGGER t AFTER INSERT ON bots EXECUTE FUNCTION f()"]) expect(read(text)).toEqual([]);
  });
});

describe("Table objects", () => {
  const TABLES = lines("import sqlalchemy as sa", 'BOTS = sa.Table("bots", sa.MetaData(), sa.Column("id", sa.Integer), sa.Column("a", sa.String))');
  const IMPORTS = ["import sqlalchemy as sa", "from sqlalchemy import insert, select", "from tables import BOTS"];
  const added = (body: string[], head = IMPORTS) => change(["pass"], body, { "tables.py": TABLES }, head);

  test("builders on an imported table, a local bound to it and a class attribute", async () => {
    const r = await added(["cur.execute(BOTS.update().where(BOTS.c.id == n).values(a=1))", "t = BOTS", "cur.execute(t.delete())"]);
    expect(r.data).toMatchObject([{ table: "bots", use: [{ op: "update", columns: ["a"], condition: ["BOTS.c.id == n"] }, { op: "delete" }] }]);
    expect(r.unrecognised).toEqual([]);
    const repo = (body: string): string => lines("from tables import BOTS", "class R:", "    table = BOTS", "    def __init__(self):", "        self.other = BOTS", "    def go(self):", `        ${body}`);
    const inClass = await report({ "tables.py": TABLES, "r.py": repo("pass") }, { "r.py": repo("return self.table.insert().values(a=1), self.other.select()") });
    expect(usesOf(inClass)).toEqual(["bots new insert R.go", "bots new select R.go"]);
  });

  test("the SQL name of an imported table in select() and insert()", async () => {
    const r = await added(["t = BOTS", "insert(t)", "select([BOTS.c.id])", "select(BOTS)", "select(sa.func.count(BOTS.c.id))"]);
    expect(r.data.map((t) => t.table)).toEqual(["bots"]);
    expect(r.data[0]!.use.map((u) => [u.op, u.columns])).toEqual([["insert", []], ["select", ["id"]], ["select", ["*"]], ["select", ["sa.func.count(BOTS.c.id)"]]]);
  });

  test("a dict or another object with the same methods is no table", async () => {
    const r = await added(["d = {}", "d.update(a=1)", "CACHE.update(a=1)", "n.delete()", "self_like = dict(a=1)", "self_like.update(b=2)"], ["CACHE = {}"]);
    expect(r.data).toEqual([]);
    expect(r.unrecognised.filter((u) => u.reason === "query")).toEqual([]);
  });

  test("changed columns of a Table and of a model are structure changes", async () => {
    const model = (...columns: string[]): string => lines("class U(Base):", '    __tablename__ = "users"', ...columns.map((c) => `    ${c}`));
    const r = await report(
      { "tables.py": TABLES, "u.py": model("id: Mapped[int] = mapped_column(primary_key=True)", "name = Column(String(10))", 'rows: Mapped[list["R"]] = relationship()') },
      {
        "tables.py": TABLES.replace('sa.Column("a", sa.String)', 'sa.Column("b", sa.String, nullable=False)'),
        "u.py": model("id: Mapped[int] = mapped_column(primary_key=True)", "name = Column(String(20))", "age: Mapped[int]", 'rows: Mapped[set["R"]] = relationship()'),
      },
    );
    expect(structureOf(r)).toEqual([
      "bots | column added in code | b | sa.String, nullable=False",
      "bots | column removed in code | a | sa.String",
      "users | column changed in code | name | String(10) -> String(20)",
      "users | column added in code | age | Mapped[int]",
    ]);
  });
});

test("a reused variable gives the statement that reaches each call", async () => {
  const r = await change(["pass"], ['q = "SELECT x FROM a"', "cur.execute(q)", 'q = "UPDATE b SET x = 1"', "cur.execute(q)"]);
  expect(usesOf(r)).toEqual(["a new select run", "b new update run"]);
});

describe("migrations", () => {
  const added = (...source: string[]) => report({ "a.py": "x = 1\n" }, { "versions/1.py": lines(...source) });

  test("DDL in SQL names the operation and the table, also from a constant", async () => {
    const r = await added(
      'UPGRADE = """', "ALTER TABLE bots ADD COLUMN a int NOT NULL, DROP COLUMN b;", "CREATE UNIQUE INDEX CONCURRENTLY ix_a ON bots (a);", '"""',
      "def upgrade():", "    conn = op.get_bind()", "    conn.execute(text(UPGRADE))", '    op.execute("CREATE TABLE IF NOT EXISTS n (id int, b int)")', '    op.execute("DROP TABLE old")',
    );
    expect(structureOf(r)).toEqual([
      "bots | add_column | a | int NOT NULL", "bots | create_index | ix_a | unique (a)", "bots | drop_column | b",
      "n | create_table | (id int, b int)", "old | drop_table",
    ]);
  });

  test("a loop over literals is expanded; any other loop does not invent a column", async () => {
    const literal = await added('COLS = ["a", "b"]', "def upgrade():", "    for name in COLS:", '        op.add_column("t", sa.Column(name, sa.Text()))', '        op.create_index(f"ix_{name}", "t", [name])');
    expect(structureOf(literal)).toEqual(["t | add_column | a", "t | add_column | b", "t | create_index | ix_a | [a]", "t | create_index | ix_b | [b]"]);
    const unknown = await added("def upgrade():", "    for name in columns():", '        op.add_column("t", sa.Column(name, sa.Text()))');
    expect(structureOf(unknown)).toEqual(["t | add_column | {name}"]);
  });

  test("an edited migration lists only what differs", async () => {
    const up = (...ops: string[]): string => lines("def upgrade():", ...ops.map((o) => `    ${o}`));
    const r = await report(
      { "versions/1.py": up('op.drop_column("t", "a")', 'op.drop_column("t", "b")') },
      { "versions/1.py": up("pass", 'op.drop_column("t", "a")', 'op.drop_column("t", "c")') },
    );
    expect(structureOf(r).sort()).toEqual(["t | drop_column | c", "t | no longer drop_column | b"]);
  });
});

test("session.delete of a URL is no query; of an object it is", async () => {
  const http = await change(["pass"], ["session.delete(url)", 'session.delete("/a")', "session.delete(n, headers=h)", "n = f'/x/{n}'", "session.delete(n)"]);
  expect(http.unrecognised.filter((u) => u.reason === "query")).toEqual([]);
  const orm = await change(["pass"], ["session.delete(n)"]);
  expect(orm.unrecognised.map((u) => u.reason)).toEqual(["query"]);
});

test("delete on a session that a base class of another file makes an HTTP client is one service call", async () => {
  const base = lines("import aiohttp", "class Base:", "    def __init__(self):", "        self.session = aiohttp.ClientSession()");
  const client = (body: string): string => lines("from base import Base", "class C(Base):", "    async def drop(self, target):", `        ${body}`);
  const r = await report({ "base.py": base, "c.py": client("pass") }, { "c.py": client("await self.session.delete(target)") });
  expect(r.services.flatMap((s) => s.after.map((call) => call.method))).toEqual(["DELETE"]);
  expect(r.unrecognised).toEqual([]);
});
