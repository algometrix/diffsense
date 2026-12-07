// View 4, contracts: what a changed unit promises its callers and the outside world, before and after.
import type { ContractChange } from "../report.js";
import type { FieldFact, UnitFacts } from "../rulepack.js";
import { defaultText, maskSecrets } from "../secrets.js";
import { isChanged, shownUnit, type ChangedPair, type Unit, type UnitPair } from "../units.js";
import { compareTuples } from "./order.js";

type Kind = ContractChange["kind"];

/** One promise a unit makes, with the line it is made on. */
interface Item {
  text: string;
  line: number;
}

/** Kinds read as sets of items: an item only in head is added, one only in base is removed. */
const SET_KINDS: ReadonlyArray<[Kind, (facts: UnitFacts, unit: Unit) => Item[]]> = [
  ["route", (facts) => facts.routes.map((route) => ({ text: `${route.method} ${route.path}`, line: route.line }))],
  ["config-key", (facts, unit) => facts.configKeys.map((text) => ({ text, line: unit.range.start }))],
  ["log-line", (facts, unit) => facts.logLines.map((text) => ({ text, line: unit.range.start }))],
  ["metric", (facts, unit) => facts.metrics.map((text) => ({ text, line: unit.range.start }))],
];

export function buildContracts(
  pairs: UnitPair[],
  baseFacts: Map<string, UnitFacts>,
  headFacts: Map<string, UnitFacts>,
  /** Unchanged units whose routes may differ: their prefix or path constant is written elsewhere. */
  routePairs: UnitPair[] = [],
): ContractChange[] {
  const changed = pairs.filter(isChanged);
  const listed = new Set(changed.map((pair) => pair.id));
  const elsewhere = routePairs.filter((pair) => !listed.has(pair.id)).flatMap((pair) => {
    const [base, head] = [pair.base && baseFacts.get(pair.base.id), pair.head && headFacts.get(pair.head.id)];
    if (!base || !head || !pair.base || !pair.head) return [];
    return setChanges(pair.id, { unit: pair.base, facts: base }, { unit: pair.head, facts: head }, ROUTE_ONLY);
  });
  const own = changed
    .flatMap((pair) => {
      const base = pair.base ? { unit: pair.base, facts: baseFacts.get(pair.base.id) ?? null } : null;
      const head = pair.head ? { unit: pair.head, facts: headFacts.get(pair.head.id) ?? null } : null;
      return [...signatureChange(pair, base, head), ...raisesChange(pair, base, head), ...setChanges(pair.id, base, head), ...settingsChanges(pair.id, base, head)];
    });
  return withoutMovedRoutes([...own, ...elsewhere], baseFacts, headFacts)
    .sort((a, b) => compareTuples(contractKey(a), contractKey(b)));
}

interface Side {
  unit: Unit;
  facts: UnitFacts | null;
}

function signatureChange(pair: UnitPair, base: Side | null, head: Side | null): ContractChange[] {
  if (pair.status !== "changed" || !base?.facts || !head?.facts) return [];
  if (base.facts.signature === head.facts.signature) return [];
  return [change("signature", pair.id, maskSecrets(base.facts.signature), maskSecrets(head.facts.signature), head.unit, head.unit.range.start)];
}

/** A changed unit whose raised set differs; an added unit that raises; a removed unit that raised. */
function raisesChange(pair: ChangedPair, base: Side | null, head: Side | null): ContractChange[] {
  if (pair.status !== "changed" && pair.status !== "added" && pair.status !== "removed") return [];
  const before = base?.facts ? joinedSet(base.facts.raises) : null;
  const after = head?.facts ? joinedSet(head.facts.raises) : null;
  if (before === after) return [];
  const at = shownUnit(pair);
  return [change("raises", pair.id, before, after, at, at.range.start)];
}

/**
 * A route registered in one place before and in another now, for the same handler, is the same endpoint: neither
 * new nor removed.
 */
function withoutMovedRoutes(changes: ContractChange[], baseFacts: Map<string, UnitFacts>, headFacts: Map<string, UnitFacts>): ContractChange[] {
  const keyOf = (change: ContractChange): string => {
    const text = (change.after ?? change.before)!;
    const facts = change.unit === null ? undefined : (change.after === null ? baseFacts.get(change.unit) ?? headFacts.get(change.unit) : headFacts.get(change.unit));
    const handler = facts?.routes.find((route) => `${route.method} ${route.path}` === text)?.handlerText ?? change.unit ?? "";
    return `${text}|${handler.split(/[.:]/).at(-1)}`;
  };
  const routes = changes.filter((change) => change.kind === "route");
  const added = new Set(routes.filter((c) => c.before === null).map(keyOf));
  const removed = new Set(routes.filter((c) => c.after === null).map(keyOf));
  return changes.filter((change) => change.kind !== "route" || !(added.has(keyOf(change)) && removed.has(keyOf(change))));
}

/** Fields of a settings class, read from the environment: added, removed, or with another type or default. */
function settingsChanges(unitId: string, base: Side | null, head: Side | null): ContractChange[] {
  const fieldsOf = (side: Side | null): Map<string, FieldFact> =>
    new Map(side?.facts?.fieldRole === "settings" ? (side.facts.fields ?? []).map((field) => [field.name, field]) : []);
  const [before, after] = [fieldsOf(base), fieldsOf(head)];
  const removed = [...before.values()].filter((f) => !after.has(f.name)).map((f) => change("config-key", unitId, f.name, null, base!.unit, f.line));
  const present = [...after.values()].flatMap((field) => {
    const old = before.get(field.name);
    if (!old) return [change("config-key", unitId, null, field.name, head!.unit, field.line)];
    if (old.annotation === field.annotation && old.default === field.default) return [];
    return [change("config-key", unitId, defaultText(old), defaultText(field), head!.unit, field.line)];
  });
  return [...removed, ...present];
}

const ROUTE_ONLY = SET_KINDS.filter(([kind]) => kind === "route");

function setChanges(unitId: string, base: Side | null, head: Side | null, kinds = SET_KINDS): ContractChange[] {
  return kinds.flatMap(([kind, itemsOf]) => {
    const before = base?.facts ? itemsOf(base.facts, base.unit) : [];
    const after = head?.facts ? itemsOf(head.facts, head.unit) : [];
    const beforeTexts = new Set(before.map((item) => item.text));
    const afterTexts = new Set(after.map((item) => item.text));
    const removed = base === null ? [] : uniqueByText(before.filter((item) => !afterTexts.has(item.text)))
      .map((item) => change(kind, unitId, item.text, null, base.unit, item.line));
    const added = head === null ? [] : uniqueByText(after.filter((item) => !beforeTexts.has(item.text)))
      .map((item) => change(kind, unitId, null, item.text, head.unit, item.line));
    return [...removed, ...added];
  });
}

function change(kind: Kind, unit: string, before: string | null, after: string | null, at: Unit, line: number): ContractChange {
  return { kind, unit, before, after, file: at.file, line };
}

/** Sorted, without repeats, joined with ", "; null for an empty set. */
function joinedSet(values: string[]): string | null {
  const sorted = [...new Set(values)].sort();
  return sorted.length === 0 ? null : sorted.join(", ");
}

/** The first item of each text. */
function uniqueByText(items: Item[]): Item[] {
  const seen = new Set<string>();
  return items.filter((item) => !seen.has(item.text) && seen.add(item.text));
}

function contractKey(c: ContractChange): Array<string | number> {
  return [c.file, c.line, c.kind, c.unit ?? "", c.before ?? "", c.after ?? ""];
}
