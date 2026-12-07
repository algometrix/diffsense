// Rule pack types: the plain-data facts a language pack reads from source, and the pack interface the engine calls.
import type { Config } from "./config.js";
import type { SupportedLanguage, SyntaxNode, Tree } from "./parse.js";
import type { DataOp, ReachCertainty, Unrecognised } from "./report.js";
import type { Unit } from "./units.js";

/** Something the engine could not read, before the engine knows its side and whether its file is in the change. */
export type Finding = Omit<Unrecognised, "side" | "in_change">;

/** One call a unit makes. `node` is valid only while its tree is alive (same rule as Unit.node). */
export interface CallFact {
  /** The callee as written, e.g. "self.repo.insert". */
  text: string;
  /** "self.repo" for the example, null for a bare name. */
  receiver: string | null;
  /** "insert" for the example. */
  name: string;
  /** Source text of each argument; keyword arguments as "key=value". */
  args: string[];
  /**
   * Per argument (same order as `args`): what a bare local name (or `key=name`) can hold at this call, as the
   * values of the assignments that reach it joined with " | " ("key=" kept); null for any other argument.
   */
  expanded?: Array<string | null>;
  line: number;
  /** Source text of each enclosing construct inside the unit, outermost first. */
  guards: string[];
  /**
   * What the first name of the callee refers to: a module-level, imported or builtin name ("module"), a
   * parameter of this unit ("param"), or anything else bound inside a function, including a parameter of an
   * enclosing function ("local"). The first name of `make().run` and `items[0].run` is the leading name.
   * Null when the callee starts with anything else, e.g. a literal or a parenthesized expression.
   */
  scope: "module" | "param" | "local" | null;
  node: SyntaxNode;
}

/** "from a.b import C as D" gives {local:"D", module:"a.b", name:"C"}; "import a.b" gives {local:"a.b", module:"a.b", name:null}. */
export interface ImportFact {
  local: string;
  module: string;
  name: string | null;
}

/** One parameter as written: "*args" and "**kw" keep their stars; the annotation without any default. */
export interface ParamFact {
  name: string;
  annotation: string | null;
}

export interface ServiceFact {
  /** The callee as written (CallFact.text) of the call that makes the service call. */
  call: string;
  service: string;
  method: string | null;
  path: string | null;
  guards: string[];
  line: number;
  timeout: string | null;
  tags: string[];
  /**
   * How sure the rules are of `method` and `path`: `possible` when the call sends a request object that the unit
   * assigns more than once or changes after building it, so the one read may not be the one sent.
   */
  certainty: ReachCertainty;
}

export interface DataOpFact {
  table: string;
  op: DataOp;
  columns: string[];
  condition: string[];
  line: number;
  /**
   * For SQL text: the whole statement without layout (the source expression when it is built at run time). Two
   * operations with other text are different, also where columns and condition do not show it.
   */
  statement?: string;
  /** Why the table is "unknown" when the engine has candidates, e.g. "table is one of: ...". */
  detail?: string;
}

export interface MigrationFact {
  table: string;
  op: string;
  column: string | null;
  index: string | null;
  nullable: boolean | null;
  detail: string | null;
  line: number;
}

/** A table as the code defines it: `Table("name", ...)` or a model class with `__tablename__`. */
export interface TableFact {
  table: string;
  line: number;
  columns: Array<{ name: string; definition: string; nullable: boolean | null; line: number }>;
}

/** SQL text held in a module-level name. */
export interface SqlTextFact {
  name: string;
  ops: DataOpFact[];
}

export interface RouteFact {
  method: string;
  path: string;
  line: number;
  /** What linkFacts needs to finish the route; absent once it has. */
  source?: RouteSource;
  /** For a route registered by a call or a table: the unit that handles it, null when it is not one known unit. */
  handler?: string | null;
  /** The handler as written in the registration. */
  handlerText?: string;
}

/** A route as written, before names of other files are read. */
export interface RouteSource {
  /** The path expression when it is not a plain literal; null when `path` is already final. */
  path: string | null;
  /** The object a decorator is called on, e.g. "router". */
  router: string | null;
  /** The route is made by a call or a table entry that names its handler, not by a decorator on the handler. */
  registered: boolean;
  /** Prefix expression of the sub-application it is added to, when the same unit mounts it exactly once. */
  prefix: string | null;
  /** `factory`: the handler is what calling the name returns. `maybe-factory`: a local helper may call it. */
  handler: { text: string; made: "named" | "factory" | "maybe-factory" } | null;
}

