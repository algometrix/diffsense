import { describe, expect, test } from "vitest";
import { FilterStore, hiddenNote, parseFilters, serialised, toggled } from "../src/filters.js";
import type { KeyValueStore } from "../src/reviewState.js";

class MemoryStore implements KeyValueStore {
  readonly values = new Map<string, unknown>();
  get(key: string): unknown { return this.values.get(key); }
  async update(key: string, value: unknown): Promise<void> { this.values.set(key, value); }
}

describe("filter state", () => {
  test("toggling switches one filter and leaves the others", () => {
    const on = toggled(new Set(["tests"]), "logs");
    expect(serialised(on)).toEqual(["tests", "logs"]);
    expect(serialised(toggled(on, "tests"))).toEqual(["logs"]);
  });

  test("is stored in a fixed order, whatever the order of clicks", () => {
    expect(serialised(new Set(["unreached", "tests", "quiet"]))).toEqual(["tests", "quiet", "unreached"]);
  });

  test("stored values that are not known filters are dropped", () => {
    expect(serialised(parseFilters(["tests", "everything", 3]))).toEqual(["tests"]);
    expect(serialised(parseFilters("tests"))).toEqual([]);
    expect(serialised(parseFilters(undefined))).toEqual([]);
  });

  test("the hidden note is empty when nothing is hidden", () => {
    expect(hiddenNote(0)).toBe("");
    expect(hiddenNote(4)).toBe("(4 hidden)");
  });

  test("the store reads back what it saved", async () => {
    const store = new FilterStore(new MemoryStore());
    expect(serialised(store.active())).toEqual([]);
    await store.save(new Set(["imports", "moves"]));
    expect(serialised(store.active())).toEqual(["moves", "imports"]);
  });
});
