// Builds a symbol index from small in-memory Python files with the real parser and rule pack.
import { DEFAULT_CONFIG } from "../../src/config.js";
import { disposeTree, getParser, parse } from "../../src/parse.js";
import type { CallFact, UnitFacts } from "../../src/rulepack.js";
import { buildIndex, classResolver, type SymbolIndex } from "../../src/resolve.js";
import { pythonRulePack as pack } from "../../src/rules/python/index.js";
import type { Unit } from "../../src/units.js";

const parser = await getParser("python");

export interface Indexed {
  units: Unit[];
  facts: Map<string, UnitFacts>;
  index: SymbolIndex;
}

/**
 * Parses every file, extracts units and facts, builds the index, then disposes the trees, so whatever
 * reads the result proves it works on plain data only.
 */
export function indexFiles(files: Record<string, string>): Indexed {
  const parsed = Object.entries(files).map(([file, source]) => ({ file, tree: parse(parser, source) }));
  try {
    const fileFacts = parsed.map(({ file, tree }) => pack.fileFacts(tree, file));
    const units = parsed.flatMap(({ file, tree }) => pack.extractUnits(tree, file));
    const models = pack.buildModelIndex(fileFacts, classResolver(buildIndex(units, fileFacts, new Map())), () => []);
    const facts = new Map<string, UnitFacts>();
    for (const unit of units) {
      const ctx = { config: DEFAULT_CONFIG, file: fileFacts.find((f) => f.file === unit.file)! };
      facts.set(unit.id, pack.unitFacts(unit, ctx, models).facts);
    }
    return { units, facts, index: buildIndex(units, fileFacts, facts) };
  } finally {
    parsed.forEach(({ tree }) => disposeTree(tree));
  }
}

export function unitById(indexed: Indexed, id: string): Unit {
  const unit = indexed.units.find((u) => u.id === id);
  if (!unit) throw new Error(`no unit ${id}`);
  return unit;
}

export function callsOf(indexed: Indexed, id: string): CallFact[] {
  const facts = indexed.facts.get(id);
  if (!facts) throw new Error(`no facts for ${id}`);
  return facts.calls;
}