/** One annotated attribute of a class body: `name: annotation = default`. */
export interface FieldFact {
  name: string;
  annotation: string | null;
  default: string | null;
  line: number;
}

/** settings: fields are read from the environment. model: fields are the shape of a request, response or record. */
export type FieldRole = "settings" | "model";

/** Names of one version of the repo, each answer given only when it is certain. */
export interface RepoNames {
  /** The unit a dotted name written in `file` refers to. */
  unitOf(file: string, name: string): string | null;
  /** The repo file of a module as imported in `file`, e.g. "app.constants" or ".constants". */
  moduleOf(file: string, module: string): string | null;
  /** The repo file of the module a dotted name written in `file` refers to, e.g. "v2.urls" after `import v2`. */
  moduleNamed(file: string, name: string): string | null;
}

/** What a model class name means in one file: one table, or several model classes it may be. */
export type ModelTable = { kind: "table"; table: string } | { kind: "ambiguous"; candidates: Array<{ model: string; table: string }> };

/** The expression a name was bound to, and the file whose names that expression uses. */
export interface BoundValue {
  file: string;
  text: string;
}

/**
 * What names of other files stand for: model classes (classes that set `__tablename__`) and values such as SQL text
 * or a `Table(...)`, read through the using file's imports. Unit facts are used again for an unchanged file when
 * every answer is the same, so each lookup into another file must be a method here (see buildUnit in build.ts).
 */
export interface ModelIndex {
  /** What `name` (a dotted name as written in `file`) names; null when it is no model class. */
  tableOf(file: string, name: string, localImports: ImportFact[]): ModelTable | null;
  /** The value of a dotted name as written in `file`, aliases followed; null when it has no one known value. */
  valueOf(file: string, name: string, localImports: ImportFact[]): BoundValue | null;
  /**
   * Full names of the classes or factories from outside the repo that `<object of type>.<path...>` can be, read
   * through repo classes in any file; `type` is a class or factory name as written in `file`.
   */
  outsideTypesOf?(file: string, type: string, path: string[], localImports: ImportFact[]): string[];
}

/**
 * Class unit ids a dotted name means in a file (with function-local imports), and whether the name is known at
 * all (a repo symbol, or something from outside the repo). Given by the engine from its symbol index.
 */
export type ClassResolver = (file: string, name: string, localImports: ImportFact[]) => { classes: string[]; known: boolean; external?: boolean };

/** The files a module named in an import of `file` may be. */
export type ModuleResolver = (file: string, module: string) => string[];

/** Facts a rule pack reads from a unit that the normalized tree does not carry. */
export interface UnitFacts {
  /** The unit's parameter list and return annotation as written, e.g. "(a, b=1) -> int". */
  signature: string;
  /** Parameters in order, the receiver (self or cls) included. Empty for a class. */
  params: ParamFact[];
  /**
   * Imports made inside function bodies that this unit can see: those of its enclosing functions (outermost
   * first), then its own. Module-level imports are in FileFacts.imports.
   */
  imports: ImportFact[];
  /** Local name to the source text of the expression last assigned to it (see localAssignments). */
  locals: Record<string, string>;
  /** Local name to its annotation (`repo: Repo = app["repo"]`), when every annotation of it in the unit is the same. */
  localTypes?: Record<string, string>;
  /**
   * Names bound more than once in the unit's own scope or an enclosing function's scope (a parameter counts as
   * one binding; a rebinding to literal None and a bare annotation do not count). A call through such a name is
   * never `confirmed`.
   */
  rebound: string[];
  calls: CallFact[];
  /** Exception types the unit raises; "<re-raise>" for a bare `raise`. */
  raises: string[];
  /** Exception types the unit catches; "<bare>" for a bare `except`. */
  catches: string[];
  /** Outside-service calls the unit makes. */
  services: ServiceFact[];
  /** Database reads and writes the unit makes. */
  dataOps: DataOpFact[];
  /** For module-level code (the module unit): each import statement it runs, as written; [] for other units. */
  importStatements: string[];
  /** Source text of each decorator without the "@", in order, e.g. "click.command()". */
  decorators: string[];
  /** One fact per HTTP method of each route decorator. */
  routes: RouteFact[];
  configKeys: string[];
  logLines: string[];
  metrics: string[];
  /** For a class: the fields its body declares. */
  fields?: FieldFact[];
  /** Set by linkFacts when the class is a settings class, a pydantic model or a dataclass. */
  fieldRole?: FieldRole;
  /** Units this unit schedules by name (`add_job(module.func, ...)`), set by linkFacts. */
  jobs?: string[];
}

