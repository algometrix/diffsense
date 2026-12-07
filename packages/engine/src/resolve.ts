// Cross-file symbol index and call resolution: which repo unit each call goes to, and how sure the engine is.
// Works on plain data only (unit ids, file facts, unit facts), never on tree-sitter nodes, so it runs after
// the trees are disposed.
//
// Certainty contract. A call is `confirmed` only when the code names its target statically:
//   1. a bare name defined in the caller's module;
//   2. a name or `<alias>.<name>` reached through an import that maps to exactly one repo file;
//   3. `self.<name>` / `cls.<name>` / `super().<name>` found on the caller's class or a base class in the repo;
//   4. `<recv>.<name>` where <recv> is a parameter, an annotated local, or a `self.<attr>`, whose type annotation names one repo class.
// Every other name match is `possible`, and only when more than the name speaks for it (see withReason); a name that could be a repo function but matches nothing is
// `unresolved`. A call on an object (anything but a module) matches methods only, never a free function.
// Names from outside the repo and builtins produce no edge at all.
//
// Known limit: a method call resolves to the definition the code names (the caller's class or the first base
// that defines it). A subclass in the repo that overrides the method may be what runs, but gets no edge. Only a call through a `Protocol` or `ABC` also reaches its overrides, as `possible`.
import { posix } from "node:path";
import { calleeOfCall, unwrapAnnotation, valueAlternatives } from "./annotation.js";
import type { Certainty } from "./report.js";
import type { CallFact, ClassFacts, ClassResolver, FileFacts, ImportFact, ParamFact, RepoNames, UnitFacts } from "./rulepack.js";
import { unitId, type Unit } from "./units.js";

export interface Resolution {
  /** Unit id; null only for an unresolved call. */
  target: string | null;
  certainty: Certainty;
  /**
   * The only link is the method or function name (or too many, or no, definitions have it). Which units that gives
   * depends on every other unit of the repo, so a change of it alone says nothing about the call.
   */
  byName?: true;
}

/** At most this many name matches give `possible` edges; more is as good as no match. */
const MAX_NAME_MATCHES = 5;
/** Import chains (re-exports, aliases, base classes) are followed this deep. */
const MAX_DEPTH = 8;

