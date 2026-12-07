// Plain-text rendering of a Report. Reads only the fields it prints, so fields the engine adds later are ignored.
// Every piece of report content goes through printable(), so nothing in a reviewed repo can drive the terminal.
import type { Report } from "@diffsense/engine";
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
  orDash,
  printable as p,
  requestText,
  servicesCountText,
  routeCallText,
  routeMarker,
  routeReachText,
  tagsText,
  useShape,
  whenText,
  type Section,
} from "./shared.js";

export interface TextOptions {
  /** Bold headings with ANSI codes. Meaning never depends on it: certainty is always printed as a word. */
  color: boolean;
  /** Print the DIFFSENSE title line first. Single-view commands leave it out. */
  header: boolean;
}

const INDENT = "  ";
const DEEP = INDENT.repeat(2);

export function renderText(report: Report, sections: readonly Section[], options: TextOptions): string {
  const blocks: string[] = baseNotices(report).map(p);
  if (options.header) blocks.push(`DIFFSENSE  ${p(report.repo)}  ${p(report.base)}..${p(report.head)}`);
  const ordered = sourceFirst(report);
  for (const section of sections) blocks.push(renderSection(ordered, section, options));
  return `${blocks.join("\n\n")}\n`;
}

function renderSection(report: Report, section: Section, options: TextOptions): string {
  const { count, rows, title: custom } = SECTION_ROWS[section](report);
  const title = custom ?? (section === "data" ? `${SECTION_TITLE.data} (${count} tables)` : `${SECTION_TITLE[section]} (${count})`);
  const heading = options.color ? `\u001b[1m${title}\u001b[0m` : title;
  return [heading, ...rows].join("\n");
}

interface SectionRows { count: number; rows: string[]; title?: string }

const SECTION_ROWS: Record<Section, (report: Report) => SectionRows> = {
  units: unitRows,
  calls: callRows,
  services: serviceRows,
  data: dataRows,
  contracts: contractRows,
  unrecognised: unrecognisedRows,
};

function unitRows(report: Report): SectionRows {
  const units = report.units;
  const rows = units.flatMap((unit) => {
    const kinds = unit.kinds.length === 0 ? "" : `  [${unit.kinds.map(p).join(", ")}]`;
    const padding = " ".repeat(unit.status.length + DEEP.length);
    return [`${INDENT}${p(unit.status)}  ${p(unit.id)}${kinds}`, ...unit.details.map((detail) => `${padding}${p(detail)}`)];
  });
  return { count: units.length, rows };
}

function callRows(report: Report): SectionRows {
  const edges = changedEdges(report);
  const rows = edges.map((edge) => `${INDENT}${edgeMarker(edge)} ${p(edge.from)} -> ${p(edge.to)}  (${edge.certainty})`);
  return { count: edges.length, rows };
}

function serviceRows(report: Report): SectionRows {
  const services = report.services;
  const rows = services.flatMap((change) => {
    const header = `${INDENT}${p(change.entry_point)}  ${p(change.service)}: ${change.before.length} call site(s) before, ${change.after.length} now`;
    const now = change.after.map((call) => {
      const extras = [p(timeoutText(call)), tagsText(call.tags.map(p)), callCertaintyText(call)].filter((part) => part !== "");
      return [`${DEEP}now  ${p(requestText(call))}`, `when: ${p(whenText(call))}`, ...extras].join("  ");
    });
    return [header, ...now];
  });
  const routes = routeRows(report);
  if (routes.length === 0) return { count: services.length, rows };
  const title = `${SECTION_TITLE.services} (${servicesCountText(services.length, report.service_routes.length)})`;
  const none = services.length === 0 ? [`${INDENT}${NO_DIRECT_CHANGE}`] : [];
  return { count: services.length, title, rows: [...rows, ...none, ...routes] };
}

function routeRows(report: Report): string[] {
  const routes = report.service_routes;
  if (routes.length === 0) return [];
  const rows = routes.map((route) =>
    [
      `${DEEP}${routeMarker(route)} ${p(route.unit)}  (${route.certainty})`,
      p(routeCallText(route)),
      `when: ${p(whenText(route))}`,
      `entry points: ${route.entry_points.map(p).join(", ") || "none"}`,
      `reaches: ${p(routeReachText(route))}`,
    ].join("  "),
  );
  return [`${INDENT}${ROUTES_HEADING} (${routes.length})`, ...rows];
}

function dataRows(report: Report): SectionRows {
  const tables = report.data;
  const rows = tables.flatMap((table) => {
    const structure = table.structure.map((change) => {
      const target = change.column ?? change.index;
      const text = [change.op, target, change.detail].filter((part) => part !== null).join(" ");
      return `${DEEP}structure  ${p(text)}`;
    });
    const uses = table.use.flatMap((use) => {
      const detail = use.detail === undefined ? [] : [`${DEEP}${INDENT}${p(use.detail)}`];
      if (use.before === undefined) return [`${DEEP}use        ${use.change} ${use.op} ${p(useShape(use.columns, use.condition))}`, ...detail];
      return [
        `${DEEP}use        ${use.change} ${use.op}`,
        `${DEEP}${INDENT}before  ${p(useShape(use.before.columns, use.before.condition))}`,
        `${DEEP}${INDENT}after   ${p(useShape(use.columns, use.condition))}`,
        ...detail,
      ];
    });
    return [`${INDENT}${p(table.table)}`, ...structure, ...uses];
  });
  return { count: tables.length, rows };
}

function contractRows(report: Report): SectionRows {
  const contracts = report.contracts;
  const rows = contracts.map((c) => `${INDENT}${p(c.kind)}  ${p(contractSubject(c))}  ${p(orDash(c.before))} => ${p(orDash(c.after))}`);
  return { count: contracts.length, rows };
}

function unrecognisedRows(report: Report): SectionRows {
  const items = unrecognisedInOrder(report);
  const rows = items.map((item) => {
    const outside = !item.in_change ? `  (${NOT_IN_CHANGE})` : "";
    return `${INDENT}${item.side}  ${p(item.file)}:${item.line}  ${p(item.reason)}  ${p(item.text)}`.trimEnd() + outside;
  });
  return { count: items.length, rows };
}
