// Builds one Report from two commits: reads both versions through git, extracts facts, pairs and classifies the
// changed units, resolves calls across the whole repo, and assembles the views.
import { readFile } from "node:fs/promises";
import { CONFIG_FILE, loadConfig, parseConfig, type Config } from "./config.js";
import { BaseEqualsHeadError, NoMergeBaseError, TooManyFilesError, UnknownRefError, type BaseChooser } from "./errors.js";
import { openRepo, type ChangedFile, type GitRepo, type TreeEntry } from "./git.js";
import { diffCallEdges, reachableFrom, settleNameMatches, type RawEdge } from "./graph.js";
import { findLikelyOrigins, withLikelyOrigins } from "./origin.js";
import { classifyChange, type Classification } from "./kinds.js";
import { disposeTree, getParser, hasSyntaxError, parse, type Parser, type Tree } from "./parse.js";
import { normalFolder } from "./paths.js";
import type { BaseSource, LineRange, Report, ReportUnit, Side, Unrecognised, UnrecognisedReason } from "./report.js";
import { buildIndex, classResolver, repoNames, resolveCall, type SymbolIndex } from "./resolve.js";
import type { CallFact, EntryPoint, FileFacts, Finding, MigrationFact, ModelIndex, ModuleResolver, RulePack, SqlTextFact, TableFact, UnitFacts } from "./rulepack.js";
import { callKey } from "./rulepack.js";
import { pythonRulePack } from "./rules/python/index.js";
import { maskUrlSecrets } from "./secrets.js";
import { changedLines, firstChangedLine } from "./sequence.js";
import { MAX_TEXT, SHORT_SHA } from "./limits.js";

import {
  fileOfUnitId,
  headIdsOf,
  isChanged,
  pairUnits,
  shownUnit,
  type BothSides,
  type ChangedPair,
  type Unit,
  type UnitPair,
} from "./units.js";
import { buildCallers, type CallerSide } from "./views/callers.js";
import { buildContracts } from "./views/contracts.js";
import { buildData } from "./views/data.js";
import { compareTuples } from "./views/order.js";
import { buildServiceRoutes, type CallSite } from "./views/routes.js";
import { buildServices } from "./views/services.js";

export interface BuildOptions {
  repoDir: string;
  /** Default: `base` from the setup file at head, else main, else master. The report compares against the merge base. */
  base?: string;
  /** Default "HEAD". */
  head?: string;
  /** Keep only changed files under one of these folders (repo-relative). */
  paths?: string[];
  /** More changed files than this (after `paths`) throws TooManyFilesError. Default 500. */
  maxFiles?: number;
  /** Read the setup file from this file on disk instead of `.diffsense.yml` at head. */
  configPath?: string;
}

const DEFAULT_MAX_FILES = 500;
/** Larger source files are listed as too-large and not parsed. */
const MAX_FILE_BYTES = 1024 * 1024;
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);
const MAX_ERROR_TEXT = 200;

export function buildReport(options: BuildOptions): Promise<Report> {
  return buildReportWith(options, pythonRulePack);
}

/** buildReport with the rule pack given; tests pass a pack that fails on purpose. Not part of the public API. */
export async function buildReportWith(options: BuildOptions, pack: RulePack): Promise<Report> {
  const repo = await openRepo(options.repoDir);
  const headRef = options.head ?? "HEAD";
  const headSha = await repo.resolveRef(headRef);
  const setupSource = setupFileSourceOf(options.configPath);
  const config = await readConfig(repo, headSha, setupSource);
  const baseChoice = await chooseBase(options.base, config, repo);
  const baseTip = await repo.resolveRef(baseChoice.ref);
  const baseSha = await repo.mergeBase(baseTip, headSha);
  if (baseSha === null) {
    throw new NoMergeBaseError({ ref: baseChoice.ref, sha: baseTip, chosenBy: baseChoice.by }, { ref: headRef, sha: headSha });
  }
  if (baseChoice.by === "setup-file" && baseSha === headSha) {
    throw new BaseEqualsHeadError(baseChoice.ref, baseTip === headSha ? "is-head" : "contains-head");
  }
  const setup = await setupFileFacts(repo, headSha, setupSource, baseChoice, baseTip);
  const changed = underPaths(await repo.changedFiles(baseSha, headSha), options.paths ?? []);
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const changedSources = changed.filter((file) => [file.path, file.oldPath ?? file.path].some((path) => isSourceOf(pack, path))).length;
  if (changedSources > maxFiles) throw new TooManyFilesError(changedSources);

  const scope = changeScope(changed, pack);
  const parser = await getParser(pack.language);
  const trees = new TreeOwner();
  try {
    const built: BuiltFiles = new Map();
    const base = await loadSnapshot(repo, baseSha, { pack, parser, config, changedFiles: scope.baseFiles, trees, built });
    const head = await loadSnapshot(repo, headSha, { pack, parser, config, changedFiles: scope.headFiles, trees, built });
    const hidden = hiddenFiles(scope, base, head);
    const pairs = pairUnits(
      base.units.filter((u) => scope.baseFiles.has(u.file) && !hidden.has(u.file)),
      head.units.filter((u) => scope.headFiles.has(u.file) && !hidden.has(u.file)),
      scope.renamedFiles,
    );
    const headIdOf = headIdsOf(pairs);
    const settled = settleNameMatches(base, head, (id) => headIdOf.get(id) ?? id);
    Object.assign(base, edgesOf(settled.base, base.units));
    Object.assign(head, edgesOf(settled.head, head.units));
    // classifyChange reads unit nodes, so it runs while the changed files' trees are alive.
    const classified = reportUnits(pairs, base.facts, head.facts);
    trees.disposeAll();
    const inPaths = pathFilter(options.paths ?? []);
    const retargeted = retargetedPairs(pairs, base, head, (file) => !hidden.has(file) && inPaths(file), scope);
    const retargetedIds = new Set(retargeted.map((r) => r.pair.id));
    const units = [...classified.units.filter((u) => !retargetedIds.has(u.id)), ...retargeted.map((r) => r.unit)]
      .map((unit) => ({ ...unit, is_test: isTestUnitFile(pack, unit.file, config.tests.roots) }))
      .sort((a, b) => compareTuples([a.id, a.status], [b.id, b.status]));
    const allPairs = [...pairs.filter((p) => !retargetedIds.has(p.id)), ...retargeted.map((r) => r.pair)];
    return assemble({
      repo, pack, baseSha, headSha, scope, base, head, pairs: allPairs, hidden,
      units, classifyFailures: classified.classifyFailures, setup, testRoots: config.tests.roots,
      routePairs: routePairs(pairs, base, head, (file) => !hidden.has(file) && inPaths(file), scope),
      isShownSource: (file) => inPaths(file) && !hidden.has(file) && !isTestUnitFile(pack, file, config.tests.roots),
    });
  } finally {
    trees.disposeAll();
  }
}

