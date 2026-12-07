// A Markdown summary of a branch for a pull request description, built from the insights: what the branch does
// per entry point, what to read first, and what it changes outside the code. Pure, no `vscode` import.
import type { ContractChange, Report, ReportUnit } from "../../engine/src/report.js";
import { callFactWords, dataFactWords, LIKELY_NO_CHANGE_WORDS, NO_TEST_WORDS, type EditCluster, type Insights, type RankedUnit, type Story } from "./insights.js";
import { KIND_WORDS, shortName } from "./review.js";
import { plural } from "./words.js";

/** A reviewer can read this many functions closely; the rest are in the extension's list. */
export const READ_FIRST_COUNT = 7;
/** Enough of a commit id to find it, as git shows it. */
const SHORT_SHA_LENGTH = 7;
const FULL_SHA = /^[0-9a-f]{40}$/;

const shortRef = (ref: string): string => (FULL_SHA.test(ref) ? ref.slice(0, SHORT_SHA_LENGTH) : ref);
const code = (id: string): string => `\`${shortName(id)}\``;

/** A heading and its lines; a section with no lines is left out of the summary. */
interface Section { readonly heading: string; readonly lines: readonly string[] }

export function branchSummary(report: Report, insights: Insights): string {
  const sections: Section[] = [
    { heading: "What this branch does", lines: insights.stories.map(storyLine) },
    { heading: "Read these first", lines: readFirstLines(insights.readingOrder) },
    { heading: "Data changes", lines: bulletsOf(insights.dataFacts.map((fact) => `${code(fact.unit)}: ${dataFactWords(fact)}`)) },
    { heading: "Outside calls", lines: bulletsOf(insights.outsideCalls.map((call) => `${code(call.unit)}: ${callFactWords(call)} (${call.service})`)) },
    { heading: "Signature changes", lines: bulletsOf(signatureChanges(report).map(signatureLine)) },
    { heading: "Repeated edits", lines: insights.clusters.map(clusterLine) },
    { heading: "Untested changes", lines: bulletsOf(insights.testReach.filter((reach) => reach.kind === "untested").map((reach) => `${code(reach.id)}: ${NO_TEST_WORDS}`)) },
    { heading: "Not listed above", lines: setAsideLines(report, insights.readingOrder) },
  ];
  const header = `## Branch summary: \`${shortRef(report.base)}..${shortRef(report.head)}\``;
  const body = sections.filter((section) => section.lines.length > 0).map((section) => [`### ${section.heading}`, ...section.lines].join("\n"));
  return [header, ...body].join("\n\n") + "\n";
}

const bulletsOf = (lines: readonly string[]): string[] => [...new Set(lines)].map((line) => `- ${line}`);

function storyLine(story: Story): string {
  const title = story.startedBy.kind === "entry-point" ? `${story.startedBy.start.kind}: ${story.startedBy.start.text}` : "Reached by no entry point";
  const { functions, tables, services } = story.counts;
  const counts = [plural(functions, "function", "functions"), plural(tables, "table", "tables"), plural(services, "outside service", "outside services")].join(", ");
  const brief = story.brief.length > 0 ? `. ${story.brief.join("; ")}` : "";
  return `- **${title}**: ${counts}${brief}`;
}

function readFirstLines(order: readonly RankedUnit[]): string[] {
  return order
    .filter((unit) => unit.standing === "review")
    .slice(0, READ_FIRST_COUNT)
    .map((unit, i) => `${i + 1}. ${code(unit.id)}: ${unit.reasons.join("; ")}`);
}

/** Parameters of functions that existed before: a new function's parameters are not a change to callers. */
function signatureChanges(report: Report): ContractChange[] {
  const unitsById = new Map(report.units.map((unit) => [unit.id, unit]));
  const isExisting = (unit: ReportUnit | undefined): boolean => unit !== undefined && !unit.is_test && unit.status !== "added" && unit.status !== "removed";
  return report.contracts.filter((contract) => contract.kind === "signature" && contract.unit !== null && isExisting(unitsById.get(contract.unit)));
}

function signatureLine(contract: ContractChange): string {
  return `${code(contract.unit!)}: \`${contract.before ?? "(none)"}\` -> \`${contract.after ?? "(none)"}\``;
}

function clusterLine(cluster: EditCluster): string {
  const what = cluster.kinds.map((kind) => KIND_WORDS[kind]).join(", ");
  const outliers = cluster.outliers.length > 0 ? `. Nearly the same, worth a look: ${cluster.outliers.map((outlier) => code(outlier.id)).join(", ")}` : "";
  return `- Same edit in ${plural(cluster.members.length, "function", "functions")} (${what})${outliers}`;
}

function setAsideLines(report: Report, order: readonly RankedUnit[]): string[] {
  const likelySame = order.filter((unit) => unit.standing === "likely-no-change").length;
  const tests = report.units.filter((unit) => unit.is_test).length;
  return bulletsOf([
    ...(likelySame > 0 ? [`${plural(likelySame, "function", "functions")} with ${LIKELY_NO_CHANGE_WORDS} (moved, renamed, or only formatting)`] : []),
    ...(tests > 0 ? [`${plural(tests, "changed test function", "changed test functions")}`] : []),
  ]);
}
