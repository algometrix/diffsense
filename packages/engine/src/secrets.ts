// Keeps passwords, keys and tokens out of the text the engine copies from the reviewed code.
import { MAX_TEXT } from "./limits.js";
import type { FieldFact } from "./rulepack.js";

export const HIDDEN = "(value hidden)";
const SECRET_NAME = /passw|passphrase|pwd|secret|token|credential|key/i;
/** A secret-looking name next to a literal: `password="x"`, `"api_key": "x"`, `getenv("TOKEN", "x")`. */
const SECRET_VALUE = /(?:passw|passphrase|pwd|secret|token|credential|key)\w*["'\]]*\s*[:=,]\s*[rbuf]?["'\d]/i;
const URL_PASSWORD = /:\/\/[^\s/@"']*:[^\s/@"']+@/;

export const looksSecret = (name: string): boolean => SECRET_NAME.test(name);

/**
 * One line of source for the report, or HIDDEN when the value belongs to a secret-looking name, names one itself
 * next to a literal, or is an address with a password in it.
 */
export function safeText(text: string, names: readonly string[] = []): string {
  const line = safeLine(text, names);
  return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT)}...` : line;
}

function safeLine(text: string, names: readonly string[]): string {
  const line = text.trim().replace(/\s+/g, " ");
  if (names.some(looksSecret) || URL_PASSWORD.test(line)) return HIDDEN;
  return SECRET_VALUE.test(line) ? HIDDEN : line;
}

/** How much of the equal start of two long texts is kept before the first difference. */
const LEAD = 20;

/** "old -> new". Long texts start just before they differ, so a cut never leaves two equal halves. */
export function beforeAfter(before: string, after: string, names: readonly string[] = []): string {
  const [a, b] = [safeLine(before, names), safeLine(after, names)];
  if (Math.max(a.length, b.length) <= MAX_TEXT) return `${a} -> ${b}`;
  let same = 0;
  while (same < a.length && a[same] === b[same]) same++;
  const from = Math.max(0, same - LEAD);
  const cut = (text: string): string => `${from > 0 ? "..." : ""}${text.slice(from, from + MAX_TEXT)}${text.length > from + MAX_TEXT ? "..." : ""}`;
  return `${cut(a)} -> ${cut(b)}`;
}

/** `name: annotation = default` on one line, with a secret default hidden. */
function fieldLine(field: FieldFact): string {
  const typed = field.annotation === null ? field.name : `${field.name}: ${field.annotation}`;
  if (field.default === null) return typed;
  return `${typed} = ${safeLine(field.default, [field.name, field.annotation ?? ""])}`;
}

/** The field as one short line. */
export function defaultText(field: FieldFact): string {
  const line = fieldLine(field);
  return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT)}...` : line;
}

/** The field before and after. The name is repeated only when both fit; a hidden default stays hidden. */
export function fieldChange(before: FieldFact, after: FieldFact): string {
  const [a, b] = [fieldLine(before), fieldLine(after)];
  if (Math.max(a.length, b.length) <= MAX_TEXT || a.includes(HIDDEN) || b.includes(HIDDEN)) return `${defaultText(before)} -> ${defaultText(after)}`;
  return `${after.name}: ${beforeAfter(a, b)}`;
}

// ---- credentials in a URL ----

const USER_INFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"'{}]+(?::[^\s/@"']*)?@/gi;
const SECRET_QUERY =
  /([?&](?:[\w-]*(?:token|secret|password|passwd|signature|api[_-]?key|access[_-]?key)|key|sig|auth)=)[^&\s"'{}#]+/gi;

/** The text with `user:password@` and the values of secret query parameters (`?token=...`) replaced by `***`. */
export function maskUrlSecrets(text: string): string {
  return text.replace(USER_INFO, "$1***@").replace(SECRET_QUERY, "$1***");
}

// ---- credentials written as a literal ----

/** A secret-looking name, an optional type, then a text or number: `password: str = "x"`, `password='x'`, `api_key == 'x'`. */
const SECRET_LITERAL =
  /(\w*(?:passw|passphrase|pwd|secret|token|credential|key)\w*["'\]]*\s*(?::\s*[\w.[\], |]+?)?\s*(?:[=!]=|[:=,])\s*)[rbuf]?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\d[\w.]*)/gi;

/** Code or SQL with each literal that follows a secret-looking name replaced by `***`, and URL credentials masked. */
export const maskSecrets = (text: string): string => maskUrlSecrets(text).replace(SECRET_LITERAL, "$1***");