// ---- inputs ----

/** Which setup file the report reads: the reviewed commit's own, or a file on disk given with --config. */
type SetupFileSource = { kind: "reviewed-commit" } | { kind: "given"; path: string };

function setupFileSourceOf(configPath: string | undefined): SetupFileSource {
  return configPath === undefined ? { kind: "reviewed-commit" } : { kind: "given", path: configPath };
}

/**
 * Who chose the base the report compares against. A base equal to head is an empty report when the caller chose
 * it, and an error when the setup file did (the branch chose its own base).
 */
interface BaseChoice {
  by: BaseChooser;
  ref: string;
}

async function chooseBase(callerBase: string | undefined, config: Config, repo: GitRepo): Promise<BaseChoice> {
  if (callerBase !== undefined) return { by: "caller", ref: callerBase };
  if (config.base !== null) return { by: "setup-file", ref: config.base };
  return { by: "default-branch", ref: await repo.defaultBase() };
}

/** What the setup file decided without the caller saying so, which the report must show. */
interface SetupFileFacts {
  /** Which setup file the report read. */
  source: SetupFileSource;
  /** The base named by the setup file the report read (at head, or given with --config) when the caller gave no --base. */
  base: { ref: string; sha: string } | null;
  /** The default branch (main, else master) whose setup file is absent or different, when head has one. */
  differsFrom: string | null;
}

async function setupFileFacts(
  repo: GitRepo,
  headSha: string,
  source: SetupFileSource,
  baseChoice: BaseChoice,
  baseTip: string,
): Promise<SetupFileFacts> {
  const base = baseChoice.by === "setup-file" ? { ref: baseChoice.ref, sha: baseTip } : null;
  switch (source.kind) {
    case "reviewed-commit":
      return { source, base, differsFrom: await defaultBranchWithOtherSetupFile(repo, headSha) };
    case "given":
      return { source, base, differsFrom: null };
  }
}

/**
 * The default branch, when head has a setup file and that branch (a ref other than head) has none or another.
 * A branch can point its base at a commit that carries its own setup file, so base and head agreeing proves
 * nothing; the default branch is the reference the branch does not control.
 */
async function defaultBranchWithOtherSetupFile(repo: GitRepo, headSha: string): Promise<string | null> {
  const atHead = await repo.show(headSha, CONFIG_FILE);
  if (atHead === null) return null;
  let branch: string;
  try {
    branch = await repo.defaultBase();
  } catch (error) {
    if (error instanceof UnknownRefError) return null;
    throw error;
  }
  const branchSha = await repo.resolveRef(branch);
  if (branchSha === headSha) return null;
  return (await repo.show(branchSha, CONFIG_FILE)) === atHead ? null : branch;
}

async function readConfig(repo: GitRepo, headSha: string, source: SetupFileSource): Promise<Config> {
  switch (source.kind) {
    case "reviewed-commit":
      return loadConfig(repo, headSha);
    case "given":
      return parseConfig(await readFile(source.path, "utf8"));
  }
}

/** Changed files under one of the folders; every file when no folder is given. */
function underPaths(files: ChangedFile[], prefixes: string[]): ChangedFile[] {
  const inside = pathFilter(prefixes);
  return files.filter((file) => inside(file.path) || (file.oldPath !== null && inside(file.oldPath)));
}

/** A file the rule pack names as a test file, or one inside a folder named like a test root, at any depth. */
function isTestUnitFile(pack: RulePack, file: string, roots: string[]): boolean {
  if (pack.isTestFile(file)) return true;
  const folder = `/${file.slice(0, file.lastIndexOf("/") + 1)}`;
  return roots.some((root) => folder.includes(`/${root}/`));
}

/** Whether a repo path lies under one of the --paths prefixes (every path when there are none). */
function pathFilter(prefixes: string[]): (path: string) => boolean {
  if (prefixes.length === 0) return () => true;
  const folders = prefixes.map(normalFolder);
  return (path) => folders.some((folder) => folder === "" || path === folder || path.startsWith(`${folder}/`));
}

interface ChangeScope {
  /** Changed source files at base and at head that the rule pack reads. */
  baseFiles: Set<string>;
  headFiles: Set<string>;
  /** Old path to new path. */
  renamedFiles: Map<string, string>;
  /** New path to old path: `renamedFiles` the other way round. */
  oldPaths: Map<string, string>;
  /** Changed files in no supported language. */
  otherFiles: string[];
  /** Changed files that are gone at head. */
  deletedFiles: Set<string>;
  /** The setup file differs between base and head. */
  configChanged: boolean;
}

