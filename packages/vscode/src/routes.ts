// What starts a Python function, read from the decorators above its `def`, and which files hold tests. Pure.
import type { Start } from "./callGraph.js";

const ROUTE = /@[\w.]+\.(get|post|put|patch|delete|head|options)\(\s*(?:path\s*=\s*)?(?:["']([^"']*)["']|([^,)\n]+))/i;
/** Decorators longer than this are not looked through. */
const MAX_DECORATOR_LINES = 40;

/**
 * The decorators right above line `defLine` (1-based) of `lines`, each as one string. A decorator's arguments may
 * span lines; brackets are counted from the bottom up to find where each one starts.
 */
export function decoratorsAbove(lines: string[], defLine: number): string[] {
  const found: string[] = [];
  let pending: string[] = [];
  let open = 0;
  for (let i = defLine - 2; i >= Math.max(0, defLine - 1 - MAX_DECORATOR_LINES); i--) {
    const text = lines[i]!;
    open += count(text, /[)\]}]/g) - count(text, /[([{]/g);
    pending = [text, ...pending];
    if (open > 0) continue;
    if (!text.trimStart().startsWith("@")) break;
    found.unshift(pending.join("\n"));
    pending = [];
    open = 0;
  }
  return found;
}

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

/**
 * The API request a route decorator says starts the function: "POST /tickets". The path is the one in the
 * decorator; a prefix the router adds is not known here. A path held in a name is shown as that name:
 * `POST ROUTES["create_receipt"]`.
 */
export function routeStarts(lines: string[], defLine: number): Start[] {
  return decoratorsAbove(lines, defLine).flatMap((decorator) => {
    const match = ROUTE.exec(decorator);
    if (!match) return [];
    const path = match[2] ?? match[3]!.trim();
    return [{ kind: "API request" as const, text: `${match[1]!.toUpperCase()} ${path}` }];
  });
}

/** A Python test file, by the names pytest and unittest look for. */
export function isTestFile(file: string): boolean {
  const name = file.slice(file.lastIndexOf("/") + 1);
  return /(^|\/)tests?\//.test(file) || /^test_.*\.py$/.test(name) || /_test\.py$/.test(name) || name === "conftest.py";
}
