// Writes a call graph as the page of a webview, in three columns read left to right: who calls the function, the
// function and what changed in it, and what it calls (new, no longer, still). Under them, its code.
// Pure: the page sends back the index of the clicked place in `places`.
import type { Callee, CallGraph, Hop, OtherCall, RunPath, Start } from "./callGraph.js";
import type { ReportUnit } from "../../engine/src/report.js";
import type { CodeLine } from "./lineDiff.js";
import type { SourceLocation } from "./tree.js";
import { breakable, esc, START_BADGES } from "./webviewHtml.js";
import { fileName } from "./words.js";

export interface CallGraphPage { html: string; places: SourceLocation[] }

const placeText = ({ file, line }: SourceLocation): string => `${fileName(file)}:${line}`;
const count = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The tag next to the function's name, by what the branch did to it. */
const STATUS_TAGS: Record<ReportUnit["status"], { text: string; tone: string }> = {
  added: { text: "NEW FUNCTION", tone: "new" },
  removed: { text: "DELETED", tone: "removed" },
  changed: { text: "CHANGED", tone: "changed" },
  moved: { text: "MOVED", tone: "changed" },
  renamed: { text: "RENAMED", tone: "changed" },
};

/** More calls than this in one group are listed compactly, with one arrow to the group, so arrows stay readable. */
const MAX_CALLEE_CARDS = 8;

/** The most lines of code shown under the graph. */
const MAX_CODE_LINES = 400;

/** One function that calls the picked one directly, and every way it is itself reached. */
interface CallerCard { hop: Hop; ways: RunPath[] }

function callerCards(paths: RunPath[]): CallerCard[] {
  const cards = new Map<string, CallerCard>();
  for (const path of paths) {
    const hop = path.hops[path.hops.length - 1];
    if (!hop) continue;
    const card = cards.get(hop.id) ?? { hop, ways: [] };
    card.ways.push(path);
    cards.set(hop.id, card);
  }
  return [...cards.values()];
}

const uniqueStarts = (paths: RunPath[]): Start[] => [...new Map(paths.flatMap((path) => path.starts).map((start) => [`${start.kind} ${start.text}`, start])).values()];

/** Writes the attributes that make a button open a place, and collects the places in click order. */
type Opens = (location: SourceLocation | undefined, what: string) => string;

const badge = (start: Start): string =>
  `<span class="start"><span class="badge ${START_BADGES[start.kind].tone}" title="${esc(start.kind)}">${START_BADGES[start.kind].text}</span><code>${breakable(start.text)}</code></span>`;

/** In a new or deleted function every call is new or removed, and the editor does not know: colouring them says nothing. */
const callsShowNoChange = (graph: CallGraph): boolean => graph.status === "added" || graph.isRemoved || graph.source === "editor";

export function callGraphPage(graph: CallGraph, nonce: string): CallGraphPage {
  const places: SourceLocation[] = [];
  const opens: Opens = (location, what) => {
    if (!location) return ` disabled title="${esc(`${what}: not found in this repository`)}"`;
    places.push(location);
    return ` data-open="${places.length - 1}" title="${esc(`${what}: open ${location.file}:${location.line}`)}"`;
  };
  const legend = [
    `<span class="key caller"></span>calls it`, `<span class="key selected"></span>the function`, `<span class="key callee"></span>it calls`,
    `<span class="key line new"></span>new call`, `<span class="key line removed"></span>call removed`, `<span class="key line unsure"></span>not certain`,
  ].map((item) => `<span class="item">${item}</span>`).join("");
  const columns = `${callersColumn(graph, opens)}${selectedColumn(graph, opens)}${calleesColumn(graph, opens)}`;
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<title>Call graph</title><style nonce="${nonce}">${STYLE}</style></head><body>
<div class="legend">${legend}<span class="muted hint">Click any name to open its code.</span></div>
<div id="graph"><svg id="arrows" aria-hidden="true"></svg>${columns}</div>
${codeSection(graph)}
<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
  return { html, places };
}

