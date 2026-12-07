import { describe, expect, test } from "vitest";
import { buildReport } from "../src/index.js";
import { maskSecrets } from "../src/secrets.js";
import { makeRepo } from "./helpers/repo.js";

describe("maskSecrets", () => {
  test.each([
    ["def f(user='bob', password='hunter2')", "def f(user='bob', password=***)"],
    ['def f(api_key: str | None = "abc", n: int = 3)', "def f(api_key: str | None = ***, n: int = 3)"],
    ["UPDATE users SET password='new9' WHERE id = 1", "UPDATE users SET password=*** WHERE id = 1"],
    ["users.token == 'abc'", "users.token == ***"],
    ["users.name == 'abc'", "users.name == 'abc'"],
    ["def f(password: str)", "def f(password: str)"],
  ])("%s", (text, masked) => expect(maskSecrets(text)).toBe(masked));
});

test("a changed signature and a changed query do not carry a secret into the report", async () => {
  const code = (n: number) => `import sqlalchemy as sa\n\n\ndef f(conn, password='hunter${n}'):\n    conn.execute(sa.text("UPDATE users SET password='new${n}' WHERE id = 1"))\n`;
  const { dir } = await makeRepo([{ "a.py": code(1) }, { "a.py": code(2).replace("conn,", "conn, extra,") }]);
  const report = await buildReport({ repoDir: dir });
  expect(report.contracts.some((contract) => contract.kind === "signature")).toBe(true);
  expect(report.data).not.toEqual([]);
  expect(JSON.stringify([report.contracts, report.data])).not.toMatch(/hunter\d|new\d/);
});

test("a compared value, a column default and an argument do not carry a secret into the report", async () => {
  const code = (n: number) => [
    "import httpx", "import sqlalchemy as sa", "",
    `users = sa.Table("users", sa.MetaData(), sa.Column("api_key", sa.String, server_default="col${n}"))`, "",
    "def send(url, password):", "    return httpx.post(url, json={'p': password})", "",
    "def f(password, mode):", `    if password == "cmp${n}":`, "        return 1", `    if mode == "open${n}":`, "        return 2",
    `    return send("https://x.test/a${n}", password="arg${n}")`, "",
  ].join("\n");
  const { dir } = await makeRepo([{ "a.py": code(1) }, { "a.py": code(2) }]);
  const text = JSON.stringify(await buildReport({ repoDir: dir }));
  expect(text.match(/.{0,70}(?:col|cmp|arg)\d.{0,10}/g)).toBeNull();
  expect(text).toMatch(/open2/);
});

test("a guard around a request and a migration's default do not carry a secret into the report", async () => {
  const client = (n: number) => `import httpx\n\n\ndef send(url):\n    return httpx.get(url)\n\n\ndef f(password):\n    if password == "grd${n}":\n        httpx.get("https://x.test/direct${n}")\n        send("https://x.test/helper${n}")\n`;
  const migration = [
    "from alembic import op", "", 'revision = "2"', 'down_revision = "1"', "", "", "def upgrade():",
    '    op.alter_column("u", "api_key", server_default="mig1")', `    op.execute("ALTER TABLE u ADD COLUMN token text DEFAULT 'mig2'")`, "",
  ].join("\n");
  const { dir } = await makeRepo([{ "a.py": client(1) }, { "a.py": client(2), "alembic/versions/2_x.py": migration }]);
  const report = await buildReport({ repoDir: dir });
  expect(report.services.flatMap((change) => change.after).some((call) => call.guards.length > 0)).toBe(true);
  expect(report.service_routes.some((route) => route.guards.length > 0)).toBe(true);
  expect(report.data.flatMap((change) => change.structure).map((row) => row.column)).toEqual(expect.arrayContaining(["api_key", "token"]));
  expect(JSON.stringify(report).match(/.{0,70}(?:grd|mig)\d.{0,10}/g)).toBeNull();
});