function changeScope(changed: ChangedFile[], pack: RulePack): ChangeScope {
  const scope: ChangeScope = {
    baseFiles: new Set(),
    headFiles: new Set(),
    renamedFiles: new Map(),
    oldPaths: new Map(),
    otherFiles: [],
    deletedFiles: new Set(),
    configChanged: false,
  };
  const isSource = (path: string): boolean => isSourceOf(pack, path);
  for (const file of changed) {
    const basePath = file.status === "R" ? file.oldPath : file.status === "A" || file.status === "C" ? null : file.path;
    const headPath = file.status === "D" ? null : file.path;
    if (file.status === "R") {
      scope.renamedFiles.set(file.oldPath, file.path);
      scope.oldPaths.set(file.path, file.oldPath);
    }
    if (file.status === "D") scope.deletedFiles.add(file.path);
    if (basePath !== null && isSource(basePath)) scope.baseFiles.add(basePath);
    if (headPath !== null && isSource(headPath)) scope.headFiles.add(headPath);
    const paths = [basePath, headPath].filter((path): path is string => path !== null);
    if (paths.includes(CONFIG_FILE)) scope.configChanged = true;
    else if (!paths.some(isSource)) scope.otherFiles.push(file.path);
  }
  return scope;
}

function isSourceOf(pack: RulePack, path: string): boolean {
  return pack.extensions.some((extension) => path.endsWith(extension));
}

/**
 * Changed files that could not be read on one side (syntax error, binary, too large, extraction failed), with their
 * rename partner. Their units on the readable side stay in the index, but they are not paired, so a file that only
 * failed to parse is never shown as all-removed or all-added; the unrecognised entry is their only trace. A file
 * that became (or stopped being) a symlink or submodule is not hidden: it really is gone on that side.
 */
function hiddenFiles(scope: ChangeScope, base: Snapshot, head: Snapshot): Set<string> {
  const hidden = new Set<string>();
  for (const entry of [...base.skippedFiles, ...head.skippedFiles]) {
    if (entry.reason === "not-a-file") continue;
    hidden.add(entry.file);
    const partner = scope.renamedFiles.get(entry.file) ?? scope.oldPaths.get(entry.file);
    if (partner !== undefined) hidden.add(partner);
  }
  return hidden;
}

// ---- one version of the repo ----

/** Trees parsed by this build. Each is disposed once, early when possible, and all are disposed in the end. */
class TreeOwner {
  private readonly live = new Set<Tree>();

  track(tree: Tree): Tree {
    this.live.add(tree);
    return tree;
  }

  dispose(tree: Tree): void {
    if (!this.live.delete(tree)) return;
    disposeTree(tree);
  }

  disposeAll(): void {
    this.live.forEach(disposeTree);
    this.live.clear();
  }
}

interface Snapshot {
  units: Unit[];
  facts: Map<string, UnitFacts>;
  entryPoints: EntryPoint[];
  /** Every call of every unit with what it resolves to (one entry per resolution). */
  callSites: CallSite[];
  /** Resolved call edges of every unit. */
  edges: RawEdge[];
  /** `edges` plus class to __init__ / __post_init__, for walking what a call reaches at run time. */
  runEdges: RawEdge[];
  /** Migration facts of changed files. */
  migrations: Array<{ file: string; facts: MigrationFact[] }>;
  /** Tables defined in changed files. */
  tables: Array<{ file: string; facts: TableFact[] }>;
  /** SQL held in module-level names of changed files. */
  sqlTexts: Array<{ file: string; facts: SqlTextFact[] }>;
  /** Source files that were not analysed, with why. */
  skippedFiles: Finding[];
  /** Steps that failed for one unit or one file of an analysed file (extract-error). */
  failures: Finding[];
  /** What each unit's extractors could not read. */
  unrecognisedByUnit: Map<string, Finding[]>;
  /** Text of each changed source file that could be read. */
  changedTexts: Map<string, string>;
}

interface SnapshotInput {
  pack: RulePack;
  parser: Parser;
  config: Config;
  changedFiles: Set<string>;
  trees: TreeOwner;
  /** Filled by the first snapshot, read by the second: most files are the same in both. */
  built: BuiltFiles;
}

interface SourceFile {
  path: string;
  /** Object id of the content. */
  object: string;
  text: string;
}

interface ParsedFile {
  source: SourceFile;
  /** Null for a file whose units were built for the other snapshot. */
  tree: Tree | null;
  facts: FileFacts;
  units: Unit[];
}

/** The facts of one unit, or why its extractors failed, and the model lookups that answer came from. */
interface BuiltUnit {
  unit: Unit;
  result: { facts: UnitFacts; unrecognised: Finding[] } | { failure: Finding };
  lookups: ModelLookup[];
}

/** A question a rule pack asked the model index, to be asked again of another one, with the answer it got, as text. */
interface ModelLookup {
  ask: (models: ModelIndex) => unknown;
  answer: string;
}

/** Unchanged files built so far, by path and content. Their trees are gone; only plain facts are read again. */
type BuiltFiles = Map<string, { facts: FileFacts; units: BuiltUnit[] }>;

const builtKey = (source: SourceFile): string => `${source.object} ${source.path}`;

function buildUnit(unit: Unit, file: FileFacts, models: ModelIndex, input: SnapshotInput): BuiltUnit {
  const lookups: ModelLookup[] = [];
  const recorded = <T>(ask: (models: ModelIndex) => T): T => {
    const answer = ask(models);
    lookups.push({ ask, answer: JSON.stringify(answer) });
    return answer;
  };
  const recording: ModelIndex = {
    tableOf: (...args) => recorded((asked) => asked.tableOf(...args)),
    valueOf: (...args) => recorded((asked) => asked.valueOf(...args)),
    outsideTypesOf: (...args) => recorded((asked) => asked.outsideTypesOf?.(...args) ?? []),
  };
  try {
    return { unit, result: input.pack.unitFacts(unit, { config: input.config, file }, recording), lookups };
  } catch (error) {
    return { unit, result: { failure: unitFailure(unit, error) }, lookups };
  }
}

/**
 * The units of a file with their facts. The facts depend on the file, the setup file (one per report) and the model
 * index only. So units built for the other snapshot are used again when this snapshot's index answers every question
 * they asked in the same way; else the file is parsed and built afresh.
 */
