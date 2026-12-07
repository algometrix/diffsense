// Checks a packaged .vsix before it is published: it must hold no source maps, and, when $DIFFSENSE_BLOCKLIST names a
// word list (one word or phrase per line, # for comments), none of those words. Keep private words (your own paths,
// hosts, project names) in that list, outside the repository. Without the variable the word check is skipped.
// Usage: node scripts/check-package.mjs [file.vsix]   (default: <name>-<version>.vsix, as vsce names it)
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const TEXT_FILE = /\.(js|mjs|cjs|json|md|txt|html|css|svg|xml|vsixmanifest|yml|yaml)$/i;
const MAX_LISTED = 20;

/** Unpacks the archive into a fresh temporary folder with the system `unzip`, and lists its files (relative paths). */
function unpack(vsix) {
  const folder = mkdtempSync(join(tmpdir(), "diffsense-check-"));
  try {
    execFileSync("unzip", ["-q", vsix, "-d", folder]);
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw new Error(`could not unpack ${vsix} (is it there, and is unzip installed?)`, { cause: error });
  }
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)));
  return { folder, files };
}

/** Lower-cased words of the blocklist file, or undefined when no file is configured. */
function blocklist() {
  const path = process.env.DIFFSENSE_BLOCKLIST;
  if (!path) return undefined;
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/** Every problem in the unpacked package, as lines for the console. Reads files, writes nothing. */
function problemsIn(folder, files, words) {
  const problems = files.filter((file) => file.endsWith(".map")).map((file) => `source map in package: ${file}`);
  if (words === undefined || words.length === 0) return problems;
  for (const file of files) {
    const text = TEXT_FILE.test(file) ? readFileSync(join(folder, file), "utf8") : "";
    const haystack = `${file}\n${text}`.toLowerCase();
    words.forEach((word, index) => {
      // The word itself is not printed, so the check's output never leaks it either.
      if (haystack.includes(word)) problems.push(`blocked word #${index + 1} (line order, comments skipped) found in ${file}`);
    });
  }
  return problems;
}

/** The file vsce writes by default: <name>-<version>.vsix next to package.json. */
function defaultVsix() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return join(root, `${name}-${version}.vsix`);
}

const vsix = process.argv[2] ?? defaultVsix();

const words = blocklist();
if (words === undefined) console.log("check-package: DIFFSENSE_BLOCKLIST is not set, so the blocked-word check is skipped.");

const { folder, files } = unpack(vsix);
let problems;
try {
  problems = problemsIn(folder, files, words);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
if (problems.length > 0) {
  console.error(`check-package: ${vsix} failed ${problems.length} check(s):`);
  for (const problem of problems.slice(0, MAX_LISTED)) console.error(`  ${problem}`);
  if (problems.length > MAX_LISTED) console.error(`  ... and ${problems.length - MAX_LISTED} more`);
  process.exit(1);
}
console.log(`check-package: ${vsix} is clean (no source maps${words === undefined ? "" : `, none of ${words.length} blocked words`}).`);
