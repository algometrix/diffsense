// The Python rule pack: wires every Python extractor into the one object the engine calls.
import { MAX_TEXT } from "../../limits.js";
import type { Finding, ParamFact, RulePack } from "../../rulepack.js";
import { extractCallFacts, extractFileFacts, importStatementsOf } from "./calls.js";
import { buildModelIndex, extractDataOps, extractMigrations, extractSqlTexts, extractTables } from "./data.js";
import { linkFacts } from "./link.js";
import { expandedArguments, localAnnotations, localAssignmentTexts, withConstants } from "./locals.js";
import { originReader } from "./origins.js";
import { extractServices } from "./services.js";
import { extractEntryPoints, extractSurface } from "./surface.js";
import { extractUnits } from "./units.js";

/** pytest's file names: `test_*.py`, `*_test.py`, `conftest.py`. */
const TEST_FILE_NAME = /(?:^|\/)(?:test_[^/]*\.py|[^/]*_test\.py|conftest\.py)$/;

/** A test file by name, or one inside a test folder: the routes a test registers are not endpoints. */
const isTest = (file: string, roots: string[]): boolean =>
  TEST_FILE_NAME.test(file) || roots.some((root) => `/${file}`.includes(`/${root}/`));

const annotationsOf = (params: ParamFact[]): Record<string, string> =>
  Object.fromEntries(params.flatMap(({ name, annotation }) => (annotation === null ? [] : [[name, annotation]])));

export const pythonRulePack: RulePack = {
  language: "python",
  extensions: [".py"],
  isTestFile: (path) => TEST_FILE_NAME.test(path),
  extractUnits,
  fileFacts: extractFileFacts,
  unitFacts(unit, ctx, models) {
    const written = extractCallFacts(unit);
    const base = { ...written, calls: written.calls.map((call) => ({ ...call, expanded: withConstants(unit, call, expandedArguments(unit, call.node), ctx.file) })) };
    const localTypes = localAnnotations(unit);
    // Client and query detection also sees the function-local imports this unit can reach.
    const unitCtx = { ...ctx, file: { ...ctx.file, imports: [...ctx.file.imports, ...base.imports] } };
    const { services, unrecognised: unreadCalls } = extractServices(unit, base.calls, unitCtx, {
      models, imports: base.imports, types: { ...annotationsOf(base.params), ...localTypes },
    });
    const { dataOps, unrecognised: queryLike } = extractDataOps(unit, base.calls, unitCtx, models);
    // `session.delete(url)` on a known HTTP client is a service call, whatever its receiver is named.
    const unreadQueries = queryLike.filter((query) => !services.some(({ line, call }) => line === query.line && query.text.startsWith(call.slice(0, MAX_TEXT))));
    const surface = extractSurface(unit, base.calls, isTest(ctx.file.file, ctx.config.tests.roots));
    const facts = { ...base, locals: localAssignmentTexts(unit), localTypes, importStatements: importStatementsOf(unit), services, dataOps, ...surface };
    // A call read as a query (`session.delete(u)`) is not also listed as an unknown client call.
    const isQuery = (entry: Finding): boolean => unreadQueries.some((query) => query.line === entry.line && query.text === entry.text);
    return { facts, unrecognised: [...unreadCalls.filter((entry) => !isQuery(entry)), ...unreadQueries] };
  },
  linkFacts,
  migrations: extractMigrations,
  tables: extractTables,
  sqlTexts: extractSqlTexts,
  entryPoints: extractEntryPoints,
  buildModelIndex: (allFileFacts, resolveClasses, resolveModule) => ({
    ...buildModelIndex(allFileFacts, resolveClasses, resolveModule),
    outsideTypesOf: originReader(allFileFacts, resolveClasses),
  }),
};
