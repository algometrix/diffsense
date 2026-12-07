<a id="top"></a>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/banner-light.png">
    <img src="docs/banner-dark.png" alt="Diffsense: make sense of a big diff before you review it" width="100%">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/algometrix/diffsense/releases/latest/download/diffsense.vsix"><img alt="Download diffsense.vsix" src="https://img.shields.io/badge/Download-diffsense.vsix-ff7a59?style=for-the-badge&logo=github&logoColor=white"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=AshishNagar.diffsense-review"><img alt="Install from the VS Code Marketplace" src="https://img.shields.io/badge/VS_Code_Marketplace-Install-262c42?style=for-the-badge&logo=visualstudiocode&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=AshishNagar.diffsense-review"><img alt="Marketplace version" src="https://img.shields.io/visual-studio-marketplace/v/AshishNagar.diffsense-review?style=flat-square&color=262c42&label=marketplace"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=AshishNagar.diffsense-review"><img alt="Marketplace installs" src="https://img.shields.io/visual-studio-marketplace/i/AshishNagar.diffsense-review?style=flat-square&color=7aa2f7"></a>
  <a href="https://github.com/algometrix/diffsense/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/algometrix/diffsense?style=flat-square&color=ff7a59&label=release"></a>
  <a href="https://github.com/algometrix/diffsense/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/algometrix/diffsense/total?style=flat-square&color=7aa2f7"></a>
  <a href="https://github.com/algometrix/diffsense/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/algometrix/diffsense/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-7aa2f7?style=flat-square"></a>
  <img alt="VS Code 1.100 or newer" src="https://img.shields.io/badge/VS_Code-1.100%2B-262c42?style=flat-square&logo=visualstudiocode&logoColor=white">
  <img alt="Reads Python" src="https://img.shields.io/badge/reads-Python-ffd43b?style=flat-square&logo=python&logoColor=white">
  <a href="https://github.com/algometrix/diffsense/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/algometrix/diffsense?style=flat-square&color=7fb85a"></a>
</p>

<p align="center">
  <a href="#-quick-start"><b>Quick start</b></a> •
  <a href="#-features"><b>Features</b></a> •
  <a href="#-install"><b>Install</b></a> •
  <a href="#-how-to-use"><b>How to use</b></a> •
  <a href="#-command-line"><b>Command line</b></a> •
  <a href="#%EF%B8%8F-settings"><b>Settings</b></a> •
  <a href="#-faq"><b>FAQ</b></a> •
  <a href="https://github.com/algometrix/diffsense/issues/new/choose"><b>Report a bug</b></a>
</p>

You get a branch with 60 changed functions to review. Where do you start?
Diffsense reads the Python branch and tells you. It shows which functions
changed, what changed in each one, and which API routes, jobs and commands
reach them. It ranks what to read first, and it tracks what you have reviewed.

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>🧭 Know where to start</h3>
      A ranked "Read these first" list says which changed functions matter most, and why, in plain words.
    </td>
    <td width="33%" valign="top">
      <h3>🔎 Behaviour, not lines</h3>
      Each changed function shows what changed in it: a condition, error handling, a call added or removed, a return value, a database write.
    </td>
    <td width="33%" valign="top">
      <h3>🪶 Local and exact</h3>
      No AI and no network calls. A parser and fixed rules read your git history, and every call says how sure it is.
    </td>
  </tr>
</table>

## ⚡ Quick start

