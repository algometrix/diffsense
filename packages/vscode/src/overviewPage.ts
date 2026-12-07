// Writes the branch overview as the page of a webview: a header with the review's progress, the filters, what to
// read first, what the branch does per entry point, edits repeated in many places, changes no test calls, and what
// likely runs as before. Pure: buttons send back an action and an index into the page's targets, and
// `parseOverviewMessage` turns that message into an action the extension can trust.
import type { Start } from "./callGraph.js";
import type { KindChip } from "./glance.js";
import { FILTERS, type Filter } from "./insights.js";
import type { ClusterView, FilterChip, Filtered, OverviewHeader, OverviewModel, ReadRow, SetAsideRow, StoryView, UnitView } from "./overview.js";
import { READ_FIRST_COUNT } from "./summary.js";
import type { SourceLocation } from "./tree.js";
import { breakable, esc, START_BADGES } from "./webviewHtml.js";
import { fileName, plural } from "./words.js";

/** What the page's buttons point at, by index: the page never sends a path or an id it was not given. */
export interface OverviewTargets {
  readonly places: readonly SourceLocation[];
  readonly units: readonly string[];
  /** Units marked reviewed together: the members of an edit cluster. */
  readonly groups: ReadonlyArray<readonly string[]>;
}

/**
 * `renderId` names this one rendering: a click sent by a page that was since written anew is not read against the
 * new page's targets.
 */
export interface OverviewPage { readonly html: string; readonly renderId: string; readonly targets: OverviewTargets }

export type OverviewAction =
  | { readonly kind: "compare"; readonly place: SourceLocation }
  | { readonly kind: "open-source"; readonly place: SourceLocation }
  | { readonly kind: "call-graph"; readonly unitId: string }
  | { readonly kind: "set-reviewed"; readonly unitIds: readonly string[]; readonly isReviewed: boolean }
  | { readonly kind: "toggle-filter"; readonly filter: Filter }
  | { readonly kind: "copy-summary" };

/** The words the page's script sends, one per kind of button. */
const WIRE_ACTIONS = ["compare", "source", "graph", "review", "review-all", "filter", "copy"] as const;
type WireAction = (typeof WIRE_ACTIONS)[number];

/** A list longer than this shows its first rows and folds the rest. */
const LIST_PREVIEW = 10;
const UNTESTED_TITLE = "No test found that calls it";
const PERCENT = 100;


/** The attributes that make an element send `action` with `index` when clicked or ticked. */
const wire = (action: WireAction, index = 0): string => `data-action="${action}" data-index="${index}"`;

/** How a section is coloured: each kind of section has the colour of the views it matches. */
type SectionTone = "selected" | "caller" | "callee" | "warning" | "quiet";

/** Collects what the buttons point at, in the order they are written. */
class TargetCollector {
  readonly places: SourceLocation[] = [];
  readonly units: string[] = [];
  readonly groups: string[][] = [];


  place(location: SourceLocation): number {
    return this.places.push(location) - 1;
  }

  unit(id: string): number {
    return this.units.push(id) - 1;
  }

  group(ids: readonly string[]): number {
    return this.groups.push([...ids]) - 1;
  }
}

