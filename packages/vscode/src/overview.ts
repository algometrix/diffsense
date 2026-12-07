// What the branch overview shows, decided from a report, its insights, the reviewer's marks and the active filters.
// The page (overviewPage.ts) only writes this model as HTML. Pure, no `vscode` import.
import type { Report, ReportUnit } from "../../engine/src/report.js";
import type { Start } from "./callGraph.js";
import { FILTER_HINTS, FILTER_LABELS } from "./filters.js";
import { chipsOf, type KindChip } from "./glance.js";
import { FILTERS, type EditCluster, type Filter, type FilterResult, type Insights, type RankedUnit, type Story } from "./insights.js";
import { KIND_WORDS, shortName } from "./review.js";
import { progressOf, type Progress } from "./reviewState.js";
import { unitLocation, type SourceLocation } from "./tree.js";

export interface OverviewInput {
  readonly report: Report;
  readonly insights: Insights;
  /** What the reviewed code is called: a branch name, "HEAD" when no branch is checked out, or a loaded report's head. */
  readonly branch: string;
  readonly reviewed: ReadonlySet<string>;
  readonly filters: ReadonlySet<Filter>;
  /** What `filters` let through, from `applyFilters` over every unit of the report. */
  readonly filtered: FilterResult;
}

export interface UnitView {
  readonly id: string;
  readonly name: string;
  readonly location: SourceLocation;
  /** A deleted function has no code at head: its place is in the base, seen only in a compare. */
  readonly isDeleted: boolean;
  readonly chips: readonly KindChip[];
  readonly isReviewed: boolean;
}

/** Items a filter can hide, and how many it hid. */
export interface Filtered<T> { readonly items: readonly T[]; readonly hidden: number }

export interface ReadRow { readonly unit: UnitView; readonly reasons: readonly string[] }

export interface StoryView {
  readonly start: Start | undefined;
  readonly counts: Story["counts"];
  readonly brief: readonly string[];
  /** Each function, and in how many other stories it is too. */
  readonly units: Filtered<{ readonly unit: UnitView; readonly alsoIn: number }>;
}

export interface ClusterView {
  /** The edit in words: "a limit value changed". */
  readonly what: string;
  /** The sample's own facts, with its real values: easier to read than the cluster's shape with numbers taken out. */
  readonly sampleDetails: readonly string[];
  readonly sample: UnitView;
  readonly members: readonly UnitView[];
  /** Nearly the same edit, and the facts that differ: these are the ones worth reading. */
  readonly outliers: ReadonlyArray<{ readonly unit: UnitView; readonly differs: readonly string[] }>;
}

export interface SetAsideRow { readonly unit: UnitView; readonly why: string }

export interface FilterChip { readonly filter: Filter; readonly label: string; readonly hint: string; readonly isActive: boolean; readonly matches: number }

export interface OverviewHeader {
  readonly branch: string;
  readonly base: string;
  readonly head: string;
  readonly functions: number;
  readonly likelySame: number;
  readonly tests: number;
  readonly progress: Progress;
}

export interface OverviewModel {
  readonly header: OverviewHeader;
  readonly filters: readonly FilterChip[];
  /** Every function worth reading, most important first; the page shows the first few open. */
  readonly readFirst: Filtered<ReadRow>;
  readonly stories: Filtered<StoryView>;
  readonly clusters: Filtered<ClusterView>;
  readonly untested: Filtered<UnitView>;
  /** Not filtered: this is where moves, renames and quiet edits are set aside to. */
  readonly likelySame: readonly SetAsideRow[];
}

const SHORT_SHA_LENGTH = 7;
const FULL_SHA = /^[0-9a-f]{40}$/;
const shortRef = (ref: string): string => (FULL_SHA.test(ref) ? ref.slice(0, SHORT_SHA_LENGTH) : ref);

/** Keeps the items the filters let through, and counts the rest. */
function filtered<T>(items: readonly T[], isShown: (item: T) => boolean): Filtered<T> {
  const kept = items.filter(isShown);
  return { items: kept, hidden: items.length - kept.length };
}