1. Install [**Diffsense Review**](https://marketplace.visualstudio.com/items?itemName=AshishNagar.diffsense-review) from the VS Code Marketplace
   (or run `code --install-extension AshishNagar.diffsense-review`).
2. Check out the branch to review, and open the repository folder in VS Code.
3. Click the Diffsense icon in the activity bar, then
   **Show changes on this branch**. Start with **Read these first**.

## 🎞️ See it in action

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/overview.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/overview-light.png">
    <img src="docs/screenshots/overview.png" alt="The branch overview: review progress, filter chips, Read these first, and one card per API request, job or command" width="90%">
  </picture>
</p>

The screenshots use a made-up `box_office` repository with tickets, receipts and users.

<p align="right"><a href="#top">Back to top ↑</a></p>

## ✨ Features

| Feature | What it does for you |
| --- | --- |
| 🗺️ **Branch overview** | A progress bar, **Read these first** (the 7 functions most worth reading, with the reasons), and one story card per API route, job or command. **Same edit in many places** lets you read one sample and mark the rest. |
| ✅ **Reviewed checkmarks** | Kept per branch. <kbd>Alt</kbd>+<kbd>Enter</kbd> marks the function reviewed and opens the next one. A mark clears by itself when a later commit changes that function again. |
| 🧹 **Filters** | Hide tests, moves and renames, same-behaviour edits, import-only, log-only and unreached functions. |
| 💬 **Hover** | Hover the name of a changed function to see what changed, how many entry points reach it, and whether a test calls it. |
| 📊 **Status bar** | Shows what changed in the function under the cursor, and your review progress. |
| 📋 **Copy summary for PR** | Puts a Markdown summary of the branch on the clipboard for the pull request. |
| 🟰 **Likely no behaviour change** | Flags functions that were only extracted, inlined, renamed, moved or reformatted. |
| 🕸️ **Call graph** | A page in three columns: who calls the function, the function with its code diff, and what it calls (new, removed, still called). |
| ↔️ **Compare with base** | A side-by-side diff that opens on the right line, even when the code moved since the analysis. |
| ⚙️ **Settings** | Turn the hover, the status bar and the automatic overview on or off, and pick the base ref. See [Settings](#%EF%B8%8F-settings). |

For each changed function, Diffsense lists what changed: conditions and
limits, error handling, calls added or removed, signatures, return values,
constants, decorators, data reads and writes, and outside-service calls. It
also flags functions that no test calls.

<p align="center">
  <img src="docs/screenshots/call-graph.png" alt="The call graph page: the caller on the left, the changed function and its code diff in the middle, the functions it calls on the right" width="90%">
</p>
<p align="center">
  <img src="docs/screenshots/summary.png" alt="The PR summary that Copy summary for PR puts on the clipboard, as GitHub shows it" width="60%">
</p>

<p align="right"><a href="#top">Back to top ↑</a></p>

## 📦 Install

**From the Marketplace (recommended):** in the Extensions view, search for
**Diffsense Review** and click **Install**. Or run:

```sh
code --install-extension AshishNagar.diffsense-review
```

The Marketplace page is
[AshishNagar.diffsense-review](https://marketplace.visualstudio.com/items?itemName=AshishNagar.diffsense-review).
VS Code updates it for you when a new version comes out.

**From a GitHub release:** download
[`diffsense.vsix`](https://github.com/algometrix/diffsense/releases/latest/download/diffsense.vsix)
from the latest GitHub release (checksum in
[SHA256SUMS.txt](https://github.com/algometrix/diffsense/releases/latest/download/SHA256SUMS.txt)).
It needs VS Code 1.100 or newer. Then run:

```sh
code --install-extension diffsense.vsix
```

Or open the Extensions view, click **...**, and pick **Install from VSIX...**.

> [!NOTE]
> Diffsense is a preview. It reads Python code only, and it needs `git` on
> your `PATH`. The folder you open must be a git repository.

<details>
<summary><b>Build from source</b></summary>
<br>

You need Node.js 20 or newer, npm and git.

```sh
git clone https://github.com/algometrix/diffsense.git
cd diffsense
npm install
npx tsc -b && npx vitest run              # type check and test
npm run build -w @diffsense/cli           # the command line: packages/cli/dist/main.js
cd packages/vscode && npm run package     # the extension: packages/vscode/diffsense-review-<version>.vsix
code --install-extension diffsense-*.vsix
```

</details>

<p align="right"><a href="#top">Back to top ↑</a></p>

## 🚀 How to use

**Review a branch**

1. Check out the branch and open the repository folder in VS Code.
2. Click the Diffsense icon in the activity bar, then
   **Show changes on this branch**. The base is the merge base with `main`
   (or `master`). Change it with **Diffsense: Choose base ref...**.
3. The branch overview opens by itself the first time. Start with
   **Read these first**, or pick a story card. If the Changes list shows plain
   files, click the telescope icon (**Show what the change does**).
4. Click **Compare** to see the function next to the base, or
   **Call graph** to see who calls it and what it calls.
5. Press <kbd>Alt</kbd>+<kbd>Enter</kbd> to mark it reviewed and open the next.
6. When you are done, click **Copy summary for PR** and paste it into the
   pull request.

**In the editor**

- A line above each changed function says what changed. Click it to compare,
  or click **call graph**. Or right-click any function for its call graph.
- The status bar reads like `changed: condition, +1 call · 3 starts · 12/61 reviewed`.

| Action | Keys | Where |
| --- | --- | --- |
| Next change | <kbd>Alt</kbd>+<kbd>]</kbd> | Anywhere |
| Previous change | <kbd>Alt</kbd>+<kbd>[</kbd> | Anywhere |
| Mark reviewed and go to next | <kbd>Alt</kbd>+<kbd>Enter</kbd> | The Changes list, or a Diffsense compare editor |

On macOS, <kbd>Alt</kbd> is <kbd>Option</kbd>.

<details>
<summary><b>All commands</b></summary>
<br>

| Command | What it does |
| --- | --- |
| Diffsense: Show changes on this branch | Analyses the checked-out branch |
| Diffsense: Compare another branch... | Picks another branch to analyse |
| Diffsense: Choose base ref... | Picks what the branch is compared against |
| Diffsense: Refresh | Analyses again, after new commits |
| Diffsense: Open branch overview | Opens the overview page |
| Diffsense: Filter changes... | Hides groups of changes in the list and the overview |
| Diffsense: Show call graph | The call graph of the function at the cursor |
| Diffsense: Next change / Previous change | Steps through the changed functions |
| Diffsense: Mark function reviewed | Ticks the function at the cursor |
| Diffsense: Mark reviewed and go to next | Ticks it and opens the next one not reviewed |
| Diffsense: Clear reviewed marks | Clears every mark on this branch |
| Diffsense: Copy summary for PR | Copies the Markdown summary |
| Diffsense: Show changed files (plain diff) | Switches the Changes list to plain files |
| Diffsense: Show what the change does (analysis) | Switches back to the analysis |
| Diffsense: Open report JSON | Shows the raw report |
| Diffsense: Load report from file... | Shows a report made with the command line |

</details>

<p align="right"><a href="#top">Back to top ↑</a></p>

## 💻 Command line

The same engine runs in a terminal. It prints text, Markdown or JSON. Build it
from source (see above), then run it inside the repository you review:

```sh
alias diffsense="node /path/to/diffsense/packages/cli/dist/main.js"

diffsense report                                   # everything, compared with main
diffsense report --base main --head booking-v2 --path box_office/db
diffsense services --config /path/to/box_office.diffsense.yml
diffsense contracts --format md                    # Markdown for a pull request
diffsense report --format json --out report.json
diffsense report --base origin/main --fail-on unrecognised   # for CI
```

| Command | Shows |
| --- | --- |
| `report` | All sections (the default) |
| `calls` | Changed calls only |
| `services` | Outside-service calls only |
| `data` | Database reads, writes and tables only |
| `contracts` | Public contracts only: routes, config keys, log lines, metrics |

Options: `--base`, `--head`, `--format text|json|md`, `--out <file>`,
`--path <folder>` (repeatable), `--config <file>`, `--fail-on unrecognised`,
`--verbose`, `--help`, `--version`. Exit codes: `0` report built, `1` a
`--fail-on` condition matched, `2` bad input or failure.

Open a JSON report in VS Code with **Diffsense: Load report from file...**.
The full reference is in [docs/report-format.md](docs/report-format.md).

<p align="right"><a href="#top">Back to top ↑</a></p>

## ⚙️ Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `diffsense.baseRef` | `""` | The git ref to compare against. Empty means the merge base of HEAD with `main` (or `master`). |
| `diffsense.overview.openAutomatically` | `true` | Open the branch overview by itself the first time a branch is analysed. |
| `diffsense.hover.enabled` | `true` | Show what changed when the mouse is on the name of a changed function. |
| `diffsense.statusBar.enabled` | `true` | Show what changed in the function under the cursor in the status bar. |

A repository can also hold a setup file, `.diffsense.yml`, in its root. It
names outside services, extra entry points (such as job handlers) and test
folders. See [docs/setup-file.md](docs/setup-file.md).

<p align="right"><a href="#top">Back to top ↑</a></p>

## 🔍 How it works / limits

- It parses the base and head of each changed Python file with tree-sitter
  and compares them function by function. It reads only git commits.
- It never runs the code under review, and it changes nothing in your repo.
- Every call has a certainty: `confirmed` (one definition found),
  `possible` (matched by name, check by hand) or `unresolved`.
- It lists facts. It does not judge whether a change is good.

Main limits: Python only • SQL built at run time names no table • a data
write through an unchanged helper shows only as a call • a function renamed
and edited at once can show as removed plus added. The full list is in
[docs/limits.md](docs/limits.md).

<p align="right"><a href="#top">Back to top ↑</a></p>

## ❓ FAQ

<details>
<summary><b>Does it send my code anywhere?</b></summary>
<br>
No. It runs locally, inside VS Code or your terminal, and makes no network
calls. There is no telemetry and no AI.
</details>

<details>
<summary><b>Which languages does it read?</b></summary>
<br>
Python only, for now. A changed file in another language is listed as one the
engine does not read.
</details>

<details>
<summary><b>Does it need Pylance?</b></summary>
<br>
Only for the call graph of a function the branch did not change. That uses
your Python language server, such as Pylance. Everything about changed
functions comes from Diffsense's own engine.
</details>

<details>
<summary><b>Is it fast on a big branch?</b></summary>
<br>
The analysis runs in a background thread, so the editor stays responsive.
It reads up to 500 changed files. For a larger change, use the command line
with <code>--path</code> to narrow it. Files over 1 MB are listed but not
parsed, and a git command stops after 120 seconds.
</details>

<details>
<summary><b>Does it see my uncommitted edits?</b></summary>
<br>
No. It compares commits. Commit your work, then click <b>Refresh</b>.
</details>

<details>
<summary><b>"No test found that calls it": does that mean no coverage?</b></summary>
<br>
Not quite. It means no test in the repository calls the function, directly or
through other functions. A test that does call it may still not check what
changed.
</details>

<p align="right"><a href="#top">Back to top ↑</a></p>

## 🤝 Contributing

Bug reports and ideas are welcome:
[open an issue](https://github.com/algometrix/diffsense/issues/new/choose).
Please replace private code and names with made-up ones.

Before a pull request, run the checks:

```sh
npm install
npx tsc -b && npx tsc -p packages/vscode/tsconfig.json --noEmit
npx vitest run
```

The code lives in `packages/engine` (reads two commits and builds the report),
`packages/cli` (the command line) and `packages/vscode` (the extension).

<p align="right"><a href="#top">Back to top ↑</a></p>

## 📄 License

Diffsense is released under the [MIT License](LICENSE).

<p align="center">
  <img src="packages/vscode/media/icon.png" width="48" alt="">
  <br>
  <sub>If Diffsense saves you review time, a ⭐ helps others find it.</sub>
</p>

<p align="right"><a href="#top">Back to top ↑</a></p>
