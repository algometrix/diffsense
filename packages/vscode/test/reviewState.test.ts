import { describe, expect, test } from "vitest";
import type { ReportUnit } from "../../engine/src/report.js";
import type { ChangeStop } from "../src/review.js";
import {
  applyEdit, branchKey, fingerprintOf, fingerprintsOf, nextUnreviewed, parseMarkRequest, parseMarks, progressOf, reconcile, reviewedIds, ReviewStore,
  withReviewBoxes, withReviewed, type KeyValueStore, type ReviewMarks,
} from "../src/reviewState.js";
import { node } from "../src/tree.js";

const unit = (id: string, extra: Partial<ReportUnit> = {}): ReportUnit => ({
  id, is_test: false, status: "changed", kinds: ["boundary"], file: id.split("::")[0]!, details: ["boundary: 20 -> 30 (line 41)"],
  lines: { base: { start: 40, end: 45 }, head: { start: 40, end: 45 } }, callers: [], tests: [], ...extra,
});

/** Storage in memory: the editor's workspaceState is an outside service. */
class MemoryStore implements KeyValueStore {
  readonly values = new Map<string, unknown>();
  get(key: string): unknown { return this.values.get(key); }
  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, value);
  }
}

/** Storage whose writes land only after a pause, as a real disk's can: a change that read too early would lose data. */
class SlowStore extends MemoryStore {
  failNext = false;
  override async update(key: string, value: unknown): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (this.failNext) {
      this.failNext = false;
      throw new Error("disk full");
    }
    await super.update(key, value);
  }
}

describe("branchKey", () => {
  test("the same branch name in two repositories is two keys", () => {
    expect(branchKey("/work/tickets", "feature")).not.toBe(branchKey("/work/receipts", "feature"));
    expect(branchKey("/work/tickets", "feature")).toBe(branchKey("/work/tickets", "feature"));
  });

  test("a separator inside a name cannot make two branches collide", () => {
    expect(branchKey("/a", "b c")).not.toBe(branchKey("/a b", "c"));
  });
});

describe("fingerprintOf", () => {
  test("code that only shifted down the file keeps its fingerprint", () => {
    const shifted = unit("tickets.py::create", { details: ["boundary: 20 -> 30 (line 52)"], lines: { base: { start: 40, end: 45 }, head: { start: 51, end: 56 } } });
    expect(fingerprintOf(shifted)).toBe(fingerprintOf(unit("tickets.py::create")));
  });

  test("another value, another kind or a longer body is another change", () => {
    const base = fingerprintOf(unit("tickets.py::create"));
    expect(fingerprintOf(unit("tickets.py::create", { details: ["boundary: 20 -> 40 (line 41)"] }))).not.toBe(base);
    expect(fingerprintOf(unit("tickets.py::create", { kinds: ["boundary", "condition"] }))).not.toBe(base);
    expect(fingerprintOf(unit("tickets.py::create", { lines: { base: { start: 40, end: 45 }, head: { start: 40, end: 47 } } }))).not.toBe(base);
  });
});

describe("review marks", () => {
  const tickets = unit("tickets.py::create");
  const users = unit("users.py::update");

  test("a mark holds while the change is the same and clears when the function changes again", () => {
    const marks = withReviewed({}, [tickets.id], fingerprintsOf([tickets]), true);
    expect(reviewedIds(marks, fingerprintsOf([tickets]))).toEqual(new Set(["tickets.py::create"]));
    const changedAgain = fingerprintsOf([unit("tickets.py::create", { details: ["boundary: 20 -> 50 (line 41)"] })]);
    expect(reviewedIds(marks, changedAgain)).toEqual(new Set());
    expect(reconcile(marks, changedAgain)).toEqual({});
  });

  test("reconcile drops the marks of functions the branch no longer changes and keeps the rest", () => {
    const marks = withReviewed({}, [tickets.id, users.id], fingerprintsOf([tickets, users]), true);
    expect(Object.keys(reconcile(marks, fingerprintsOf([users])))).toEqual(["users.py::update"]);
  });

  test("a mark for a function the analysis does not have is not made", () => {
    expect(withReviewed({}, ["receipts.py::gone"], fingerprintsOf([tickets]), true)).toEqual({});
  });

  test("one edit marks some functions and unmarks others; clear removes every mark", () => {
    const fingerprints = fingerprintsOf([tickets, users]);
    const marks = applyEdit({}, { kind: "set", reviewed: [tickets.id, users.id], unreviewed: [] }, fingerprints);
    const next = applyEdit(marks, { kind: "set", reviewed: [], unreviewed: [tickets.id] }, fingerprints);
    expect(Object.keys(next)).toEqual(["users.py::update"]);
    expect(applyEdit(next, { kind: "clear" }, fingerprints)).toEqual({});
  });

  test("progress counts code that runs, not tests", () => {
    const units = [tickets, users, unit("tests/test_tickets.py::test_create", { is_test: true })];
    expect(progressOf(new Set(["tickets.py::create", "tests/test_tickets.py::test_create"]), units)).toEqual({ reviewed: 1, total: 2 });
  });

  test("stored values that are not a map of strings are dropped", () => {
    expect(parseMarks(["tickets.py::create"])).toEqual({});
    expect(parseMarks(null)).toEqual({});
    expect(parseMarks({ "tickets.py::create": "abc", "users.py::update": 3 })).toEqual({ "tickets.py::create": "abc" });
  });
});

