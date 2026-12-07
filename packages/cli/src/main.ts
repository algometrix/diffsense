// The diffsense command line: parses arguments, asks the engine for a report, prints it, and picks the exit code.
import { realpathSync } from "node:fs";
import { access, constants, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  DiffsenseError,
  TooManyFilesError,
  buildReport,
  type Report,
  type UnrecognisedReason,
} from "@diffsense/engine";
import { writeFileAtomic } from "./atomic.js";
import { renderMarkdown } from "./format/markdown.js";
import { ALL_SECTIONS, printable, type Section } from "./format/shared.js";
import { renderText } from "./format/text.js";
import pkg from "../package.json" with { type: "json" };

export interface Io {
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  writeFile: (path: string, text: string) => Promise<void>;
  /** Bold headings in text output. Default false. */
  color?: boolean;
}

const EXIT_OK = 0;
const EXIT_FAIL_ON = 1;
/** Bad input, and also any failure that is not a `--fail-on` match: the brief defines no other code. */
const EXIT_ERROR = 2;

const NOT_YET = "Not available yet: planned for a later version.";

/** What a command shows: its sections, and whether the title line comes first (single views leave it out). */
interface View {
  sections: readonly Section[];
  header: boolean;
}

const VIEW_COMMANDS = {
  report: { sections: ALL_SECTIONS, header: true },
  calls: { sections: ["calls"], header: false },
  services: { sections: ["services"], header: false },
  data: { sections: ["data"], header: false },
  contracts: { sections: ["contracts"], header: false },
} as const satisfies Record<string, View>;
type ViewCommand = keyof typeof VIEW_COMMANDS;
const LATER_COMMANDS: ReadonlySet<string> = new Set(["tests", "trace", "explain"]);

const FORMATS = ["text", "json", "md"] as const;
type Format = (typeof FORMATS)[number];

/** `--fail-on` conditions this version checks; `untested` is planned for a later version. */
type FailOn = "unrecognised";

/** Unrecognised entries that `--fail-on unrecognised` does not count: a changed README is not a failure. */
const IGNORED_BY_FAIL_ON: ReadonlySet<UnrecognisedReason> = new Set(["unsupported-language"]);

const HELP = `Usage: diffsense [command] [options]

Reads a git branch and reports what changed in its behaviour (Python code).

Commands:
  report      All sections (default)
  calls       Changed calls only
  services    Outside services only
  data        Data only
  contracts   Contracts only
  (tests, trace and explain are planned for a later version)

Options:
  --base <ref>         Compare against this ref (default: base from .diffsense.yml, else main, else master)
  --head <ref>         The branch to read (default: HEAD)
  --format <format>    text, json or md (default: text)
  --out <file>         Write the output to this file instead of stdout
  --path <prefix>      Only changed files under this folder; repeat for more folders
  --config <file>      Read the setup file from this path instead of .diffsense.yml at head
  --fail-on unrecognised
                       Exit 1 when the report lists anything the engine could not read in the change.
                       These do not count (they stay in the report): files in a language the engine
                       does not read (reason: unsupported-language), such as a changed README; entries
                       on the base side only (something the change removed); and entries in files the
                       change does not touch (an unchanged file with a syntax error).
  --verbose            Print a stack trace when something fails
  --help               Show this text
  --version            Show the version

Exit codes: 0 report built, 1 a --fail-on condition matched, 2 bad input or failure.
`;

/** A report to build, with every option already checked. */
interface Options {
  command: ViewCommand;
  base?: string;
  head?: string;
  format: Format;
  out?: string;
  paths: string[];
  config?: string;
  failOn: FailOn | null;
  verbose: boolean;
}

/** What the command line asks for: help, the version, or a report. */
type Request = { kind: "help" } | { kind: "version" } | { kind: "report"; options: Options };

/** The command line is wrong: an unknown command, flag or value. */
class UsageError extends Error {}

/** The command line asks for something planned for a later version. */
class NotYetError extends Error {
  constructor() {
    super(NOT_YET);
  }
}

export async function run(argv: string[], rawIo: Io): Promise<number> {
  // The one exit point for stderr: text can echo input from an untrusted repo, so it is made printable here.
  const io: Io = { ...rawIo, stderr: (text) => rawIo.stderr(printableLines(text)) };
  let request: Request;
  try {
    request = parseRequest(argv);
  } catch (error) {
    io.stderr(describeParseFailure(error));
    return EXIT_ERROR;
  }
  if (request.kind === "help") return print(io, HELP);
  if (request.kind === "version") return print(io, `${pkg.version}\n`);
  const { options } = request;

  try {
    const configPath = await resolveConfigPath(options.config, io.cwd);
    const report = await buildReport({
      repoDir: io.cwd,
      base: options.base,
      head: options.head,
      paths: options.paths.length === 0 ? undefined : options.paths,
      configPath,
    });
    const output = render(report, options, io.color === true && options.out === undefined);
    if (options.out === undefined) io.stdout(output);
    else await io.writeFile(resolve(io.cwd, options.out), output);
    return options.failOn === "unrecognised" && hasCountedUnrecognised(report) ? EXIT_FAIL_ON : EXIT_OK;
  } catch (error) {
    io.stderr(describeFailure(error, options));
    return EXIT_ERROR;
  }
}

function print(io: Io, text: string): number {
  io.stdout(text);
  return EXIT_OK;
}

