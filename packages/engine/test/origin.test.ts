// Added and removed units that likely came from extracting, inlining or renaming code are marked with their origin.
import { describe, expect, test } from "vitest";
import { buildReport, type Report, type ReportUnit } from "../src/index.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

async function report(base: Record<string, FileSpec>, head: Record<string, FileSpec>): Promise<Report> {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir, base: "main", head: "feature" });
}

function unitOf(r: Report, status: ReportUnit["status"], id: string): ReportUnit {
  const unit = r.units.find((u) => u.status === status && u.id === id);
  if (!unit) throw new Error(`no ${status} unit ${id} in ${r.units.map((u) => `${u.status} ${u.id}`).join(", ")}`);
  return unit;
}

const BOOKING_BEFORE = lines(
  "def booking(ticket):",
  "    subtotal = 0",
  "    for item in ticket.items:",
  "        subtotal += item.price",
  "    tax = subtotal * 0.2",
  "    total = subtotal + tax",
  "    return save_receipt(ticket, total)",
);

describe("extracted into a new function", () => {
  test("a new helper whose statements left its caller is marked extracted-from that caller", async () => {
    const after = lines(
      "def booking(ticket):",
      "    total = receipt_total(ticket)",
      "    return save_receipt(ticket, total)",
      "",
      "def receipt_total(receipt):",
      "    amount = 0",
      "    for line in receipt.items:",
      "        amount += line.price",
      "    tax = amount * 0.2",
      "    total = amount + tax",
      "    return total",
    );
    const r = await report({ "tickets.py": BOOKING_BEFORE }, { "tickets.py": after });
    const helper = unitOf(r, "added", "tickets.py::receipt_total");
    expect(helper.origin).toEqual({ kind: "extracted-from", unit: "tickets.py::booking", similarity: 0.8 });
    expect(helper.details).toContain(
      "extracted from tickets.py::booking (base lines 1-7), 80% of the statements match; likely no behaviour change",
    );
    expect(unitOf(r, "changed", "tickets.py::booking").origin).toBeUndefined();
  });

  test("a new helper with logic of its own is not marked", async () => {
    const after = lines(
      "def booking(ticket):",
      "    total = receipt_total(ticket)",
      "    return save_receipt(ticket, total)",
      "",
      "def receipt_total(receipt):",
      "    amount = sum(line.price for line in receipt.items)",
      "    discount = apply_discount(receipt.user, amount)",
      "    return amount - discount",
    );
    const r = await report({ "tickets.py": BOOKING_BEFORE }, { "tickets.py": after });
    expect(unitOf(r, "added", "tickets.py::receipt_total").origin).toBeUndefined();
  });

  test("a helper with the caller's statements but no new call from it is not marked extracted", async () => {
    const after = lines(
      "def booking(ticket):",
      "    return save_receipt(ticket, 0)",
      "",
      "def receipt_total(receipt):",
      "    amount = 0",
      "    for line in receipt.items:",
      "        amount += line.price",
      "    tax = amount * 0.2",
      "    total = amount + tax",
      "    return total",
    );
    const r = await report({ "tickets.py": BOOKING_BEFORE }, { "tickets.py": after });
    expect(unitOf(r, "added", "tickets.py::receipt_total").origin).toBeUndefined();
  });
});

describe("inlined into its caller", () => {
  test("a removed helper whose statements now sit in a caller that stopped calling it is marked inlined-into", async () => {
    const before = lines(
      "def booking(ticket):",
      "    total = receipt_total(ticket)",
      "    return save_receipt(ticket, total)",
      "",
      "def receipt_total(receipt):",
      "    amount = 0",
      "    for line in receipt.items:",
      "        amount += line.price",
      "    tax = amount * 0.2",
      "    total = amount + tax",
      "    return total",
    );
    const r = await report({ "tickets.py": before }, { "tickets.py": BOOKING_BEFORE });
    const helper = unitOf(r, "removed", "tickets.py::receipt_total");
    expect(helper.origin).toEqual({ kind: "inlined-into", unit: "tickets.py::booking", similarity: 0.8 });
    expect(helper.details).toContain(
      "inlined into tickets.py::booking (head lines 1-7), 80% of the statements match; likely no behaviour change",
    );
  });
});

describe("renamed with a small edit", () => {
  const FIND_USER = lines(
    "def find_user(users, name):",
    "    wanted = name.strip().lower()",
    "    matches = [u for u in users if u.name.lower() == wanted]",
    "    log_lookup(wanted, len(matches))",
    "    first = matches[0] if matches else None",
    "    return first",
  );

  test("an added unit nearly equal to a removed one with another name is marked renamed-from it", async () => {
    const renamed = lines(
      "def lookup_user(people, user_name):",
      "    wanted = user_name.strip().lower()",
      "    matches = [u for u in people if u.name.lower() == wanted]",
      "    log_lookup(wanted, len(matches), source='users')",
      "    first = matches[0] if matches else None",
      "    return first",
    );
    const r = await report({ "users.py": FIND_USER }, { "users.py": renamed });
    expect(unitOf(r, "removed", "users.py::find_user").origin).toBeUndefined();
    const added = unitOf(r, "added", "users.py::lookup_user");
    expect(added.origin).toEqual({ kind: "renamed-from", unit: "users.py::find_user", similarity: 0.8 });
    expect(added.details.at(-1)).toMatch(/^renamed from users\.py::find_user \(base lines 1-6\) with small edits, 80%/);
  });

  test("a rename with more than small edits stays one removed and one added unit with no origin", async () => {
    const rewritten = lines(
      "def lookup_user(people, user_name):",
      "    wanted = user_name.casefold()",
      "    matches = [u for u in people if u.name.casefold() == wanted]",
      "    log_lookup(wanted, len(matches), source='users')",
      "    first = matches[0] if matches else None",
      "    return first",
    );
    const r = await report({ "users.py": FIND_USER }, { "users.py": rewritten });
    expect(unitOf(r, "added", "users.py::lookup_user").origin).toBeUndefined();
  });

  test("an exact rename is still paired as renamed, with no origin", async () => {
    const r = await report({ "users.py": FIND_USER }, { "users.py": FIND_USER.replace("find_user", "lookup_user") });
    const unit = unitOf(r, "renamed", "users.py::lookup_user");
    expect(unit.origin).toBeUndefined();
    expect(r.units.map((u) => u.status)).toEqual(["renamed"]);
  });
});