describe("parseMarkRequest", () => {
  test("a unit id names the function; the Changes list's keybinding asks for its selection; anything else the cursor", () => {
    expect(parseMarkRequest({ unitId: "tickets.py::create" })).toEqual({ kind: "unit", unitId: "tickets.py::create" });
    expect(parseMarkRequest({ from: "tree" })).toEqual({ kind: "tree-selection" });
    expect(parseMarkRequest({ from: "editor" })).toEqual({ kind: "cursor" });
    expect(parseMarkRequest(undefined)).toEqual({ kind: "cursor" });
    expect(parseMarkRequest({ unitId: 7 })).toEqual({ kind: "cursor" });
  });
});

describe("nextUnreviewed", () => {
  const stops: ChangeStop[] = ["a", "b", "c"].map((name, i) => ({ unitId: `tickets.py::${name}`, file: "tickets.py", line: i + 1 }));

  test("skips reviewed stops and goes round past the end", () => {
    const reviewed = new Set(["tickets.py::c", "tickets.py::a"]);
    expect(nextUnreviewed(stops, 1, (id) => reviewed.has(id))).toBe(1);
    expect(nextUnreviewed(stops, -1, (id) => reviewed.has(id))).toBe(1);
  });

  test("is undefined when every stop is reviewed", () => {
    expect(nextUnreviewed(stops, 0, () => true)).toBeUndefined();
    expect(nextUnreviewed([], -1, () => false)).toBeUndefined();
  });
});

describe("withReviewBoxes", () => {
  test("only the row of a changed function gets a checkbox, at any depth", () => {
    const fn = node("code/tickets.py::create", "create", { unitId: "tickets.py::create" }, [node("code/tickets.py::create/call/0", "send", { unitId: "http.py::send" })]);
    const rows = withReviewBoxes([node("code", "Changed code", {}, [fn])], new Set(["tickets.py::create"]));
    expect(rows[0]!.isReviewed).toBeUndefined();
    expect(rows[0]!.children[0]!.isReviewed).toBe(true);
    expect(rows[0]!.children[0]!.children[0]!.isReviewed).toBeUndefined();
  });
});

describe("ReviewStore", () => {
  const tickets = unit("tickets.py::create");
  const users = unit("users.py::update");
  const fingerprints = fingerprintsOf([tickets, users]);
  const mark = (id: string) => (marks: ReviewMarks): ReviewMarks => withReviewed(marks, [id], fingerprints, true);

  test("keeps each branch's marks apart and frees a branch's key when its last mark is cleared", async () => {
    const state = new MemoryStore();
    const store = new ReviewStore(state);
    const [feature, other] = [branchKey("/work/tickets", "feature"), branchKey("/work/tickets", "other")];
    await store.change(feature, mark(tickets.id));
    expect(Object.keys(store.marks(feature))).toEqual(["tickets.py::create"]);
    expect(store.marks(other)).toEqual({});
    await store.change(feature, () => ({}));
    expect(state.values.size).toBe(0);
  });

  test("two changes made at once both land, even when the storage writes late", async () => {
    const state = new SlowStore();
    const store = new ReviewStore(state);
    const feature = branchKey("/work/tickets", "feature");
    await Promise.all([store.change(feature, mark(tickets.id)), store.change(feature, mark(users.id))]);
    expect(Object.keys(store.marks(feature)).sort()).toEqual(["tickets.py::create", "users.py::update"]);
  });

  test("a failed write is reported to its caller and the next change still runs", async () => {
    const state = new SlowStore();
    const store = new ReviewStore(state);
    const feature = branchKey("/work/tickets", "feature");
    state.failNext = true;
    await expect(store.change(feature, mark(tickets.id))).rejects.toThrow("disk full");
    await store.change(feature, mark(users.id));
    expect(Object.keys(store.marks(feature))).toEqual(["users.py::update"]);
  });
});