function buildUnits(parsed: ParsedFile, models: ModelIndex, input: SnapshotInput): BuiltUnit[] {
  const earlier = input.built.get(builtKey(parsed.source));
  const sameAnswers = earlier?.units.every(({ lookups }) => lookups.every(({ ask, answer }) => JSON.stringify(ask(models)) === answer));
  if (earlier && sameAnswers) return earlier.units;
  const fresh = parsed.tree ? parsed : parseFile(parsed.source, input);
  // The same text was parsed before without a problem, so it cannot have one now.
  if ("problem" in fresh) throw new Error(`${parsed.source.path} could not be parsed again`);
  const units = fresh.units.map((unit) => buildUnit(unit, fresh.facts, models, input));
  if (!input.changedFiles.has(parsed.source.path)) {
    input.built.set(builtKey(parsed.source), { facts: fresh.facts, units });
    input.trees.dispose(fresh.tree!);
  }
  return units;
}

/** The files an imported module may be, by the same module rules as calls. */
function moduleResolver(index: SymbolIndex): ModuleResolver {
  const local = "module";
  return (file, module) =>
    index.lookupPath(file, [local], 0, [{ local, module, name: null }]).symbols.flatMap((symbol) => (symbol.kind === "module" ? [symbol.file] : []));
}

/**
 * Reads, parses and extracts every source file at `ref` (the cross-file index needs the whole repo). Trees of
 * unchanged files are disposed as soon as their facts are built; trees of changed files stay with `trees`.
 * A step that fails for one file or unit is recorded as extract-error and the rest goes on; a failure of a
 * whole-repo step (model index, symbol index) is a real engine failure and throws.
 */
async function loadSnapshot(repo: GitRepo, ref: string, input: SnapshotInput): Promise<Snapshot> {
  const { pack } = input;
  const { readable, skipped: skippedFiles } = await readSources(repo, ref, pack);
  const changedTexts = new Map(readable.filter(({ path }) => input.changedFiles.has(path)).map(({ path, text }) => [path, text]));
  const parsed: ParsedFile[] = [];
  for (const source of readable) {
    const earlier = input.changedFiles.has(source.path) ? undefined : input.built.get(builtKey(source));
    const result = earlier ? { source, tree: null, facts: earlier.facts, units: earlier.units.map(({ unit }) => unit) } : parseFile(source, input);
    if ("problem" in result) skippedFiles.push(result.problem);
    else parsed.push(result);
  }

  const fileFacts = parsed.map((p) => p.facts);
  const unreadableFiles = skippedFiles.map((entry) => entry.file);
  const indexOptions = {
    unreadableFiles,
    sourceRoots: input.config.source_roots,
    isTestFile: (file: string) => isTestUnitFile(pack, file, input.config.tests.roots),
  };
  // Model names are read with the same module rules as calls; unit facts are not needed for that.
  const names = buildIndex(parsed.flatMap((p) => p.units), fileFacts, new Map(), indexOptions);
  const models = pack.buildModelIndex(fileFacts, classResolver(names), moduleResolver(names));
  const units: Unit[] = [];
  const ownFacts = new Map<string, UnitFacts>();
  const unrecognisedByUnit = new Map<string, Finding[]>();
  const failures: Finding[] = [];
  const migrations: Snapshot["migrations"] = [];
  const tables: Snapshot["tables"] = [];
  const sqlTexts: Snapshot["sqlTexts"] = [];
  for (const file of parsed) {
    for (const { unit, result } of buildUnits(file, models, input)) {
      units.push(unit);
      if ("failure" in result) {
        failures.push(result.failure);
        continue;
      }
      ownFacts.set(unit.id, result.facts);
      unrecognisedByUnit.set(unit.id, result.unrecognised);
    }
    const { path } = file.source;
    if (file.tree === null || !input.changedFiles.has(path)) continue;
    try {
      migrations.push({ file: path, facts: pack.migrations(file.tree, path) });
      tables.push({ file: path, facts: pack.tables(file.tree) });
      sqlTexts.push({ file: path, facts: pack.sqlTexts(file.tree) });
    } catch (error) {
      failures.push(fileFailure(path, error));
    }
  }

  const index = buildIndex(units, fileFacts, ownFacts, indexOptions);
  const { facts, failures: linkFailures } = pack.linkFacts(units, ownFacts, fileFacts, repoNames(index));
  failures.push(...linkFailures.map(({ unit, error }) => unitFailure(unit, error)));
  const callSites = units.flatMap((unit) => {
    try {
      return callSitesOf(unit, facts.get(unit.id), index);
    } catch (error) {
      failures.push(unitFailure(unit, error));
      return [];
    }
  });
  const entryPoints = entryPointsOf(pack, units, facts, fileFacts, input.config, confirmedCalls(callSites), failures);
  return {
    units,
    facts,
    entryPoints,
    ...edgesOf(callSites, units),
    migrations,
    tables,
    sqlTexts,
    skippedFiles,
    failures,
    unrecognisedByUnit,
    changedTexts,
  };
}

/** The call sites with the edges they give. */
function edgesOf(callSites: CallSite[], units: Unit[]): Pick<Snapshot, "callSites" | "edges" | "runEdges"> {
  const edges = callSites.map(({ from, to, call, certainty }) => ({ from, to, text: maskUrlSecrets(call.text), certainty }));
  return { callSites, edges, runEdges: [...edges, ...constructorEdges(units)] };
}

/**
 * Every call of a unit with what it resolves to. A call the rule pack read as an outside-service call gives no
 * unresolved edge: the service call already says where it goes.
 */
function callSitesOf(unit: Unit, unitFacts: UnitFacts | undefined, index: SymbolIndex): CallSite[] {
  if (!unitFacts) return [];
  const isService = (call: CallFact): boolean => unitFacts.services.some((s) => s.line === call.line && s.call === call.text);
  return unitFacts.calls.flatMap((call) =>
    resolveCall(call, unit, index)
      .filter((resolution) => resolution.target !== null || !isService(call))
      .map((resolution) => ({ from: unit.id, to: resolution.target, certainty: resolution.certainty, call, ...(resolution.byName ? { byName: true as const } : {}) })),
  );
}

