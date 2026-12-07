import { afterEach, describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { disposeTree, getParser, parse, type Tree } from "../src/parse.js";
import { extractCallFacts, extractFileFacts } from "../src/rules/python/calls.js";
import { buildModelIndex, extractDataOps, extractMigrations } from "../src/rules/python/data.js";
import { extractUnits } from "../src/rules/python/units.js";

const parser = await getParser("python");

const trees: Tree[] = [];
afterEach(() => {
  trees.splice(0).forEach(disposeTree);
});

const TABLES = ["class Ticket(Base):", '    __tablename__ = "tickets"', ""].join("\n");
const REPO_HEAD = [
  "from sqlalchemy import select, insert, update, delete",
  "from tables import Ticket",
  "class Repo(BaseRepository):",
  "    table = Ticket",
];

/** Data facts of unit `Repo.run` (or another name) in repo.py, with the models of tables.py known. */
function dataOf(source: string, qualifiedName = "Repo.run") {
  const tables = parse(parser, TABLES);
  const tree = parse(parser, source);
  trees.push(tables, tree);
  const models = buildModelIndex([extractFileFacts(tables, "tables.py"), extractFileFacts(tree, "repo.py")]);
  const unit = extractUnits(tree, "repo.py").find((u) => u.qualifiedName === qualifiedName);
  if (!unit) throw new Error(`no unit ${qualifiedName}`);
  const { calls } = extractCallFacts(unit);
  return extractDataOps(unit, calls, { config: DEFAULT_CONFIG, file: extractFileFacts(tree, "repo.py") }, models);
}

/** A method `run` of the Repo class with this body. */
const repo = (...body: string[]): string => [...REPO_HEAD, "    async def run(self, conn, user_id, status):", ...body.map((l) => `        ${l}`), ""].join("\n");

function migrationsOf(source: string) {
  const tree = parse(parser, source);
  trees.push(tree);
  return extractMigrations(tree, "versions/001.py");
}

describe("extractMigrations", () => {
  test("add_column and a partial create_index are read from upgrade only", () => {
    const facts = migrationsOf(
      [
        "def upgrade():",
        '    op.add_column("tickets", sa.Column("issued_at", sa.DateTime(), nullable=True))',
        '    op.create_index("ix_tickets_issued_at", "tickets", ["issued_at"], postgresql_where=sa.text("issued_at IS NOT NULL"))',
        "def downgrade():",
        '    op.drop_column("tickets", "issued_at")',
        "",
      ].join("\n"),
    );
    expect(facts).toEqual([
      { table: "tickets", op: "add_column", column: "issued_at", index: null, nullable: true, detail: null, line: 2 },
      { table: "tickets", op: "create_index", column: null, index: "ix_tickets_issued_at", nullable: null, detail: "[issued_at] where issued_at IS NOT NULL", line: 3 },
    ]);
  });

  test("drop_column, drop_index, create_table, drop_table and alter_column", () => {
    const facts = migrationsOf(
      [
        "def upgrade():",
        '    op.drop_column("t", "c")',
        '    op.drop_index("ix_t", table_name="t")',
        '    op.create_table("n", sa.Column("id", sa.Integer()))',
        '    op.drop_table("old")',
        '    op.alter_column("t", "c", nullable=False, type_=sa.Text())',
        "",
      ].join("\n"),
    );
    expect(facts.map((f) => [f.op, f.table, f.column, f.index, f.nullable, f.detail])).toEqual([
      ["drop_column", "t", "c", null, null, null],
      ["drop_index", "t", null, "ix_t", null, null],
      ["create_table", "n", null, null, null, null],
      ["drop_table", "old", null, null, null, null],
      ["alter_column", "t", "c", null, false, "nullable=False, type_=sa.Text()"],
    ]);
  });

  test("op.execute keeps the SQL text with table unknown", () => {
    const facts = migrationsOf(['def upgrade():', '    op.execute("UPDATE t SET a = 1")', ""].join("\n"));
    expect(facts).toMatchObject([{ table: "t", op: "execute", detail: "UPDATE t SET a = 1", line: 2 }]);
  });

  test("rename_table names the old table, and an op with no rule is listed with table unknown", () => {
    const facts = migrationsOf(['def upgrade():', '    op.rename_table("a", "b")', ""].join("\n"));
    expect(facts).toMatchObject([{ table: "a", op: "rename_table", detail: "renamed to b" }]);
    const keyword = migrationsOf('def upgrade():\n    op.rename_table(old_table_name="a", new_table_name="b")\n');
    expect(keyword).toMatchObject([{ table: "a", detail: "renamed to b" }]);
    expect(migrationsOf('def upgrade():\n    op.weird("a")\n')).toMatchObject([{ table: "unknown", detail: '"a"' }]);
  });

  test("a file without upgrade has no facts, and nested helpers are not read", () => {
    expect(migrationsOf('def helper():\n    op.drop_table("x")\n')).toEqual([]);
    expect(migrationsOf('def upgrade():\n    def inner():\n        op.drop_table("x")\n')).toEqual([]);
  });
});

describe("buildModelIndex", () => {
  test("maps classes with a literal __tablename__ to the table name", () => {
    const tree = parse(parser, TABLES + "class Plain:\n    x = 1\n");
    trees.push(tree);
    const models = buildModelIndex([extractFileFacts(tree, "t.py")]);
    expect(models.tableOf("t.py", "Ticket", [])).toEqual({ kind: "table", table: "tickets" });
    expect(models.tableOf("t.py", "Plain", [])).toBeNull();
  });
});

describe("extractDataOps", () => {
  test("update through self.table resolves the table name and lists columns and conditions", () => {
    const { dataOps, unrecognised } = dataOf(
      repo(
        "query = update(self.table).where(self.table.user_id == user_id, self.table.status == status).values(issued_at=None)",
        "await conn.execute(query)",
      ),
    );
    expect(dataOps).toEqual([
      {
        table: "tickets",
        op: "update",
        columns: ["issued_at"],
        condition: ["self.table.user_id == user_id", "self.table.status == status"],
        line: 6,
      },
    ]);
    expect(unrecognised).toEqual([]);
  });

  test("select with order_by and limit records them as conditions", () => {
    const { dataOps } = dataOf(
      repo(
        "q = (",
        "    select([self.table.user_id, self.table.updated_at])",
        "    .where(self.table.status == 'ok')",
        "    .order_by(self.table.updated_at.desc())",
        "    .limit(POOL)",
        ")",
        "return await conn.fetch(q)",
      ),
    );
    expect(dataOps).toMatchObject([
      {
        table: "tickets",
        op: "select",
        columns: ["user_id", "updated_at"],
        condition: ["self.table.status == 'ok'", "order by self.table.updated_at.desc()", "limit POOL"],
      },
    ]);
  });

  test("method order does not matter and several where calls add up", () => {
    const { dataOps } = dataOf(
      repo("q = update(self.table).values(a=1, b=2).where(self.table.x == 1).where(self.table.y == 2).returning(self.table.id)"),
    );
    expect(dataOps).toMatchObject([{ op: "update", columns: ["a", "b"], condition: ["self.table.x == 1", "self.table.y == 2", "returning self.table.id"] }]);
  });

  test("insert lists the value columns", () => {
    const { dataOps } = dataOf(repo("await conn.execute(insert(Ticket).values(user_id=user_id, status=status))"));
    expect(dataOps).toMatchObject([{ table: "tickets", op: "insert", columns: ["user_id", "status"], condition: [] }]);
  });

  test("delete and a whole-table select", () => {
    const { dataOps } = dataOf(repo("await conn.execute(delete(self.table).where(self.table.id == 1))", "rows = select(self.table)"));
    expect(dataOps).toMatchObject([
      { table: "tickets", op: "delete", columns: [], condition: ["self.table.id == 1"] },
      { table: "tickets", op: "select", columns: ["*"], condition: [] },
    ]);
  });

  test("an unresolved table keeps the argument text", () => {
    const { dataOps } = dataOf(repo("q = delete(other_table).where(other_table.c.id == 1)"));
    expect(dataOps).toMatchObject([{ table: "other_table", op: "delete" }]);
  });

  test("string SQL passed to execute is read", () => {
    const { dataOps } = dataOf(
      repo('await conn.execute("SELECT id FROM tickets WHERE id = %s FOR UPDATE", (n,))', 'await conn.execute("update tickets set a = 1")'),
    );
    expect(dataOps).toMatchObject([
      { table: "tickets", op: "select", columns: ["id"], line: 6 },
      { table: "tickets", op: "update" },
    ]);
  });

  test("SQL held in a module constant, a local or text() is read", () => {
    const source = [
      'LOCK_SQL = "SELECT id FROM tickets WHERE id = %s FOR UPDATE"',
      "def run(conn, n):",
      "    conn.execute(LOCK_SQL, (n,))",
      '    sql = "DELETE FROM old_rows WHERE id = 1"',
      "    conn.execute(sql)",
      '    conn.execute(text("INSERT INTO log (a) VALUES (1)"))',
      "",
    ].join("\n");
    expect(dataOf(source, "run").dataOps).toMatchObject([
      { table: "tickets", op: "select", line: 3 },
      { table: "old_rows", op: "delete", line: 5 },
      { table: "log", op: "insert", line: 6 },
    ]);
  });

  test("an f-string, percent, plus or format query is dynamic", () => {
    const { dataOps } = dataOf(
      repo(
        'await conn.execute(f"UPDATE {table} SET x = 1")',
        'await conn.execute("DELETE FROM t WHERE id = %s" % user_id)',
        'await conn.execute("SELECT * FROM " + table)',
        'await conn.execute("SELECT * FROM {}".format(table))',
      ),
    );
    expect(dataOps.map((o) => [o.op, o.table])).toEqual([
      ["dynamic", "unknown"],
      ["dynamic", "unknown"],
      ["dynamic", "unknown"],
      ["dynamic", "unknown"],
    ]);
  });

  test("a builder chain not imported from sqlalchemy is unrecognised", () => {
    const source = ["def run(conn, x):", "    q = update(x).where(x.a == 1)", "    return q", ""].join("\n");
    const { dataOps, unrecognised } = dataOf(source, "run");
    expect(dataOps).toEqual([]);
    expect(unrecognised).toEqual([{ file: "repo.py", line: 2, text: "update(x).where(x.a == 1)", reason: "query" }]);
  });

  test("legacy table.update(), session.query and Django objects are unrecognised, once per chain", () => {
    const { dataOps, unrecognised } = dataOf(
      repo(
        "await conn.execute(self.table.update().where(self.table.id == 1).values(a=2))",
        "rows = session.query(Ticket).filter(Ticket.a == 1).all()",
        "Receipt.objects.filter(a=1).update(b=2)",
      ),
    );
    expect(dataOps).toEqual([]);
    expect(unrecognised.map((u) => [u.line, u.reason])).toEqual([[6, "query"], [7, "query"], [8, "query"]]);
    expect(unrecognised[2].text).toBe("Receipt.objects.filter(a=1).update(b=2)");
  });

  test("a long unrecognised chain is cut to 120 characters", () => {
    const long = "self.table.update()" + ".where(self.table.id == 1)".repeat(10);
    const { unrecognised } = dataOf(repo(long));
    expect(unrecognised).toHaveLength(1);
    expect(unrecognised[0].text).toHaveLength(120);
  });

  test("ordinary calls with the same method names produce nothing", () => {
    const { dataOps, unrecognised } = dataOf(
      repo("d.update(other)", "s.add(x)", "items.insert(0, x)", "os.remove(p)", "self.cache.delete(k)", 'logger.info("x")'),
    );
    expect(dataOps).toEqual([]);
    expect(unrecognised).toEqual([]);
  });
});

describe("extractMigrations with batch_alter_table", () => {
  test("calls on the batch alias carry the batch table", () => {
    const facts = migrationsOf(
      [
        "def upgrade():",
        '    with op.batch_alter_table("t") as batch_op:',
        '        batch_op.add_column(sa.Column("c", sa.Integer(), nullable=False))',
        '        batch_op.drop_index("ix_t")',
        "",
      ].join("\n"),
    );
    expect(facts.map((f) => [f.table, f.op, f.column, f.index, f.nullable])).toEqual([
      ["t", "add_column", "c", null, false],
      ["t", "drop_index", null, "ix_t", null],
    ]);
  });
});

describe("more migration and query forms", () => {
  test("constraint migrations name the real table and keep every argument in detail", () => {
    const facts = migrationsOf(
      [
        "def upgrade():",
        '    op.create_foreign_key("fk_x", "tickets", "users", ["u"], ["id"])',
        '    op.drop_constraint("fk_y", "tickets", type_="foreignkey")',
        '    op.create_unique_constraint("uq_z", "tickets", ["a"])',
        '    op.create_check_constraint("ck", "tickets", "a > 0")',
        '    op.create_primary_key("pk", "tickets", ["id"])',
        '    op.bulk_insert(tbl, [{"a": 1}])',
        "",
      ].join("\n"),
    );
    expect(facts.map((f) => [f.op, f.table, f.detail])).toEqual([
      ["create_foreign_key", "tickets", '"fk_x", "tickets", "users", ["u"], ["id"]'],
      ["drop_constraint", "tickets", '"fk_y", "tickets", type_="foreignkey"'],
      ["create_unique_constraint", "tickets", '"uq_z", "tickets", ["a"]'],
      ["create_check_constraint", "tickets", '"ck", "tickets", "a > 0"'],
      ["create_primary_key", "tickets", '"pk", "tickets", ["id"]'],
      ["bulk_insert", "unknown", 'tbl, [{"a": 1}]'],
    ]);
  });

  test("op.f is a naming helper, not a fact", () => {
    const facts = migrationsOf('def upgrade():\n    op.create_index(op.f("ix_t_c"), "t", ["c"], unique=False)\n');
    expect(facts.map((f) => [f.op, f.table, f.index])).toEqual([["create_index", "t", "ix_t_c"]]);
  });

  test("op.get_bind() aliases and direct calls read execute like op.execute", () => {
    const facts = migrationsOf(
      [
        "def upgrade():",
        "    conn = op.get_bind()",
        '    conn.execute(sa.text("update t set a=1"))',
        '    op.get_bind().execute("DELETE FROM u")',
        '    op.execute(sa.text("""',
        "      UPDATE v SET b = 2\"\"\"))",
        "",
      ].join("\n"),
    );
    expect(facts.map((f) => [f.op, f.table, f.detail])).toEqual([
      ["execute", "t", "update t set a=1"],
      ["execute", "u", "DELETE FROM u"],
      ["execute", "v", "UPDATE v SET b = 2"],
    ]);
  });

  test("conditions added to a query variable later are kept, with their guards", () => {
    const { dataOps } = dataOf(
      repo(
        "q = update(self.table).values(x=1)",
        "for i in ids:",
        "    q = q.where(self.table.id == i)",
        "q2 = select(Ticket).where(Ticket.id == 1)",
        "if status:",
        "    q2 = q2.where(Ticket.x == 2).limit(3)",
        "await conn.execute(q)",
      ),
    );
    expect(dataOps).toMatchObject([
      { op: "update", columns: ["x"], condition: ["[for i in ids] self.table.id == i"] },
      { op: "select", condition: ["Ticket.id == 1", "[if status] Ticket.x == 2", "[if status] limit 3"] },
    ]);
  });

  test("values given a list of dicts, or something unreadable", () => {
    const { dataOps } = dataOf(
      repo(
        'insert(self.table).values([{"a": 1}, {"a": 2, "b": 3}])',
        "insert(self.table).values(data)",
        "insert(self.table).values(**data)",
      ),
    );
    expect(dataOps.map((o) => o.columns)).toEqual([["a", "b"], ["?"], ["**data"]]);
  });

  test("fetch and scalar read string SQL; without SQL they produce nothing", () => {
    const { dataOps } = dataOf(repo('rows = await conn.fetch("SELECT a FROM tickets")', "x = resp.fetch()", 'y = cache.scalar("name")'));
    expect(dataOps).toMatchObject([{ op: "select", table: "tickets", line: 6 }]);
    expect(dataOps).toHaveLength(1);
  });

  test("with_for_update, joins, group by, offset, filter and returning are listed in condition", () => {
    const { dataOps } = dataOf(
      repo(
        "a = select(self.table).join(Other, Other.id == self.table.o).where(self.table.x == 1).group_by(self.table.y).having(f > 1).offset(5).with_for_update()",
        "b = select(self.table).filter(self.table.z == 2).filter_by(k=1).distinct()",
        "c = insert(self.table).values(a=1).on_conflict_do_nothing().returning(self.table.id)",
      ),
    );
    expect(dataOps.map((o) => o.condition)).toEqual([
      ["self.table.x == 1", "join Other, Other.id == self.table.o", "group by self.table.y", "having f > 1", "offset 5", "with_for_update"],
      ["self.table.z == 2", "k=1", "distinct"],
      ["on_conflict_do_nothing", "returning self.table.id"],
    ]);
  });
});

describe("rebinds attach to the right query", () => {
  test("a fresh assignment of the same name starts a new query", () => {
    const { dataOps } = dataOf(
      repo(
        "q = select(Ticket).where(Ticket.id == 1)",
        "await conn.execute(q)",
        "q = update(Ticket).values(y=2)",
        "q = q.where(Ticket.z == 3)",
        "await conn.execute(q)",
      ),
    );
    expect(dataOps).toMatchObject([
      { op: "select", condition: ["Ticket.id == 1"] },
      { op: "update", condition: ["Ticket.z == 3"] },
    ]);
  });

  test("fresh assignments in both branches of an if both receive a rebind after it", () => {
    const { dataOps } = dataOf(
      repo(
        "if status:",
        "    q = select(Ticket).where(Ticket.a == 1)",
        "else:",
        "    q = select(Ticket).where(Ticket.b == 2)",
        "q = q.limit(5)",
      ),
    );
    expect(dataOps.map((o) => o.condition)).toEqual([
      ["Ticket.a == 1", "limit 5"],
      ["Ticket.b == 2", "limit 5"],
    ]);
  });

  test("a rebind before the first fresh assignment attaches to nothing", () => {
    const { dataOps } = dataOf(repo("q = q.where(Ticket.z == 3)", "q = select(Ticket).where(Ticket.id == 1)"));
    expect(dataOps).toMatchObject([{ condition: ["Ticket.id == 1"] }]);
  });

  test("columns added by a guarded rebind carry the guard", () => {
    const { dataOps } = dataOf(repo("q = update(self.table).values(a=1)", "if status:", "    q = q.values(b=2)"));
    expect(dataOps[0].columns).toEqual(["a", "[if status] b"]);
  });
});

describe("names held in constants", () => {
  test("a migration argument naming a module-level string constant reads as the string", () => {
    const facts = migrationsOf(
      [
        'INDEX_NAME = "ix_tickets_issued_at"',
        "OTHER = make_name()",
        "def upgrade():",
        '    op.create_index(INDEX_NAME, "tickets", ["issued_at"])',
        '    op.drop_index(OTHER, table_name="tickets")',
        "    LOCAL = 'shadow'",
        "def downgrade():",
        "    pass",
        "",
      ].join("\n"),
    );
    expect(facts.map((f) => [f.op, f.index])).toEqual([
      ["create_index", "ix_tickets_issued_at"],
      ["drop_index", "OTHER"],
    ]);
  });

  test("a constant rebound inside upgrade keeps the name", () => {
    const facts = migrationsOf(
      ['NAME = "ix_a"', "def upgrade():", '    NAME = "ix_b"', '    op.create_index(NAME, "t", ["c"])', ""].join("\n"),
    );
    expect(facts.map((f) => f.index)).toEqual(["NAME"]);
  });
});
