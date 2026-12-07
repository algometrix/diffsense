// Everything the review views derive from one analysis, computed once per report: the insights, the glance of
// each changed function, and the lookup of a function by line. `reviewNow` adds the reviewer's marks and filters.
// Pure, no `vscode` import.
import type { Report } from "../../engine/src/report.js";
import { serialised } from "./filters.js";
import { glancesOf, unitIndex, type UnitGlance, type UnitIndex } from "./glance.js";
import { applyFilters, insightsOf, type Filter, type FilterResult, type Insights } from "./insights.js";
import { branchKey, fingerprintsOf, progressOf, reviewedIds, type BranchKey, type Fingerprints, type Progress, type ReviewMarks } from "./reviewState.js";

export interface ReviewSession {
  readonly report: Report;
  readonly insights: Insights;
  readonly branch: BranchKey;
  /** The reviewed branch's name as people know it. */
  readonly branchName: string;
  readonly glances: ReadonlyMap<string, UnitGlance>;
  readonly index: UnitIndex;
  readonly fingerprints: Fingerprints;
  /** What a set of filters lets through. Kept per set: it walks the call graph, which is not cheap. */
  filtered(filters: ReadonlySet<Filter>): FilterResult;
}

export function reviewSession(report: Report, repoRoot: string, branchName: string): ReviewSession {
  const insights = insightsOf(report);
  const results = new Map<string, FilterResult>();
  return {
    report,
    insights,
    branch: branchKey(repoRoot, branchName),
    branchName,
    glances: glancesOf(report, insights),
    index: unitIndex(report),
    fingerprints: fingerprintsOf(report.units),
    filtered(filters) {
      const key = serialised(filters).join(",");
      const known = results.get(key);
      if (known) return known;
      const result = applyFilters(report.units, filters, report);
      results.set(key, result);
      return result;
    },
  };
}

/** The review as it stands: which functions are reviewed, which the filters hide, and how far it is. */
export interface ReviewNow {
  readonly reviewed: ReadonlySet<string>;
  readonly filters: ReadonlySet<Filter>;
  readonly filtered: FilterResult;
  readonly hidden: ReadonlySet<string>;
  readonly progress: Progress;
}

export function reviewNow(session: ReviewSession, marks: ReviewMarks, filters: ReadonlySet<Filter>): ReviewNow {
  const { units } = session.report;
  const reviewed = reviewedIds(marks, session.fingerprints);
  const filtered = session.filtered(filters);
  const shown = new Set(filtered.shown.map((unit) => unit.id));
  return {
    reviewed,
    filters,
    filtered,
    hidden: new Set(units.filter((unit) => !shown.has(unit.id)).map((unit) => unit.id)),
    progress: progressOf(reviewed, units),
  };
}