export function overviewPage(model: OverviewModel, nonce: string, renderId: string): OverviewPage {
  const targets = new TargetCollector();
  const isEmpty = model.header.functions === 0 && model.header.tests === 0;
  const body = isEmpty
    ? `<p class="empty">No changed functions on this branch.<br><span class="muted">The analysis found nothing to review. Changed files that are not Python are in the Changes list.</span></p>`
    : [
      filterBar(model.filters),
      readFirstSection(model.readFirst, targets),
      storiesSection(model.stories, targets),
      clustersSection(model.clusters, targets),
      untestedSection(model.untested, targets),
      likelySameSection(model.likelySame, targets),
    ].join("");
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<title>Branch overview</title><style nonce="${nonce}">${STYLE}</style></head><body data-render="${esc(renderId)}"><main>
${header(model.header, isEmpty)}${body}
</main><script nonce="${nonce}">${SCRIPT}</script></body></html>`;
  return { html, renderId, targets: { places: targets.places, units: targets.units, groups: targets.groups } };
}

// ---------------------------------------------------------------------------------------------------------------
// Reading what the page sends back
// ---------------------------------------------------------------------------------------------------------------

const isWireAction = (value: unknown): value is WireAction => typeof value === "string" && (WIRE_ACTIONS as readonly string[]).includes(value);
const at = <T>(items: readonly T[], index: number): T | undefined => (Number.isInteger(index) ? items[index] : undefined);

/** The action a message from the page asks for; undefined for anything this rendering of the page did not offer. */
export function parseOverviewMessage(raw: unknown, page: Pick<OverviewPage, "renderId" | "targets">): OverviewAction | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { action, index, checked, page: rendering } = raw as Record<string, unknown>;
  if (rendering !== page.renderId || !isWireAction(action) || typeof index !== "number") return undefined;
  const { targets } = page;
  const optional = <T>(value: T | undefined, make: (value: T) => OverviewAction): OverviewAction | undefined =>
    value === undefined ? undefined : make(value);
  switch (action) {
    case "compare":
      return optional(at(targets.places, index), (place) => ({ kind: "compare", place }));
    case "source":
      return optional(at(targets.places, index), (place) => ({ kind: "open-source", place }));
    case "graph":
      return optional(at(targets.units, index), (unitId) => ({ kind: "call-graph", unitId }));
    case "review":
      if (typeof checked !== "boolean") return undefined;
      return optional(at(targets.units, index), (unitId) => ({ kind: "set-reviewed", unitIds: [unitId], isReviewed: checked }));
    case "review-all":
      return optional(at(targets.groups, index), (unitIds) => ({ kind: "set-reviewed", unitIds, isReviewed: true }));
    case "filter":
      return optional(at(FILTERS, index), (filter) => ({ kind: "toggle-filter", filter }));
    case "copy":
      return { kind: "copy-summary" };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Header and filters
// ---------------------------------------------------------------------------------------------------------------

function header(head: OverviewHeader, isEmpty: boolean): string {
  const { reviewed, total } = head.progress;
  const percent = total === 0 ? 0 : Math.round((reviewed / total) * PERCENT);
  const stat = (n: number, words: string, tone: string): string => `<span class="stat ${tone}"><b>${n}</b> ${esc(words)}</span>`;
  const stats = [
    stat(head.functions, head.functions === 1 ? "function changed" : "functions changed", "main"),
    stat(head.likelySame, "likely no behaviour change", "quiet"),
    stat(head.tests, head.tests === 1 ? "test" : "tests", "quiet"),
  ].join(`<span class="dot">·</span>`);
  const progress = isEmpty ? "" : `<div class="progress"><progress max="${Math.max(total, 1)}" value="${reviewed}" aria-label="Reviewed"></progress>
<span class="progress-text"><b>${reviewed}</b> of ${total} reviewed${total > 0 ? ` <span class="muted">(${percent}%)</span>` : ""}</span></div>`;
  return `<header class="top">
<div class="title-row"><div class="title"><span class="eyebrow">Branch overview</span><h1>${breakable(head.branch)}</h1>
<code class="range" title="base..head">${esc(head.base)}..${esc(head.head)}</code></div>
${isEmpty ? "" : `<button class="primary" ${wire("copy")} title="Copy a Markdown summary of this branch for a pull request description">Copy summary for PR</button>`}</div>
<div class="stats">${stats}</div>${progress}</header>`;
}

function filterBar(chips: readonly FilterChip[]): string {
  const chip = (item: FilterChip): string => {
    const index = FILTERS.indexOf(item.filter);
    return `<button class="filter${item.isActive ? " on" : ""}" ${wire("filter", index)} aria-pressed="${item.isActive}" title="${esc(`${item.isActive ? "Hidden" : "Hide"}: ${item.hint}`)}">${item.isActive ? `<span class="tick" aria-hidden="true">✓</span>` : ""}${esc(item.label)}<span class="n">${item.matches}</span></button>`;
  };
  return `<nav class="filters" aria-label="Filters"><span class="label">Hide</span>${chips.map(chip).join("")}</nav>`;
}

// ---------------------------------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------------------------------

/** A section the reader can fold; `key` keeps it folded or open across redraws. */
function section(key: string, tone: SectionTone, title: string, count: number, hidden: number, body: string, isOpen = true): string {
  const hiddenNote = hidden === 0 ? "" : `<span class="hidden-note">${hidden} hidden by filters</span>`;
  return `<details class="section ${tone}" data-key="${key}"${isOpen ? " open" : ""}><summary><h2>${esc(title)}</h2><span class="count">${count}</span>${hiddenNote}</summary>
<div class="section-body">${body}</div></details>`;
}

const chipHtml = (chip: KindChip): string => `<span class="chip ${chip.tone}">${esc(chip.text)}</span>`;
const chipsHtml = (unit: UnitView): string => (unit.chips.length === 0 ? "" : `<span class="chips">${unit.chips.map(chipHtml).join("")}</span>`);

function reviewBox(unit: UnitView, targets: TargetCollector): string {
  const label = `${unit.isReviewed ? "Reviewed" : "Mark reviewed"}: ${unit.name}`;
  return `<input type="checkbox" class="review" ${wire("review", targets.unit(unit.id))}${unit.isReviewed ? " checked" : ""} title="${esc(label)}" aria-label="${esc(label)}">`;
}

/** The file and line, opening the code; a deleted function's place is in the base, so it opens the compare. */
function whereLink(unit: UnitView, targets: TargetCollector): string {
  const { file, line } = unit.location;
  const action = unit.isDeleted ? "compare" : "source";
  return `<button class="link where" ${wire(action, targets.place(unit.location))} title="${esc(`Open ${file}:${line}`)}">${esc(`${fileName(file)}:${line}`)}</button>`;
}

/** The function's name, opening its compare with the base. */
function nameLink(unit: UnitView, targets: TargetCollector): string {
  return `<button class="link name" ${wire("compare", targets.place(unit.location))} title="${esc(`Compare ${unit.id} with the base`)}">${breakable(unit.name)}</button>`;
}

function readFirstSection(rows: Filtered<ReadRow>, targets: TargetCollector): string {
  if (rows.items.length === 0 && rows.hidden === 0) return "";
  const row = (item: ReadRow, i: number): string => {
    const { unit } = item;
    const actions = `<span class="actions"><button class="ghost" ${wire("compare", targets.place(unit.location))}>Compare</button><button class="ghost" ${wire("graph", targets.unit(unit.id))}>Call graph</button></span>`;
    return `<li class="read-row${unit.isReviewed ? " reviewed" : ""}">${reviewBox(unit, targets)}<span class="rank">${i + 1}</span>
<div class="main"><div class="line"><span class="name strong">${breakable(unit.name)}</span>${whereLink(unit, targets)}${chipsHtml(unit)}</div>
<div class="reasons">${item.reasons.map(esc).join(`<span class="dot">·</span>`)}</div></div>${actions}</li>`;
  };
  const all = rows.items.map(row);
  const first = all.slice(0, READ_FIRST_COUNT).join("");
  const rest = all.slice(READ_FIRST_COUNT);
  const more = rest.length === 0 ? "" : `<details class="more" data-key="read-all"><summary>Show all ${rows.items.length}</summary><ol class="read">${rest.join("")}</ol></details>`;
  const body = rows.items.length === 0 ? `<p class="muted">Every function worth reading is hidden by the filters.</p>` : `<ol class="read">${first}</ol>${more}`;
  const hint = `<p class="hint">Ranked by what the change can do (conditions, errors, data writes first), how many entry points reach it, and whether a test calls it.</p>`;
  return section("read-first", "selected", "Read these first", rows.items.length, rows.hidden, hint + body);
}

const startBadge = (start: Start | undefined): string => start === undefined
  ? `<span class="badge none">NO START</span><span class="start-text muted">Reached by no entry point</span>`
  : `<span class="badge ${START_BADGES[start.kind].tone}" title="${esc(start.kind)}">${START_BADGES[start.kind].text}</span><code class="start-text">${breakable(start.text)}</code>`;

function unitLine(unit: UnitView, targets: TargetCollector, extra = ""): string {
  const mark = unit.isReviewed ? `<span class="tick" title="Reviewed">✓</span>` : `<span class="tick todo" aria-hidden="true"></span>`;
  return `<li class="unit${unit.isReviewed ? " reviewed" : ""}">${mark}${nameLink(unit, targets)}${chipsHtml(unit)}${extra}</li>`;
}

/** The first rows of a long list, the rest folded under "show all". */
function foldedList(key: string, rows: readonly string[], className: string): string {
  const shown = `<ul class="${className}">${rows.slice(0, LIST_PREVIEW).join("")}</ul>`;
  if (rows.length <= LIST_PREVIEW) return shown;
  return `${shown}<details class="more" data-key="${key}"><summary>Show all ${rows.length}</summary><ul class="${className}">${rows.slice(LIST_PREVIEW).join("")}</ul></details>`;
}

function storiesSection(stories: Filtered<StoryView>, targets: TargetCollector): string {
  if (stories.items.length === 0 && stories.hidden === 0) return "";
  const card = (story: StoryView, i: number): string => {
    const { functions, tables, services } = story.counts;
    const counts = [plural(functions, "function", "functions"), ...(tables > 0 ? [plural(tables, "table", "tables")] : []), ...(services > 0 ? [plural(services, "outside service", "outside services")] : [])];
    const tone = story.start === undefined ? "none" : START_BADGES[story.start.kind].tone;
    const brief = story.brief.length === 0 ? "" : `<ul class="brief">${story.brief.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>`;
    const rows = story.units.items.map(({ unit, alsoIn }) =>
      unitLine(unit, targets, alsoIn === 0 ? "" : `<span class="shared" title="Shared code: other entry points reach it too">also in ${plural(alsoIn, "other story", "other stories")}</span>`));
    const hidden = story.units.hidden === 0 ? "" : `<p class="hidden-note">${story.units.hidden} hidden by filters</p>`;
    return `<article class="story ${tone}"><div class="story-head">${startBadge(story.start)}</div>
<div class="story-counts">${counts.map(esc).join(`<span class="dot">·</span>`)}</div>${brief}${foldedList(`story-${i}`, rows, "units")}${hidden}</article>`;
  };
  const body = stories.items.length === 0 ? `<p class="muted">Every story is hidden by the filters.</p>` : `<div class="stories">${stories.items.map(card).join("")}</div>`;
  const hint = `<p class="hint">One card per API request, job or command that leads to a changed function. A function many of them reach is shared code.</p>`;
  return section("stories", "caller", "What this branch does", stories.items.length, stories.hidden, hint + body);
}

function clustersSection(clusters: Filtered<ClusterView>, targets: TargetCollector): string {
  if (clusters.items.length === 0 && clusters.hidden === 0) return "";
  const card = (cluster: ClusterView, i: number): string => {
    const reviewedCount = cluster.members.filter((unit) => unit.isReviewed).length;
    const isAllReviewed = reviewedCount === cluster.members.length;
    const markAll = isAllReviewed
      ? `<span class="done">✓ All ${cluster.members.length} reviewed</span>`
      : `<button class="ghost" ${wire("review-all", targets.group(cluster.members.map((unit) => unit.id)))}>Mark all ${cluster.members.length} reviewed</button>`;
    const details = cluster.sampleDetails.length === 0 ? "" : `<ul class="facts">${cluster.sampleDetails.map((detail) => `<li><code>${esc(detail)}</code></li>`).join("")}</ul>`;
    const outliers = cluster.outliers.length === 0 ? "" : `<div class="outliers"><h3>Nearly the same: worth a look</h3><ul class="units">${cluster.outliers.map(({ unit, differs }) =>
      unitLine(unit, targets, `<span class="differs">differs: ${differs.map((fact) => `<code>${esc(fact)}</code>`).join(", ")}</span>`)).join("")}</ul></div>`;
    return `<article class="cluster"><div class="cluster-head"><span class="big">${cluster.members.length}</span><div><b>functions with the same edit</b><div class="muted">${esc(cluster.what)}</div></div>${markAll}</div>
${details}<div class="sample"><span class="label">Read one:</span>${nameLink(cluster.sample, targets)}${whereLink(cluster.sample, targets)}</div>
${outliers}<details class="more" data-key="cluster-${i}"><summary>All ${cluster.members.length} functions${reviewedCount > 0 && !isAllReviewed ? ` (${reviewedCount} reviewed)` : ""}</summary><ul class="units">${cluster.members.map((unit) => unitLine(unit, targets)).join("")}</ul></details></article>`;
  };
  const body = clusters.items.length === 0 ? `<p class="muted">Every repeated edit is hidden by the filters.</p>` : clusters.items.map(card).join("");
  const hint = `<p class="hint">The same mechanical edit in many functions: read one, then check the ones that differ.</p>`;
  return section("clusters", "callee", "Same edit in many places", clusters.items.length, clusters.hidden, hint + body);
}

function untestedSection(units: Filtered<UnitView>, targets: TargetCollector): string {
  if (units.items.length === 0 && units.hidden === 0) return "";
  const hint = `<p class="hint">No test in this repository calls these functions, directly or through other functions. This is about calls, not coverage: a test that calls a function may still not check what changed.</p>`;
  const rows = units.items.map((unit) => unitLine(unit, targets, whereLink(unit, targets)));
  return section("untested", "warning", UNTESTED_TITLE, units.items.length, units.hidden, hint + foldedList("untested-all", rows, "units"));
}

function likelySameSection(rows: readonly SetAsideRow[], targets: TargetCollector): string {
  if (rows.length === 0) return "";
  const hint = `<p class="hint">Extracted, inlined, renamed or moved code, and edits to comments or formatting. A strong hint from matching statements, not a proof.</p>`;
  const items = rows.map(({ unit, why }) => unitLine(unit, targets, `<span class="why">${esc(why)}</span>`));
  return section("likely-same", "quiet", "Likely no behaviour change", rows.length, 0, hint + `<ul class="units">${items.join("")}</ul>`, false);
}

const STYLE = `
:root { --caller: var(--vscode-charts-purple); --selected: var(--vscode-charts-blue); --callee: var(--vscode-charts-orange);
  --warning: var(--vscode-charts-yellow); --added: var(--vscode-gitDecoration-addedResourceForeground);
  --removed: var(--vscode-gitDecoration-deletedResourceForeground); --modified: var(--vscode-gitDecoration-modifiedResourceForeground);
  --muted: var(--vscode-descriptionForeground); --border: var(--vscode-widget-border, var(--vscode-editorWidget-border, rgba(128,128,128,.35)));
  --card: var(--vscode-editorWidget-background); }
body { margin: 0; padding: 16px 20px 40px; color: var(--vscode-foreground); font: var(--vscode-font-size)/1.45 var(--vscode-font-family); }
main { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
code, .name, .where, .range, .start-text { font-family: var(--vscode-editor-font-family); }
code { overflow-wrap: anywhere; }
.muted { color: var(--muted); }
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; }
button:focus-visible, input:focus-visible, summary:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
.link { color: var(--vscode-textLink-foreground); }
.link:hover { text-decoration: underline; }
.dot { color: var(--muted); margin: 0 7px; }
.hint { margin: 0 0 10px; color: var(--muted); font-size: .9em; }
.hidden-note { color: var(--warning); font-size: .85em; font-weight: 600; }

.top { display: flex; flex-direction: column; gap: 10px; padding: 16px 18px; border-radius: 9px; background: var(--card); border: 1px solid var(--border); }
.title-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.title { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.eyebrow { font-size: .75em; letter-spacing: .08em; text-transform: uppercase; color: var(--muted); font-weight: 700; }
h1 { margin: 0; font-size: 1.55em; line-height: 1.2; overflow-wrap: anywhere; }
.range { color: var(--muted); font-size: .9em; }
.primary { padding: 6px 14px; border-radius: 5px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); font-weight: 600; white-space: nowrap; }
.primary:hover { background: var(--vscode-button-hoverBackground); }
.stats { display: flex; flex-wrap: wrap; align-items: baseline; row-gap: 4px; }
.stat b { font-size: 1.35em; }
.stat.main b { color: var(--selected); }
.stat.quiet b { color: var(--vscode-foreground); }
.progress { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
progress { flex: 1 1 220px; height: 10px; appearance: none; -webkit-appearance: none; border: 0; border-radius: 5px; overflow: hidden; background: color-mix(in srgb, var(--muted) 22%, transparent); }
progress::-webkit-progress-bar { background: color-mix(in srgb, var(--muted) 22%, transparent); border-radius: 5px; }
progress::-webkit-progress-value { background: var(--added); border-radius: 5px; }
progress::-moz-progress-bar { background: var(--added); border-radius: 5px; }
.progress-text { white-space: nowrap; }

.filters { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.filters .label { font-size: .8em; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin-right: 4px; }
.filter { display: inline-flex; align-items: center; gap: 6px; padding: 3px 6px 3px 11px; border-radius: 999px; border: 1px solid var(--border); font-size: .9em; }
.filter:hover { background: var(--vscode-list-hoverBackground); }
.filter.on { border-color: var(--selected); background: color-mix(in srgb, var(--selected) 18%, transparent); }
.filter .tick { color: var(--selected); font-weight: 700; }
.filter .n { min-width: 1.6em; padding: 0 6px; border-radius: 9px; text-align: center; font-size: .85em; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }

.section { border-radius: 9px; border: 1px solid var(--border); background: var(--vscode-editor-background); }
.section > summary { display: flex; align-items: center; gap: 10px; padding: 9px 14px; cursor: pointer; list-style: none; border-radius: 9px 9px 0 0; border-left: 4px solid var(--accent); }
.section > summary::-webkit-details-marker { display: none; }
.section > summary::before { content: "▸"; color: var(--muted); width: .8em; font-size: 1.1em; line-height: 1; transition: transform .1s; }
.section[open] > summary::before { transform: rotate(90deg); }
.section:not([open]) > summary { border-radius: 9px; }
.section h2 { margin: 0; font-size: .85em; letter-spacing: .07em; text-transform: uppercase; font-weight: 700; color: var(--accent); }
.section-body { padding: 4px 16px 14px; }
.section.selected { --accent: var(--selected); } .section.caller { --accent: var(--caller); } .section.callee { --accent: var(--callee); }
.section.warning { --accent: var(--warning); } .section.quiet { --accent: var(--muted); }
.count { display: inline-block; min-width: 1.5em; padding: 0 7px; border-radius: 9px; text-align: center; font-size: .85em; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }

ol.read { list-style: none; margin: 0; padding: 0; }
.read-row { display: grid; grid-template-columns: auto 1.8em minmax(0, 1fr) auto; align-items: start; gap: 4px 10px; padding: 9px 6px; border-top: 1px solid var(--border); }
.read-row:first-child { border-top: 0; }
.read-row:hover { background: var(--vscode-list-hoverBackground); border-radius: 6px; }
.read-row .rank { font-weight: 700; color: var(--selected); text-align: right; font-variant-numeric: tabular-nums; }
.read-row .line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; }
.read-row .reasons { color: var(--muted); font-size: .9em; margin-top: 2px; }
.read-row .actions { display: flex; gap: 6px; }
.reviewed .name, .reviewed .rank { opacity: .55; }
.reviewed .name.strong { text-decoration: line-through; text-decoration-color: color-mix(in srgb, var(--muted) 70%, transparent); }
input.review { margin: 3px 0 0; width: 15px; height: 15px; accent-color: var(--added); cursor: pointer; }
.name { font-weight: 600; overflow-wrap: anywhere; }
.name.strong { font-weight: 700; }
.where { font-size: .88em; color: var(--muted); white-space: nowrap; }
.where:hover { color: var(--vscode-textLink-foreground); }
.ghost { padding: 2px 9px; border-radius: 4px; border: 1px solid var(--border); font-size: .85em; white-space: nowrap; }
.ghost:hover { background: var(--vscode-list-hoverBackground); border-color: var(--vscode-focusBorder); }

.chips { display: inline-flex; flex-wrap: wrap; gap: 4px; }
.chip { font-size: .74em; font-weight: 600; padding: 0 6px; border-radius: 4px; border: 1px solid currentColor; line-height: 1.55; white-space: nowrap; }
.chip.logic { color: var(--callee); } .chip.calls { color: var(--selected); } .chip.minor { color: var(--muted); }
.chip.quiet { color: var(--muted); border-style: dashed; } .chip.added { color: var(--added); } .chip.removed { color: var(--removed); }

.stories { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(320px, 100%), 1fr)); gap: 12px; }
.story { display: flex; flex-direction: column; gap: 6px; padding: 11px 13px; border-radius: 8px; background: var(--card); border: 1px solid var(--border); border-top: 3px solid var(--tone); min-width: 0; }
.story.api { --tone: var(--vscode-charts-orange); } .story.job { --tone: var(--vscode-charts-blue); } .story.cmd { --tone: var(--vscode-charts-purple); }
.story.other, .story.none { --tone: var(--muted); }
.story-head { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.start-text { font-weight: 600; overflow-wrap: anywhere; }
.story-counts { font-size: .85em; color: var(--muted); }
.badge { flex: none; font-size: .72em; font-weight: 700; letter-spacing: .05em; padding: 1px 6px; border-radius: 4px; color: var(--vscode-editor-background); }
.badge.api { background: var(--vscode-charts-orange); } .badge.job { background: var(--vscode-charts-blue); }
.badge.cmd { background: var(--vscode-charts-purple); } .badge.other { background: var(--muted); }
.badge.none { background: none; color: var(--muted); border: 1px dashed var(--muted); }
ul.brief { margin: 0; padding-left: 18px; font-size: .9em; }
ul.units { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 3px; }
li.unit { display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 8px; min-width: 0; }
.tick { color: var(--added); font-weight: 700; width: 1em; flex: none; }
.tick.todo::before { content: "○"; color: var(--muted); font-weight: 400; }
.shared { font-size: .8em; color: var(--caller); }
.why, .differs { font-size: .85em; color: var(--muted); }

.cluster { display: flex; flex-direction: column; gap: 8px; padding: 11px 13px; border-radius: 8px; background: var(--card); border: 1px solid var(--border); }
.cluster + .cluster { margin-top: 10px; }
.cluster-head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.cluster-head .big { font-size: 1.7em; font-weight: 700; color: var(--callee); line-height: 1; }
.cluster-head > div { flex: 1 1 200px; }
.done { color: var(--added); font-weight: 600; font-size: .9em; }
ul.facts { margin: 0; padding-left: 18px; font-size: .88em; }
.sample { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; }
.label { font-size: .85em; color: var(--muted); }
.outliers { padding: 8px 11px; border-radius: 6px; border-left: 3px solid var(--warning); background: color-mix(in srgb, var(--warning) 10%, transparent); }
.outliers h3 { margin: 0 0 4px; font-size: .85em; color: var(--warning); }
.outliers .differs code { color: var(--vscode-foreground); }

details.more > summary { cursor: pointer; color: var(--vscode-textLink-foreground); font-size: .9em; margin-top: 6px; }
.empty { margin: 8px 0; padding: 22px; border-radius: 9px; border: 1px dashed var(--muted); text-align: center; }

@media (max-width: 640px) {
  body { padding: 10px 10px 30px; }
  .read-row { grid-template-columns: auto minmax(0, 1fr); }
  .read-row .rank { display: none; }
  .read-row .actions { grid-column: 2; }
  .stories { grid-template-columns: 1fr; }
  .dot { margin: 0 4px; }
}
`;

/**
 * Sends clicks and checkbox changes as { page, action, index, checked }. The page is written anew after each change, so it
 * keeps its scroll position and which sections are folded in the webview's saved state.
 */
const SCRIPT = `
const vscode = acquireVsCodeApi();
const page = document.body.dataset.render;
const saved = vscode.getState() || { scroll: 0, folds: {} };
const folds = Object.assign({}, saved.folds);
for (const details of document.querySelectorAll("details[data-key]")) {
  if (details.dataset.key in folds) details.open = folds[details.dataset.key];
  details.addEventListener("toggle", () => { folds[details.dataset.key] = details.open; save(); });
}
window.scrollTo(0, saved.scroll);
function save() { vscode.setState({ scroll: window.scrollY, folds }); }
let quiet;
window.addEventListener("scroll", () => { clearTimeout(quiet); quiet = setTimeout(save, 120); });
document.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  save();
  vscode.postMessage({ page, action: button.dataset.action, index: Number(button.dataset.index) });
});
document.addEventListener("change", (event) => {
  const box = event.target.closest("input[data-action]");
  if (!box) return;
  save();
  vscode.postMessage({ page, action: box.dataset.action, index: Number(box.dataset.index), checked: box.checked });
});
`;
