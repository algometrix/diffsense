// The optional per-repo setup file (.diffsense.yml): types, defaults, and a validating loader.
import { parse as parseYaml } from "yaml";
import { ConfigError } from "./errors.js";
import type { GitRepo } from "./git.js";
import { normalFolder } from "./paths.js";

export interface ServiceConfig {
  name: string;
  wrappers: string[];
  path_table: string | null;
}

export interface Config {
  base: string | null;
  services: ServiceConfig[];
  entry_points: string[];
  /** Repo-relative folders Python imports from, besides the repo root and a top-level `src/`. */
  source_roots: string[];
  tests: { roots: string[] };
  /** Accepted and validated now; read by a later version (the AI tools a later command may start). */
  ai: { tools: Record<string, string> };
}

export const DEFAULT_CONFIG: Config = {
  base: null,
  services: [],
  entry_points: [],
  source_roots: [],
  tests: { roots: ["tests", "test"] },
  ai: { tools: { claude: "claude -p", codex: "codex exec", opencode: "opencode run" } },
};

/** The setup file's path in the reviewed repo. */
export const CONFIG_FILE = ".diffsense.yml";
/** Limits on entry_points: the file comes from the reviewed branch, so its size is bounded. */
const MAX_PATTERN_LENGTH = 200;
const MAX_PATTERNS = 200;

/** Reads the setup file at `ref` through git; an absent file gives DEFAULT_CONFIG. Throws ConfigError naming a bad key. */
export async function loadConfig(repo: GitRepo, ref: string): Promise<Config> {
  const text = await repo.show(ref, CONFIG_FILE);
  return text === null ? structuredClone(DEFAULT_CONFIG) : parseConfig(text);
}

/** Validates setup-file text. Missing keys are filled from DEFAULT_CONFIG. Throws ConfigError naming the offending key. */
export function parseConfig(text: string): Config {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw new ConfigError(`${CONFIG_FILE} is not valid YAML: ${(error as Error).message}`, { cause: error });
  }
  const defaults = structuredClone(DEFAULT_CONFIG); // callers may change the result; never hand out the shared object
  if (raw === null || raw === undefined) return defaults;
  const top = asObject(raw, CONFIG_FILE, ["base", "services", "entry_points", "source_roots", "tests", "ai"]);
  const tests = top.tests === undefined ? {} : asObject(top.tests, "tests", ["roots"]);
  const ai = top.ai === undefined ? {} : asObject(top.ai, "ai", ["tools"]);
  return {
    base: top.base === undefined || top.base === null ? defaults.base : asString(top.base, "base"),
    services: top.services === undefined ? defaults.services : asList(top.services, "services").map(serviceAt),
    entry_points: top.entry_points === undefined ? defaults.entry_points : entryPatterns(top.entry_points),
    source_roots: top.source_roots === undefined ? defaults.source_roots : asFolders(top.source_roots, "source_roots"),
    tests: { roots: tests.roots === undefined ? defaults.tests.roots : asFolders(tests.roots, "tests.roots") },
    ai: { tools: ai.tools === undefined ? defaults.ai.tools : asStringMap(ai.tools, "ai.tools") },
  };
}

/** `<path>::<qualified name>` patterns, each with `::`, at most MAX_PATTERNS of at most MAX_PATTERN_LENGTH characters. */
function entryPatterns(value: unknown): string[] {
  const patterns = asStrings(value, "entry_points");
  if (patterns.length > MAX_PATTERNS) throw new ConfigError(`entry_points has more than ${MAX_PATTERNS} patterns`);
  patterns.forEach((pattern, index) => {
    const key = `entry_points[${index}]`;
    if (pattern.length > MAX_PATTERN_LENGTH) throw new ConfigError(`${key} is longer than ${MAX_PATTERN_LENGTH} characters`);
    if (!pattern.includes("::")) throw new ConfigError(`${key} "${pattern}" has no "::" (write <path>::<qualified name>)`);
  });
  return patterns;
}

function serviceAt(value: unknown, index: number): ServiceConfig {
  const where = `services[${index}]`;
  const entry = asObject(value, where, ["name", "wrappers", "path_table"]);
  if (entry.name === undefined) throw new ConfigError(`${where}.name is required`);
  return {
    name: asString(entry.name, `${where}.name`),
    wrappers: entry.wrappers === undefined ? [] : asStrings(entry.wrappers, `${where}.wrappers`),
    path_table: entry.path_table === undefined || entry.path_table === null ? null : asString(entry.path_table, `${where}.path_table`),
  };
}

function asObject(value: unknown, key: string, allowed: string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(`${key} must be a mapping`);
  const record = value as Record<string, unknown>;
  for (const name of Object.keys(record)) {
    if (!allowed.includes(name)) throw new ConfigError(`unknown key "${name}" in ${key}`);
  }
  return record;
}

function asString(value: unknown, key: string): string {
  if (typeof value !== "string") throw new ConfigError(`${key} must be a string`);
  return value;
}

function asList(value: unknown, key: string): unknown[] {
  if (!Array.isArray(value)) throw new ConfigError(`${key} must be a list`);
  return value;
}

function asStrings(value: unknown, key: string): string[] {
  return asList(value, key).map((item, index) => asString(item, `${key}[${index}]`));
}

/** Folder names, cleaned with `normalFolder`; the repo root ("" or ".") is dropped, as it names no folder. */
function asFolders(value: unknown, key: string): string[] {
  return asStrings(value, key).map(normalFolder).filter((folder) => folder !== "");
}

function asStringMap(value: unknown, key: string): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigError(`${key} must be a mapping`);
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, asString(item, `${key}.${name}`)]));
}
