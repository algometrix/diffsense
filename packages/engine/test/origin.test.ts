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

const CHECKOUT_BEFORE = lines(
  "def checkout(order):",
  "    subtotal = 0",
  "    for item in order.items:",
  "        subtotal += item.price",
  "    tax = subtotal * 0.2",
  "    total = subtotal + tax",
  "    return save_invoice(order, total)",
);

describe("extracted into a new function", () => {
  test("a new helper whose statements left its caller is marked extracted-from that caller", async () => {
    const after = lines(
      "def checkout(order):",
      "    total = invoice_total(order)",
      "    return save_invoice(order, total)",
      "",
      "def invoice_total(invoice):",
      "    amount = 0",
      "    for line in invoice.items:",
      "        amount += line.price",
      "    tax = amount * 0.2",
      "    total = amount + tax",
      "    return total",
    );
    const r = await report({ "orders.py": CHECKOUT_BEFORE }, { "orders.py": after });
    const helper = unitOf(r, "added", "orders.py::invoice_total");
    expect(helper.origin).toEqual({ kind: "extracted-from", unit: "orders.py::checkout", similarity: 0.8 });
    expect(helper.details).toContain(
      "extracted from orders.py::checkout (base lines 1-7), 80% of the statements match; likely no behaviour change",
    );
    expect(unitOf(r, "changed", "orders.py::checkout").origin).toBeUndefined();
  });

  test("a new helper with logic of its own is not marked", async () => {
    const after = lines(
      "def checkout(order):",
      "    total = invoice_total(order)",
      "    return save_invoice(order, total)",
      "",
      "def invoice_total(invoice):",
      "    amount = sum(line.price for line in invoice.items)",
      "    discount = apply_discount(invoice.user, amount)",
      "    return amount - discount",
    );
    const r = await report({ "orders.py": CHECKOUT_BEFORE }, { "orders.py": after });
    expect(unitOf(r, "added", "orders.py::invoice_total").origin).toBeUndefined();
  });

  test("a helper with the caller's statements but no new call from it is not marked extracted", async () => {
    const after = lines(
      "def checkout(order):",
      "    return save_invoice(order, 0)",
      "",
      "def invoice_total(invoice):",
      "    amount = 0",
      "    for line in invoice.items:",
      "        amount += line.price",
      "    tax = amount * 0.2",
      "    total = amount + tax",
      "    return total",
    );
    const r = await report({ "orders.py": CHECKOUT_BEFORE }, { "orders.py": after });
    expect(unitOf(r, "added", "orders.py::invoice_total").origin).toBeUndefined();
  });
});

describe("inlined into its caller", () => {
  test("a removed helper whose statements now sit in a caller that stopped calling it is marked inlined-into", async () => {
    const before = lines(
      "def checkout(order):",
      "    total = invoice_total(order)",
      "    return save_invoice(order, total)",
      "",
      "def invoice_total(invoice):",
      "    amount = 0",
      "    for line in invoice.items:",
      "        amount += line.price",
      "    tax = amount * 0.2",
      "    total = amount + tax",
      "    return total",
    );
    const r = await report({ "orders.py": before }, { "orders.py": CHECKOUT_BEFORE });
    const helper = unitOf(r, "removed", "orders.py::invoice_total");
    expect(helper.origin).toEqual({ kind: "inlined-into", unit: "orders.py::checkout", similarity: 0.8 });
    expect(helper.details).toContain(
      "inlined into orders.py::checkout (head lines 1-7), 80% of the statements match; likely no behaviour change",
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
