// View 10, data: per table, the structure changes from migrations and table definitions, and each new, removed or
// changed read and write.
import { MAX_TEXT } from "../limits.js";
import type { DataChange, DataStructureChange, DataUse } from "../report.js";
import type { DataOpFact, MigrationFact, SqlTextFact, TableFact, UnitFacts } from "../rulepack.js";
import { HIDDEN, looksSecret, maskSecrets } from "../secrets.js";
import { fileOfUnitId, unitId, type Unit, type UnitPair } from "../units.js";
import { compareTuples } from "./order.js";

/** The facts of one changed file on one side. */
interface PerFile<Fact> {
  file: string;
  facts: Fact[];
}

export interface DataSide {
  migrations: Array<PerFile<MigrationFact>>;
  tables: Array<PerFile<TableFact>>;
  sqlTexts: Array<PerFile<SqlTextFact>>;
  facts: Map<string, UnitFacts>;
}

export interface DataInput {
  base: DataSide;
  head: DataSide;
  pairs: UnitPair[];
  /** The base path of a renamed file; the path itself for any other. */
  oldPathOf: (headFile: string) => string;
  isShown: (file: string) => boolean;
  /** Also no test file: used for what the change does outside the changed lines. */
  isShownSource: (file: string) => boolean;
}

type TableStructure = DataStructureChange & { table: string };

export function buildData(input: DataInput): DataChange[] {
  const structure = [...migrationChanges(input), ...definitionChanges(input)];
  const run = [...input.pairs.flatMap((pair) => usesOf(pair, input)), ...usesOfUntouched(input)];
  const uses = [...run, ...textChanges(input).filter((text) => !run.some((u) => u.change === "changed" && u.op === text.op && u.table === text.table))];
  const tables = [...new Set([...structure.map((s) => s.table), ...uses.map((u) => u.table)])].sort();
  return tables.map((table) => ({
    table,
    structure: structure
      .filter((s) => s.table === table)
      .map(({ table: _table, ...change }) => change)
      .sort((a, b) => compareTuples([a.file, a.line, a.op], [b.file, b.line, b.op])),
    use: uses
      .filter((u) => u.table === table)
      .map(({ table: _table, ...use }) => use)
      .sort((a, b) => compareTuples(useKey(a), useKey(b))),
  }));
}

/** The operations an added or edited migration has now and did not have; one it no longer has says so. */
function migrationChanges({ base, head, oldPathOf, isShown }: DataInput): TableStructure[] {
  return head.migrations.filter(({ file }) => isShown(file)).flatMap(({ file, facts }) => {
    const before = base.migrations.find((m) => m.file === oldPathOf(file))?.facts ?? [];
    return [
      ...without(facts, before, migrationKey).map((fact) => structureChange(fact, file)),
      ...without(before, facts, migrationKey).map((fact) => ({ ...structureChange(fact, file), op: `no longer ${fact.op}` })),
    ];
  });
}

const migrationKey = ({ line: _line, ...fact }: MigrationFact): string => JSON.stringify(fact);

function structureChange(fact: MigrationFact, file: string): TableStructure {
  const { table, op, column, index, nullable, detail, line } = fact;
  return { table, op, column, index, nullable, detail: detail === null ? null : definitionText({ name: column ?? "", definition: detail }), file, line };
}

/** A column as defined; a text or number in it is hidden when the column is named like a secret. */
function definitionText({ name, definition }: { name: string; definition: string }): string {
  return looksSecret(name) && /default/i.test(definition) ? HIDDEN : maskSecrets(definition);
}

/** Columns added to, removed from or changed in the tables the code defines, compared per table over all changed files. */
function definitionChanges({ base, head, isShownSource }: DataInput): TableStructure[] {
  const defined = (side: DataSide) => side.tables.filter(({ file }) => isShownSource(file)).flatMap(({ file, facts }) => facts.map((fact) => ({ ...fact, file })));
  const [before, after] = [defined(base), defined(head)];
  const row = (table: string, op: string, file: string, line: number, rest: Partial<TableStructure> = {}): TableStructure => ({
    table, op, column: null, index: null, nullable: null, detail: null, file, line, ...rest,
  });
  const changes = after.flatMap((now) => {
    const old = before.find((t) => t.table === now.table && t.file === now.file) ?? before.find((t) => t.table === now.table);
    if (!old) return [row(now.table, "table defined in code", now.file, now.line, { detail: now.columns.map((column) => column.name).join(", ") || null })];
    const edited = now.columns.flatMap((column) => {
      const was = old.columns.find(({ name }) => name === column.name);
      const { name, definition, nullable, line } = column;
      if (!was) return [row(now.table, "column added in code", now.file, line, { column: name, nullable, detail: definitionText(column) || null })];
      if (was.definition === definition) return [];
      return [row(now.table, "column changed in code", now.file, line, { column: name, nullable, detail: `${definitionText(was) || "(no type)"} -> ${definitionText(column) || "(no type)"}` })];
    });
    const gone = old.columns.filter(({ name }) => !now.columns.some((column) => column.name === name));
    return [...edited, ...gone.map((column) => row(now.table, "column removed in code", now.file, now.line, { column: column.name, detail: definitionText(column) || null }))];
  });
  const dropped = before.filter((old) => !after.some((now) => now.table === old.table));
  return [...changes, ...dropped.map((old) => row(old.table, "table no longer defined in code", old.file, old.line))];
}

type TableUse = DataUse & { table: string };