export interface ClassFacts {
  name: string;
  /** Dotted path of enclosing classes and functions, e.g. "Outer.Inner"; matches the class unit's qualifiedName. */
  qualifiedName: string;
  bases: string[];
  /** Class-level "table = TicketRow" gives {table: "TicketRow"}. */
  attributes: Record<string, string>;
  /** Declared attribute types: class-level "repo: ReceiptRepo" and "self.repo: ReceiptRepo = ..." in a method. */
  attributeTypes: Record<string, string>;
  /** Value text of every `self.<attr> = ...` in the class's methods, in order; "" for a tuple or augmented write. */
  attributeWrites: Record<string, string[]>;
  /**
   * "self.repo = repo" in __init__, attribute name to __init__ parameter name. Kept only when that is the
   * attribute's one assignment in the class's methods.
   */
  initParams: Record<string, string>;
  /** Annotation of each annotated __init__ parameter. */
  initParamTypes?: Record<string, string>;
}

export interface FileFacts {
  file: string;
  /** Module-level imports only (also those under a module-level `if` or `try`); see UnitFacts.imports. */
  imports: ImportFact[];
  classes: ClassFacts[];
  /** Top-level NAME = <expression text>. */
  moduleAssignments: Record<string, string>;
  /**
   * Every module-level `NAME = <expression text>` in order, also under module-level if, try and with blocks
   * at any depth (never inside a function or class body). These can rebind an imported or defined name.
   */
  moduleBindings: Record<string, string[]>;
  /** Bare function names a module-level `if __name__ == "__main__":` block calls or hands to asyncio.run and similar. */
  mainCalls: string[];
  /**
   * Line of every binding of a module-level name, in source order: imports, definitions, every assignment form,
   * `del`, and assignments in functions that declare the name `global`. A rebinding to literal None and a bare
   * annotation do not count.
   */
  bindingLines: Record<string, number[]>;
  /** `from <module> import *` at module level, with its line. */
  starImports: Array<{ module: string; line: number }>;
}

export interface RuleContext {
  config: Config;
  file: FileFacts;
}

/** A way into the code from outside: a route, a background job, a command, or a unit the setup file names. */
export interface EntryPoint {
  /** Unit id. */
  unit: string;
  label: string;
  kind: "route" | "job" | "command" | "configured";
}

/** A unit whose facts could not be joined keeps its own and is named in `failures`. */
export interface LinkedFacts {
  facts: Map<string, UnitFacts>;
  failures: Array<{ unit: Unit; error: unknown }>;
}

/** Names a call by the unit that makes it and the callee as written. */
export const callKey = (unitId: string, callee: string): string => `${unitId} ${callee}`;

/** Everything the engine needs to know about one language. */
export interface RulePack {
  language: SupportedLanguage;
  extensions: string[];
  /** Whether a repo path is named like a test file in this language (the setup file's test roots are separate). */
  isTestFile(path: string): boolean;
  extractUnits(tree: Tree, file: string): Unit[];
  fileFacts(tree: Tree, file: string): FileFacts;
  unitFacts(unit: Unit, ctx: RuleContext, models: ModelIndex): { facts: UnitFacts; unrecognised: Finding[] };
  /** The facts of one version with what other files say about them. Must not change the facts it is given. */
  linkFacts(units: Unit[], facts: Map<string, UnitFacts>, fileFacts: FileFacts[], names: RepoNames): LinkedFacts;
  migrations(tree: Tree, file: string): MigrationFact[];
  /** The database tables a file defines, with their columns. */
  tables(tree: Tree): TableFact[];
  /** The SQL a file holds in module-level names, whoever runs it. */
  sqlTexts(tree: Tree): SqlTextFact[];
  /** `confirmedCalls`: the unit each certain call goes to, by callKey. */
  entryPoints(units: Unit[], facts: Map<string, UnitFacts>, fileFacts: FileFacts[], config: Config, confirmedCalls: ReadonlyMap<string, string>): EntryPoint[];
  buildModelIndex(allFileFacts: FileFacts[], resolveClasses: ClassResolver, resolveModule: ModuleResolver): ModelIndex;
}
