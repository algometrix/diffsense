// What a changed function's change is at a glance: short coloured chips, how many entry points reach it, whether a
// test calls it, and the texts the editor shows for it (hover, status bar, the Changes list's description). Also
// finds the changed function at a line of a file. Pure, no `vscode` import.
import type { ChangeKind, Report, ReportUnit, Side } from "../../engine/src/report.js";
import { hiddenNote } from "./filters.js";
import { LIKELY_NO_CHANGE_WORDS, NO_TEST_WORDS, type Insights } from "./insights.js";
import { unitSummary } from "./review.js";
import type { Progress } from "./reviewState.js";
import { isModuleLevel } from "./tree.js";
import { plural } from "./words.js";

/** How a chip is coloured: by how much the kind of change can alter what the code does. */
export type ChipTone = "added" | "removed" | "logic" | "calls" | "minor" | "quiet";

export interface KindChip { readonly text: string; readonly tone: ChipTone }

type CountedKind = Extract<ChangeKind, "call-added" | "call-removed">;
type PlainKind = Exclude<ChangeKind, CountedKind>;

/** Calls are counted from the change's facts: "+2 calls" says more than "calls something new". */
const COUNTED_CHIPS: Readonly<Record<CountedKind, { sign: string; tone: ChipTone }>> = {
  "call-added": { sign: "+", tone: "calls" },
  "call-removed": { sign: "-", tone: "calls" },
};

const PLAIN_CHIPS: Readonly<Record<PlainKind, KindChip>> = {
  signature: { text: "signature", tone: "logic" },
  condition: { text: "condition", tone: "logic" },
  comparison: { text: "comparison", tone: "logic" },
  boundary: { text: "limit", tone: "logic" },
  "error-handling": { text: "errors", tone: "logic" },
  "return-value": { text: "return", tone: "logic" },
  "call-target": { text: "call target", tone: "calls" },
  decorator: { text: "decorator", tone: "calls" },
  constant: { text: "constant", tone: "minor" },
  import: { text: "imports", tone: "minor" },
  moved: { text: "moved", tone: "quiet" },
  renamed: { text: "renamed", tone: "quiet" },
  "rename-only": { text: "names", tone: "quiet" },
  "layout-only": { text: "format", tone: "quiet" },
  "docs-only": { text: "docs", tone: "quiet" },
};

const isCounted = (kind: ChangeKind): kind is CountedKind => kind in COUNTED_CHIPS;

function countedChip(unit: ReportUnit, kind: CountedKind): KindChip {
  const { sign, tone } = COUNTED_CHIPS[kind];
  const facts = unit.details.filter((detail) => detail.startsWith(`${kind}:`)).length;
  const n = Math.max(1, facts);
  return { text: `${sign}${plural(n, "call", "calls")}`, tone };
}

/** The chips of a unit, status first: a new or deleted function is that before it is anything else. */
export function chipsOf(unit: ReportUnit): readonly KindChip[] {
  const status: KindChip[] = unit.status === "added" ? [{ text: "new", tone: "added" }]
    : unit.status === "removed" ? [{ text: "deleted", tone: "removed" }] : [];
  const kinds = unit.kinds.map((kind) => (isCounted(kind) ? countedChip(unit, kind) : PLAIN_CHIPS[kind]));
  return [...status, ...kinds];
}

export interface UnitGlance {
  readonly unit: ReportUnit;
  readonly chips: readonly KindChip[];
  /** How many entry points (API requests, jobs, commands) lead to it. */
  readonly entryPoints: number;
  readonly isTested: boolean;
  /** Why it likely runs as before; undefined when it may not. */
  readonly likelySame: string | undefined;
}

/** The glance of every changed function of a report, by unit id. */
export function glancesOf(report: Report, insights: Insights): ReadonlyMap<string, UnitGlance> {
  const likelySame = new Map(insights.readingOrder.flatMap((ranked) => (ranked.standing === "likely-no-change" ? [[ranked.id, ranked.why] as const] : [])));
  return new Map(report.units.map((unit) => {
    const reach = insights.reach.get(unit.id);
    return [unit.id, {
      unit,
      chips: chipsOf(unit),
      entryPoints: reach?.entryPoints.size ?? 0,
      isTested: (reach?.tests.length ?? 0) > 0,
      likelySame: likelySame.get(unit.id),
    }];
  }));
}

const startsText = (n: number): string => (n === 0 ? "no start found" : plural(n, "start", "starts"));

/** "changed: condition, +1 call · 3 starts · 12/61 reviewed"; the codicon marks a reviewed one. */
export function statusBarText(glance: UnitGlance, progress: Progress, isReviewed: boolean): string {
  const what = glance.chips.length > 0 ? glance.chips.map((chip) => chip.text).join(", ") : "changed";
  const icon = isReviewed ? "$(check)" : "$(diff)";
  return `${icon} ${glance.unit.status === "changed" ? "changed: " : ""}${what} · ${startsText(glance.entryPoints)} · ${progress.reviewed}/${progress.total} reviewed`;
}

/** "Changed on this branch: a condition changed; reached from 3 entry points; no test found that calls it". */
export function hoverSentence(glance: UnitGlance): string {
  const { unit, entryPoints } = glance;
  const opening = unit.status === "added" ? "New on this branch" : `Changed on this branch: ${unitSummary(unit)}`;
  const reach = entryPoints === 0 ? "no entry point found that leads to it" : `reached from ${plural(entryPoints, "entry point", "entry points")}`;
  const parts = [opening, reach, ...(glance.isTested ? [] : [NO_TEST_WORDS]), ...(glance.likelySame ? [`${LIKELY_NO_CHANGE_WORDS}: ${glance.likelySame}`] : [])];
  return parts.join("; ");
}

/** The Changes list's description: "12 / 61 reviewed (3 hidden)". */
export function viewDescription(progress: Progress, hidden: number): string {
  return [`${progress.reviewed} / ${progress.total} reviewed`, hiddenNote(hidden)].filter((part) => part !== "").join(" ");
}

/** Finds the changed function at a line without scanning every unit: units are kept per file. */
export interface UnitIndex {
  /** The smallest unit that holds the line, a function before its file's top-level code. */
  at(file: string, line: number, side: Side): ReportUnit | undefined;
}

export function unitIndex(report: Report): UnitIndex {
  const byFile = new Map<string, ReportUnit[]>();
  for (const unit of report.units) {
    const inFile = byFile.get(unit.file);
    if (inFile) inFile.push(unit);
    else byFile.set(unit.file, [unit]);
  }
  const size = (unit: ReportUnit, side: Side): number => {
    const range = unit.lines[side];
    if (isModuleLevel(unit.id) || range === null) return Number.MAX_SAFE_INTEGER;
    return range.end - range.start;
  };
  return {
    at(file, line, side) {
      const holding = (byFile.get(file) ?? []).filter((unit) => {
        const range = unit.lines[side];
        return range !== null && range.start <= line && line <= range.end;
      });
      return holding.sort((a, b) => size(a, side) - size(b, side))[0];
    },
  };
}

/** The name the hover answers to: the last part of `Ticket.save`. Top-level code has none. */
export function hoverName(unit: ReportUnit): string | undefined {
  if (isModuleLevel(unit.id)) return undefined;
  const name = unit.id.slice(unit.id.indexOf("::") + 2);
  return name.slice(name.lastIndexOf(".") + 1);
}
