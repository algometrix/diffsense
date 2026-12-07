// Service routes (part of view 9): a new or removed call in a changed unit that reaches outside-service calls
// through other units, such as a new call to an unchanged HTTP wrapper. The services view compares call sites
// only, so without this a new call through an existing wrapper would not show anywhere.
import { adjacency, reachableFrom, weaker, type Adjacency, type RawEdge } from "../graph.js";
import type { Certainty, ReachCertainty, RouteArgument, RouteServiceCall, ServiceRoute } from "../report.js";
import type { CallFact, EntryPoint, UnitFacts } from "../rulepack.js";
import { fileOfUnitId, headIdsOf, isChanged, type UnitPair } from "../units.js";
import { maskSecrets, maskUrlSecrets } from "../secrets.js";
import { compareTuples } from "./order.js";

/** One call of a unit and one unit it may go to. */
export interface CallSite {
  from: string;
  /** Unit id; null for an unresolved call. */
  to: string | null;
  certainty: Certainty;
  call: CallFact;
  /** The name alone links the call to the unit (see Resolution.byName). */
  byName?: true;
}

/** One version of the code, as the route view reads it. */
export interface RouteSnapshot {
  entryPoints: EntryPoint[];
  /** Edges to walk, constructor edges included. */
  edges: RawEdge[];
  facts: Map<string, UnitFacts>;
  callSites: CallSite[];
}

/** A call site whose call goes to a unit. */
type ResolvedSite = CallSite & { to: string };

function isResolved(site: CallSite): site is ResolvedSite {
  return site.to !== null;
}

/** Routes longer than this many call edges are not followed. */
export const MAX_ROUTE_HOPS = 8;

const NAME = /^[A-Za-z_]\w*$/;

/**
 * Calls that are new or removed in a changed unit and whose target reaches a service call. A call counts as the
 * same in both versions when it goes to the same unit (head ids) with the same callee text and the same arguments
 * once bare locals are expanded; line and guards do not count. Comparing call sites, not call edges, keeps a second
 * call to a wrapper the unit already called (with a new URL, say), which a call edge would merge away.
 */
export function buildServiceRoutes(base: RouteSnapshot, head: RouteSnapshot, pairs: UnitPair[]): ServiceRoute[] {
  const headIdOf = headIdsOf(pairs);
  const toHeadId = (id: string): string => headIdOf.get(id) ?? id;
  const changed = new Set(pairs.filter(isChanged).map((p) => p.id));
  const headSites = sitesOf(head, (id) => id, changed);
  const baseSites = sitesOf(base, toHeadId, changed);
  const added = unmatched(headSites, baseSites);
  const sides: Array<[ServiceRoute["change"], RouteSnapshot, PreparedSite[]]> = [
    ["new", head, added],
    ["removed", base, withoutMoved(unmatched(baseSites, headSites), added, head)],
  ];

  const routes: ServiceRoute[] = [];
  for (const [change, snapshot, sites] of sides) {
    if (sites.length === 0) continue;
    const entryLabels = entryLabelsOf(snapshot);
    const graphs = { confirmed: adjacency(snapshot.edges, ["confirmed"]), possible: adjacency(snapshot.edges, ["confirmed", "possible"]) };
    for (const { site, unit, target, call, args } of sites) {
      const { reaches: found, truncated } = serviceCallsReached(site, snapshot.facts, graphs);
      if (found.length === 0 && !truncated) continue;
      const reaches = found.map((reach) => masked(withArguments(reach, site, args, snapshot.facts)));
      routes.push({
        change,
        unit,
        file: fileOfUnitId(site.from),
        line: site.call.line,
        call: maskUrlSecrets(call),
        args: args.map(({ text, expanded }) => ({ text: maskSecrets(text), expanded: expanded === null ? null : maskSecrets(expanded) })),
        guards: site.call.guards.map(maskSecrets),
        target,
        entry_points: entryLabels.get(site.from) ?? [],
        reaches,
        truncated,
        certainty: reaches.every((r) => r.certainty === "confirmed") ? "confirmed" : "possible",
        certainty_source: "engine",
      });
    }
  }
  return withoutEqualPairs(routes, toHeadId).sort((a, b) => compareTuples(routeKey(a), routeKey(b)));
}

const masked = (reach: RouteServiceCall): RouteServiceCall => (reach.path === null ? reach : { ...reach, path: maskUrlSecrets(reach.path) });

/**
 * Removed sites without those whose call moved into a function the unit now calls: a new site of another unit has the
 * same target, and the unit still reaches it. Each new site explains one removed site, the same call text first.
 */