/** Who calls the function: one card per direct caller, with what starts it and every way it is reached. */
function callersColumn(graph: CallGraph, opens: Opens): string {
  const chain = (path: RunPath): string => {
    const head = path.starts.length > 0 ? path.starts.map(badge).join("") : `<span class="badge none">NO START</span>`;
    const hops = path.hops.map((hop) => `<button class="link"${opens(hop.call, `${hop.name} calls the next one`)}>${breakable(hop.name)}</button>`).join(`<span class="sep">→</span>`);
    return `<li>${head}<div class="chain">${hops}<span class="sep">→</span><b>${breakable(graph.name)}</b></div></li>`;
  };
  const callerCard = ({ hop, ways }: CallerCard): string => {
    const isNewCall = hop.isNew && graph.status !== "added";
    const starts = uniqueStarts(ways);
    const reached = starts.length > 0 ? `<div class="starts">${starts.map(badge).join("")}</div>` : `<div class="starts"><span class="badge none">NO START</span><span class="muted">nothing found that starts it</span></div>`;
    const how = ways.some((way) => way.hops.length > 1) ? `<details><summary>${count(ways.length, "way")} it is reached</summary><ol class="ways">${ways.map(chain).join("")}</ol></details>` : "";
    const tone = [isNewCall ? "new" : "", hop.isCertain ? "" : "unsure"].filter((word) => word !== "").join(" ");
    return `<div class="card caller ${tone}" data-arrow="${isNewCall ? "new" : hop.isCertain ? "same" : "unsure"}">
<button class="head"${opens(hop.call, `${hop.name} calls ${graph.name}`)}><span class="name">${breakable(hop.name)}</span><span class="where">${esc(placeText(hop.call))}</span></button>
${isNewCall ? `<span class="note new">new call</span>` : ""}${hop.isCertain ? "" : `<span class="note">not certain</span>`}${reached}${how}</div>`;
  };
  const direct = graph.starts.length > 0 ? `<div class="card caller entry" data-arrow="same"><div class="starts">${graph.starts.map(badge).join("")}</div><span class="muted">starts it directly</span></div>` : "";
  const cards = callerCards(graph.paths);
  const sideBar = graph.source === "report" ? " The Call graph list in the side bar has every caller." : "";
  const hidden = graph.hiddenPaths === 0 ? "" : `<p class="muted small">${graph.hiddenIsLowerBound ? "At least " : ""}${count(graph.hiddenPaths, "more way")} to reach it not shown.${sideBar}</p>`;
  const cut = graph.isCut ? `<p class="muted small">The search for callers stopped at its limit; callers further out may be missing.</p>` : "";
  const testRows = graph.tests.map((test) => `<li><button class="link"${opens(test.location, test.name)}>${breakable(test.name)}</button> <span class="muted">${esc(placeText(test.location))}</span></li>`).join("");
  const tests = graph.tests.length === 0 ? "" : `<details class="tests"><summary>${count(graph.tests.length, "test")} ${graph.tests.length === 1 ? "calls" : "call"} it</summary><ul class="plain">${testRows}</ul></details>`;
  const body = direct === "" && cards.length === 0
    ? `<p class="empty">${graph.isRemoved ? "Nothing called it." : "Nothing in this repository calls it."}<br><span class="muted">Tests left out.</span></p>`
    : `${direct}${cards.map(callerCard).join("")}`;
  return `<section class="column"><h2 class="bar caller">Calls this function <span class="count">${cards.length + (direct === "" ? 0 : 1)}</span></h2>${body}${hidden}${cut}${tests}</section>`;
}

/** The function itself: its name, where it is, what starts it and what the branch changed in it. */
function selectedColumn(graph: CallGraph, opens: Opens): string {
  const status = graph.status === null ? undefined : STATUS_TAGS[graph.status];
  const changeList = [...graph.changes.map((text) => `<li>${esc(text)}</li>`), ...graph.details.map((text) => `<li class="detail"><code>${esc(text)}</code></li>`)].join("");
  const what = graph.source === "editor"
    ? `<p class="muted small">Not changed on this branch. Calls come from the editor's language server; an API path is the one written on the route, without a router prefix.</p>`
    : changeList === "" ? "" : `<div class="changed"><h3>What changed</h3><ul>${changeList}</ul></div>`;
  return `<section class="column middle"><h2 class="bar selected">${graph.isRemoved ? "Deleted function" : "Selected function"}</h2><div class="card selected" id="selected">
<div class="title"><span class="name big">${breakable(graph.name)}</span>${status ? `<span class="tag ${status.tone}">${status.text}</span>` : ""}</div>
${graph.owner === "" ? "" : `<span class="muted">${breakable(graph.owner)}</span>`}
<button class="link where"${opens(graph.location, graph.name)}>${graph.location ? esc(`${graph.location.file}:${graph.location.line}`) : "not found"}</button>
<p class="summary">${summary(graph)}</p>${what}</div></section>`;
}

