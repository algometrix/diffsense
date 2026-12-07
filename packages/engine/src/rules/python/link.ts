// Joins the surface facts of one version across files, after every unit's own facts are built: route prefixes and
// path constants, the unit a route table or a job names, and which classes are settings or models.
// Unit facts are shared between the two versions, so this returns new facts and never changes the ones it is given.
import type { LinkedFacts, CallFact, FieldRole, FileFacts, RepoNames, RouteFact, UnitFacts } from "../../rulepack.js";
import { fileOfUnitId, type Unit } from "../../units.js";
import { callOfText, keywordText, stringOfText } from "./text.js";

const MAX_DEPTH = 8;
const ROUTER_TYPES = new Set(["APIRouter", "Blueprint"]);
const APP_TYPES = new Set(["FastAPI", "Flask", "Starlette"]);
const SETTINGS_BASES = new Set(["BaseSettings"]);
const MODEL_BASES = new Set(["BaseModel", "GenericModel"]);

interface Constant { file: string; name: string; text: string }
interface Include { prefix: string | null; replaces: boolean; parent: string | null }

const lastName = (dotted: string): string => dotted.split(".").at(-1)!;

export function linkFacts(units: Unit[], facts: Map<string, UnitFacts>, fileFacts: FileFacts[], names: RepoNames): LinkedFacts {
  const files = new Map(fileFacts.map((file) => [file.file, file]));
  const unitsById = new Map(units.map((unit) => [unit.id, unit]));
  const classes = new Map<string, { file: FileFacts; facts: FileFacts["classes"][number] }>(fileFacts.flatMap((file) => file.classes.map((c) => [`${file.file}::${c.qualifiedName}`, { file, facts: c }] as const)));

  /** The one module-level assignment a name refers to, through imports. A name assigned twice is not known. */
  const constantOf = (file: string, dotted: string, depth = 0): Constant | null => {
    const source = files.get(file);
    if (!source || depth > MAX_DEPTH) return null;
    const split = dotted.lastIndexOf(".");
    const [owner, name] = split < 0 ? [null, dotted] : [dotted.slice(0, split), dotted.slice(split + 1)];
    if (owner !== null) {
      const target = names.moduleNamed(file, owner);
      return target === null ? null : constantOf(target, name, depth + 1);
    }
    if ((source.moduleBindings[name]?.length ?? 0) > 0) {
      const bindings = source.moduleBindings[name]!;
      return bindings.length === 1 ? { file, name, text: bindings[0]! } : null;
    }
    const imports = source.imports.filter((i) => i.local === name);
    if (imports.length > 1) return null;
    const imported = imports[0];
    if (!imported) {
      const found = source.starImports.flatMap((star) => {
        const target = names.moduleOf(file, star.module);
        return (target === null ? null : constantOf(target, name, depth + 1)) ?? [];
      });
      return found.length === 1 ? found[0]! : null;
    }
    if (imported.name === null) return null;
    const target = names.moduleOf(file, imported.module);
    return target === null ? null : constantOf(target, imported.name, depth + 1);
  };

  const stringOf = (file: string, text: string, depth = 0): string | null =>
    depth > MAX_DEPTH
      ? null
      : stringOfText(text, (name) => {
          const constant = constantOf(file, name);
          return constant === null ? null : stringOf(constant.file, constant.text, depth + 1);
        });

  // ---- router prefixes ----

  const routerKey = (c: Constant): string => `${c.file}|${c.name}`;
  let includes: Map<string, Include[]> | null = null;
  /** Every include_router / register_blueprint call in the repo, by the router it includes. Read once, when needed. */
  const includesOf = (key: string): Include[] => {
    if (includes === null) {
      includes = new Map();
      for (const [id, own] of facts) {
        if (!Array.isArray(own.calls)) continue; // facts a later step reports as unreadable
        for (const call of own.calls) {
          if (call.name !== "include_router" && call.name !== "register_blueprint") continue;
          const child = call.args[0] === undefined ? null : constantOf(fileOfUnitId(id), call.args[0]);
          if (child === null) continue;
          const include = includeOf(fileOfUnitId(id), own, call);
          includes.set(routerKey(child), [...(includes.get(routerKey(child)) ?? []), include]);
        }
      }
    }
    return includes.get(key) ?? [];
  };

  const includeOf = (file: string, own: UnitFacts, call: CallFact): Include => {
    const flask = call.name === "register_blueprint";
    const written = keywordText(call.args, flask ? "url_prefix" : "prefix");
    const prefix = written === null ? "" : stringOf(file, written);
    return { prefix, replaces: flask && written !== null, parent: parentPrefix(file, own, call.receiver) };
  };

  /** "" for an application object, the prefix of a router, null when the receiver is not known. */
  const parentPrefix = (file: string, own: UnitFacts, receiver: string | null): string | null => {
    if (receiver === null) return null;
    const param = own.params.find((p) => p.name === receiver);
    if (param) return param.annotation !== null && APP_TYPES.has(lastName(param.annotation)) ? "" : null;
    const local = own.rebound.includes(receiver) ? undefined : own.locals[receiver];
    const constant = local === undefined ? constantOf(file, receiver) : null;
    const made = callOfText(local ?? constant?.text ?? "");
    if (!made) return null;
    if (APP_TYPES.has(lastName(made.callee))) return "";
    return constant && ROUTER_TYPES.has(lastName(made.callee)) ? prefixOf(constant) : null;
  };

  const inProgress = new Set<string>();
  const prefixes = new Map<string, string>();
  /** What the router puts before each path. An include adds to it only when it is the one include and all of it is known. */
  const prefixOf = (router: Constant): string => {
    const key = routerKey(router);
    const known = prefixes.get(key);
    if (known !== undefined) return known;
    const made = callOfText(router.text);
    if (!made || !ROUTER_TYPES.has(lastName(made.callee)) || inProgress.has(key)) return "";
    inProgress.add(key);
    const written = keywordText(made.args, lastName(made.callee) === "Blueprint" ? "url_prefix" : "prefix");
    const own = written === null ? "" : (stringOf(router.file, written) ?? "");
    const found = includesOf(key);
    const only = found.length === 1 ? found[0]! : null;
    inProgress.delete(key);
    const ownPart = only?.replaces ? "" : own;
    const result = only && only.prefix !== null && only.parent !== null ? joinRoute(joinRoute(only.parent, only.prefix), ownPart) : own;
    prefixes.set(key, result);
    return result;
  };

  // ---- handlers ----

  /** The function a factory returns: its one nested function. */
  const insideOf = (id: string): string | null => {
    const unit = unitsById.get(id);
    const inner = units.filter((u) => u.file === unit?.file && u.kind === "function" && u.qualifiedName.startsWith(`${unit.qualifiedName}.`) && !u.qualifiedName.slice(unit.qualifiedName.length + 1).includes("."));
    return inner.length === 1 ? inner[0]!.id : null;
  };

  const handlerOf = (file: string, text: string, made: "named" | "factory" | "maybe-factory"): string | null => {
    const unit = names.unitOf(file, text);
    if (unit === null) return null;
    if (made === "named" || unitsById.get(unit)?.kind === "class") return unit;
    return insideOf(unit) ?? (made === "maybe-factory" ? unit : null);
  };

  const linkRoute = (file: string, route: RouteFact): RouteFact[] => {
    const { source, ...shown } = route;
    if (!source) return [route];
    const written = source.path === null ? null : stringOf(file, source.path);
    const path = written ?? shown.path;
    if (!source.registered) {
      const router = source.router === null ? null : constantOf(file, source.router);
      const prefix = router === null ? "" : prefixOf(router);
      const pathIsKnown = source.path === null || written !== null;
      return [{ ...shown, path: pathIsKnown ? joinRoute(prefix, path) : path }];
    }
    // A table of outside addresses (`("GET", BASE_URL, parse)`) has the shape of a route table but is none.
    if (written !== null && written !== "" && !written.startsWith("/")) return [];
    const prefix = source.prefix === null || (source.path !== null && written === null) ? "" : (stringOf(file, source.prefix) ?? "");
    const handler = source.handler === null ? null : handlerOf(file, source.handler.text, source.handler.made);
    return [{ ...shown, path: joinRoute(prefix, path), handler, handlerText: source.handler?.text ?? "" }];
  };

  // ---- settings and models ----

  const roleOf = (id: string, depth = 0): FieldRole | null => {
    const known = classes.get(id);
    if (!known || depth > MAX_DEPTH) return null;
    for (const base of known.facts.bases) {
      const plain = base.replace(/\[.*$/s, "");
      const repoClass = names.unitOf(known.file.file, plain);
      if (repoClass === null && SETTINGS_BASES.has(lastName(plain))) return "settings";
      if (repoClass === null && MODEL_BASES.has(lastName(plain))) return "model";
      const inherited = repoClass === null || repoClass === id ? null : roleOf(repoClass, depth + 1);
      if (inherited) return inherited;
    }
    return null;
  };
  const isDataclass = (own: UnitFacts): boolean => own.decorators.some((d) => /^(?:\w+\.)*dataclass\b/.test(d));

  /** `raise _as_http(e)`: the class the helper says it returns, when it is a function of this file. */
  const raised = (file: string, text: string): string => {
    const helper = /^\w+$/.test(text) ? unitsById.get(`${file}::${text}`) : undefined;
    if (helper?.kind !== "function") return text;
    const returns = /->\s*["']?([A-Za-z_][\w.]*)["']?$/.exec(facts.get(helper.id)?.signature ?? "")?.[1];
    return returns === undefined || returns === "None" ? text : returns;
  };

  const linkUnit = (id: string, own: UnitFacts): UnitFacts => {
    const file = fileOfUnitId(id);
    const changes: Partial<UnitFacts> = {};
    if (own.routes.length > 0) changes.routes = own.routes.flatMap((route) => linkRoute(file, route));
    const jobs = own.calls.flatMap((call) => {
      const target = call.name === "add_job" ? /^(?:func\s*=\s*)?([A-Za-z_]\w*(?:\.\w+)*)$/.exec(call.args[0] ?? "")?.[1] : undefined;
      return (target === undefined ? null : names.unitOf(file, target)) ?? [];
    });
    if (jobs.length > 0) changes.jobs = jobs;
    if (own.fields) {
      const role = roleOf(id) ?? (isDataclass(own) ? "model" : null);
      if (role) changes.fieldRole = role;
    }
    if (own.raises.length > 0) changes.raises = [...new Set(own.raises.map((text) => raised(file, text)))];
    return Object.keys(changes).length === 0 ? own : { ...own, ...changes };
  };
  const failures: LinkedFacts["failures"] = [];
  const linkOrKeep = (id: string, own: UnitFacts): UnitFacts => {
    try {
      return linkUnit(id, own);
    } catch (error) {
      const unit = unitsById.get(id);
      if (unit) failures.push({ unit, error });
      return own;
    }
  };
  return { facts: new Map([...facts].map(([id, own]) => [id, linkOrKeep(id, own)])), failures };
}

/**
 * A router prefix and a route path as one path, with one slash where they meet: a path read from a table key
 * (`ROUTES["tickets"]` gives "tickets") has no slash of its own.
 */
function joinRoute(prefix: string, path: string): string {
  if (prefix === "" || path === "") return prefix + path;
  return `${prefix.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}