const DOTTED = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/;
const LEADING_NAME = /^[A-Za-z_]\w*/;
/** A string, bytes, f-string, number, list, dict or set literal (or comprehension). */
const LITERAL = /^(?:[rRbBuUfF]{0,2}["']|[0-9]|-[0-9]|\[|\{)/;
const SUPER_CALL = /^super\(.*\)$/s;
/** The last name of a receiver written as names only: `repo` in `self.repo`; nothing for `conf["repo"]`. */
const LAST_NAME = /(?:^|\.)([A-Za-z_]\w*)$/;
/** Bases that make a class an interface: what runs is the class that implements it. */
const INTERFACE_BASES = new Set(["Protocol", "ABC"]);
/**
 * Methods of Python's own containers, strings and files. `x.get()` is far more often a dict than a repo class with a
 * method `get`, so for these the name alone is no reason for an edge.
 */
const BUILTIN_METHODS = new Set([
  // dict, list, set, deque
  "get", "update", "pop", "popitem", "items", "keys", "values", "setdefault", "clear", "copy", "fromkeys",
  "append", "extend", "insert", "remove", "sort", "reverse", "index", "count", "add", "discard", "union",
  "intersection", "difference", "issubset", "issuperset", "appendleft", "popleft",
  // str, bytes
  "format", "join", "split", "rsplit", "splitlines", "strip", "lstrip", "rstrip", "replace", "find", "encode",
  "decode", "lower", "upper", "title", "startswith", "endswith",
  // files, sockets
  "open", "close", "read", "readline", "readlines", "write", "writelines", "flush", "seek",
]);
/** Annotations that say nothing about the type. */
const UNTYPED = new Set(["Any", "object"]);

const BUILTINS = new Set([
  // functions and types
  "abs", "aiter", "all", "anext", "any", "ascii", "bin", "bool", "breakpoint", "bytearray", "bytes", "callable",
  "chr", "classmethod", "compile", "complex", "delattr", "dict", "dir", "divmod", "enumerate", "eval", "exec",
  "filter", "float", "format", "frozenset", "getattr", "globals", "hasattr", "hash", "help", "hex", "id", "input",
  "int", "isinstance", "issubclass", "iter", "len", "list", "locals", "map", "max", "memoryview", "min", "next",
  "object", "oct", "open", "ord", "pow", "print", "property", "range", "repr", "reversed", "round", "set",
  "setattr", "slice", "sorted", "staticmethod", "str", "sum", "super", "tuple", "type", "vars", "zip", "__import__",
  // exceptions
  "BaseException", "BaseExceptionGroup", "Exception", "ExceptionGroup", "ArithmeticError", "AssertionError",
  "AttributeError", "BlockingIOError", "BrokenPipeError", "BufferError", "ChildProcessError", "ConnectionError",
  "ConnectionAbortedError", "ConnectionRefusedError", "ConnectionResetError", "EOFError", "FileExistsError",
  "FileNotFoundError", "FloatingPointError", "GeneratorExit", "ImportError", "IndentationError", "IndexError",
  "InterruptedError", "IsADirectoryError", "KeyError", "KeyboardInterrupt", "LookupError", "MemoryError",
  "ModuleNotFoundError", "NameError", "NotADirectoryError", "NotImplementedError", "OSError", "OverflowError",
  "PermissionError", "ProcessLookupError", "RecursionError", "ReferenceError", "RuntimeError", "StopAsyncIteration",
  "StopIteration", "SyntaxError", "SystemError", "SystemExit", "TabError", "TimeoutError", "TypeError",
  "UnboundLocalError", "UnicodeDecodeError", "UnicodeEncodeError", "UnicodeError", "ValueError", "ZeroDivisionError",
  "Warning", "DeprecationWarning", "RuntimeWarning", "UserWarning",
]);

/** Top-level standard-library modules (public names of `sys.stdlib_module_names`, Python 3.12). */
const STDLIB_MODULES = new Set([
  "__future__", "abc", "aifc", "antigravity", "argparse", "array", "ast", "asyncio", "atexit", "audioop", "base64",
  "bdb", "binascii", "bisect", "builtins", "bz2", "cProfile", "calendar", "cgi", "cgitb", "chunk", "cmath", "cmd",
  "code", "codecs", "codeop", "collections", "colorsys", "compileall", "concurrent", "configparser", "contextlib",
  "contextvars", "copy", "copyreg", "crypt", "csv", "ctypes", "curses", "dataclasses", "datetime", "dbm", "decimal",
  "difflib", "dis", "doctest", "email", "encodings", "ensurepip", "enum", "errno", "faulthandler", "fcntl",
  "filecmp", "fileinput", "fnmatch", "fractions", "ftplib", "functools", "gc", "genericpath", "getopt", "getpass",
  "gettext", "glob", "graphlib", "grp", "gzip", "hashlib", "heapq", "hmac", "html", "http", "idlelib", "imaplib",
  "imghdr", "importlib", "inspect", "io", "ipaddress", "itertools", "json", "keyword", "lib2to3", "linecache",
  "locale", "logging", "lzma", "mailbox", "mailcap", "marshal", "math", "mimetypes", "mmap", "modulefinder", "msilib",
  "msvcrt", "multiprocessing", "netrc", "nis", "nntplib", "nt", "ntpath", "nturl2path", "numbers", "opcode",
  "operator", "optparse", "os", "ossaudiodev", "pathlib", "pdb", "pickle", "pickletools", "pipes", "pkgutil",
  "platform", "plistlib", "poplib", "posix", "posixpath", "pprint", "profile", "pstats", "pty", "pwd", "py_compile",
  "pyclbr", "pydoc", "pydoc_data", "pyexpat", "queue", "quopri", "random", "re", "readline", "reprlib", "resource",
  "rlcompleter", "runpy", "sched", "secrets", "select", "selectors", "shelve", "shlex", "shutil", "signal", "site",
  "smtplib", "sndhdr", "socket", "socketserver", "spwd", "sqlite3", "sre_compile", "sre_constants", "sre_parse",
  "ssl", "stat", "statistics", "string", "stringprep", "struct", "subprocess", "sunau", "symtable", "sys",
  "sysconfig", "syslog", "tabnanny", "tarfile", "telnetlib", "tempfile", "termios", "textwrap", "this", "threading",
  "time", "timeit", "tkinter", "token", "tokenize", "tomllib", "trace", "traceback", "tracemalloc", "tty", "turtle",
  "turtledemo", "types", "typing", "unicodedata", "unittest", "urllib", "uu", "uuid", "venv", "warnings", "wave",
  "weakref", "webbrowser", "winreg", "winsound", "wsgiref", "xdrlib", "xml", "xmlrpc", "zipapp", "zipfile",
  "zipimport", "zlib", "zoneinfo",
]);

type UnitInfo = Pick<Unit, "id" | "file" | "qualifiedName" | "kind">;
type UnitPlainFacts = Pick<UnitFacts, "params" | "imports" | "locals" | "localTypes" | "decorators" | "rebound">;

type SymbolRef = { kind: "unit"; id: string } | { kind: "module"; file: string };

/**
 * What a name or dotted path refers to. `certain` holds only when every step was unambiguous and there is
 * exactly one symbol. `external` means the name comes from a module outside the repo (no symbols).
 * `unreadable` means a repo file it may come from could not be read (a syntax error, say): never outside.
 */
interface Lookup {
  symbols: SymbolRef[];
  certain: boolean;
  external: boolean;
  unreadable?: boolean;
}

const NOTHING: Lookup = { symbols: [], certain: false, external: false };
const EXTERNAL: Lookup = { symbols: [], certain: false, external: true };
const UNREADABLE: Lookup = { symbols: [], certain: false, external: false, unreadable: true };

function lookupOf(symbols: SymbolRef[], certain: boolean): Lookup {
  const unique = [...new Map(symbols.map((s) => [s.kind === "unit" ? `u:${s.id}` : `m:${s.file}`, s])).values()];
  return { symbols: unique, certain: certain && unique.length === 1, external: false };
}

/** Union of several lookups. External only when every part is external; unreadable when any part is. */
function mergeLookups(parts: Lookup[], certain: boolean): Lookup {
  if (parts.length > 0 && parts.every((part) => part.external)) return EXTERNAL;
  const merged = lookupOf(parts.flatMap((part) => part.symbols), certain && parts.every((part) => part.certain));
  return parts.some((part) => part.unreadable) ? { ...merged, certain: false, unreadable: true } : merged;
}

const unitRef = (id: string): SymbolRef => ({ kind: "unit", id });
const moduleRef = (file: string): SymbolRef => ({ kind: "module", file });

/** The type a class gives one of its attributes, and the file whose imports the type text is read in. */
interface AttributeType {
  annotation: string;
  file: string;
  /**
   * False when the attribute is written more than once in its class, when the copied __init__ parameter is
   * also assigned in __init__, or when a base before it is unknown.
   */
  certain: boolean;
  /** Value text of each write that may replace the declared type (only read when not certain). */
  values: string[];
}

/** Classes an annotation names. External when every named type is from outside the repo or a builtin type. */
interface TypeTargets {
  classes: string[];
  certain: boolean;
  external: boolean;
}

/**
 * Repo files a module name matches; `certain` says whether one match may give a confirmed edge. `unreadable` is
 * true when the name also matches a repo file that could not be read.
 */
interface ModuleMatch {
  files: string[];
  certain: boolean;
  unreadable: boolean;
}

/** What the index knows about the repo beyond the files it read. */
export interface IndexOptions {
  /** Source files at this version that could not be read (syntax error, binary, too large, not a file). */
  unreadableFiles?: Iterable<string>;
  /**
   * Repo-relative folders that are import roots (setup file `source_roots`, already cleaned by `parseConfig`),
   * besides the repo root and `src/`.
   */
  sourceRoots?: string[];
  /** Whether a file holds test code. Code that is no test is never linked to it by name. */
  isTestFile?: (file: string) => boolean;
}

/** Every repo unit and file, indexed for name lookup. Treat it as opaque outside this module. */
export class SymbolIndex {
  private readonly units = new Map<string, UnitInfo>();
  private readonly idsByName = new Map<string, string[]>();
  private readonly callablesByLastName = new Map<string, string[]>();
  private readonly files = new Map<string, FileFacts>();
  private readonly classes = new Map<string, ClassFacts>();
  private readonly facts = new Map<string, UnitPlainFacts>();
  private readonly absoluteModules = new Map<string, ModuleMatch>();
  private readonly unreadableFiles: Set<string>;
  private readonly sourceRoots: string[];
  readonly isTestFile: (file: string) => boolean;
  /** Module name's last segment to the files of that name, so a module is found without reading every path. */
  private readonly filesByStem = new Map<string, string[]>();
  private importedBy: Map<string, Set<string>> | null = null;
  private subclasses: Map<string, string[]> | null = null;
  private readonly importerCache = new Map<string, Set<string>>();
  private readonly relatedCache = new Map<string, boolean>();

  constructor(units: Unit[], fileFacts: FileFacts[], unitFacts: Map<string, UnitFacts>, options: IndexOptions = {}) {
    this.unreadableFiles = new Set(options.unreadableFiles ?? []);
    this.sourceRoots = options.sourceRoots ?? [];
    this.isTestFile = options.isTestFile ?? (() => false);
    for (const path of new Set([...fileFacts.map((f) => f.file), ...this.unreadableFiles])) pushTo(this.filesByStem, stemOf(path), path);
    for (const file of fileFacts) {
      this.files.set(file.file, file);
      for (const cls of file.classes) this.classes.set(unitId(file.file, cls.qualifiedName), cls);
    }
    for (const unit of units) {
      this.units.set(unit.id, { id: unit.id, file: unit.file, qualifiedName: unit.qualifiedName, kind: unit.kind });
      pushTo(this.idsByName, unitId(unit.file, unit.qualifiedName), unit.id);
      if (unit.kind === "function" || unit.kind === "method") pushTo(this.callablesByLastName, unit.qualifiedName.split(".").pop()!, unit.id);
      const facts = unitFacts.get(unit.id);
      if (facts) {
        const { params, imports, locals, localTypes, decorators, rebound } = facts;
        this.facts.set(unit.id, { params, imports, locals, localTypes, decorators, rebound });
      }
    }
  }

  unit(id: string): UnitInfo | undefined {
    return this.units.get(id);
  }

  factsOf(id: string): UnitPlainFacts {
    return this.facts.get(id) ?? { params: [], imports: [], locals: {}, decorators: [], rebound: [] };
  }

  /** Functions and methods whose last name segment is `name`, in index order. */
  callablesNamed(name: string): string[] {
    return this.callablesByLastName.get(name) ?? [];
  }

  moduleAssignment(file: string, name: string): string | undefined {
    const assignments = this.files.get(file)?.moduleAssignments ?? {};
    return Object.hasOwn(assignments, name) ? assignments[name] : undefined;
  }

  /** The function `name` defined inside the caller or inside a function around it, nearest first. */
  nestedFunctions(caller: UnitInfo, name: string): string[] {
    const path = caller.qualifiedName.split(".");
    for (let length = path.length; length > 0; length--) {
      const around = path.slice(0, length).join(".");
      if (this.idsAt(caller.file, around).some((id) => this.units.get(id)?.kind === "class")) continue;
      const found = this.idsAt(caller.file, `${around}.${name}`);
      if (found.length > 0) return found;
    }
    return [];
  }

  /**
   * Whether one program can hold both files: one imports the other, or some file imports both, directly or through
   * other modules. A test that imports both says nothing about the program, so tests count only for a test caller.
   */
  canMeet(caller: string, other: string): boolean {
    if (caller === other) return true;
    const key = `${caller} ${other}`;
    const known = this.relatedCache.get(key);
    if (known !== undefined) return known;
    const withTests = this.isTestFile(caller);
    const a = this.importersOf(caller, withTests);
    const b = this.importersOf(other, withTests);
    const [small, large] = a.size < b.size ? [a, b] : [b, a];
    const met = [...small].some((file) => large.has(file));
    this.relatedCache.set(key, met);
    return met;
  }

  /** The file and every file that imports it, directly or through others. */
  private importersOf(file: string, withTests: boolean): Set<string> {
    const key = `${withTests} ${file}`;
    const known = this.importerCache.get(key);
    if (known) return known;
    const direct = (this.importedBy ??= this.readImporters());
    const found = new Set([file]);
    for (const next of found) {
      for (const importer of direct.get(next) ?? []) if (withTests || !this.isTestFile(importer)) found.add(importer);
    }
    this.importerCache.set(key, found);
    return found;
  }

  private readImporters(): Map<string, Set<string>> {
    const importers = new Map<string, Set<string>>();
    const read = (file: string, imports: ImportFact[]): void => {
      for (const { module, name } of imports) {
        const inModule = name === null || name === "*" ? [] : this.moduleFiles(joinModule(module, name), file).files;
        for (const target of [...this.moduleFiles(module, file).files, ...inModule]) {
          const known = importers.get(target);
          if (known) known.add(file);
          else importers.set(target, new Set([file]));
        }
      }
    };
    for (const facts of this.files.values()) {
      read(facts.file, facts.imports);
      read(facts.file, facts.starImports.map((star) => ({ local: "*", module: star.module, name: "*" })));
    }
    for (const [id, { imports }] of this.facts) if (imports.length > 0) read(this.units.get(id)!.file, imports);
    return importers;
  }

  /** The overrides of `name` in repo classes that name the interface `classId` as a base, directly or through others. */
  implementationsOf(classId: string, name: string): string[] {
    const cls = this.classFacts(classId);
    const unit = this.units.get(classId);
    if (!cls || !unit) return [];
    const named = cls.bases.some((base) => INTERFACE_BASES.has(base.replace(/\[.*$/s, "").split(".").pop()!));
    // `metaclass=ABCMeta` is no base; the method's own decorator says the same.
    const abstract = this.idsAt(unit.file, `${unit.qualifiedName}.${name}`).some((id) => this.factsOf(id).decorators.some((d) => /(?:^|\.)abstractmethod$/.test(d)));
    if (!named && !abstract) return [];
    const children = (this.subclasses ??= this.readSubclasses());
    const seen = new Set([classId]);
    for (const id of seen) for (const child of children.get(id) ?? []) seen.add(child);
    seen.delete(classId);
    return [...seen].flatMap((id) => {
      const child = this.units.get(id)!;
      return this.idsAt(child.file, `${child.qualifiedName}.${name}`);
    });
  }

  private readSubclasses(): Map<string, string[]> {
    const children = new Map<string, string[]>();
    for (const [id, cls] of this.classes) {
      const file = this.units.get(id)?.file;
      if (file === undefined) continue;
      for (const base of this.baseClasses(file, cls, 0)) for (const parent of base.classes) pushTo(children, parent, id);
    }
    return children;
  }

  /** The class unit that holds a method, or null for anything that is not a method. */
  enclosingClass(unit: UnitInfo): string | null {
    if (unit.kind !== "method") return null;
    const className = unit.qualifiedName.slice(0, unit.qualifiedName.lastIndexOf("."));
    return this.idsAt(unit.file, className).find((id) => this.units.get(id)?.kind === "class") ?? null;
  }

  /**
   * What a dotted path means in a file: the longest imported prefix first, then member by member.
   * `localImports` are function-local imports the caller can see; they shadow the module's names.
   */
  lookupPath(file: string, segments: string[], depth = 0, localImports: ImportFact[] = []): Lookup {
    const imports = [...localImports, ...(this.files.get(file)?.imports ?? [])];
    let prefix = segments.length;
    while (prefix > 1 && !imports.some((i) => i.local === segments.slice(0, prefix).join("."))) prefix--;
    const head = segments.slice(0, prefix).join(".");
    const local = localImports.filter((i) => i.local === head);
    let current =
      local.length > 0
        ? mergeLookups(local.map((i) => this.lookupImport(file, i, depth + 1)), local.length === 1)
        : this.lookupName(file, head, depth);
    for (const segment of segments.slice(prefix)) current = this.member(current, segment, depth);
    return current;
  }

  /** A member of a class, own definitions first, then base classes in order (`skipOwn` for super()). */
  classMember(classId: string, name: string, depth = 0, skipOwn = false): Lookup {
    const cls = this.classFacts(classId);
    const unit = this.units.get(classId);
    if (!cls || !unit || depth > MAX_DEPTH) return NOTHING;
    const own = skipOwn ? [] : this.idsAt(unit.file, `${cls.qualifiedName}.${name}`);
    if (own.length > 0) return lookupOf(own.map(unitRef), true);
    let certain = true; // stays true while every base before the match is a known repo class
    for (const base of this.baseClasses(unit.file, cls, depth)) {
      if (base.classes.length === 0) {
        certain = false;
        continue;
      }
      const found = mergeLookups(base.classes.map((id) => this.classMember(id, name, depth + 1)), certain && base.certain);
      if (found.symbols.length > 0) return found;
    }
    return NOTHING;
  }

  /**
   * True when the class or a repo base class assigns `name` as an attribute (`self.<name> = ...` in a method, or
   * `<name> = ...` in the class body), so `self.<name>()` may call that value instead of a method.
   */
  assignsAttribute(classId: string, name: string, depth = 0): boolean {
    const cls = this.classFacts(classId);
    const unit = this.units.get(classId);
    if (!cls || !unit || depth > MAX_DEPTH) return false;
    if (Object.hasOwn(cls.attributeWrites, name) || Object.hasOwn(cls.attributes, name)) return true;
    return this.baseClasses(unit.file, cls, depth).some((base) => base.classes.some((id) => this.assignsAttribute(id, name, depth + 1)));
  }

  /** The declared type of `self.<attr>`: a class-level annotation, or the annotation of the __init__ parameter copied into it. */
  attributeType(classId: string, attr: string, depth = 0): AttributeType | null {
    const cls = this.classFacts(classId);
    const unit = this.units.get(classId);
    if (!cls || !unit || depth > MAX_DEPTH) return null;
    const values = cls.attributeWrites[attr] ?? [];
    if (Object.hasOwn(cls.attributeTypes, attr)) {
      return { annotation: cls.attributeTypes[attr]!, file: unit.file, certain: values.length <= 1, values };
    }
    if (Object.hasOwn(cls.initParams, attr)) {
      const init = this.idsAt(unit.file, `${cls.qualifiedName}.__init__`)[0];
      if (!init) return null;
      const param = cls.initParams[attr]!;
      const initFacts = this.factsOf(init);
      const annotation = paramAnnotation(initFacts.params, param);
      if (!annotation) return null;
      const rebound = Object.hasOwn(initFacts.locals, param) ? [initFacts.locals[param]!] : [];
      return { annotation, file: unit.file, certain: rebound.length === 0, values: rebound };
    }
    let basesKnown = true;
    for (const base of this.baseClasses(unit.file, cls, depth)) {
      if (base.classes.length !== 1) {
        basesKnown = false;
        continue;
      }
      const found = this.attributeType(base.classes[0]!, attr, depth + 1);
      // Writes in this class also count against the base's declared type.
      if (found) return { ...found, certain: found.certain && values.length === 0 && basesKnown && base.certain, values: [...found.values, ...values] };
    }
    return null;
  }

  /**
   * The values written to `self.<attr>` in the class, or else in the nearest base that writes it, with the file they
   * are read in and the annotations of the __init__ parameters they may name.
   */
  attributeValues(classId: string, attr: string, depth = 0): { values: string[]; file: string; types: Map<string, string> } | null {
    const cls = this.classFacts(classId);
    const unit = this.units.get(classId);
    if (!cls || !unit || depth > MAX_DEPTH) return null;
    const values = cls.attributeWrites[attr] ?? [];
    if (values.length > 0) {
      const init = this.idsAt(unit.file, `${cls.qualifiedName}.__init__`)[0];
      const params = init ? this.factsOf(init).params : [];
      return { values, file: unit.file, types: new Map(params.flatMap((p) => (p.annotation === null ? [] : [[p.name, p.annotation]]))) };
    }
    for (const base of this.baseClasses(unit.file, cls, depth)) {
      const found = base.classes.length === 1 ? this.attributeValues(base.classes[0]!, attr, depth + 1) : null;
      if (found) return found;
    }
    return null;
  }

  /** True when some class above this one comes from outside the repo, so it may define any method. */
  hasOutsideAncestor(classId: string, depth = 0): boolean {
    const cls = this.classFacts(classId);
    const unit = this.units.get(classId);
    if (!cls || !unit || depth > MAX_DEPTH) return false;
    return this.baseClasses(unit.file, cls, depth).some((base) => base.external || base.classes.some((id) => this.hasOutsideAncestor(id, depth + 1)));
  }

  /**
   * True when every base class, transitively, is a repo class or comes from outside the repo, so a method no
   * repo base defines goes to a library class or to `object`. False when some base cannot be read at all.
   */
  ancestryIsKnown(classId: string, depth = 0): boolean {
    const cls = this.classFacts(classId);
    const unit = this.units.get(classId);
    if (!cls || !unit || depth > MAX_DEPTH) return false;
    return this.baseClasses(unit.file, cls, depth).every((base) =>
      base.classes.length === 0 ? base.external : base.classes.every((id) => this.ancestryIsKnown(id, depth + 1)),
    );
  }

  /** The repo classes an annotation names, after unwrapping Optional, Union, Annotated, `X | None` and quotes. */
  typeTargets(annotation: string, file: string): TypeTargets {
    const parts = unwrapAnnotation(annotation);
    const lookups = parts.map((part) => this.typeLookup(part, file));
    const classes = [...new Set(lookups.flatMap((lookup) => this.classIds(lookup)))];
    return {
      classes,
      certain: lookups.length === 1 && lookups[0]!.certain && classes.length === 1,
      external: lookups.length > 0 && lookups.every((lookup) => lookup.external),
    };
  }

  classIds(lookup: Lookup): string[] {
    return lookup.symbols.flatMap((s) => (s.kind === "unit" && this.units.get(s.id)?.kind === "class" ? [s.id] : []));
  }

  private typeLookup(typeText: string, file: string): Lookup {
    const name = typeText.replace(/\[.*$/s, "").trim();
    if (!DOTTED.test(name) || UNTYPED.has(name.split(".").pop()!)) return NOTHING;
    const lookup = this.lookupPath(file, name.split("."));
    if (lookup.symbols.length === 0 && !lookup.external && BUILTINS.has(name)) return EXTERNAL;
    return lookup;
  }

  private lookupName(file: string, name: string, depth: number): Lookup {
    const facts = this.files.get(file);
    if (!facts || depth > MAX_DEPTH) return NOTHING;
    return this.withLaterStarImports(facts, name, this.lookupOwnBinding(facts, name, depth), depth);
  }

  /** The name as the file binds it itself (definitions, imports, assignments), star imports aside. */
  private lookupOwnBinding(facts: FileFacts, name: string, depth: number): Lookup {
    const file = facts.file;
    const definitions = this.idsAt(file, name);
    const imports = facts.imports.filter((i) => i.local === name);
    // A rebinding to None does not lower certainty: a call can only succeed against the other binding.
    const rebindings = (facts.moduleBindings[name] ?? []).filter((value) => value !== "None");
    // Every binding form counts (for, with, del, global in a function...), not only `NAME = value`.
    const bindings = facts.bindingLines[name]?.length ?? 0;
    if (definitions.length > 0) {
      // Defined here and also imported or assigned: which binding wins depends on statement order.
      const imported = imports.map((i) => this.lookupImport(file, i, depth + 1)).filter((lookup) => !lookup.external);
      const rebound = imports.length > 0 || rebindings.length > 0 || bindings > 1;
      return mergeLookups([lookupOf(definitions.map(unitRef), true), ...imported], !rebound);
    }
    const aliased = rebindings.filter((value) => DOTTED.test(value)).map((value) => this.lookupPath(file, value.split("."), depth + 1));
    if (imports.length > 0) {
      // Imported and also assigned at module level (`f = wrap(f)`, `except ImportError: f = fallback`): either may win.
      const imported = imports.map((i) => this.lookupImport(file, i, depth + 1));
      const parts = aliased.length > 0 ? [...imported, ...aliased].filter((lookup) => !lookup.external) : imported;
      return mergeLookups(parts.length > 0 ? parts : imported, imports.length === 1 && rebindings.length === 0 && bindings <= 1);
    }
    if (aliased.length > 0) return mergeLookups(aliased, false);
    const dottedImports = facts.imports.filter((i) => i.name === null && i.local.startsWith(`${name}.`));
    if (dottedImports.length > 0 && dottedImports.every((i) => this.isExternalModule(i.module, file))) return EXTERNAL;
    return this.lookupStarImports(facts, name, depth);
  }

  /** `from m import *` from repo modules that define the name: possible only. */
  private lookupStarImports(facts: FileFacts, name: string, depth: number): Lookup {
    const files = facts.imports.filter((i) => i.name === "*").flatMap((i) => this.moduleFiles(i.module, facts.file).files);
    const found = mergeLookups(files.map((f) => this.lookupName(f, name, depth + 1)), false);
    return found.symbols.length > 0 ? found : NOTHING;
  }

  /**
   * A star import written after the file's first own binding of `name` may replace it: when the star module
   * defines the name, or cannot be read (outside the repo, or a file that failed to parse), the result is
   * possible only, with the star module's definition added. A star import before every own binding changes nothing.
   */
  private withLaterStarImports(facts: FileFacts, name: string, own: Lookup, depth: number): Lookup {
    const lines = facts.bindingLines[name] ?? [];
    if (lines.length === 0) return own;
    const later = facts.starImports.filter((star) => star.line > Math.min(...lines));
    if (later.length === 0) return own;
    const found: Lookup[] = [];
    let unknown = false;
    for (const star of later) {
      const module = this.moduleFiles(star.module, facts.file);
      if (module.files.length === 0) unknown = true;
      if (module.unreadable) unknown = true;
      for (const file of module.files) {
        const lookup = this.lookupName(file, name, depth + 1);
        if (lookup.symbols.length > 0 || lookup.unreadable) found.push(lookup);
      }
    }
    if (found.length === 0 && !unknown) return own;
    const merged = mergeLookups([own, ...found], false);
    return unknown && merged.external ? NOTHING : merged;
  }
  private lookupImport(file: string, imported: ImportFact, depth: number): Lookup {
    const module = this.moduleFiles(imported.module, file);
    if (module.files.length === 0 && module.unreadable) return UNREADABLE;
    if (imported.name === null) {
      if (module.files.length === 0) return module.relative ? NOTHING : EXTERNAL;
      return lookupOf(module.files.map(moduleRef), module.certain);
    }
    const name = imported.name;
    const fromModule = mergeLookups(
      module.files.map((f) => this.lookupName(f, name, depth)),
      module.certain && module.files.length === 1,
    );
    if (fromModule.symbols.length > 0) return module.unreadable ? { ...fromModule, certain: false } : fromModule;
    const submodule = this.moduleFiles(joinModule(imported.module, name), file);
    if (submodule.files.length > 0) return lookupOf(submodule.files.map(moduleRef), submodule.certain);
    if (module.unreadable || submodule.unreadable || fromModule.unreadable) return UNREADABLE;
    return module.files.length > 0 || module.relative ? NOTHING : EXTERNAL;
  }

  private member(owner: Lookup, name: string, depth: number): Lookup {
    if (owner.external) return EXTERNAL;
    const parts = owner.symbols.map((symbol) => {
      if (symbol.kind === "unit") return this.classMember(symbol.id, name, depth + 1);
      const inModule = this.lookupName(symbol.file, name, depth + 1);
      if (inModule.symbols.length > 0 || inModule.external) return inModule;
      return lookupOf(this.submoduleFiles(symbol.file, name).map(moduleRef), true);
    });
    return mergeLookups(parts, owner.certain);
  }

  /** Each base class of `cls` as the repo classes it names; no classes for an outside (`external`) or unknown base. */
  private baseClasses(file: string, cls: ClassFacts, depth: number): Array<{ classes: string[]; certain: boolean; external: boolean }> {
    return cls.bases
      .map((base) => base.replace(/\[.*$/s, "").trim())
      .filter((base) => base !== "object")
      .map((base) => {
        if (!DOTTED.test(base)) return { classes: [], certain: false, external: false };
        const lookup = this.lookupPath(file, base.split("."), depth + 1);
        return { classes: this.classIds(lookup), certain: lookup.certain, external: lookup.external };
      });
  }

  private classFacts(classId: string): ClassFacts | undefined {
    const unit = this.units.get(classId);
    if (unit?.kind !== "class") return undefined;
    return this.classes.get(unitId(unit.file, unit.qualifiedName));
  }

  private idsAt(file: string, qualifiedName: string): string[] {
    return this.idsByName.get(unitId(file, qualifiedName)) ?? [];
  }

  private isExternalModule(module: string, file: string): boolean {
    const found = this.moduleFiles(module, file);
    return !found.relative && found.files.length === 0 && !found.unreadable;
  }

  /**
   * Repo files a module name can mean, and whether a single match is certain. A relative module is read from
   * the importing file's package. For an absolute module see absoluteModuleFiles.
   */
  private moduleFiles(module: string, fromFile: string): ModuleMatch & { relative: boolean } {
    const dots = /^\.*/.exec(module)![0].length;
    if (dots === 0) return { ...this.absoluteModuleFiles(module), relative: false };
    let dir = posix.dirname(fromFile);
    for (let level = 1; level < dots; level++) {
      if (dir === ".") return { files: [], certain: false, unreadable: false, relative: true };
      dir = posix.dirname(dir);
    }
    const rest = module.slice(dots);
    const path = rest === "" ? dir : posix.join(dir, ...rest.split("."));
    const candidates = (rest === "" ? [posix.join(dir, "__init__.py")] : [`${path}.py`, posix.join(path, "__init__.py")]).map((f) =>
      posix.normalize(f),
    );
    const files = candidates.filter((f) => this.files.has(f));
    return { files, certain: true, unreadable: candidates.some((f) => this.unreadableFiles.has(f)), relative: true };
  }

  /**
   * An absolute module `a.b`:
   * (a) the file at `a/b.py` or `a/b/__init__.py` from the repo root, a top-level `src/` or a configured source
   *     root: certain;
   * (b) else, for a dotted module whose first segment is not a standard-library name, files whose path ends
   *     with that path. One match is certain only when the folder that holds `a` can be an import root: it has
   *     no `__init__.py` (so it is not itself a package). A folder inside a package is a package path, and a
   *     library of the same name is just as likely (`app/infra/redis/client.py` against `redis.client`);
   * (c) else, for a single-segment module, a standard-library name is the library (no files); any other
   *     name matches nested files, never certain.
   * Files that could not be read are matched the same way and only set `unreadable`.
   */
  private absoluteModuleFiles(module: string): ModuleMatch {
    const cached = this.absoluteModules.get(module);
    if (cached) return cached;
    const tail = module.split(".").join("/");
    const endings = [`${tail}.py`, `${tail}/__init__.py`];
    const roots = ["", "src/", ...this.sourceRoots.map((root) => `${root}/`)];
    const known = (f: string): boolean => this.files.has(f) || this.unreadableFiles.has(f);
    const rootedAll = [...new Set(endings.flatMap((end) => roots.map((root) => `${root}${end}`)))].filter(known);
    const nestedAll = (this.filesByStem.get(module.split(".").pop()!) ?? []).filter((f) => endings.some((end) => f.endsWith(`/${end}`)));
    const readable = (files: string[]): string[] => files.filter((f) => this.files.has(f));
    const unreadable = (files: string[]): boolean => files.some((f) => this.unreadableFiles.has(f));
    const firstSegment = module.split(".")[0]!;
    const match: ModuleMatch =
      rootedAll.length > 0 ? { files: readable(rootedAll), certain: true, unreadable: unreadable(rootedAll) }
      : STDLIB_MODULES.has(firstSegment) ? { files: [], certain: false, unreadable: false }
      : module.includes(".")
        ? { files: readable(nestedAll), certain: nestedAll.every((f) => this.isImportRoot(rootOf(f, endings))), unreadable: unreadable(nestedAll) }
      : STDLIB_MODULES.has(module) ? { files: [], certain: false, unreadable: false }
      : { files: readable(nestedAll), certain: false, unreadable: unreadable(nestedAll) };
    this.absoluteModules.set(module, match);
    return match;
  }

  /** A folder Python can import from: a configured source root, or a folder that is not a package itself. */
  private isImportRoot(folder: string): boolean {
    if (this.sourceRoots.includes(folder)) return true;
    const init = `${folder}/__init__.py`;
    return !this.files.has(init) && !this.unreadableFiles.has(init);
  }

  /** `pkg/__init__.py` plus "mod" gives `pkg/mod.py` or `pkg/mod/__init__.py` when they exist. */
  private submoduleFiles(packageFile: string, name: string): string[] {
    if (posix.basename(packageFile) !== "__init__.py") return [];
    const dir = posix.dirname(packageFile);
    return [posix.join(dir, `${name}.py`), posix.join(dir, name, "__init__.py")].filter((f) => this.files.has(f));
  }
}

export function buildIndex(units: Unit[], fileFacts: FileFacts[], unitFacts: Map<string, UnitFacts>, options: IndexOptions = {}): SymbolIndex {
  return new SymbolIndex(units, fileFacts, unitFacts, options);
}

/** Reads class names with the index's module rules, for the rule pack's model index. */
export function classResolver(index: SymbolIndex): ClassResolver {
  return (file, name, localImports) => {
    const lookup = index.lookupPath(file, name.split("."), 0, localImports);
    return { classes: index.classIds(lookup), known: lookup.external || lookup.symbols.length > 0 || lookup.unreadable === true, external: lookup.external };
  };
}

/** Names read with the same module rules as calls; only certain answers. */
export function repoNames(index: SymbolIndex): RepoNames {
  const moduleFile = ({ symbols, certain }: Lookup): string | null =>
    certain && symbols.length === 1 && symbols[0]!.kind === "module" ? symbols[0]!.file : null;
  return {
    unitOf(file, name) {
      const { symbols, certain } = index.lookupPath(file, name.split("."));
      return certain && symbols.length === 1 && symbols[0]!.kind === "unit" ? symbols[0]!.id : null;
    },
    moduleOf(file, module) {
      return moduleFile(index.lookupPath(file, ["#module"], 0, [{ local: "#module", module, name: null }]));
    },
    moduleNamed(file, name) {
      return moduleFile(index.lookupPath(file, name.split(".")));
    },
  };
}

/** One `confirmed` entry, or one or more `possible` entries, or one `unresolved` entry; [] for no repo call. */
export function resolveCall(call: CallFact, caller: Unit, index: SymbolIndex): Resolution[] {
  const resolutions = withReason(resolveWritten(call, caller, index), call, caller, index);
  if (!startsWithReboundName(call, caller, index)) return resolutions;
  return resolutions.map((resolution) => (resolution.certainty === "confirmed" ? { ...resolution, certainty: "possible" } : resolution));
}

/**
 * Name matches kept only when something besides the name speaks for them: the two files can be part of one program,
 * a method that containers and strings also have is called on something named like its class (`self.repo.update()`
 * and InvoiceRepo), and code that is no test never reaches test code. No match left is unresolved.
 */
function withReason(resolutions: Resolution[], call: CallFact, caller: Unit, index: SymbolIndex): Resolution[] {
  const fromTest = index.isTestFile(caller.file);
  const kept = resolutions.filter(({ target, certainty, byName }) => {
    if (target === null) return false;
    const file = index.unit(target)!.file;
    if (certainty === "possible" && !fromTest && index.isTestFile(file)) return false;
    if (!byName) return true;
    if (call.receiver !== null && BUILTIN_METHODS.has(call.name) && !isNamedLikeOwner(call.receiver, target, index)) return false;
    return index.canMeet(caller.file, file);
  });
  const named = kept.filter((resolution) => resolution.byName);
  const read = kept.filter((resolution) => !resolution.byName);
  if (named.length > 0 && named.length <= MAX_NAME_MATCHES) return kept;
  if (read.length > 0) return read;
  return resolutions.length === 0 ? [] : resolutions.some((r) => r.byName) ? NO_NAME_MATCH : UNRESOLVED;
}

/** `repo`, `_repo` or `self.repo` and a method of InvoiceRepo: the class name ends with the receiver's last name. */
function isNamedLikeOwner(receiver: string, method: string, index: SymbolIndex): boolean {
  const last = LAST_NAME.exec(receiver)?.[1]?.replace(/_/g, "").toLowerCase() ?? "";
  const owner = index.unit(method)!.qualifiedName.split(".").at(-2)?.replace(/_/g, "").toLowerCase() ?? "";
  return last.length >= 3 && owner.endsWith(last);
}

function resolveWritten(call: CallFact, caller: Unit, index: SymbolIndex): Resolution[] {
  if (call.receiver === null) return resolveBareName(call, caller, index);
  if (LITERAL.test(call.receiver)) return [];
  return resolveAttributeCall(call, call.receiver, caller, index);
}

/** The callee's first name is a parameter or local that the function (or one around it) binds more than once. */
function startsWithReboundName(call: CallFact, caller: Unit, index: SymbolIndex): boolean {
  if (call.scope !== "param" && call.scope !== "local") return false;
  const root = LEADING_NAME.exec(call.text)?.[0];
  return root !== undefined && index.factsOf(caller.id).rebound.includes(root);
}

function resolveBareName(call: CallFact, caller: Unit, index: SymbolIndex): Resolution[] {
  const facts = index.factsOf(caller.id);
  if (call.scope === "local" && facts.imports.some((i) => i.local === call.name)) {
    return fromImported(index.lookupPath(caller.file, [call.name], 0, facts.imports), call.name, index);
  }
  if (call.scope === "param") return resolveParamCall(call.name, caller, facts, index);
  if (call.scope !== "module") return resolveLocalCallee(call, caller, facts, index);
  const lookup = index.lookupPath(caller.file, [call.name]);
  if (lookup.external) return [];
  if (hasUnits(lookup)) return fromLookup(lookup);
  if (lookup.unreadable) return UNRESOLVED;
  if (BUILTINS.has(call.name)) return [];
  return byName(call.name, index);
}

/**
 * A name bound in the function or in one around it. It hides every module-level function of that name, so only what
 * it is bound to counts: a function defined there, or the name a local was assigned.
 */
function resolveLocalCallee(call: CallFact, caller: Unit, facts: UnitPlainFacts, index: SymbolIndex): Resolution[] {
  const nested = index.nestedFunctions(caller, call.name);
  if (nested.length > 0) return nested.map((target) => ({ target, certainty: "possible" }));
  const value = facts.locals[call.name];
  if (value === undefined || !DOTTED.test(value)) return [];
  const bound = index.lookupPath(caller.file, value.split("."), 0, facts.imports);
  return hasUnits(bound) ? fromLookup({ ...bound, certain: false }) : [];
}

/** A parameter called directly: `cls()` in a class method builds the class; a callback matching no repo name gives no edge. */
function resolveParamCall(name: string, caller: Unit, facts: UnitPlainFacts, index: SymbolIndex): Resolution[] {
  const classId = index.enclosingClass(caller);
  if (classId && isClassMethod(facts) && name === receiverParam(caller, facts)) return [{ target: classId, certainty: "confirmed" }];
  const matches = byName(name, index);
  return matches.some((match) => match.target === null) ? [] : matches;
}

function resolveAttributeCall(call: CallFact, receiver: string, caller: Unit, index: SymbolIndex): Resolution[] {
  const classId = index.enclosingClass(caller);
  if (SUPER_CALL.test(receiver)) return resolveSuper(call.name, caller, classId, index);
  const segments = DOTTED.test(receiver) ? receiver.split(".") : null;
  const root = LEADING_NAME.exec(receiver)?.[0] ?? null;
  const facts = index.factsOf(caller.id);
  if (call.scope === "param" && segments) {
    if (classId && segments[0] === receiverParam(caller, facts)) return resolveOnSelf(call, segments.slice(1), classId, index);
    if (segments.length > 1) return byMethodName(call.name, index);
    return resolveOnParam(call.name, segments[0]!, caller.file, facts, index);
  }
  if (call.scope === "local") {
    const imported = root ? facts.imports.filter((i) => i.local === root || i.local.startsWith(`${root}.`)) : [];
    if (imported.length > 0) return resolveOnLocalImport(call.name, segments, imported, caller.file, facts.imports, index);
    const local = segments?.length === 1 ? segments[0]! : null;
    const declared = local === null ? undefined : facts.localTypes?.[local];
    if (declared !== undefined) return resolveByType(call.name, declared, caller.file, true, index);
    const value = local === null ? undefined : facts.locals[local];
    const held = value !== undefined && DOTTED.test(value) ? value.split(".") : [];
    // `repo = self.repo`, then `repo.update()`.
    if (classId && held.length === 2 && held[0] === receiverParam(caller, facts)) {
      return resolveOnSelf(call, held.slice(1), classId, index).map((r) => (r.certainty === "confirmed" ? { ...r, certainty: "possible" } : r));
    }
    return value === undefined ? byMethodName(call.name, index) : resolveByValue(call.name, value, caller.file, index);
  }
  if (call.scope === "module" && root) return resolveOnModuleName(call, segments, root, caller.file, index);
  return byMethodName(call.name, index);
}

/**
 * `super().<name>()`: the nearest repo base that defines it. When none does and every ancestor is known (repo
 * classes, outside classes, or none at all), the call goes to a library class or to `object`: no edge.
 * Never an edge back to the caller.
 */
function resolveSuper(name: string, caller: Unit, classId: string | null, index: SymbolIndex): Resolution[] {
  const found = classId ? index.classMember(classId, name, 0, true) : NOTHING;
  if (hasUnits(found)) return fromLookup(found);
  if (classId && index.ancestryIsKnown(classId)) return [];
  const others = byMethodName(name, index).filter((match) => match.target !== caller.id);
  return others.length > 0 ? others : [{ target: null, certainty: "unresolved" }];
}

/** `<param>.<name>()`: the annotation decides, unless the function also assigns the parameter. */
function resolveOnParam(name: string, param: string, file: string, facts: UnitPlainFacts, index: SymbolIndex): Resolution[] {
  const annotation = paramAnnotation(facts.params, param);
  const assigned = Object.hasOwn(facts.locals, param) ? facts.locals[param]! : undefined;
  if (annotation === null) return assigned === undefined ? byMethodName(name, index) : resolveByValue(name, assigned, file, index);
  if (assigned === undefined) return resolveByType(name, annotation, file, true, index);
  return possibleUnion([resolveByType(name, annotation, file, false, index), resolveByBuiltValue(name, assigned, file, index)], name, index);
}

/** `<name>()` or `<module>.<name>()` through an import made inside the function. */
function resolveOnLocalImport(
  name: string,
  segments: string[] | null,
  rootImports: ImportFact[],
  file: string,
  localImports: ImportFact[],
  index: SymbolIndex,
): Resolution[] {
  if (segments) {
    const lookup = index.lookupPath(file, [...segments, name], 0, localImports);
    if (lookup.external || hasUnits(lookup)) return fromImported(lookup, name, index);
  }
  const fromOutside = rootImports.every((i) => index.lookupPath(file, [i.local], 0, [i]).external);
  return fromOutside ? [] : byName(name, index);
}

/** `self.<name>()` or `self.<attr>.<name>()` inside a method. */
function resolveOnSelf(call: CallFact, attributes: string[], classId: string, index: SymbolIndex): Resolution[] {
  if (attributes.length === 0) {
    // `self.run = cb` anywhere in the class: `self.run()` may call that value, not the method.
    const member = index.classMember(classId, call.name);
    const replaced = index.assignsAttribute(classId, call.name);
    if (!hasUnits(member) && index.hasOutsideAncestor(classId)) return []; // the class outside the repo has it
    return fromMember(replaced ? { ...member, certain: false } : member, call.name, index);
  }
  const declared = attributes.length === 1 ? index.attributeType(classId, attributes[0]!) : null;
  if (!declared) return attributes.length === 1 ? resolveByWrites(call.name, attributes[0]!, classId, index) : byMethodName(call.name, index);
  if (declared.certain) return resolveByType(call.name, declared.annotation, declared.file, true, index);
  // The declared type and each object built in a write are all candidates.
  const byType = resolveByType(call.name, declared.annotation, declared.file, false, index);
  const built = declared.values.map((value) => resolveByBuiltValue(call.name, value, declared.file, index));
  return possibleUnion([byType, ...built], call.name, index);
}

/** `self.<attr>` without a declared type: what the class builds for it (`Repo(engine)`, `repo or Repo()`). */
function resolveByWrites(name: string, attr: string, classId: string, index: SymbolIndex): Resolution[] {
  const written = index.attributeValues(classId, attr);
  if (!written) return byMethodName(name, index);
  const candidates = written.values.flatMap(valueAlternatives).map((value) => {
    const annotation = written.types.get(value);
    return annotation === undefined ? resolveByBuiltValue(name, value, written.file, index) : resolveByType(name, annotation, written.file, false, index);
  });
  return candidates.every((candidate) => candidate === null) ? byMethodName(name, index) : possibleUnion(candidates, name, index);
}

/** A receiver whose first name is module-level, imported or builtin. */
function resolveOnModuleName(call: CallFact, segments: string[] | null, root: string, file: string, index: SymbolIndex): Resolution[] {
  if (segments) {
    const lookup = index.lookupPath(file, [...segments, call.name]);
    if (lookup.external) return [];
    if (hasUnits(lookup)) return fromLookup(lookup);
    if (lookup.unreadable) return UNRESOLVED;
  }
  const rootLookup = index.lookupPath(file, [root]);
  if (rootLookup.external) return []; // a module from outside the repo, or an object built from one
  if (rootLookup.unreadable) return UNRESOLVED;
  // Only a module can hold a free function; a class or an object holds methods.
  if (rootLookup.symbols.some((symbol) => symbol.kind === "module")) return byName(call.name, index);
  if (rootLookup.symbols.length > 0) return byMethodName(call.name, index);
  const value = segments?.length === 1 ? index.moduleAssignment(file, root) : undefined;
  if (value !== undefined) return resolveByValue(call.name, value, file, index);
  if (BUILTINS.has(root)) return [];
  return byMethodName(call.name, index);
}

/** A method called on an object whose type annotation is known. */
function resolveByType(name: string, annotation: string, file: string, certain: boolean, index: SymbolIndex): Resolution[] {
  const types = index.typeTargets(annotation, file);
  if (types.external) return [];
  if (types.classes.length === 0) return byMethodName(name, index);
  const members = mergeLookups(types.classes.map((id) => index.classMember(id, name)), certain && types.certain);
  if (!hasUnits(members)) return notOnType(types.classes, index);
  const abstractTargets = fromLookup(members);
  const others = [...new Set(types.classes.flatMap((id) => index.implementationsOf(id, name)))]
    .filter((id) => !abstractTargets.some((r) => r.target === id));
  if (others.length > MAX_NAME_MATCHES) return abstractTargets;
  return [...abstractTargets, ...others.map((target): Resolution => ({ target, certainty: "possible" }))];
}

/**
 * The type is a repo class that does not define the method, nor do its repo bases. A base outside the repo has it:
 * no edge. Else the rules cannot tell (a value set as an attribute, `__getattr__`). Never a guess by name.
 */
function notOnType(classes: string[], index: SymbolIndex): Resolution[] {
  return classes.some((id) => index.hasOutsideAncestor(id)) ? [] : UNRESOLVED;
}

/**
 * A method called on a variable whose assigned value is known: a literal gives no edge, an object built from
 * an outside module gives no edge, an object built from a repo class gives `possible` (the variable may be
 * rebound elsewhere).
 */
function resolveByValue(name: string, value: string, file: string, index: SymbolIndex): Resolution[] {
  const candidates = valueAlternatives(value).map((alternative) => resolveByBuiltValue(name, alternative, file, index));
  return candidates.every((candidate) => candidate === null) ? byMethodName(name, index) : possibleUnion(candidates, name, index);
}

/** What a literal or a constructor call says about a method called on it; null for any other value (it names no type). */
function resolveByBuiltValue(name: string, value: string, file: string, index: SymbolIndex): Resolution[] | null {
  if (value === "None" || LITERAL.test(value)) return [];
  const callee = calleeOfCall(value);
  if (callee === null) return null;
  const built = index.lookupPath(file, callee.split("."));
  if (built.external || (built.symbols.length === 0 && BUILTINS.has(callee))) return [];
  const classes = index.classIds(built);
  if (classes.length === 0) return null;
  const members = mergeLookups(classes.map((id) => index.classMember(id, name)), false);
  return hasUnits(members) ? fromLookup(members) : notOnType(classes, index);
}

/** Every target any candidate gives, each `possible`; [] when every candidate gives no edge. */
function possibleUnion(candidates: Array<Resolution[] | null>, name: string, index: SymbolIndex): Resolution[] {
  const read = candidates.filter((candidate): candidate is Resolution[] => candidate !== null);
  const found = read.flat().filter((r) => r.target !== null);
  const readTargets = new Set(found.filter((r) => !r.byName).map((r) => r.target));
  const targets = [...new Set(found.map((r) => r.target))];
  if (targets.length > 0) return targets.map((target) => ({ target, certainty: "possible", ...(readTargets.has(target) ? {} : { byName: true as const }) }));
  if (read.length > 0 && read.length === candidates.length && read.every((candidate) => candidate.length === 0)) return [];
  return read.flat().some((r) => r.target === null && !r.byName) ? UNRESOLVED : byMethodName(name, index);
}

function fromImported(lookup: Lookup, name: string, index: SymbolIndex): Resolution[] {
  if (lookup.external) return [];
  if (hasUnits(lookup)) return fromLookup(lookup);
  return lookup.unreadable ? UNRESOLVED : byName(name, index);
}

const UNRESOLVED: Resolution[] = [{ target: null, certainty: "unresolved" }];
const NO_NAME_MATCH: Resolution[] = [{ target: null, certainty: "unresolved", byName: true }];

/** Rule 6: every function or method with this last name segment; `withReason` keeps those that can be meant, at most 5. */
function byName(name: string, index: SymbolIndex): Resolution[] {
  return possibleAmong(index.callablesNamed(name));
}

/**
 * Rule 6 for a call on an object (`x.reporter.info()`, `obj.run()`): methods only. A free function of the same
 * name can only be reached through a module, which is never such a receiver.
 */
function byMethodName(name: string, index: SymbolIndex): Resolution[] {
  return possibleAmong(index.callablesNamed(name).filter((id) => index.unit(id)?.kind === "method"));
}

function possibleAmong(candidates: string[]): Resolution[] {
  if (candidates.length === 0) return NO_NAME_MATCH;
  return candidates.map((target) => ({ target, certainty: "possible", byName: true }));
}

/** A member of a class that was not found: another method of that name, never a free function. */
function fromMember(members: Lookup, name: string, index: SymbolIndex): Resolution[] {
  return hasUnits(members) ? fromLookup(members) : byMethodName(name, index);
}

function hasUnits(lookup: Lookup): boolean {
  return lookup.symbols.some((s) => s.kind === "unit");
}

function fromLookup(lookup: Lookup): Resolution[] {
  const targets = lookup.symbols.flatMap((s) => (s.kind === "unit" ? [s.id] : []));
  if (lookup.certain && targets.length === 1) return [{ target: targets[0]!, certainty: "confirmed" }];
  return targets.map((target) => ({ target, certainty: "possible" }));
}

/** The name of a method's `self` or `cls` parameter; null for a static method or a non-method. */
function receiverParam(caller: Unit, facts: UnitPlainFacts): string | null {
  if (caller.kind !== "method") return null;
  if (facts.decorators.some((d) => d === "staticmethod" || d.endsWith(".staticmethod"))) return null;
  const first = facts.params[0]?.name;
  return first && !first.startsWith("*") ? first : null;
}

function isClassMethod(facts: UnitPlainFacts): boolean {
  return facts.decorators.some((d) => d === "classmethod" || d.endsWith(".classmethod"));
}

function paramAnnotation(params: ParamFact[], name: string): string | null {
  return params.find((param) => param.name === name)?.annotation ?? null;
}

function joinModule(module: string, name: string): string {
  return module.endsWith(".") ? `${module}${name}` : `${module}.${name}`;
}

/** The folder that holds a module's first segment: `app/infra` for `app/infra/redis/client.py` and `redis/client.py`. */
function rootOf(file: string, endings: string[]): string {
  const end = endings.find((ending) => file.endsWith(`/${ending}`))!;
  return file.slice(0, file.length - end.length - 1);
}

/** The name a file is imported by: `client` for `a/client.py` and `a/client/__init__.py`. */
function stemOf(file: string): string {
  const path = file.replace(/(?:\/__init__)?\.py$/, "");
  return path.slice(path.lastIndexOf("/") + 1);
}

function pushTo(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
