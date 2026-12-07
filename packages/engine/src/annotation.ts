// Reading a Python type annotation as the type names it can mean. Shared by call resolution and client detection.

const WRAPPERS_OF_FIRST = new Set(["Optional", "Annotated", "Type", "type"]);

/**
 * The type names an annotation can mean: quotes removed, `Optional[X]`, `Annotated[X, ...]` and `type[X]` give
 * X, `Union[A, B]` and `A | B` give each part, None is dropped.
 */
export function unwrapAnnotation(annotation: string): string[] {
  let text = annotation.trim();
  if (/^(["']).*\1$/s.test(text)) text = text.slice(1, -1).trim();
  const alternatives = splitTopLevel(text, "|");
  if (alternatives.length > 1) return alternatives.flatMap(unwrapAnnotation);
  const generic = /^([\w.]+)\[(.*)\]$/s.exec(text);
  if (generic) {
    const head = generic[1]!.split(".").pop()!;
    const args = splitTopLevel(generic[2]!, ",");
    if (WRAPPERS_OF_FIRST.has(head) && args[0] !== undefined) return unwrapAnnotation(args[0]);
    if (head === "Union") return args.flatMap(unwrapAnnotation);
  }
  return text === "None" || text === "" ? [] : [text];
}

/** Splits on `separator` outside brackets and quotes. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if ("[({".includes(char)) depth++;
    else if ("])}".includes(char)) depth--;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/**
 * The expressions a value can be: `a or B()` gives both, `A() if x else B()` gives A() and B(), outer parentheses
 * and `await` are removed. Any other expression gives itself.
 */
export function valueAlternatives(value: string): string[] {
  const text = withoutParentheses(value.trim().replace(/^await\s+/, ""));
  const ternary = /^(.*?) if (.*) else (.*)$/s;
  const masked = maskNested(text);
  const choice = ternary.exec(masked);
  if (choice && !/^lambda\b/.test(masked)) {
    return [text.slice(0, choice[1]!.length), text.slice(text.length - choice[3]!.length)].flatMap(valueAlternatives);
  }
  const parts: string[] = [];
  let start = 0;
  for (const found of masked.matchAll(/\s+or\s+/g)) {
    parts.push(text.slice(start, found.index));
    start = found.index + found[0].length;
  }
  if (parts.length === 0) return [text];
  return [...parts, text.slice(start)].flatMap(valueAlternatives);
}

/** `Name` for `Name(...)` and `a.b.Name` for `a.b.Name(...)` when the call is the whole text; null otherwise. */
export function calleeOfCall(value: string): string | null {
  const callee = /^([A-Za-z_][\w.]*)\s*\(/.exec(value)?.[1];
  if (callee === undefined || !value.endsWith(")")) return null;
  // Everything after the callee is one bracketed group: `A(x).b(y)` is not a call of A.
  return /^\s*\(_*\)$/.test(maskNested(value).slice(callee.length)) ? callee : null;
}

function withoutParentheses(text: string): string {
  return /^\(_*\)$/.test(maskNested(text)) && !text.endsWith(",)") ? withoutParentheses(text.slice(1, -1).trim()) : text;
}

/** The text with everything inside brackets and quotes replaced by "_", so it can be split without a parser. */
function maskNested(text: string): string {
  let depth = 0;
  let quote: string | null = null;
  let masked = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quote) {
      if (char === "\\") {
        masked += "__";
        i++;
        continue;
      }
      if (char === quote) quote = null;
      masked += "_";
    } else if (char === '"' || char === "'") {
      quote = char;
      masked += "_";
    } else if ("[({".includes(char)) {
      masked += depth === 0 ? char : "_";
      depth++;
    } else if ("])}".includes(char)) {
      depth--;
      masked += depth === 0 ? char : "_";
    } else masked += depth > 0 ? "_" : char;
  }
  return masked.slice(0, text.length);
}
