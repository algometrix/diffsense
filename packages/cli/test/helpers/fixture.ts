// A small booking change, as a real git repo in a temp folder.
import { makeRepo } from "./repo.js";

export const lines = (...source: string[]): string => `${source.join("\n")}\n`;

// ---- a booking change in miniature ----
// A FastAPI route now saves the ticket, charges it through the payments gateway, and cancels it when the charge
// is declined (the gateway voids the charge first). A migration adds the issued_at column the cancel query reads.

const TABLES = lines(
  "from sqlalchemy.orm import declarative_base",
  "",
  "Base = declarative_base()",
  "",
  "",
  "class Ticket(Base):",
  '    __tablename__ = "tickets"',
);

const REPO_BASE = [
  "from sqlalchemy import insert, update",
  "",
  "from tables import Ticket",
  "",
  "",
  "class TicketsRepo:",
  "    table = Ticket",
  "",
  "    async def mark_paid(self, conn, ticket_number):",
  '        await conn.execute(update(self.table).where(self.table.id == ticket_number).values(status="paid"))',
];

const REPO_HEAD = [
  ...REPO_BASE,
  "",
  "    async def save(self, conn, ticket):",
  '        await conn.execute(insert(self.table).values(total=ticket["total"], issued_at=None))',
  "        return ticket",
  "",
  "    async def cancel(self, conn, ticket_number):",
  "        await conn.execute(",
  '            update(self.table).where(self.table.id == ticket_number, self.table.issued_at.is_(None)).values(status="cancelled")',
  "        )",
];

const CLIENT_BASE = [
  "import httpx",
  "",
  'BASE_URL = "https://payments.example.com"',
  "",
  "",
  "class PaymentsGateway:",
  "    async def http_post(self, path, json):",
  "        async with httpx.AsyncClient() as client:",
  "            return await client.post(BASE_URL + path, json=json)",
  "",
  "    async def charge(self, ticket):",
  '        r = await self.http_post("/charges", json={"amount": ticket["total"]})',
  "        return r.json() if r.status_code == 200 else None",
];

const CLIENT_HEAD = [
  ...CLIENT_BASE.slice(0, 4),
  "",
  "class PaymentDeclined(Exception):",
  "    pass",
  "",
  "",
  ...CLIENT_BASE.slice(5),
  "",
  "    async def charge_or_raise(self, ticket):",
  '        r = await self.http_post("/charges", json={"amount": ticket["total"]})',
  "        if r.status_code != 200:",
  '            await self.http_post("/charges/void", json={"ticket_number": ticket["id"]})',
  "            raise PaymentDeclined(r.status_code)",
  "        return r.json()",
];

const ROUTES_TOP = [
  "from fastapi import APIRouter",
  "",
  "from client import PaymentDeclined, PaymentsGateway",
  "from repo import TicketsRepo",
  "",
  "router = APIRouter()",
  "",
  "",
  '@router.post("/tickets")',
  "async def start_booking(ticket: dict, payments: PaymentsGateway, repo: TicketsRepo):",
];

const ROUTES_BASE = [
  ...ROUTES_TOP,
  "    receipt = await payments.charge(ticket)",
  '    await repo.mark_paid(None, ticket["id"])',
  "    return receipt",
];

const ROUTES_HEAD = [
  ...ROUTES_TOP,
  "    saved = await repo.save(None, ticket)",
  "    try:",
  "        receipt = await payments.charge_or_raise(saved)",
  "    except PaymentDeclined:",
  '        await repo.cancel(None, saved["id"])',
  '        return {"status": "cancelled"}',
  '    await repo.mark_paid(None, saved["id"])',
  "    return receipt",
];

const MIGRATION = lines(
  "from alembic import op",
  "import sqlalchemy as sa",
  "",
  "",
  "def upgrade():",
  '    op.add_column("tickets", sa.Column("issued_at", sa.DateTime(), nullable=True))',
);

const CONFIG = lines("services:", "  - name: PaymentsGateway", "    wrappers: [http_post]");

export const bookingRepo = () =>
  makeRepo([
    {
      "tables.py": TABLES,
      "repo.py": lines(...REPO_BASE),
      "client.py": lines(...CLIENT_BASE),
      "routes.py": lines(...ROUTES_BASE),
      ".diffsense.yml": CONFIG,
    },
    {
      "migrations/0002_issued_at.py": MIGRATION,
      "repo.py": lines(...REPO_HEAD),
      "client.py": lines(...CLIENT_HEAD),
      "routes.py": lines(...ROUTES_HEAD),
    },
  ]);
