// Says which value changed inside a statement ("timeout: 5 -> 10"), read from the source so names are as written.
import type { SyntaxNode } from "./parse.js";
import { beforeAfter, HIDDEN, safeText, looksSecret } from "./secrets.js";

const LITERALS = new Set(["string", "concatenated_string", "integer", "float", "true", "false", "none"]);
const COLLECTIONS = new Set(["list", "tuple", "set"]);
/** Their two sides are only clear together: `a >> b` turned into `b >> a`. */
const WHOLE = new Set(["binary_operator", "comparison_operator", "boolean_operator", "string", "concatenated_string", "attribute", "subscript"]);

/** The statement that starts on a 1-based line, outermost first; null when there is none. */
export function statementAt(root: SyntaxNode, line: number): SyntaxNode | null {
  for (const child of root.namedChildren) {
    if (child.startPosition.row + 1 > line || child.endPosition.row + 1 < line) continue;
    if (child.startPosition.row + 1 === line && /_statement$/.test(child.type)) return child;
    const inside = statementAt(child, line);
    if (inside) return inside;
  }
  return null;
}

/** Each value that differs between two versions of one statement; nested statement lists are left out. */
export function valueChanges(base: SyntaxNode, head: SyntaxNode): string[] {
  const found: string[] = [];
  compare(base, head, [], found);
  return found;
}

function compare(a: SyntaxNode, b: SyntaxNode, names: string[], out: string[]): void {
  if (a.text === b.text || (a.type === "block" && b.type === "block")) return;
  if (a.type !== b.type || WHOLE.has(a.type) || LITERALS.has(a.type)) return replaced(a, b, names, out);
  if (COLLECTIONS.has(a.type)) return members(a, b, names, out);
  if (a.type === "dictionary") return keyed(a, b, "key", names, out);
  if (a.type === "argument_list") return argumentsOf(a, b, names, out);
  const name = fieldText(a, "left") ?? fieldText(a, "name") ?? fieldText(a, "key");
  if (a.type === "assignment" || a.type === "keyword_argument" || a.type === "pair") {
    if (name !== (fieldText(b, "left") ?? fieldText(b, "name") ?? fieldText(b, "key"))) return replaced(a, b, names, out);
    names = [...names, unquoted(name!)];
  }
  const [x, y] = [parts(a), parts(b)];
  if (x.length !== y.length || x.length === 0) return replaced(a, b, names, out);
  if (a.type === "call" && x[0]!.text !== y[0]!.text) return replaced(a, b, names, out);
  x.forEach((child, i) => compare(child, y[i]!, names, out));
}

function argumentsOf(a: SyntaxNode, b: SyntaxNode, names: string[], out: string[]): void {
  const plain = (node: SyntaxNode): SyntaxNode[] => parts(node).filter((c) => c.type !== "keyword_argument");
  const [x, y] = [plain(a), plain(b)];
  // `Column("api_key", server_default="x")`: the first argument names what the others are about.
  const subject = [x[0], y[0]].map((node) => (node?.type === "string" ? unquoted(node.text) : "")).find(looksSecret);
  const path = subject === undefined ? names : [...names, subject];
  if (x.length === y.length) x.forEach((child, i) => compare(child, y[i]!, path, out));
  else listed(x, y, path, out);
  keyed(a, b, "name", path, out);
}

/** Dictionary entries by key, keyword arguments by name. */
function keyed(a: SyntaxNode, b: SyntaxNode, field: "key" | "name", names: string[], out: string[]): void {
  const entries = (node: SyntaxNode): Map<string, SyntaxNode> =>
    new Map(parts(node).filter((c) => fieldText(c, field) !== null).map((c) => [fieldText(c, field)!, c]));
  const [x, y] = [entries(a), entries(b)];
  const gone = [...x].filter(([key]) => !y.has(key));
  const fresh = [...y].filter(([key]) => !x.has(key));
  const own = (entry: [string, SyntaxNode]): string => shown(entry[1], [...names, unquoted(entry[0])], unquoted(entry[0]));
  for (const entry of gone) out.push(`${label(names)}removed ${own(entry)}`);
  for (const entry of fresh) out.push(`${label(names)}added ${own(entry)}`);
  for (const [key, node] of x) if (y.has(key)) compare(node, y.get(key)!, names, out);
}

function members(a: SyntaxNode, b: SyntaxNode, names: string[], out: string[]): void {
  listed(parts(a), parts(b), names, out);
}

/** Members only on one side; when there are none, the order or the number of repeats is what changed. */
function listed(a: SyntaxNode[], b: SyntaxNode[], names: string[], out: string[]): void {
  const only = (from: SyntaxNode[], other: SyntaxNode[]): SyntaxNode[] => {
    const left = other.map((node) => node.text);
    return from.filter((node) => {
      const at = left.indexOf(node.text);
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
  };
  const [gone, fresh] = [only(a, b), only(b, a)];
  if (gone.length === 1 && fresh.length === 1 && gone[0]!.type === fresh[0]!.type && !LITERALS.has(gone[0]!.type)) {
    return compare(gone[0]!, fresh[0]!, names, out);
  }
  if (gone.length === 0 && fresh.length === 0) out.push(`${label(names)}order changed`);
  for (const node of gone) out.push(`${label(names)}removed ${shown(node, names)}`);
  for (const node of fresh) out.push(`${label(names)}added ${shown(node, names)}`);
}

function replaced(a: SyntaxNode, b: SyntaxNode, names: string[], out: string[]): void {
  out.push(`${label(names)}${beforeAfter(a.text, b.text, names)}`);
}

/** The node's text, or a secret's name alone when its value must not be shown. */
function shown(node: SyntaxNode, names: string[], name?: string): string {
  const text = safeText(node.text, names);
  return text === HIDDEN && name !== undefined ? `${name} ${HIDDEN}` : text;
}

const label = (names: string[]): string => (names.length === 0 ? "" : `${names.join(".")}: `);
const unquoted = (text: string): string => text.replace(/^["']|["']$/g, "");
const parts = (node: SyntaxNode): SyntaxNode[] => node.namedChildren.filter((c) => c.type !== "comment");
const fieldText = (node: SyntaxNode, field: string): string | null => node.childForFieldName(field)?.text ?? null;