/**
 * Entry points of all units in one call. When that throws, each unit is tried alone (with only its facts), so one
 * unit the rule pack cannot read loses only its own entry points; each failing unit is recorded.
 */
function entryPointsOf(
  pack: RulePack,
  units: Unit[],
  facts: Map<string, UnitFacts>,
  fileFacts: FileFacts[],
  config: Config,
  confirmed: ReadonlyMap<string, string>,
  failures: Finding[],
): EntryPoint[] {
  try {
    return pack.entryPoints(units, facts, fileFacts, config, confirmed);
  } catch {
    const found = new Map<string, EntryPoint>();
    for (const unit of units) {
      const own = facts.get(unit.id);
      try {
        const alone = pack.entryPoints(units, own ? new Map([[unit.id, own]]) : new Map(), fileFacts, config, confirmed);
        for (const entry of alone) found.set(`${entry.unit}|${entry.kind}|${entry.label}`, entry);
      } catch (error) {
        failures.push(unitFailure(unit, error));
      }
    }
    return [...found.values()];
  }
}

/** Source files at `ref` read as text, and the ones that could not be read, with why. */
async function readSources(
  repo: GitRepo,
  ref: string,
  pack: RulePack,
): Promise<{ readable: SourceFile[]; skipped: Finding[] }> {
  const skipped: Finding[] = [];
  const toRead: TreeEntry[] = [];
  for (const entry of await repo.listTree(ref)) {
    if (!isSourceOf(pack, entry.path)) continue;
    if (entry.type !== "blob" || !REGULAR_FILE_MODES.has(entry.mode)) skipped.push(wholeFile(entry.path, "not-a-file"));
    else if (entry.size !== null && entry.size > MAX_FILE_BYTES) skipped.push(wholeFile(entry.path, "too-large"));
    else toRead.push(entry);
  }
  const blobs = await repo.readBlobs(toRead.map((entry) => entry.object));
  const readable: SourceFile[] = [];
  for (const entry of toRead) {
    const text = decodeText(blobs.get(entry.object)!);
    if (text === null) skipped.push(wholeFile(entry.path, "binary"));
    else readable.push({ path: entry.path, object: entry.object, text });
  }
  return { readable, skipped };
}

/** UTF-8 text, or null for bytes that are binary (a NUL byte) or not valid UTF-8. */
function decodeText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Parses one file and extracts its file facts and units. A tree with a syntax error is disposed at once. */
function parseFile(source: SourceFile, input: SnapshotInput): ParsedFile | { problem: Finding } {
  const { path: file, text } = source;
  const tree = input.trees.track(parse(input.parser, text));
  const error = hasSyntaxError(tree);
  if (error) {
    input.trees.dispose(tree);
    return { problem: { file, line: error.line, text: sourceLine(text, error.line), reason: "parse-error" } };
  }
  try {
    return { source, tree, facts: input.pack.fileFacts(tree, file), units: input.pack.extractUnits(tree, file) };
  } catch (extractError) {
    input.trees.dispose(tree);
    return { problem: fileFailure(file, extractError) };
  }
}

function sourceLine(text: string, line: number): string {
  return oneLine(text.split("\n")[line - 1] ?? "", MAX_TEXT);
}

function oneLine(text: string, max: number): string {
  return text.trim().replace(/\s+/g, " ").slice(0, max);
}

function wholeFile(file: string, reason: UnrecognisedReason): Finding {
  return { file, line: 0, text: "", reason };
}

function errorMessage(error: unknown): string {
  return oneLine(error instanceof Error ? error.message : String(error), MAX_ERROR_TEXT);
}

function fileFailure(file: string, error: unknown): Finding {
  return { file, line: 0, text: errorMessage(error), reason: "extract-error" };
}

function startsOf(units: ReportUnit[], base: EntryPoint[], head: EntryPoint[]): Record<string, string[]> {
  return Object.fromEntries(units.flatMap(({ id, status }) => {
    const labels = (status === "removed" ? base : head).filter((entry) => entry.unit === id).map((entry) => entry.label);
    return labels.length === 0 ? [] : [[id, [...new Set(labels)].sort()]];
  }));
}

/** The unit each certain call goes to, by callKey. */
function confirmedCalls(callSites: CallSite[]): Map<string, string> {
  return new Map(callSites.flatMap(({ from, to, call, certainty }) => (to === null || certainty !== "confirmed" ? [] : [[callKey(from, call.text), to] as const])));
}

function unitFailure(unit: Unit, error: unknown): Finding {
  return { file: unit.file, line: unit.range.start, text: `${unit.qualifiedName}: ${errorMessage(error)}`, reason: "extract-error" };
}

/** A call that builds a class runs its __init__ (and a dataclass's __post_init__). */
function constructorEdges(units: Unit[]): RawEdge[] {
  const methods = new Set(units.filter((u) => u.kind === "method").map((u) => u.id));
  return units
    .filter((unit) => unit.kind === "class")
    .flatMap((unit) =>
      ["__init__", "__post_init__"]
        .filter((name) => methods.has(`${unit.id}.${name}`))
        .map((name) => ({ from: unit.id, to: `${unit.id}.${name}`, text: name, certainty: "confirmed" as const })),
    );
}

// ---- the report ----

/**
 * Units whose text did not change (in a changed file, or in any file outside the change) but whose calls now
 * resolve to other units for sure: an import, alias or re-export elsewhere changed. Only `confirmed` targets
 * count: a call whose confirmed targets were added, removed or replaced, or a call that had a confirmed target
 * and now has none (or the reverse). Targets found only by matching a method name are `possible` and never count,
 * so adding a class with a common method name (`get`, `save`) somewhere does not flag every caller in the repo.
 * Each becomes a `changed` pair with the kind call-target and one detail per such call text. Renamed units are
 * compared under their head ids.
 */