export function overviewModel(input: OverviewInput): OverviewModel {
  const { report, insights, reviewed, filters } = input;
  const byId = new Map(report.units.map((unit) => [unit.id, unit]));
  const { shown, hiddenCount } = input.filtered;
  const isShown = new Set(shown.map((unit) => unit.id));
  const view = (unit: ReportUnit): UnitView => ({
    id: unit.id,
    name: shortName(unit.id),
    location: unitLocation(unit),
    isDeleted: unit.status === "removed",
    chips: chipsOf(unit),
    isReviewed: reviewed.has(unit.id),
  });
  const viewOf = (id: string): UnitView[] => {
    const unit = byId.get(id);
    return unit === undefined ? [] : [view(unit)];
  };
  const toReview = insights.readingOrder.filter((ranked) => ranked.standing === "review");
  const setAside = insights.readingOrder.filter((ranked) => ranked.standing === "likely-no-change");
  const settledIds = new Set(setAside.map((ranked) => ranked.id));
  const untested = insights.testReach.filter((reach) => reach.kind === "untested" && !settledIds.has(reach.id));

  return {
    header: {
      branch: input.branch,
      base: shortRef(report.base),
      head: shortRef(report.head),
      functions: report.units.filter((unit) => !unit.is_test).length,
      likelySame: setAside.length,
      tests: report.units.filter((unit) => unit.is_test).length,
      progress: progressOf(reviewed, report.units),
    },
    filters: FILTERS.map((filter) => ({ filter, label: FILTER_LABELS[filter], hint: FILTER_HINTS[filter], isActive: filters.has(filter), matches: hiddenCount[filter] })),
    readFirst: mapFiltered(filtered(toReview, (ranked) => isShown.has(ranked.id)), (ranked) => readRow(ranked, viewOf)),
    stories: storyViews(insights.stories, isShown, viewOf),
    clusters: clusterViews(insights.clusters, isShown, viewOf, (id) => byId.get(id)?.details ?? []),
    untested: mapFiltered(filtered(untested, (reach) => isShown.has(reach.id)), (reach) => viewOf(reach.id)),
    likelySame: setAside.flatMap((ranked) => viewOf(ranked.id).map((unit) => ({ unit, why: ranked.why }))),
  };
}

function mapFiltered<T, U>(list: Filtered<T>, to: (item: T) => readonly U[]): Filtered<U> {
  return { items: list.items.flatMap(to), hidden: list.hidden };
}

function readRow(ranked: RankedUnit, viewOf: (id: string) => UnitView[]): ReadRow[] {
  return viewOf(ranked.id).map((unit) => ({ unit, reasons: ranked.reasons }));
}

/** A story stays while one of its functions is shown; the unreached story is last, as insights orders it. */
function storyViews(stories: readonly Story[], isShown: ReadonlySet<string>, viewOf: (id: string) => UnitView[]): Filtered<StoryView> {
  const views = stories.map((story): StoryView => ({
    start: story.startedBy.kind === "entry-point" ? story.startedBy.start : undefined,
    counts: story.counts,
    brief: story.brief,
    units: mapFiltered(
      filtered(story.units, (member) => isShown.has(member.id)),
      (member) => viewOf(member.id).map((unit) => ({ unit, alsoIn: member.sharedBy - 1 })),
    ),
  }));
  return filtered(views, (story) => story.units.items.length > 0);
}

function clusterViews(
  clusters: readonly EditCluster[], isShown: ReadonlySet<string>, viewOf: (id: string) => UnitView[], detailsOf: (id: string) => readonly string[],
): Filtered<ClusterView> {
  const views = clusters.flatMap((cluster): ClusterView[] => {
    const members = cluster.members.filter((id) => isShown.has(id)).flatMap(viewOf);
    const [sample] = members;
    if (sample === undefined) return [];
    return [{
      what: cluster.kinds.map((kind) => KIND_WORDS[kind]).join(", "),
      sampleDetails: detailsOf(sample.id),
      sample,
      members,
      outliers: cluster.outliers.flatMap((outlier) => viewOf(outlier.id).map((unit) => ({ unit, differs: outlier.differs }))),
    }];
  });
  return { items: views, hidden: clusters.length - views.length };
}

/** The overview opens by itself once per branch, the first time an analysis of it finds a changed function. */
export function shouldOpenOverview(isEnabled: boolean, wasShownBefore: boolean, units: number): boolean {
  return isEnabled && !wasShownBefore && units > 0;
}