/** What the function calls: new and removed calls as cards with their own arrow, kept calls as a compact list. */
function calleesColumn(graph: CallGraph, opens: Opens): string {
  const plain = callsShowNoChange(graph);
  const where = (callee: Callee): string => (callee.location ? placeText(callee.location) : fileName(callee.place));
  const card = (callee: Callee, shownAs: Callee["change"]): string =>
    `<div class="card callee ${shownAs}" data-arrow="${shownAs === "unchanged" ? (callee.isCertain ? "same" : "unsure") : shownAs}"><button class="head"${opens(callee.location, callee.name)}><span class="name">${breakable(callee.name)}</span><span class="where">${esc(where(callee))}</span></button>${callee.isCertain ? "" : `<span class="note">not certain</span>`}</div>`;
  const row = (callee: Callee): string => `<li><button class="row"${opens(callee.location, callee.name)}><span class="name">${breakable(callee.name)}</span><span class="where">${esc(where(callee))}</span></button></li>`;
  const libraryRow = (call: OtherCall): string => `<li class="${call.change}"><code>${breakable(call.text)}</code></li>`;
  const group = (change: Callee["change"], title: string, hint: string): string => {
    const callees = graph.callees.filter((callee) => callee.change === change);
    const libraries = graph.otherCalls.filter((call) => call.change === change);
    if (callees.length === 0 && libraries.length === 0) return "";
    const shownAs = plain ? "unchanged" : change;
    const layout = (change === "unchanged" && !plain) || callees.length > MAX_CALLEE_CARDS ? "list" : "cards";
    const folded = libraries.length === 0 ? "" : `<details class="libraries"><summary>${count(libraries.length, "library call")}</summary><ul class="plain">${libraries.map(libraryRow).join("")}</ul></details>`;
    const body = layout === "cards" ? callees.map((callee) => card(callee, shownAs)).join("") : callees.length === 0 ? "" : `<ul class="compact">${callees.map(row).join("")}</ul>`;
    const heading = `<h3${layout === "list" ? ` class="target" data-arrow="${shownAs === "unchanged" ? "same" : shownAs}"` : ""}>${title} <span class="count">${callees.length + libraries.length}</span></h3>`;
    return `<div class="group ${shownAs}">${heading}${hint === "" ? "" : `<p class="muted small">${hint}</p>`}${body}${folded}</div>`;
  };
  const groups = plain
    ? group("new", "Calls", "") + group("unchanged", "Calls", "") + group("removed", "Called", "")
    : group("new", "New calls", "Added on this branch.") + group("removed", "No longer called", "It called these before this branch.") + group("unchanged", "Still called", "Not changed by this branch.");
  return `<section class="column"><h2 class="bar callee">Functions it calls <span class="count">${graph.callees.length + graph.otherCalls.length}</span></h2>${groups === "" ? `<p class="empty">It calls nothing in this repository.</p>` : groups}</section>`;
}

/** One sentence that says what makes the function run, counted by kind. */
function summary(graph: CallGraph): string {
  const paths: RunPath[] = [...(graph.starts.length > 0 ? [{ starts: graph.starts, hops: [] }] : []), ...graph.paths];
  const starts = uniqueStarts(paths);
  const kinds = [["API request", "API request"], ["Background job", "background job"], ["Command", "command"], ["Entry point", "other entry point"]] as const;
  const parts = kinds.flatMap(([kind, word]) => {
    const n = starts.filter((start) => start.kind === kind).length;
    return n === 0 ? [] : [`<b>${count(n, word)}</b>`];
  });
  if (parts.length > 0) return `${graph.isRemoved ? "Before this change it was started by" : "Started by"} ${parts.join(" and ")}.`;
  return paths.length > 0 ? "No API request, job or command that leads to it was found." : "Nothing in this repository calls it.";
}