function retargetedPairs(
  pairs: UnitPair[],
  base: Snapshot,
  head: Snapshot,
  shown: (file: string) => boolean,
  scope: ChangeScope,
): Array<{ pair: ChangedPair; unit: UnitRow }> {
  const headIdOf = headIdsOf(pairs);
  const toHeadId = (id: string): string => headIdOf.get(id) ?? id;
  const before = callTargetsByUnit(base.edges, toHeadId);
  const after = callTargetsByUnit(head.edges, (id) => id);
  return unchangedCandidates(pairs, base, head, shown, scope).flatMap((pair) => {
    const details = retargetDetails(before.get(pair.id) ?? new Map(), after.get(pair.id) ?? new Map(), toHeadId);
    if (details.length === 0) return [];
    return [{ pair: { ...pair, status: "changed" as const }, unit: callTargetUnit(pair, details) }];
  });
}

/**
 * Head units with the same text on both sides that the report does not list yet: unchanged pairs in changed
 * files, and units of files outside the change with the same id at base. Files `shown` rejects are left out.
 */
function unchangedCandidates(
  pairs: UnitPair[],
  base: Snapshot,
  head: Snapshot,
  shown: (file: string) => boolean,
  scope: ChangeScope,
): BothSides[] {
  const reported = new Set(pairs.filter(isChanged).flatMap((p) => [p.base?.id, p.head?.id]));
  const baseById = new Map(base.units.map((unit) => [unit.id, unit]));
  const pairByHeadId = new Map(pairs.flatMap((p) => (p.head ? [[p.head.id, p] as const] : [])));
  return head.units.flatMap((headUnit): BothSides[] => {
    if (reported.has(headUnit.id) || !shown(headUnit.file)) return [];
    const paired = pairByHeadId.get(headUnit.id);
    const baseUnit = paired ? paired.base : scope.headFiles.has(headUnit.file) ? null : baseById.get(headUnit.id);
    if (!baseUnit) return [];
    return [{ id: headUnit.id, status: "unchanged", base: baseUnit, head: headUnit }];
  });
}

/**
 * Unchanged units that make a route. None when a changed file could not be read: a path constant in it would be
 * known on one side only, and every route using it would look changed.
 */
function routePairs(pairs: UnitPair[], base: Snapshot, head: Snapshot, shown: (file: string) => boolean, scope: ChangeScope): UnitPair[] {
  if ([...base.skippedFiles, ...head.skippedFiles].some(({ file }) => scope.baseFiles.has(file) || scope.headFiles.has(file))) return [];
  const routed = (pair: BothSides): boolean =>
    [base.facts.get(pair.base.id), head.facts.get(pair.head.id)].some((facts) => (facts?.routes.length ?? 0) > 0);
  return unchangedCandidates(pairs, base, head, shown, scope).filter(routed);
}

/** Calling unit to call text to its sorted confirmed targets ([] for a call with none). */
type CallTargets = Map<string, Map<string, string[]>>;

/**
 * The confirmed targets of every call, per calling unit and call text. The calling unit's id passes through
 * `callerId`; targets keep the ids of their own version.
 */
function callTargetsByUnit(edges: RawEdge[], callerId: (id: string) => string): CallTargets {
  const byUnit: CallTargets = new Map();
  for (const edge of edges) {
    const from = callerId(edge.from);
    const byText = byUnit.get(from) ?? new Map<string, string[]>();
    byUnit.set(from, byText);
    const targets = byText.get(edge.text) ?? [];
    const confirmed = edge.to !== null && edge.certainty === "confirmed" ? [edge.to] : [];
    byText.set(edge.text, [...new Set([...targets, ...confirmed])].sort());
  }
  return byUnit;
}

const NO_CONFIRMED_TARGET = "no confirmed target";

const sameIds = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * One "<call>: now <targets> (was <targets>)" per call text whose confirmed targets differ, sorted by call text.
 * `was` holds base ids and `now` head ids: they are compared once `toHeadId` maps the base ids, and each side is
 * printed with the ids of its own version.
 */
function retargetDetails(was: Map<string, string[]>, now: Map<string, string[]>, toHeadId: (id: string) => string): string[] {
  const texts = [...new Set([...was.keys(), ...now.keys()])].sort();
  return texts.flatMap((text) => {
    const old = was.get(text) ?? [];
    const fresh = now.get(text) ?? [];
    if (sameIds([...new Set(old.map(toHeadId))].sort(), fresh)) return [];
    return [`${text}: now ${fresh.join(", ") || NO_CONFIRMED_TARGET} (was ${old.join(", ") || NO_CONFIRMED_TARGET})`];
  });
}

/** A report unit before the engine marks whether its file is a test file. */
type UnitRow = Omit<ReportUnit, "is_test">;

function callTargetUnit(pair: BothSides, details: string[]): UnitRow {
  return {
    id: pair.id,
    status: "changed",
    kinds: ["call-target"],
    file: pair.head.file,
    details,
    lines: { base: pair.base.range, head: pair.head.range },
    callers: [],
    tests: [],
  };
}

/** Report units of the changed pairs. A unit whose classification fails is kept with no kinds and recorded. */
function reportUnits(
  pairs: UnitPair[],
  baseFacts: Map<string, UnitFacts>,
  headFacts: Map<string, UnitFacts>,
): { units: UnitRow[]; classifyFailures: Finding[] } {
  const classifyFailures: Finding[] = [];
  const classifyOrRecordFailure = (pair: UnitPair, shown: Unit): Classification => {
    try {
      return classifyChange(
        pair,
        pair.base ? (baseFacts.get(pair.base.id) ?? null) : null,
        pair.head ? (headFacts.get(pair.head.id) ?? null) : null,
      );
    } catch (error) {
      classifyFailures.push(unitFailure(shown, error));
      return { kinds: [], details: [] };
    }
  };
  const units = pairs
    .filter(isChanged)
    .map((pair): UnitRow => {
      const shown = shownUnit(pair);
      const classification = classifyOrRecordFailure(pair, shown);
      return {
        id: pair.id,
        status: pair.status,
        kinds: classification.kinds,
        file: shown.file,
        details: [...classification.details, ...new Set([...(pair.base?.normNotes ?? []), ...(pair.head?.normNotes ?? [])])],
        lines: { base: pair.base?.range ?? null, head: pair.head?.range ?? null },
        callers: [],
        tests: [],
      };
    });
  return { units, classifyFailures };
}

