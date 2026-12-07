// Small readings of Python expressions kept as source text, for facts that are joined after the trees are gone.
import { stringLiteralValue } from "./syntax.js";

const NAME = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/;

/** The text of a constant name (dotted or bare), or null when it cannot be known. */
export type NameValue = (name: string) => string | null;

/** Splits at `separator` outside brackets and quotes. */
export function splitTop(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== null) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === separator && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return [...parts, text.slice(start).trim()].filter((part) => part !== "");
}

/** Callee and arguments of a text that is one call, e.g. `APIRouter(prefix="/a")`; null for anything else. */
export function callOfText(text: string): { callee: string; args: string[] } | null {
  const match = /^([A-Za-z_][\w.]*)\((.*)\)$/s.exec(text.trim());
  return match ? { callee: match[1]!, args: splitTop(match[2]!, ",") } : null;
}

/** The text of keyword argument `name`; null when it is not given. */
export function keywordText(args: string[], name: string): string | null {
  const match = args.map((arg) => /^([A-Za-z_]\w*)\s*=(?!=)\s*(.*)$/s.exec(arg)).find((m) => m?.[1] === name);
  return match ? match[2]! : null;
}

/**
 * The string an expression gives, when it is built only from literals and constants: a literal, a name, `A + "/b"`,
 * an f-string or `"{}/x".format(A)`. Null as soon as one part is not known.
 */
export function stringOfText(source: string, valueOf: NameValue): string | null {
  const text = source.trim();
  if (text.startsWith("(") && text.endsWith(")") && splitTop(text.slice(1, -1), ",").length === 1) {
    return stringOfText(text.slice(1, -1), valueOf);
  }
  const sum = splitTop(text, "+");
  if (sum.length > 1) return joined(sum.map((part) => stringOfText(part, valueOf)));
  if (NAME.test(text)) return valueOf(text);
  const format = /^(["'])((?:(?!\1).)*)\1\.format\((.*)\)$/s.exec(text);
  if (format) return filled(format[2]!, splitTop(format[3]!, ","), valueOf);
  const fString = /^[fF](["'])((?:(?!\1).)*)\1$/s.exec(text);
  if (fString) return filled(fString[2]!, null, valueOf);
  return /^[rbuRBU]?(["'])(?:(?!\1).)*\1$/s.test(text) ? stringLiteralValue(text) : null;
}

/** Fills `{...}` from format arguments, or, for an f-string (`args` null), from the expression inside the braces. */
function filled(template: string, args: string[] | null, valueOf: NameValue): string | null {
  let next = 0;
  const parts = [...template.matchAll(/\{\{|\}\}|\{([^{}]*)\}|[^{}]+/g)].map((match) => {
    if (match[0] === "{{") return "{";
    if (match[0] === "}}") return "}";
    const field = match[1];
    if (field === undefined) return match[0];
    if (args === null) return stringOfText(field, valueOf);
    const given = field === "" ? args[next++] : /^\d+$/.test(field) ? args[Number(field)] : (keywordText(args, field) ?? undefined);
    return given === undefined ? null : stringOfText(given, valueOf);
  });
  return joined(parts);
}

function joined(parts: Array<string | null>): string | null {
  return parts.every((part) => part !== null) ? parts.join("") : null;
}