/**
 * Compares the unit's data operations by (op, table, columns, condition): only in head is new, only in base is
 * removed. A removed and a new operation with the same op and table merge into one changed use: head's columns and
 * condition, with base's in `before`.
 */
function usesOf(pair: UnitPair, { base, head }: DataInput): TableUse[] {
  return compareUses(opsOf(pair.base, base.facts), opsOf(pair.head, head.facts), pair.id);
}

/**
 * Units of files the change does not touch, when a constant, table or model they take from a changed file now gives
 * another operation. The operations of a unit are one list on both sides unless such an answer changed, so this is cheap.
 */
function usesOfUntouched({ base, head, pairs, isShownSource }: DataInput): TableUse[] {
  const paired = new Set(pairs.flatMap((pair) => [pair.base?.id, pair.head?.id]));
  const uses: TableUse[] = [];
  for (const [id, facts] of head.facts) {
    const before = base.facts.get(id);
    if (before === undefined || before.dataOps === facts.dataOps || paired.has(id)) continue;
    const file = fileOfUnitId(id);
    if (isShownSource(file)) uses.push(...compareUses({ file, ops: before.dataOps }, { file, ops: facts.dataOps }, id));
  }
  return uses;
}

/**
 * Edited SQL in a module-level name, shown at the module. It is the only sign of the edit when the text goes through
 * a helper before it is run; a row of the unit that runs it says the same thing better and replaces this one.
 */
function textChanges({ base, head, oldPathOf, isShownSource }: DataInput): TableUse[] {
  return head.sqlTexts.filter(({ file }) => isShownSource(file)).flatMap(({ file, facts }) => {
    const before = base.sqlTexts.find((texts) => texts.file === oldPathOf(file))?.facts ?? [];
    return facts.flatMap((now) => {
      const old = before.find(({ name }) => name === now.name);
      return old ? compareUses({ file, ops: old.ops }, { file, ops: now.ops }, unitId(file, "<module>")) : [];
    });
  });
}

interface SideOps {
  file: string;
  ops: DataOpFact[];
}

function compareUses(before: SideOps, after: SideOps, unit: string): TableUse[] {
  const removed = without(before.ops, after.ops, opKey);
  const uses: TableUse[] = [];
  for (const op of without(after.ops, before.ops, opKey)) {
    const was = removed.findIndex((old) => old.op === op.op && old.table === op.table);
    if (was < 0) {
      uses.push(use(op, "new", unit, after.file));
      continue;
    }
    const [old] = removed.splice(was, 1);
    uses.push(changedUse(old!, op, unit, after.file));
  }
  uses.push(...removed.map((op) => use(op, "removed", unit, before.file)));
  return uses;
}

/** When columns and condition read the same (other values, another layout of clauses), the differing text itself is shown. */
function changedUse(old: DataOpFact, op: DataOpFact, unit: string, file: string): TableUse {
  const shown = use(op, "changed", unit, file);
  const before = { columns: old.columns.map(maskSecrets), condition: old.condition.map(maskSecrets) };
  const isVisible = JSON.stringify([old.columns, old.condition]) !== JSON.stringify([op.columns, op.condition]);
  if (isVisible || old.statement === undefined || op.statement === undefined) return { ...shown, before };
  const [oldText, newText] = firstDifference(maskSecrets(old.statement), maskSecrets(op.statement));
  return {
    ...shown,
    condition: [...shown.condition, `statement ${newText}`],
    before: { ...before, condition: [...before.condition, `statement ${oldText}`] },
  };
}

const CONTEXT = 40;

/** Both texts from shortly before their first difference, cut to a readable length. */
function firstDifference(before: string, after: string): [string, string] {
  let at = 0;
  while (at < before.length && before[at] === after[at]) at++;
  const start = Math.max(0, at - CONTEXT);
  const cut = (text: string): string => `${start > 0 ? "..." : ""}${text.slice(start, start + MAX_TEXT)}${text.length > start + MAX_TEXT ? "..." : ""}`;
  return [cut(before), cut(after)];
}

/** A side's data operations with its file; no operations (and no file) for the side an added or removed unit lacks. */
function opsOf(unit: Unit | null, facts: Map<string, UnitFacts>): SideOps {
  return unit === null ? { file: "", ops: [] } : { file: unit.file, ops: facts.get(unit.id)?.dataOps ?? [] };
}

/** The items of `items` left once each is matched to at most one item of `others` with the same key. */
function without<Item>(items: Item[], others: Item[], keyOf: (item: Item) => string): Item[] {
  const unmatched = others.map(keyOf);
  return items.filter((item) => {
    const at = unmatched.indexOf(keyOf(item));
    if (at < 0) return true;
    unmatched.splice(at, 1);
    return false;
  });
}

/** SQL text is compared as a whole; a built query by its columns and conditions. */
function opKey(op: DataOpFact): string {
  if (op.statement !== undefined) return JSON.stringify([op.op, op.table, op.statement]);
  return JSON.stringify([op.op, op.table, [...op.columns].sort(), [...op.condition].sort()]);
}

function use(op: DataOpFact, change: DataUse["change"], unit: string, file: string): TableUse {
  const shown: TableUse = { table: op.table, op: op.op, columns: op.columns.map(maskSecrets), condition: op.condition.map(maskSecrets), unit, file, line: op.line, change };
  return op.detail === undefined ? shown : { ...shown, detail: maskSecrets(op.detail) };
}

function useKey(u: DataUse): Array<string | number> {
  return [u.unit, u.file, u.line, u.op, u.change];
}