interface Assembly {
  /** Folder names that hold tests. */
  testRoots: string[];
  repo: GitRepo;
  pack: RulePack;
  baseSha: string;
  headSha: string;
  scope: ChangeScope;
  base: Snapshot;
  head: Snapshot;
  pairs: UnitPair[];
  hidden: Set<string>;
  units: ReportUnit[];
  classifyFailures: Finding[];
  setup: SetupFileFacts;
  /** A file that is no test, inside --path, and readable on both sides. */
  isShownSource: (file: string) => boolean;
  /** Unchanged units whose routes may differ all the same: a prefix or path constant elsewhere changed. */
  routePairs: UnitPair[];
}

function assemble(input: Assembly): Report {
  const { repo, pack, baseSha, headSha, base, head, pairs, hidden } = input;
  const changedPairs = pairs.filter(isChanged);
  const headIdOf = headIdsOf(pairs);
  const toHeadId = (id: string): string => headIdOf.get(id) ?? id;
  const callEdges = diffCallEdges(base.edges, head.edges, new Set(changedPairs.map((pair) => pair.id)), toHeadId);
  const units = withLikelyOrigins(input.units, findLikelyOrigins(changedPairs, callEdges));
  // Units of hidden files stay in the graph (calls through them still resolve) but add no service calls.
  const baseFacts = withoutFiles(base.facts, hidden);
  const headFacts = withoutFiles(head.facts, hidden);
  const side = (snapshot: Snapshot, facts: Map<string, UnitFacts>) => ({
    entryPoints: snapshot.entryPoints,
    edges: snapshot.runEdges,
    facts,
    callSites: snapshot.callSites,
  });

  const callerSide = (snapshot: Snapshot, which: Side): CallerSide => ({
    side: which,
    callSites: snapshot.callSites,
    entryPoints: snapshot.entryPoints,
    constructors: constructorEdges(snapshot.units).flatMap(({ from, to }) => (to === null ? [] : [{ from, to }])),
    isTest: (file) => isTestUnitFile(pack, file, input.testRoots),
  });

  const services = buildServices(side(base, baseFacts), side(head, headFacts), pairs);
  const serviceRoutes = buildServiceRoutes(side(base, baseFacts), side(head, headFacts), pairs);
  const notRead = withSafetyNet(unrecognised(input, changedPairs), input);
  return {
    schema: 1,
    repo: repo.name,
    base: baseSha.slice(0, SHORT_SHA),
    head: headSha.slice(0, SHORT_SHA),
    base_source: baseSourceOf(input.setup),
    language: [pack.language],
    units,
    call_edges: callEdges,
    services,
    service_routes: serviceRoutes,
    data: buildData({
      base: { migrations: base.migrations, tables: base.tables, sqlTexts: base.sqlTexts, facts: base.facts },
      head: { migrations: head.migrations, tables: head.tables, sqlTexts: head.sqlTexts, facts: head.facts },
      pairs,
      oldPathOf: (file) => input.scope.oldPaths.get(file) ?? file,
      isShown: (file) => !hidden.has(file),
      isShownSource: input.isShownSource,
    }),
    contracts: buildContracts(pairs, base.facts, head.facts, input.routePairs),
    entry_points: startsOf(units, base.entryPoints, head.entryPoints),
    callers: [
      ...buildCallers(units.filter((unit) => unit.status !== "removed").map((unit) => unit.id), callerSide(head, "head")),
      ...buildCallers(units.filter((unit) => unit.status === "removed").map((unit) => unit.id), callerSide(base, "base")),
    ],
    field_traces: [],
    tour: [],
    unrecognised: notRead,
    test_files: [...new Set([
      ...services.flatMap((change) => [...change.before, ...change.after]), ...serviceRoutes, ...notRead,
    ].map(({ file }) => file))].filter((file) => isTestUnitFile(pack, file, input.testRoots)).sort(),
  };
}

/**
 * A changed source file that ends with no reported unit and no unrecognised entry gets an entry with its first
 * changed line (reason no-unit-change), so a change the engine cannot place is never silent. Two cases are not a
 * silent change: a rename with equal content, and a file whose only changed lines are units reported as moved to
 * another file (blank lines aside).
 */
function withSafetyNet(entries: Unrecognised[], { scope, base, head, units, pairs }: Assembly): Unrecognised[] {
  const seen = new Set([...units.map((unit) => unit.file), ...entries.map((entry) => entry.file)]);
  const movedOut = movedOutRanges(pairs);
  const files = [...new Set([...scope.headFiles, ...[...scope.baseFiles].filter((file) => !scope.renamedFiles.has(file))])];
  const missing = files.flatMap((file) => {
    const oldPath = scope.oldPaths.get(file) ?? file;
    if (seen.has(file) || seen.has(oldPath)) return [];
    const headText = head.changedTexts.get(file);
    const baseText = base.changedTexts.get(oldPath);
    const shown: { side: Side; file: string; text: string } | null =
      headText !== undefined ? { side: "head", file, text: headText }
      : baseText !== undefined ? { side: "base", file: oldPath, text: baseText }
      : null;
    if (shown === null || baseText === headText) return [];
    if (baseText !== undefined && headText !== undefined && onlyMovedOut(baseText, headText, movedOut.get(oldPath) ?? [])) return [];
    const at = firstChangedLine(baseText ?? "", headText ?? "");
    const text = at === 0 ? "" : sourceLine(shown.text, at);
    return [{ file: shown.file, line: at, text, reason: "no-unit-change" as const, side: shown.side, in_change: true }];
  });
  if (missing.length === 0) return entries;
  return [...entries, ...missing].sort(compareUnrecognised);
}