/** The function's code; when it changed, the removed lines in red and the added ones in green. */
function codeSection(graph: CallGraph): string {
  if (graph.code.length === 0) return "";
  const names = graph.callees.map((callee) => callee.name).filter((name) => /^\w+$/.test(name));
  const plain = callsShowNoChange(graph);
  const toneOf = new Map(graph.callees.map((callee) => [callee.name, plain ? "unchanged" : callee.change]));
  const call = names.length === 0 ? undefined : new RegExp(`\\b(${[...new Set(names)].join("|")})(?=\\()`, "g");
  const marked = (text: string): string => {
    const escaped = esc(text);
    return call ? escaped.replace(call, (name) => `<mark class="${toneOf.get(name) ?? "unchanged"}">${name}</mark>`) : escaped;
  };
  const shown = foldUnchanged(graph.code).slice(0, MAX_CODE_LINES);
  const sign = { same: " ", added: "+", removed: "−" } as const;
  const row = (line: CodeLine | Fold): string => "folded" in line
    ? `<tr class="fold"><td class="num">⋯</td><td class="sign"></td><td class="text">${count(line.folded, "unchanged line")}</td></tr>`
    : `<tr class="${line.kind}"><td class="num">${line.line}</td><td class="sign">${sign[line.kind]}</td><td class="text">${marked(line.text) || " "}</td></tr>`;
  const changed = graph.code.some((line) => line.kind !== "same");
  const more = graph.code.length > MAX_CODE_LINES && shown.length === MAX_CODE_LINES ? `<p class="muted small">${count(graph.code.length - shown.length, "more line")} not shown. Open the source to read them.</p>` : "";
  return `<details class="code" open><summary>${changed ? "Its code: what this branch changed" : "Its code"}</summary>
<p class="muted small">${changed ? "Red lines were removed, green lines were added. " : ""}Highlighted names are the calls on the right.</p>
<table>${shown.map(row).join("")}</table>${more}</details>`;
}

/** Unchanged lines this far from a change stay, so a change is read in its place. */
const CONTEXT_LINES = 3;

/** A run of unchanged lines left out of the code, by how many. */
interface Fold { folded: number }

/** The changed parts of the code, each with a few lines around it; the unchanged runs between are folded. */
export function foldUnchanged(code: CodeLine[]): Array<CodeLine | Fold> {
  if (code.every((line) => line.kind === "same")) return code;
  const near = code.map((_, i) => code.slice(Math.max(0, i - CONTEXT_LINES), i + CONTEXT_LINES + 1).some((line) => line.kind !== "same"));
  const result: Array<CodeLine | Fold> = [];
  code.forEach((line, i) => {
    if (near[i]) {
      result.push(line);
      return;
    }
    const last = result[result.length - 1];
    if (last && "folded" in last) last.folded++;
    else result.push({ folded: 1 });
  });
  return result;
}

