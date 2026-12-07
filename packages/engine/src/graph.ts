// The changed call graph: resolved call edges per unit, the difference between two versions, and reachability.
import type { CallEdge, Certainty, ReachCertainty } from "./report.js";
import type { UnitFacts } from "./rulepack.js";
import type { CallSite } from "./views/routes.js";

export interface RawEdge {
  from: string;
  /** Unit id; null for an unresolved call. */
  to: string | null;
  /** The callee as written. */
  text: string;
  certainty: Certainty;
}

const CERTAINTY_RANK: Record<Certainty, number> = { confirmed: 2, possible: 1, unresolved: 0 };

/** Where an edge points in the report: the unit id, or "unresolved:<call text>". */
function targetOf(edge: RawEdge): string {
  return edge.to ?? `unresolved:${edge.text}`;
}

/**
 * One edge per (from, target) among edges leaving `units`; repeated calls keep the strongest certainty. The calling
 * unit is named by its id passed through `keyId` (the id it is reported under); the target keeps the id of its own
 * version and is keyed through `keyId`.
 */
function edgesFrom(
  edges: RawEdge[],
  units: Set<string>,
  keyId: (id: string) => string,
): Map<string, { from: string; to: string; certainty: Certainty }> {
  const byKey = new Map<string, { from: string; to: string; certainty: Certainty }>();
  for (const edge of edges) {
    const from = keyId(edge.from);
    if (!units.has(from)) continue;
    const to = targetOf(edge);
    const key = JSON.stringify([from, edge.to === null ? to : keyId(edge.to)]);
    const seen = byKey.get(key);
    if (seen && CERTAINTY_RANK[seen.certainty] >= CERTAINTY_RANK[edge.certainty]) continue;
    byKey.set(key, { from, to, certainty: edge.certainty });
  }
  return byKey;
}

/**
 * Edges leaving changed, added or removed units: `new` only in head, `removed` only in base, `unchanged` in
 * both (with head's certainty and target). Base edges pair with head edges through `toHeadId` (a renamed or
 * moved unit's base id to its head id). `from` is always the id the calling unit is reported under; a removed
 * edge's `to` is the target's id at base. Sorted by from, then to.
 */
export function diffCallEdges(
  baseEdges: RawEdge[],
  headEdges: RawEdge[],
  changedUnitIds: Set<string>,
  toHeadId: (id: string) => string,
): CallEdge[] {
  const base = edgesFrom(baseEdges, changedUnitIds, toHeadId);
  const head = edgesFrom(headEdges, changedUnitIds, (id) => id);
  const result: CallEdge[] = [];
  for (const [key, { from, to, certainty }] of head) {
    result.push({ from, to, change: base.has(key) ? "unchanged" : "new", certainty, certainty_source: "engine" });
  }
  for (const [key, { from, to, certainty }] of base) {
    if (!head.has(key)) result.push({ from, to, change: "removed", certainty, certainty_source: "engine" });
  }
  return result.sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to));
}

/** Unit to the units it calls. */
export type Adjacency = Map<string, string[]>;

/** Unit to the units it calls over resolved edges of the given certainties. */
export function adjacency(edges: RawEdge[], certainties: readonly ReachCertainty[]): Adjacency {
  const next: Adjacency = new Map();
  for (const edge of edges) {
    if (edge.to === null || edge.certainty === "unresolved" || !certainties.includes(edge.certainty)) continue;
    const targets = next.get(edge.from);
    if (targets) targets.push(edge.to);
    else next.set(edge.from, [edge.to]);
  }
  return next;
}

/**
 * Units reachable from any of `starts` (one walk) over confirmed and possible edges, breadth first, the starts
 * first, no repeats.
 */
export function reachableFrom(starts: string[], edges: RawEdge[]): string[] {
  const next = adjacency(edges, ["confirmed", "possible"]);
  const seen = new Set(starts);
  const queue = [...seen];
  for (let i = 0; i < queue.length; i++) {
    for (const to of next.get(queue[i]!) ?? []) {
      if (seen.has(to)) continue;
      seen.add(to);
      queue.push(to);
    }
  }
  return queue;
}

/**
 * Units reachable from any of `starts` over confirmed and possible edges, each with the certainty of its best
 * path: `confirmed` when a path of confirmed edges only leads to it (the starts themselves included), else
 * `possible` (the best path has at least one possible edge).
 */
