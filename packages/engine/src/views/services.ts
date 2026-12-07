// View 9, outside services: per entry point, the outside calls it can reach before and after the change.
import { reachWithCertainty, weaker, type RawEdge } from "../graph.js";
import type { ReachCertainty, ServiceCall, ServiceChange } from "../report.js";
import type { EntryPoint, UnitFacts } from "../rulepack.js";
import { maskSecrets } from "../secrets.js";
import { fileOfUnitId, headIdsOf, isChanged, type UnitPair } from "../units.js";
import { compareTuples } from "./order.js";

export const NO_ENTRY_POINT = "No known entry point";

/** One version of the code: its entry points, call edges and unit facts. */
export interface ServiceSnapshot {
  entryPoints: EntryPoint[];
  edges: RawEdge[];
  facts: Map<string, UnitFacts>;
}

/**
 * For each entry point label in either version, the outside calls of every unit it reaches, grouped by service.
 * A group is reported only when its calls differ once line numbers are ignored. Calls of changed units, and of units whose requests
 * changed with a constant or a base class, that no entry point reaches in that version are grouped under NO_ENTRY_POINT. `pairs` gives the changed units and maps
 * a renamed or moved unit's base id to its head id, so a moved call is not reported as a different call.
 */
export function buildServices(base: ServiceSnapshot, head: ServiceSnapshot, pairs: UnitPair[]): ServiceChange[] {
  const headIdOf = headIdsOf(pairs);
  const labels = [...new Set([...base.entryPoints, ...head.entryPoints].map((entry) => entry.label))].sort();
  const reachedBase = new Set<string>();
  const reachedHead = new Set<string>();
  const changes: ServiceChange[] = [];
  for (const label of labels) {
    const before = reachedFrom(label, base, reachedBase);
    const after = reachedFrom(label, head, reachedHead);
    changes.push(...serviceChanges(label, callsOf(before, base.facts), callsOf(after, head.facts), headIdOf));
  }
  // A changed unit no entry point reaches shows its own calls only: each is made directly, so confirmed.
  const changed = pairs.filter(isChanged);
  const unreached = (ids: string[], reached: Set<string>): Reach =>
    new Map(ids.filter((id) => !reached.has(id)).map((id) => [id, "confirmed" as const]));
  const same = sameTextOtherRequests(base.facts, head.facts, new Set(changed.map((p) => p.id)));
  const unreachedBase = unreached([...changed.flatMap((p) => (p.base ? [p.base.id] : [])), ...same], reachedBase);
  const unreachedHead = unreached([...changed.flatMap((p) => (p.head ? [p.head.id] : [])), ...same], reachedHead);
  changes.push(...serviceChanges(NO_ENTRY_POINT, callsOf(unreachedBase, base.facts), callsOf(unreachedHead, head.facts), headIdOf));
  return changes;
}

/** Units that are not changed themselves but whose requests are: a URL constant or a base class they use changed. */
function sameTextOtherRequests(base: Map<string, UnitFacts>, head: Map<string, UnitFacts>, changed: Set<string>): string[] {
  const requests = (facts: UnitFacts): string => JSON.stringify(facts.services.map((s) => [s.service, s.method, s.path]));
  return [...head].flatMap(([id, now]) => {
    const was = base.get(id);
    return was && was !== now && !changed.has(id) && requests(was) !== requests(now) ? [id] : [];
  });
}

/** Unit id to the certainty of the best path that reaches it. */
type Reach = Map<string, ReachCertainty>;

/** Units reachable from every entry point with this label, with certainty; each is also added to `reached`. */
function reachedFrom(label: string, snapshot: ServiceSnapshot, reached: Set<string>): Reach {
  const starts = snapshot.entryPoints.filter((entry) => entry.label === label).map((entry) => entry.unit);
  const units: Reach = starts.length === 0 ? new Map() : reachWithCertainty(starts, snapshot.edges);
  units.forEach((_certainty, id) => reached.add(id));
  return units;
}

function callsOf(units: Reach, facts: Map<string, UnitFacts>): ServiceCall[] {
  return [...units]
    .flatMap(([unit, certainty]) =>
      (facts.get(unit)?.services ?? []).map((fact) => ({
        service: fact.service,
        method: fact.method,
        path: fact.path,
        guards: fact.guards,
        unit,
        file: fileOfUnitId(unit),
        line: fact.line,
        timeout: fact.timeout,
        tags: fact.tags,
        certainty: weaker(certainty, fact.certainty),
      })),
    )
    .sort((a, b) => compareTuples([a.file, a.line, a.unit, a.service], [b.file, b.line, b.unit, b.service]));
}

/** One ServiceChange per service whose calls differ between the two lists, sorted by service. */
/** Masked after the comparison, so a guard that changed only in a secret still counts as changed. */
const masked = (call: ServiceCall): ServiceCall => ({ ...call, guards: call.guards.map(maskSecrets) });

function serviceChanges(entryPoint: string, before: ServiceCall[], after: ServiceCall[], headIdOf: Map<string, string>): ServiceChange[] {
  const services = [...new Set([...before, ...after].map((call) => call.service))].sort();
  return services.flatMap((service) => {
    const was = before.filter((call) => call.service === service);
    const now = after.filter((call) => call.service === service);
    const same = sameCalls(was.map((call) => callKey(call, headIdOf.get(call.unit) ?? call.unit)), now.map((call) => callKey(call, call.unit)));
    return same ? [] : [{ entry_point: entryPoint, service, before: was.map(masked), after: now.map(masked) }];
  });
}

/** Everything about a call except where it sits: line and file are left out, the unit is given by its head id. */
function callKey(call: ServiceCall, unit: string): string {
  return JSON.stringify([call.service, call.method, call.path, call.guards, unit, call.timeout, call.tags]);
}

function sameCalls(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedB = [...b].sort();
  return [...a].sort().every((key, i) => key === sortedB[i]);
}