function withoutMoved(removed: PreparedSite[], added: PreparedSite[], head: RouteSnapshot): PreparedSite[] {
  if (removed.length === 0 || added.length === 0) return removed;
  const next = adjacency(head.edges, ["confirmed", "possible"]);
  const reached = new Map<string, Map<string, number>>();
  const reachedFrom = (unit: string): Map<string, number> => {
    const known = reached.get(unit) ?? walk(unit, next);
    reached.set(unit, known);
    return known;
  };
  const free = new Set(added);
  const explains = (site: PreparedSite, sameArguments: boolean): boolean => {
    const moved = [...free].find(
      (other) =>
        other.unit !== site.unit && other.target === site.target && reachedFrom(site.unit).has(other.unit) &&
        (!sameArguments || JSON.stringify(other.args) === JSON.stringify(site.args)),
    );
    return moved !== undefined && free.delete(moved);
  };
  return removed.filter((site) => !explains(site, true)).filter((site) => !explains(site, false));
}

/** Options that change how a request is made while its method and URL stay the same. */
const REQUEST_OPTION = /^(?:timeout|verify)=/;

/**
 * Routes without the pairs of a removed and a new one that say the same: same unit, target, and requests reached. The
 * call changed only in arguments that do not show in the requests; a changed timeout or verify does count.
 */
function withoutEqualPairs(routes: ServiceRoute[], toHeadId: (id: string) => string): ServiceRoute[] {
  const keyOf = (route: ServiceRoute): string => {
    const asHead = route.change === "removed" ? toHeadId : (id: string) => id;
    const reaches = route.reaches.map((reach) => JSON.stringify([asHead(reach.unit), reach.service, reach.method, reach.path])).sort();
    return JSON.stringify([route.unit, route.target, route.truncated, reaches, route.args.filter((arg) => REQUEST_OPTION.test(arg.text)).map((arg) => arg.expanded ?? arg.text)]);
  };
  const added = new Map<string, ServiceRoute[]>();
  for (const route of routes.filter((r) => r.change === "new")) added.set(keyOf(route), [...(added.get(keyOf(route)) ?? []), route]);
  const dropped = new Set<ServiceRoute>();
  for (const route of routes.filter((r) => r.change === "removed")) {
    const pair = added.get(keyOf(route))?.pop();
    if (pair) [route, pair].forEach((one) => dropped.add(one));
  }
  return routes.filter((route) => !dropped.has(route));
}

/** A resolved call of a changed unit, in head ids, with the text it is compared by. */
interface PreparedSite {
  site: ResolvedSite;
  unit: string;
  target: string;
  call: string;
  args: RouteArgument[];
  key: string;
}

/** Resolved (confirmed or possible) calls of changed units to another unit. */
function sitesOf(snapshot: RouteSnapshot, asHead: (id: string) => string, changed: Set<string>): PreparedSite[] {
  return snapshot.callSites.flatMap((site) => {
    if (!isResolved(site) || site.to === site.from || site.certainty === "unresolved" || !changed.has(asHead(site.from))) return [];
    const unit = asHead(site.from);
    const target = asHead(site.to);
    const call = site.call.text.replace(/\s+/g, "");
    const args = site.call.args.map((text, i) => ({ text, expanded: site.call.expanded?.[i] ?? null }));
    const key = JSON.stringify([unit, target, call, args.map((arg) => arg.expanded ?? arg.text)]);
    return [{ site, unit, target, call, args, key }];
  });
}

/** The sites of `sites` left once each is matched to at most one site of `others` with the same key. */
function unmatched(sites: PreparedSite[], others: PreparedSite[]): PreparedSite[] {
  const left = new Map<string, number>();
  for (const other of others) left.set(other.key, (left.get(other.key) ?? 0) + 1);
  return sites.filter((site) => {
    const count = left.get(site.key) ?? 0;
    if (count === 0) return true;
    left.set(site.key, count - 1);
    return false;
  });
}

/**
 * Service calls of every unit the call's target reaches, the calling unit excluded. A unit counts as reached with
 * `confirmed` certainty when a route of confirmed edges only (the call's own edge included) leads to it, else with
 * `possible`; hops are the length of the shortest such route. `truncated` is true when the walk stopped at
 * MAX_ROUTE_HOPS and a unit beyond it makes a service call: those calls are not listed, but the route is.
 */
