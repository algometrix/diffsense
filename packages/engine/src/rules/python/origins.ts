// Which outside class an object is, when the file that uses it does not say: `self.session` set by a base class in
// another file, or `state.session` where `state` is annotated with a repo class.
import { calleeOfCall, unwrapAnnotation, valueAlternatives } from "../../annotation.js";
import type { ClassFacts, ClassResolver, FileFacts, ImportFact } from "../../rulepack.js";
import { unitId } from "../../units.js";

/** Attributes and base classes are followed this deep. */
const MAX_DEPTH = 8;
const DOTTED = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/;

/**
 * Full names of the outside classes or factories ("aiohttp.ClientSession", "redis.from_url") that
 * `<object of type>.<path...>` can be; `type` is a class or factory name as written in `file`.
 */
export type OriginReader = (file: string, type: string, path: string[], localImports: ImportFact[]) => string[];

/** `name` with its import resolved: `AC` from `from httpx import AsyncClient as AC` gives "httpx.AsyncClient". */
export function importedName(dotted: string, imports: ImportFact[]): string | null {
  const entry = imports.find((e) => dotted === e.local || dotted.startsWith(`${e.local}.`));
  if (!entry) return null;
  const origin = entry.name === null ? entry.module : `${entry.module}.${entry.name}`;
  return `${origin}${dotted.slice(entry.local.length)}`;
}

export function originReader(allFileFacts: FileFacts[], resolveClasses: ClassResolver): OriginReader {
  const importsOf = new Map(allFileFacts.map((facts) => [facts.file, facts.imports]));
  const classes = new Map<string, { file: string; cls: ClassFacts }>();
  for (const { file, classes: found } of allFileFacts) for (const cls of found) classes.set(unitId(file, cls.qualifiedName), { file, cls });
  const answers = new Map<string, string[]>();

  const originsOf = (file: string, type: string, path: string[], localImports: ImportFact[], depth: number): string[] => {
    const name = type.replace(/\[.*$/s, "").trim();
    if (!DOTTED.test(name) || depth > MAX_DEPTH) return [];
    const found = resolveClasses(file, name, localImports);
    if (found.classes.length === 0) {
      const full = found.external && path.length === 0 ? importedName(name, [...localImports, ...(importsOf.get(file) ?? [])]) : null;
      return full === null ? [] : [full];
    }
    return path.length === 0 ? [] : found.classes.flatMap((id) => attributeOrigins(id, path, depth + 1));
  };

  const attributeOrigins = (id: string, path: string[], depth: number): string[] => {
    const owner = classes.get(id);
    if (!owner || depth > MAX_DEPTH) return [];
    const { file, cls } = owner;
    const [attribute, ...rest] = path as [string, ...string[]];
    const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined => (record && Object.hasOwn(record, key) ? record[key] : undefined);
    const declared = own(cls.attributeTypes, attribute);
    const written = (own(cls.attributeWrites, attribute) ?? []).flatMap(valueAlternatives);
    const annotations = [declared, ...written.map((value) => own(cls.initParamTypes, value))].filter((text) => text !== undefined);
    const types = [...annotations.flatMap(unwrapAnnotation), ...written.flatMap((value) => calleeOfCall(value) ?? [])];
    if (types.length > 0) return types.flatMap((type) => originsOf(file, type, rest, [], depth));
    return cls.bases.flatMap((base) => resolveClasses(file, base.replace(/\[.*$/s, "").trim(), []).classes.flatMap((baseId) => attributeOrigins(baseId, path, depth + 1)));
  };

  return (file, type, path, localImports) => {
    const key = JSON.stringify([file, type, path, localImports]);
    const known = answers.get(key);
    if (known) return known;
    const answer = [...new Set(originsOf(file, type, path, localImports, 0))];
    answers.set(key, answer);
    return answer;
  };
}