/** Base line ranges of units reported as moved (or renamed) out of each base file into another file. */
function movedOutRanges(pairs: UnitPair[]): Map<string, LineRange[]> {
  const ranges = new Map<string, LineRange[]>();
  for (const pair of pairs) {
    if ((pair.status !== "moved" && pair.status !== "renamed") || pair.base.file === pair.head.file) continue;
    ranges.set(pair.base.file, [...(ranges.get(pair.base.file) ?? []), pair.base.range]);
  }
  return ranges;
}

/** Every line removed from `before` lies in one of `ranges` or is blank, and every line added to `after` is blank. */
function onlyMovedOut(before: string, after: string, ranges: LineRange[]): boolean {
  if (ranges.length === 0) return false;
  const { removed, added } = changedLines(before.split("\n"), after.split("\n"));
  const blank = (text: string): boolean => text.trim() === "";
  const inRange = (line: number): boolean => ranges.some((range) => range.start <= line && line <= range.end);
  return removed.every(({ line, text }) => blank(text) || inRange(line)) && added.every(({ text }) => blank(text));
}

/** The order of the unrecognised list: file, line, reason, text, side. */
function compareUnrecognised(a: Unrecognised, b: Unrecognised): number {
  return compareTuples([a.file, a.line, a.reason, a.text, a.side], [b.file, b.line, b.reason, b.text, b.side]);
}

function withoutFiles(facts: Map<string, UnitFacts>, files: Set<string>): Map<string, UnitFacts> {
  if (files.size === 0) return facts;
  return new Map([...facts].filter(([id]) => !files.has(fileOfUnitId(id))));
}

/**
 * Everything not read: changed files in no supported language; every source file at head that was skipped (it
 * weakens resolution even when unchanged); skipped changed files at base; steps that failed for one unit or file;
 * and what the extractors could not read in each changed unit and in every unit a changed unit reaches.
 * Each entry says its side and whether its file is in the change. An entry seen on both sides (same reason and
 * text; for a whole-file entry, the same file) is listed once, on the head side; a base-only entry is a construct
 * the change removed. Sorted, without repeats. A unit that fails several steps is listed once.
 */
function unrecognised({ scope, base, head, classifyFailures, setup }: Assembly, changedPairs: ChangedPair[]): Unrecognised[] {
  const inChange = (side: Side, file: string): boolean =>
    (side === "head" ? scope.headFiles : scope.baseFiles).has(file) || scope.otherFiles.includes(file) || file === CONFIG_FILE;
  const on = (side: Side, entries: Finding[]): Unrecognised[] =>
    entries.map((entry) => ({ ...entry, side, in_change: inChange(side, entry.file) }));
  const headEntries = on("head", [
    ...configChangedEntries(scope.configChanged, setup),
    ...scope.otherFiles.filter((file) => !scope.deletedFiles.has(file)).map((file) => wholeFile(file, "unsupported-language")),
    ...head.skippedFiles,
    ...head.failures,
    ...classifyFailures,
    ...reachedUnrecognised(head, changedPairs.flatMap((p) => (p.head ? [p.head.id] : []))),
  ]);
  const baseEntries = on("base", [
    ...scope.otherFiles.filter((file) => scope.deletedFiles.has(file)).map((file) => wholeFile(file, "unsupported-language")),
    ...base.skippedFiles.filter((entry) => scope.baseFiles.has(entry.file)),
    ...base.failures.filter((entry) => scope.baseFiles.has(entry.file)),
    ...reachedUnrecognised(base, changedPairs.flatMap((p) => (p.base ? [p.base.id] : []))),
  ]);
  const newPathOf = (file: string): string => scope.renamedFiles.get(file) ?? file;
  const sameConstruct = (entry: Unrecognised): string =>
    entry.text === "" || entry.reason === "extract-error"
      ? JSON.stringify(["file", entry.reason, newPathOf(entry.file)])
      : JSON.stringify(["text", entry.reason, entry.text]);
  const onHead = new Set(headEntries.map(sameConstruct));
  const entries = [...headEntries, ...baseEntries.filter((entry) => !onHead.has(sameConstruct(entry)))];
  const keyOf = (entry: Unrecognised): string =>
    JSON.stringify([entry.side, entry.file, entry.line, entry.reason, entry.reason === "extract-error" ? "" : entry.text]);
  const unique = new Map<string, Unrecognised>();
  for (const entry of entries) if (!unique.has(keyOf(entry))) unique.set(keyOf(entry), entry);
  return [...unique.values()].sort(compareUnrecognised);
}

/** The branch changed the file that steers this tool, between base and head or against the default branch. */
function configChangedEntries(changed: boolean, { source, differsFrom }: SetupFileFacts): Finding[] {
  const used = setupFileUsed(source);
  if (changed) return [configChangedEntry(`the setup file changed between base and head; this report uses ${used}`)];
  if (differsFrom === null) return [];
  return [configChangedEntry(`the setup file at head differs from the one on ${differsFrom}; this report uses ${used}`)];
}

function setupFileUsed(source: SetupFileSource): string {
  switch (source.kind) {
    case "reviewed-commit":
      return "the head version";
    case "given":
      return "the file given with --config";
  }
}

function configChangedEntry(text: string): Finding {
  return { file: CONFIG_FILE, line: 0, text, reason: "config-changed" };
}

/** Where the base came from when a setup file, not the caller, named it: the branch chose what it is compared against. */
function baseSourceOf({ base, source }: SetupFileFacts): BaseSource | null {
  if (base === null) return null;
  switch (source.kind) {
    case "reviewed-commit":
      return { from: "reviewed-commit", ...base };
    case "given":
      return { from: "config-flag", path: source.path, ...base };
  }
}

function reachedUnrecognised(snapshot: Snapshot, starts: string[]): Finding[] {
  return reachableFrom(starts, snapshot.runEdges).flatMap((id) => snapshot.unrecognisedByUnit.get(id) ?? []);
}