const STYLE = `
body { padding: 14px 20px 24px; color: var(--vscode-foreground); font: var(--vscode-font-size)/1.45 var(--vscode-font-family); }
code, .name, .where, .chain, table { font-family: var(--vscode-editor-font-family); }
code { background: none; color: inherit; overflow-wrap: anywhere; }
.muted { color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
.small { font-size: .88em; margin: 4px 0; }
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; }
button:disabled { cursor: default; }
button:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
.link { color: var(--vscode-textLink-foreground); }
.link:hover:not(:disabled) { text-decoration: underline; }

.legend { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; font-size: .88em; margin-bottom: 14px; color: var(--vscode-descriptionForeground); }
.legend .item { display: inline-flex; align-items: center; gap: 6px; }
.legend .hint { margin-left: auto; }
.key { display: inline-block; width: 22px; height: 12px; border-radius: 3px; border: 2px solid; }
.key.caller { border-color: var(--caller); } .key.selected { border-color: var(--selected); } .key.callee { border-color: var(--callee); }
.key.line { height: 0; border-width: 2px 0 0; border-radius: 0; border-color: var(--vscode-descriptionForeground); }
.key.line.new { border-color: var(--added); } .key.line.removed { border-color: var(--removed); border-top-style: dashed; } .key.line.unsure { border-top-style: dotted; }

:root { --caller: var(--vscode-charts-purple); --selected: var(--vscode-charts-blue); --callee: var(--vscode-charts-orange);
  --added: var(--vscode-gitDecoration-addedResourceForeground); --removed: var(--vscode-gitDecoration-deletedResourceForeground); --modified: var(--vscode-gitDecoration-modifiedResourceForeground); }
#graph { position: relative; display: grid; grid-template-columns: minmax(220px, 1fr) minmax(260px, 1.15fr) minmax(220px, 1fr); gap: 56px; align-items: start; }
#arrows { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; overflow: visible; }
#arrows path { fill: none; stroke-width: 2; }
#arrows path.in { stroke: var(--caller); } #arrows path.out { stroke: var(--callee); }
#arrows path.new { stroke: var(--added); } #arrows path.removed { stroke: var(--removed); stroke-dasharray: 6 4; } #arrows path.unsure { stroke-dasharray: 2 4; }
.column { display: flex; flex-direction: column; gap: 10px; min-width: 0; position: relative; }
.column.middle { position: sticky; top: 8px; }
.group h3.target { align-self: flex-start; padding: 2px 8px; border-radius: 5px; border: 2px solid var(--callee); }
ul.compact { list-style: none; margin: 0; padding: 4px 0 0 10px; border-left: 2px solid color-mix(in srgb, var(--callee) 45%, transparent); display: flex; flex-direction: column; }
.row { display: flex; justify-content: space-between; gap: 12px; width: 100%; padding: 2px 6px; border-radius: 4px; }
.row:hover:not(:disabled) { background: var(--vscode-list-hoverBackground); }
.row .name { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.row .where { white-space: nowrap; }
tr.fold td { color: var(--vscode-descriptionForeground); font-style: italic; padding: 3px 8px; border-top: 1px dashed var(--vscode-widget-border, #555); border-bottom: 1px dashed var(--vscode-widget-border, #555); }
.bar { margin: 0 0 4px; padding: 6px 10px; border-radius: 6px; text-align: center; font-size: .82em; letter-spacing: .07em; text-transform: uppercase; font-weight: 700; }
.bar.caller { color: var(--caller); background: color-mix(in srgb, var(--caller) 14%, transparent); }
.bar.selected { color: var(--selected); background: color-mix(in srgb, var(--selected) 14%, transparent); }
.bar.callee { color: var(--callee); background: color-mix(in srgb, var(--callee) 14%, transparent); }
.count { display: inline-block; min-width: 1.5em; padding: 0 6px; border-radius: 9px; font-size: .95em; letter-spacing: 0; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }

.card { position: relative; display: flex; flex-direction: column; gap: 4px; padding: 9px 12px; border-radius: 7px; border: 2px solid; background: var(--vscode-editorWidget-background); min-width: 0; }
.card.caller { border-color: var(--caller); } .card.callee { border-color: var(--callee); }
.card.caller.new, .card.callee.new { border-color: var(--added); }
.card.callee.removed { border-color: var(--removed); border-style: dashed; opacity: .9; }
.card.callee.removed .name { text-decoration: line-through; }
.card.unsure { border-style: dotted; }
.card.selected { border: 2px solid var(--selected); padding: 14px 16px; box-shadow: 0 0 0 3px color-mix(in srgb, var(--selected) 25%, transparent); gap: 6px; }
.card .head { display: flex; flex-direction: column; }
.card .head:hover .name { text-decoration: underline; }
.name { font-weight: 700; overflow-wrap: anywhere; }
.name.big { font-size: 1.25em; }
.where { color: var(--vscode-descriptionForeground); font-size: .9em; overflow-wrap: anywhere; }
.title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.tag { font-size: .75em; font-weight: 700; letter-spacing: .05em; padding: 1px 7px; border-radius: 4px; border: 1px solid currentColor; }
.tag.new { color: var(--added); } .tag.changed { color: var(--modified); } .tag.removed { color: var(--removed); }
.note { font-size: .82em; font-weight: 600; color: var(--vscode-descriptionForeground); }
.note.new { color: var(--added); }
.summary { margin: 4px 0 0; }
.changed h3, .group h3 { margin: 6px 0 2px; font-size: .9em; font-weight: 700; }
.changed ul { margin: 0; padding-left: 18px; }
.changed li.detail { color: var(--vscode-descriptionForeground); }
.group { display: flex; flex-direction: column; gap: 8px; }
.group + .group { margin-top: 10px; }
.group.new h3 { color: var(--added); } .group.removed h3 { color: var(--removed); }
.group .small { margin: -4px 0 0; }

.starts { display: flex; flex-direction: column; gap: 3px; margin-top: 2px; }
.start { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.badge { flex: none; font-size: .72em; font-weight: 700; letter-spacing: .05em; padding: 1px 6px; border-radius: 4px; color: var(--vscode-editor-background); }
.badge.api { background: var(--vscode-charts-orange); } .badge.job { background: var(--vscode-charts-blue); }
.badge.cmd { background: var(--vscode-charts-purple); } .badge.other { background: var(--vscode-descriptionForeground); }
.badge.none { background: none; color: var(--vscode-descriptionForeground); border: 1px dashed var(--vscode-descriptionForeground); }
.start code { font-size: .9em; }
details summary { cursor: pointer; color: var(--vscode-descriptionForeground); font-size: .9em; }
ol.ways { margin: 6px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; }
.chain { display: flex; flex-wrap: wrap; gap: 2px 6px; font-size: .9em; margin-top: 2px; }
.sep { color: var(--vscode-descriptionForeground); }
ul.plain { list-style: none; margin: 4px 0 0; padding: 0; }
ul.plain li.new { color: var(--added); } ul.plain li.removed { color: var(--removed); text-decoration: line-through; }
.empty { margin: 8px 0; padding: 14px; border-radius: 7px; border: 1px dashed var(--vscode-descriptionForeground); text-align: center; }

.code { margin-top: 26px; border: 1px solid var(--vscode-widget-border, var(--vscode-editorWidget-border)); border-radius: 7px; padding: 10px 12px; background: var(--vscode-editor-background); }
.code summary { font-size: 1em; font-weight: 700; color: var(--vscode-foreground); }
table { border-collapse: collapse; width: 100%; font-size: var(--vscode-editor-font-size, .95em); margin-top: 6px; }
td { padding: 0 8px; white-space: pre-wrap; vertical-align: top; }
td.num { width: 1%; text-align: right; color: var(--vscode-editorLineNumber-foreground, var(--vscode-descriptionForeground)); user-select: none; }
td.sign { width: 1%; user-select: none; }
tr.added { background: var(--vscode-diffEditor-insertedLineBackground, color-mix(in srgb, var(--added) 15%, transparent)); }
tr.removed { background: var(--vscode-diffEditor-removedLineBackground, color-mix(in srgb, var(--removed) 15%, transparent)); }
tr.added td.sign { color: var(--added); } tr.removed td.sign { color: var(--removed); }
mark { background: none; color: inherit; border-radius: 3px; padding: 0 2px; outline: 1px solid var(--callee); }
mark.new { outline-color: var(--added); } mark.removed { outline-color: var(--removed); }

@media (max-width: 820px) {
  #graph { grid-template-columns: 1fr; gap: 18px; }
  #arrows { display: none; }
  .legend .hint { margin-left: 0; }
}
`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
document.addEventListener("click", (event) => {
  const target = event.target.closest("[data-open]");
  if (target) vscode.postMessage({ open: Number(target.dataset.open) });
});
const graph = document.getElementById("graph"), svg = document.getElementById("arrows"), selected = document.getElementById("selected");
function arrow(from, to, side, kind) {
  const a = from.getBoundingClientRect(), b = to.getBoundingClientRect(), g = graph.getBoundingClientRect();
  const x1 = a.right - g.left, y1 = a.top + a.height / 2 - g.top, x2 = b.left - g.left - 3, y2 = b.top + Math.min(b.height / 2, 40) - g.top;
  const sy = side === "out" ? a.top + Math.min(a.height / 2, 40) - g.top : y1;
  const ey = side === "in" ? b.top + Math.min(b.height / 2, 40) - g.top : y2;
  const bend = Math.max(20, (x2 - x1) / 2);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M" + x1 + " " + sy + " C" + (x1 + bend) + " " + sy + " " + (x2 - bend) + " " + ey + " " + x2 + " " + ey + " M" + (x2 - 7) + " " + (ey - 5) + " L" + x2 + " " + ey + " L" + (x2 - 7) + " " + (ey + 5));
  path.setAttribute("class", side + " " + (kind === "same" ? "" : kind));
  svg.append(path);
}
function draw() {
  svg.replaceChildren();
  if (getComputedStyle(svg).display === "none") return;
  for (const card of document.querySelectorAll(".card.caller")) arrow(card, selected, "in", card.dataset.arrow);
  for (const card of document.querySelectorAll(".card.callee, .group h3.target")) arrow(selected, card, "out", card.dataset.arrow);
}
new ResizeObserver(draw).observe(graph);
for (const details of document.querySelectorAll("#graph details")) details.addEventListener("toggle", draw);
draw();
`;