/** A wrong command line gets a pointer to --help; anything else thrown while parsing is a failure, not a usage error. */
function describeParseFailure(error: unknown): string {
  if (error instanceof NotYetError) return `${error.message}\n`;
  if (error instanceof UsageError || isParseArgsError(error)) return `${error.message}\nRun "diffsense --help" for usage.\n`;
  return `diffsense failed: ${error instanceof Error ? error.message : String(error)}\n`;
}

/** parseArgs rejects an unknown flag or a missing value with a TypeError coded ERR_PARSE_ARGS_*. */
function isParseArgsError(error: unknown): error is Error {
  return error instanceof TypeError && String((error as NodeJS.ErrnoException).code ?? "").startsWith("ERR_PARSE_ARGS_");
}

/** Parses and checks the whole command line once; throws UsageError or NotYetError. */
function parseRequest(argv: string[]): Request {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      base: { type: "string", multiple: true },
      head: { type: "string", multiple: true },
      format: { type: "string", multiple: true },
      out: { type: "string", multiple: true },
      path: { type: "string", multiple: true },
      config: { type: "string", multiple: true },
      "fail-on": { type: "string", multiple: true },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
      version: { type: "boolean", default: false },
    },
  });
  if (values.help === true) return { kind: "help" };
  if (values.version === true) return { kind: "version" };
  if (positionals.length > 1) throw new UsageError(`Unexpected argument: ${positionals[1]}`);
  const scalar = (name: "base" | "head" | "format" | "out" | "config" | "fail-on") => singleValue(name, values[name]);
  const format = scalar("format") ?? "text";
  if (!isFormat(format)) throw new UsageError(`Unknown --format value: ${format} (use text, json or md)`);
  return {
    kind: "report",
    options: {
      command: viewCommand(positionals[0] ?? "report"),
      base: scalar("base"),
      head: scalar("head"),
      format,
      out: scalar("out"),
      paths: values.path ?? [],
      config: scalar("config"),
      failOn: failOn(scalar("fail-on")),
      verbose: values.verbose === true,
    },
  };
}

function isViewCommand(name: string): name is ViewCommand {
  return Object.hasOwn(VIEW_COMMANDS, name);
}

function viewCommand(name: string): ViewCommand {
  if (LATER_COMMANDS.has(name)) throw new NotYetError();
  if (!isViewCommand(name)) throw new UsageError(`Unknown command: ${name}`);
  return name;
}

function failOn(value: string | undefined): FailOn | null {
  if (value === undefined) return null;
  if (value === "untested") throw new NotYetError();
  if (value !== "unrecognised") throw new UsageError(`Unknown --fail-on value: ${value} (use "unrecognised")`);
  return value;
}

/** The value of a flag that may be given once; giving it twice is a usage error. */
function singleValue(name: string, values: string[] | undefined): string | undefined {
  if (values !== undefined && values.length > 1) throw new UsageError(`--${name} was given more than once`);
  return values?.[0];
}

function isFormat(value: string): value is Format {
  return (FORMATS as readonly string[]).includes(value);
}

/** The setup file path as an absolute path, or undefined when no flag was given. Unreadable is an input error. */
async function resolveConfigPath(flag: string | undefined, cwd: string): Promise<string | undefined> {
  if (flag === undefined) return undefined;
  const path = resolve(cwd, flag);
  try {
    if (!(await stat(path)).isFile()) throw new UsageError(`Cannot read config file (not a file): ${path}`);
    await access(path, constants.R_OK);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`Cannot read config file: ${path}`);
  }
  return path;
}

function render(report: Report, options: Options, color: boolean): string {
  if (options.format === "json") return `${JSON.stringify(report, null, 2)}\n`;
  const { sections, header }: View = VIEW_COMMANDS[options.command];
  if (options.format === "md") return renderMarkdown(report, sections, { header });
  return renderText(report, sections, { color, header });
}

/**
 * Entries `--fail-on unrecognised` counts: in a file the change touches, on the head side (a base-only entry is
 * something the change removed), and not a file in a language the engine does not read.
 */
function hasCountedUnrecognised(report: Report): boolean {
  return report.unrecognised.some((item) => !IGNORED_BY_FAIL_ON.has(item.reason) && item.in_change && item.side === "head");
}

/** Escapes control characters inside each line; the line breaks of our own messages and of a stack stay. */
function printableLines(text: string): string {
  return text.split("\n").map(printable).join("\n");
}

function describeFailure(error: unknown, options: Options): string {
  const failure = error instanceof Error ? error : new Error(String(error));
  const stack = options.verbose && failure.stack !== undefined ? `\n${failure.stack}` : "";
  if (failure instanceof TooManyFilesError) {
    return `${failure.message}. Narrow the change with --path <folder> (repeatable).\n${stack}`;
  }
  if (failure instanceof DiffsenseError || failure instanceof UsageError) return `${failure.message}\n${stack}`;
  return `diffsense failed: ${failure.message}\n${stack}`;
}

function isEntryFile(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/** Errors a write gets when the reader has gone: EPIPE for a pipe; ENOTCONN for a socket pair on macOS. */
const READER_GONE = new Set(["EPIPE", "ENOTCONN"]);

/** The reader of our output stopped reading (for example `| head`). That is its choice, so exit quietly. */
function exitQuietlyWhenReaderCloses(): void {
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (!READER_GONE.has(error.code ?? "")) throw error;
    process.exit(EXIT_OK);
  });
}

if (isEntryFile()) {
  exitQuietlyWhenReaderCloses();
  const useColor = process.stdout.isTTY === true && (process.env.NO_COLOR ?? "") === "";
  process.exitCode = await run(process.argv.slice(2), {
    cwd: process.cwd(),
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
    writeFile: writeFileAtomic,
    color: useColor,
  });
}
