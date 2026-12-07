// The list filters the reviewer has switched on, shared by the Changes list and the branch overview, and kept
// between sessions. Pure except for `FilterStore`, a thin layer over the editor's per-workspace storage.
import { FILTERS, type Filter } from "./insights.js";
import type { KeyValueStore } from "./reviewState.js";

/** What each filter hides, as a person would name it. */
export const FILTER_LABELS: Readonly<Record<Filter, string>> = {
  tests: "Tests",
  moves: "Moves and renames",
  quiet: "Same behaviour",
  imports: "Import-only",
  logs: "Log-only",
  unreached: "Unreached",
};

/** What each filter hides, in a sentence for a tooltip or a picker. */
export const FILTER_HINTS: Readonly<Record<Filter, string>> = {
  tests: "Changed test functions",
  moves: "Functions only moved, renamed, extracted or inlined",
  quiet: "Only comments, formatting or names differ",
  imports: "Only the imports of a file changed",
  logs: "Only a log message changed",
  unreached: "No API request, job or command was found that leads to it",
};

const isFilter = (value: unknown): value is Filter => typeof value === "string" && (FILTERS as readonly string[]).includes(value);

/** Stored values may come from an older version: anything that is not a known filter is dropped. */
export function parseFilters(value: unknown): ReadonlySet<Filter> {
  return new Set(Array.isArray(value) ? value.filter(isFilter) : []);
}

export function toggled(active: ReadonlySet<Filter>, filter: Filter): ReadonlySet<Filter> {
  const next = new Set(active);
  if (!next.delete(filter)) next.add(filter);
  return next;
}

/** In the fixed order of FILTERS, so the stored value does not depend on the order of clicks. */
export function serialised(active: ReadonlySet<Filter>): Filter[] {
  return FILTERS.filter((filter) => active.has(filter));
}

/** "(3 hidden)", or nothing when the filters hide nothing. */
export function hiddenNote(hidden: number): string {
  return hidden === 0 ? "" : `(${hidden} hidden)`;
}

const FILTERS_KEY = "diffsense.filters";

export class FilterStore {
  constructor(private readonly state: KeyValueStore) {}

  active(): ReadonlySet<Filter> {
    return parseFilters(this.state.get(FILTERS_KEY));
  }

  async save(active: ReadonlySet<Filter>): Promise<void> {
    await this.state.update(FILTERS_KEY, serialised(active));
  }
}