function serviceCallsReached(
  site: ResolvedSite,
  facts: Map<string, UnitFacts>,
  graphs: Record<ReachCertainty, Adjacency>,
): { reaches: RouteServiceCall[]; truncated: boolean } {
  const reached = new Map<string, { hops: number; certainty: ReachCertainty }>();
  const certainties: ReachCertainty[] = site.certainty === "confirmed" ? ["confirmed", "possible"] : ["possible"];
  for (const certainty of certainties) {
    for (const [unit, depth] of walk(site.to, graphs[certainty])) {
      if (unit !== site.from && !reached.has(unit)) reached.set(unit, { hops: depth + 1, certainty });
    }
  }
  const reaches = [...reached]
    .flatMap(([unit, { hops, certainty }]) =>
      (facts.get(unit)?.services ?? []).map((fact) => ({
        service: fact.service,
        method: fact.method,
        path: fact.path,
        unit,
        file: fileOfUnitId(unit),
        line: fact.line,
        hops,
        certainty: weaker(certainty, fact.certainty),
      })),
    )
    .sort((a, b) => compareTuples([a.hops, a.file, a.line, a.unit], [b.hops, b.file, b.line, b.unit]));
  const beyond = (unit: string): boolean => unit !== site.from && !reached.has(unit) && (facts.get(unit)?.services.length ?? 0) > 0;
  const truncated = [...walk(site.to, graphs.possible, Number.POSITIVE_INFINITY).keys()].some(beyond);
  return { reaches, truncated };
}

/**
 * A reach made by the called unit itself, read through this call's arguments. A path that is one of the called
 * unit's parameters becomes what this call passes for it (by position or keyword, expanded when it is a local),
 * and the parameter name moves to `path_as_written`. A method that is one of its parameters becomes the string
 * literal this call passes for it, upper-cased (left as written when the call passes anything else).
 */
function withArguments(reach: RouteServiceCall, site: CallSite, args: RouteArgument[], facts: Map<string, UnitFacts>): RouteServiceCall {
  if (reach.unit !== site.to) return reach;
  const target = facts.get(reach.unit);
  if (!target) return reach;
  const passed = passedFor(target, args);
  const pathPassed = (written: string) => {
    const path = passed(written);
    return path === undefined ? {} : { path: (path.expanded ?? path.text).replace(/^\w+=/, ""), path_as_written: written };
  };
  const method = reach.method === null ? undefined : passed(reach.method);
  const literalMethod = method === undefined ? null : (STRING_LITERAL.exec(method.text)?.[2] ?? null);
  return {
    ...reach,
    ...(literalMethod === null ? {} : { method: literalMethod.toUpperCase() }),
    ...(reach.path === null ? {} : pathPassed(reach.path)),
  };
}

/** A plain one-word string literal, such as 'put' or "GET". */
const STRING_LITERAL = /^(['"])([A-Za-z]+)\1$/;

/** The argument a call passes for a parameter of `target` named `name` (by keyword or position), if any. */
function passedFor(target: UnitFacts, args: RouteArgument[]): (name: string) => RouteArgument | undefined {
  const receiver = ["self", "cls"].includes(target.params[0]?.name ?? "") && !target.decorators.includes("staticmethod");
  const params = target.params.slice(receiver ? 1 : 0).map((param) => param.name);
  const positional = args.filter((arg) => !/^\*{0,2}\w+=/.test(arg.text) && !arg.text.startsWith("*"));
  return (name) => {
    if (!NAME.test(name)) return undefined;
    const at = params.indexOf(name);
    if (at < 0) return undefined;
    const keyword = args.find((arg) => arg.text.startsWith(`${name}=`));
    if (keyword) return { ...keyword, text: keyword.text.slice(name.length + 1) };
    return positional[at];
  };
}

/** Breadth-first walk: each reached unit with its depth (`start` is 0), up to `maxHops` - 1. */
function walk(start: string, next: Adjacency, maxHops = MAX_ROUTE_HOPS): Map<string, number> {
  const depth = new Map([[start, 0]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const unit = queue[i]!;
    const d = depth.get(unit)!;
    if (d + 1 >= maxHops) continue;
    for (const to of next.get(unit) ?? []) {
      if (depth.has(to)) continue;
      depth.set(to, d + 1);
      queue.push(to);
    }
  }
  return depth;
}

/** Unit id to the sorted labels of the entry points that reach it. */
function entryLabelsOf(snapshot: RouteSnapshot): Map<string, string[]> {
  const labels = new Map<string, Set<string>>();
  const byLabel = new Map<string, string[]>();
  for (const entry of snapshot.entryPoints) byLabel.set(entry.label, [...(byLabel.get(entry.label) ?? []), entry.unit]);
  for (const [label, starts] of byLabel) {
    for (const unit of reachableFrom(starts, snapshot.edges)) labels.set(unit, (labels.get(unit) ?? new Set()).add(label));
  }
  return new Map([...labels].map(([unit, set]) => [unit, [...set].sort()]));
}

function routeKey(r: ServiceRoute): Array<string | number> {
  return [r.unit, r.change, r.file, r.line, r.call, r.target];
}
