// Loads the Python grammar once and wraps the few tree-sitter calls the engine needs.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, type Node, type Tree } from "web-tree-sitter";

export { Parser, type Tree };
export type SyntaxNode = Node;

export type SupportedLanguage = "python";

const GRAMMAR_FILE: Record<SupportedLanguage, string> = {
  python: "tree-sitter-python.wasm",
};

/** Finds grammars/<file> in the nearest ancestor folder of this module (works from src and from dist). */
function grammarPath(language: SupportedLanguage): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = join(dir, "grammars", GRAMMAR_FILE[language]);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`grammar file not found: ${GRAMMAR_FILE[language]}`);
    dir = parent;
  }
}

const parsers = new Map<SupportedLanguage, Promise<Parser>>();

async function loadParser(language: SupportedLanguage): Promise<Parser> {
  await Parser.init();
  const parser = new Parser();
  parser.setLanguage(await Language.load(grammarPath(language)));
  return parser;
}

/** Returns the shared parser for a language; the grammar is loaded on first use. */
export function getParser(language: SupportedLanguage): Promise<Parser> {
  const cached = parsers.get(language);
  if (cached) return cached;
  const loading = loadParser(language);
  parsers.set(language, loading);
  loading.catch(() => parsers.delete(language));
  return loading;
}

export function parse(parser: Parser, text: string): Tree {
  const tree = parser.parse(text);
  if (!tree) throw new Error("tree-sitter returned no tree");
  return tree;
}

/** Frees the tree's wasm memory. The caller that parsed owns this; Unit.node values die with the tree. */
export function disposeTree(tree: Tree): void {
  tree.delete();
}

/** Line (1-based) of the first ERROR or missing node in document order, or null for a clean parse. */
export function hasSyntaxError(tree: Tree): { line: number } | null {
  return firstErrorLine(tree.rootNode);
}

function firstErrorLine(node: Node): { line: number } | null {
  if (!node.hasError) return null;
  if (node.isError || node.isMissing) return { line: node.startPosition.row + 1 };
  for (const child of node.children) {
    const found = firstErrorLine(child);
    if (found) return found;
  }
  return null;
}
