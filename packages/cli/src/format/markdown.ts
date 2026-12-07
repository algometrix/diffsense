// Markdown rendering of a Report: one `##` heading per section, with a table where the section has rows.
// Code-like values (names, paths, guards, conditions) go in code spans; prose cells are escaped. Both first pass
// through printable(), so report content from an untrusted repo cannot carry control characters.
import type { DataUse, Report } from "@diffsense/engine";
import {
  baseNotices,
  sourceFirst,
  NOT_IN_CHANGE,
  unrecognisedInOrder,
  NO_DIRECT_CHANGE,
  callCertaintyText,
  timeoutText,
  ROUTES_HEADING,
  SECTION_TITLE,
  changedEdges,
  contractSubject,
  edgeMarker,
  printable,
  requestText,
  routeCallText,
  routeMarker,
  routeReachText,
  servicesCountText,
  tagsText,
  useShape,
  whenText,
  type Section,
} from "./shared.js";

export interface MarkdownOptions {
  /** Print the `# Diffsense` title line first. Single-view commands leave it out. */
  header: boolean;
}

type Row = string[];
type Table = [headers: string[], rows: Row[]];

export function renderMarkdown(report: Report, sections: readonly Section[], options: MarkdownOptions): string {
  const blocks: string[] = baseNotices(report).map(prose);
  if (options.header) blocks.push(`# Diffsense: ${prose(report.repo)} ${prose(report.base)}..${prose(report.head)}`);
  const ordered = sourceFirst(report);
  for (const section of sections) blocks.push(renderSection(ordered, section));
  return `${blocks.join("\n\n")}\n`;
}

function renderSection(report: Report, section: Section): string {
  const routeCount = section === "services" ? report.service_routes.length : 0;
  if (routeCount === 0) return `## ${SECTION_TITLE[section]}\n\n${table(...SECTION_TABLE[section](report))}`;
  const [headers, rows] = SECTION_TABLE.services(report);
  const direct = rows.length === 0 ? NO_DIRECT_CHANGE : table(headers, rows);
  return [
    `## ${SECTION_TITLE.services} (${servicesCountText(report.services.length, routeCount)})\n\n${direct}`,
    `### ${ROUTES_HEADING}\n\n${table(...routesTable(report))}`,
  ].join("\n\n");
}

const NO_ROWS = "_None._";

function table(headers: string[], rows: Row[]): string {
  if (rows.length === 0) return NO_ROWS;
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line)].join("\n");
}

/** A prose cell: markdown characters are escaped, backslash first so the escapes added later stay intact. */
function prose(value: string): string {
  return printable(value).replace(/\\/g, "\\\\").replace(/[|`<>*_[\]]/g, (char) => `\\${char}`);
}

/**
 * A code cell: a code span whose fence is one backtick longer than the longest run inside the value.
 * GFM tables need `|` written as `\|` even inside a code span.
 */
function code(value: string): string {
  const text = printable(value);
  if (text === "") return "";
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text.replace(/\|/g, "\\|")}${pad}${fence}`;
}

const SECTION_TABLE: Record<Section, (report: Report) => Table> = {
  units: (report) => [
    ["Status", "Unit", "Kinds", "Details"],
    report.units.map((u) => [prose(u.status), code(u.id), prose(u.kinds.join(", ")), prose(u.details.join("; "))]),
  ],
  calls: (report) => [
    ["Change", "From", "To", "Certainty"],
    changedEdges(report).map((e) => [edgeMarker(e), code(e.from), code(e.to), e.certainty]),
  ],
  services: (report) => [
    ["Entry point", "Service", "Before", "Now", "Request", "When", "Certainty", "Tags"],
    report.services.flatMap((s) =>
      s.after.length === 0
        ? [[code(s.entry_point), code(s.service), String(s.before.length), "0", "", "", "", ""]]
        : s.after.map((call) => [
            code(s.entry_point), code(s.service), String(s.before.length), String(s.after.length),
            code([requestText(call), timeoutText(call)].filter((part) => part !== "").join("  ")),
            code(whenText(call)), prose(call.certainty), prose(tagsText(call.tags)),
          ]),
    ),
  ],
  data: (report) => [
    ["Table", "Part", "Change", "Detail"],
    report.data.flatMap((t) => [
      ...t.structure.map((s) => [code(t.table), "structure", prose(s.op), code([s.column ?? s.index, s.detail].filter((x) => x !== null).join(" "))]),
      ...t.use.map((u) => [code(t.table), "use", prose(`${u.change} ${u.op}`), code(useDetail(u))]),
    ]),
  ],
  contracts: (report) => [
    ["Kind", "Unit", "Before", "After"],
    report.contracts.map((c) => [prose(c.kind), code(contractSubject(c)), code(c.before ?? "-"), code(c.after ?? "-")]),
  ],
  unrecognised: (report) => [
    ["Side", "Location", "Reason", "Text"],
    unrecognisedInOrder(report).map((u) => [
      prose(u.in_change ? u.side : `${u.side}, ${NOT_IN_CHANGE}`),
      code(`${u.file}:${u.line}`), prose(u.reason), code(u.text),
    ]),
  ],
};

function useDetail(use: DataUse): string {
  const shape =
    use.before === undefined
      ? useShape(use.columns, use.condition)
      : `before: ${useShape(use.before.columns, use.before.condition)}; after: ${useShape(use.columns, use.condition)}`;
  return use.detail === undefined ? shape : `${shape}; ${use.detail}`;
}

function routesTable(report: Report): Table {
  return [
    ["Change", "Certainty", "Unit", "Call", "When", "Entry points", "Reaches"],
    report.service_routes.map((r) => [
      routeMarker(r), r.certainty, code(r.unit), code(routeCallText(r)), code(whenText(r)),
      r.entry_points.length === 0 ? "none" : code(r.entry_points.join(", ")), code(routeReachText(r)),
    ]),
  ];
}
