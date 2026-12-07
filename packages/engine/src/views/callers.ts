// Who calls the changed units, and who calls those, up to where the program is entered.
import type { CallPlace } from "../report.js";
import type { EntryPoint } from "../rulepack.js";
import { fileOfUnitId } from "../units.js";
import { compareTuples } from "./order.js";
import type { CallSite } from "./routes.js";

/** How many calls back from a changed unit callers are looked for. */
const MAX_CALLER_HOPS = 10;

export interface CallerSide {
  side: CallPlace["side"];
  callSites: CallSite[];
  entryPoints: EntryPoint[];
  /** Class unit to its constructor: a call that builds the class runs it. */
  constructors: Array<{ from: string; to: string }>;
  isTest: (file: string) => boolean;
}

/** Every call that leads to one of `targets`, each place once, in order. Tests are listed as callers but not walked through. */
export function buildCallers(targets: Iterable<string>, side: CallerSide): CallPlace[] {
  const labels = new Map<string, string[]>();
  for (const entry of side.entryPoints) labels.set(entry.unit, [...(labels.get(entry.unit) ?? []), entry.label].sort());
  const constructorsOf = new Map<string, string[]>();
  for (const { from, to } of side.constructors) constructorsOf.set(from, [...(constructorsOf.get(from) ?? []), to]);
  const callsTo = new Map<string, CallPlace[]>();
  for (const { from, to, call, certainty } of side.callSites) {
    if (to === null || certainty === "unresolved") continue;
    const file = fileOfUnitId(from);
    for (const target of [to, ...(constructorsOf.get(to) ?? [])]) {
      const place = { from, to: target, file, line: call.line, certainty, side: side.side, is_test: side.isTest(file), entry_points: labels.get(from) ?? [] };
      callsTo.set(target, [...(callsTo.get(target) ?? []), place]);
    }
  }
  const found = new Map<string, CallPlace>();
  const seen = new Set<string>(targets);
  let frontier = [...seen];
  for (let hop = 0; hop < MAX_CALLER_HOPS && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const place of frontier.flatMap((unit) => callsTo.get(unit) ?? [])) {
      found.set(`${place.from} ${place.to} ${place.line}`, place);
      if (place.is_test || seen.has(place.from)) continue;
      seen.add(place.from);
      next.push(place.from);
    }
    frontier = next;
  }
  return [...found.values()].sort((a, b) => compareTuples([a.to, a.from, String(a.line).padStart(7, "0")], [b.to, b.from, String(b.line).padStart(7, "0")]));
}