export function reachWithCertainty(starts: string[], edges: RawEdge[]): Map<string, ReachCertainty> {
  const reached = new Map<string, ReachCertainty>();
  const confirmedOnly = edges.filter((edge) => edge.certainty === "confirmed");
  for (const id of reachableFrom(starts, confirmedOnly)) reached.set(id, "confirmed");
  for (const id of reachableFrom(starts, edges)) if (!reached.has(id)) reached.set(id, "possible");
  return reached;
}

/** The less sure of two certainties. */
export function weaker(a: ReachCertainty, b: ReachCertainty): ReachCertainty {
  return CERTAINTY_RANK[a] <= CERTAINTY_RANK[b] ? a : b;
}

function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** One version of the code for `settleNameMatches`. */
export interface CallVersion {
  callSites: CallSite[];
  facts: Map<string, UnitFacts>;
}

/**
 * Makes a call that is written in a unit in both versions go to the same units in both, as far as its target is known
 * by name only. Name matches depend on every other definition of the repo: a sixth class with a method `update` (a
 * test fake, say) would otherwise look like a removed call in every unit that calls `x.update()`.
 *
 * Both versions by name: each keeps the matches of either one that exist in both. One version reads the target from
 * the code (a new annotation): the other takes that target over. `toHeadId` gives a renamed unit's head id.
 */
export function settleNameMatches(base: CallVersion, head: CallVersion, toHeadId: (id: string) => string): { base: CallSite[]; head: CallSite[] } {
  const asIs = (id: string): string => id;
  const versions = { base: groupCalls(base, toHeadId), head: groupCalls(head, asIs) };
  const idsAtBase = new Map([...base.facts.keys()].map((id) => [toHeadId(id), id]));
  const idsAtHead = new Map([...head.facts.keys()].map((id) => [id, id]));
  const baseSites = new Map<CallSite["call"], CallSite[]>();
  const headSites = new Map<CallSite["call"], CallSite[]>();
  for (const [key, was] of versions.base) {
    const now = versions.head.get(key);
    if (!now || (!was.byName && !now.byName)) continue;
    const named = was.byName && now.byName;
    const wanted = new Set([...(named || !was.byName ? was.targets : []), ...(named || !now.byName ? now.targets : [])]);
    // A target read from the code and then renamed is gone under the name the call uses: that one stays as it is.
    const shared = [...wanted].filter((id) => idsAtHead.has(id) && idsAtBase.has(id) && (named || idsAtBase.get(id) === id));
    if (was.byName) rewrite(was, shared.map((id) => idsAtBase.get(id)!), named, baseSites);
    if (now.byName) rewrite(now, shared, named, headSites);
  }
  return { base: replaced(base.callSites, baseSites), head: replaced(head.callSites, headSites) };
}

/** Every call of one unit with the same callee text, and where they go. */
interface CallGroup {
  from: string;
  calls: Array<CallSite["call"]>;
  /** Head ids. */
  targets: Set<string>;
  /** At least one link is by name only. */
  byName: boolean;
}

function groupCalls({ callSites, facts }: CallVersion, asHead: (id: string) => string): Map<string, CallGroup> {
  const groups = new Map<string, CallGroup>();
  const keyOf = (from: string, text: string): string => `${asHead(from)} ${text}`;
  for (const [from, { calls }] of facts) {
    for (const call of calls ?? []) { // facts a rule pack could not build are reported, and give no calls
      const key = keyOf(from, call.text);
      const group = groups.get(key);
      if (group) group.calls.push(call);
      else groups.set(key, { from, calls: [call], targets: new Set(), byName: false });
    }
  }
  for (const site of callSites) {
    const group = groups.get(keyOf(site.from, site.call.text))!;
    if (site.to !== null) group.targets.add(asHead(site.to));
    if (site.byName) group.byName = true;
  }
  return groups;
}

/** Gives each call of the group the targets, or one unresolved site when the name matches nothing in both versions. */
function rewrite(group: CallGroup, targets: string[], named: boolean, sites: Map<CallSite["call"], CallSite[]>): void {
  for (const call of group.calls) {
    const found = targets.map((to): CallSite => ({ from: group.from, to, certainty: "possible", call, byName: true }));
    const none: CallSite[] = named ? [{ from: group.from, to: null, certainty: "unresolved", call, byName: true }] : [];
    sites.set(call, found.length > 0 ? found : none);
  }
}

/** The sites in their order, those of a rewritten call replaced where its first one stood. */
function replaced(sites: CallSite[], rewritten: Map<CallSite["call"], CallSite[]>): CallSite[] {
  const done = new Set<CallSite["call"]>();
  return sites.flatMap((site) => {
    const next = rewritten.get(site.call);
    if (!next) return [site];
    if (done.has(site.call)) return [];
    done.add(site.call);
    return next;
  });
}
