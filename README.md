<a id="top"></a>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/banner-light.png">
    <img src="docs/banner-dark.png" alt="Diffsense: make sense of a big diff before you review it" width="100%">
  </picture>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=algometrix.diffsense"><img alt="Install from VS Code Marketplace" src="https://img.shields.io/badge/Install_from-VS_Code_Marketplace-ff7a59?style=for-the-badge&logo=visualstudiocode&logoColor=white"></a>
  <a href="https://github.com/algometrix/diffsense/releases/latest/download/diffsense.vsix"><img alt="Download .vsix" src="https://img.shields.io/badge/Download-diffsense.vsix-262c42?style=for-the-badge&logo=github&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://github.com/algometrix/diffsense/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/algometrix/diffsense?style=flat-square&color=ff7a59&label=release"></a>
  <a href="https://github.com/algometrix/diffsense/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/algometrix/diffsense/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-7aa2f7?style=flat-square"></a>
  <img alt="VS Code 1.100 or newer" src="https://img.shields.io/badge/VS_Code-1.100%2B-262c42?style=flat-square&logo=visualstudiocode&logoColor=white">
  <img alt="Built with TypeScript" src="https://img.shields.io/badge/built_with-TypeScript-3178c6?style=flat-square&logo=typescript&logoColor=white">
  <img alt="Reads Python" src="https://img.shields.io/badge/reads-Python-ffd43b?style=flat-square&logo=python&logoColor=white">
  <a href="https://github.com/algometrix/diffsense/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/algometrix/diffsense?style=flat-square&color=7fb85a"></a>
</p>

<p align="center">
  <a href="#-features"><b>Features</b></a> •
  <a href="#-install"><b>Install</b></a> •
  <a href="#-how-to-use"><b>How to use</b></a> •
  <a href="#-command-line"><b>Command line</b></a> •
  <a href="#%EF%B8%8F-settings"><b>Settings</b></a> •
  <a href="#-faq"><b>FAQ</b></a> •
  <a href="https://github.com/algometrix/diffsense/issues/new/choose"><b>Report a bug</b></a>
</p>

<br>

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

## 🎞️ See it in action

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/overview.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/overview-light.png">
    <img src="docs/screenshots/overview.png" alt="The branch overview: review progress, filter chips, Read these first, and one card per API request, job or command" width="90%">
  </picture>
</p>

The screenshots use a made-up `shop` repository with orders, invoices and users.

<p align="right"><a href="#top">Back to top ↑</a></p>

## ✨ Features

<table>
  <tr>
    <td width="50%" valign="top">

**🗺️ Branch overview**

- **Progress bar**: how many changed functions you have reviewed.
- **Filter chips** hide tests, moves and renames, same-behaviour edits,
  import-only, log-only and unreached functions.
- **Read these first**: the 7 functions most worth reading, ranked by what
  the change can do, how many entry points reach it, and whether a test
  calls it, with the reasons in words.
- **What this branch does**: one story card per API route, job or command,
  with what changed under it.
- **Same edit in many places**: read one sample, check the few that differ,
  then mark them all reviewed.
- **No test found that calls it** and **Likely no behaviour change**
  (extracted, inlined, renamed, moved, formatting only).
- **Copy summary for PR**: a Markdown summary for the pull request.

</td>
    <td width="50%" valign="top">

**🔬 Per function**

- **What changed**: conditions, comparisons and limits, error handling,
  calls added or removed, signatures, return values, constants, decorators,
  data reads and writes, and outside-service calls.
- **Entry points** that reach each change: API routes, jobs, commands, and
  patterns you configure.
- **Call graph page** in three columns: who calls it, the function with its
  code diff, and what it calls (new, removed, still called).
- **Compare with base** opens a side-by-side diff on the right line, even
  when the code moved since the analysis.
- **Reviewed checkmarks**, kept per branch. <kbd>Alt</kbd>+<kbd>Enter</kbd>
  marks the function reviewed and opens the next one.
- **Hover, CodeLens and status bar** in the Python editor.

</td>
  </tr>
  <tr>
    <td colspan="2" valign="top">

**💻 Also on the command line**: the same engine prints text, Markdown or JSON • changed calls, outside services, database tables and public contracts (routes, config keys, log lines, metrics) • `--fail-on unrecognised` for CI

</td>
  </tr>
</table>

<p align="center">
  <img src="docs/screenshots/call-graph.png" alt="The call graph page: the caller on the left, the changed function and its code diff in the middle, the functions it calls on the right" width="90%">
</p>
<p align="center">
  <img src="docs/screenshots/summary.png" alt="The PR summary that Copy summary for PR puts on the clipboard, as GitHub shows it" width="60%">
</p>

<p align="right"><a href="#top">Back to top ↑</a></p>

## 📦 Install

| | File | What it is |
| --- | --- | --- |
| 🧩 | [**VS Code Marketplace**](https://marketplace.visualstudio.com/items?itemName=algometrix.diffsense) | The extension, id `algometrix.diffsense`. Needs VS Code 1.100 or newer. |
| 📦 | [**diffsense.vsix**](https://github.com/algometrix/diffsense/releases/latest/download/diffsense.vsix) | The same extension as a file, for offline installs. |
| 🔒 | [SHA256SUMS.txt](https://github.com/algometrix/diffsense/releases/latest/download/SHA256SUMS.txt) | The checksum of the `.vsix`. |

**From the Marketplace:** open the Extensions view, search for **Diffsense**,
and click **Install**.

**From the file:** run `code --install-extension diffsense.vsix`, or open the
Extensions view, click **...**, and pick **Install from VSIX...**.

> [!NOTE]
> Diffsense is a preview. It reads Python code only, and it needs `git` on
> your `PATH`. The folder you open must be a git repository.

> [!TIP]
> For the call graph of a function the branch did **not** change, install a
> Python language server such as Pylance. Changed functions need nothing extra.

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
cd packages/vscode && npm run package     # the extension: packages/vscode/diffsense-<version>.vsix
```

`npm run package` also runs `scripts/check-package.mjs`, which fails when the
`.vsix` holds source maps.

</details>

<p align="right"><a href="#top">Back to top ↑</a></p>

## 🚀 How to use

**Review a branch**

1. Check out the branch and open the repository folder in VS Code.
2. Click the Diffsense icon in the activity bar, then
   **Show changes on this branch**. The base is the merge base with `main`
   (or `master`); change it with **Diffsense: Choose base ref...**.
3. The branch overview opens by itself the first time. Start with
   **Read these first**, or pick a story card.
4. Click **Compare** to see the function side by side with the base, or
   **Call graph** to see who calls it and what it calls.
5. Press <kbd>Alt</kbd>+<kbd>Enter</kbd> to mark it reviewed and open the next.
6. When you are done, click **Copy summary for PR** and paste it into the
   pull request.

**In the editor**

- A line above each changed function says what changed. Click it to compare,
  or click **call graph**.
- Hover the name of a changed function for what changed, how many entry
  points reach it, and whether a test calls it.
- The status bar shows, for example,
  `changed: condition, +1 call · 3 starts · 12/61 reviewed`. Click it for
  the call graph.
- Right-click any function and pick **Diffsense: Show call graph**.

**Keyboard shortcuts**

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

The same engine runs in a terminal. Build it from source (see above), then
run it from inside the repository you review:

```sh
alias diffsense="node /path/to/diffsense/packages/cli/dist/main.js"

# Everything the branch changed, compared with main
diffsense report

# Compare two refs, only the changes under shop/db
diffsense report --base main --head checkout-through-gateway --path shop/db

# Only the outside-service calls, with a setup file for your own HTTP wrappers
diffsense services --config /path/to/shop.diffsense.yml

# Markdown for a pull request, JSON for other tools
diffsense contracts --format md
diffsense report --format json --out report.json

# In CI: fail when the change holds code the engine could not read
diffsense report --base origin/main --fail-on unrecognised
```

A JSON report can be opened in VS Code with **Diffsense: Load report from
file...**. Every command, option, exit code and section of the output is
described in [docs/report-format.md](docs/report-format.md).

<p align="right"><a href="#top">Back to top ↑</a></p>

## ⚙️ Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `diffsense.baseRef` | `""` | The git ref to compare against. Empty means the merge base of HEAD with `main` (or `master`). |
| `diffsense.overview.openAutomatically` | `true` | Open the branch overview by itself the first time a branch is analysed. |
| `diffsense.hover.enabled` | `true` | Show what changed when the mouse is on the name of a changed function. |
| `diffsense.statusBar.enabled` | `true` | Show what changed in the function under the cursor in the status bar. |

A repository can also hold a setup file, `.diffsense.yml`, that names its
outside services, extra entry points and test folders. See
[docs/setup-file.md](docs/setup-file.md).

<p align="right"><a href="#top">Back to top ↑</a></p>

## 🔍 How it works / limits

- It parses the base and head versions of each changed Python file with
  tree-sitter and compares them function by function.
- It reads only git objects, never your working folder, so uncommitted edits
  are not part of the analysis.
- It never runs, imports or tests the code under review, and it changes
  nothing in your repository.
- Every call carries a certainty: `confirmed` (exactly one definition found),
  `possible` (matched by name, check by hand) or `unresolved`.
- It lists facts. It does not judge whether a change is good.

Main limits today: Python only • SQL built at run time names no table •
a data write through an unchanged helper shows only as a call • a function
renamed and edited at once can show as removed plus added • calls into
libraries it has no rules for are not followed. The full list is in
[docs/limits.md](docs/limits.md).

<p align="right"><a href="#top">Back to top ↑</a></p>

## ❓ FAQ

<details>
<summary><b>Does it send my code anywhere?</b></summary>
<br>
No. It runs locally, inside VS Code or your terminal, and makes no network
calls. There is no telemetry and no AI service.
</details>

<details>
<summary><b>Which languages does it read?</b></summary>
<br>
Python today. A changed file in another language is listed as one the engine
does not read.
</details>

<details>
<summary><b>Does it need Pylance?</b></summary>
<br>
Only for the call graph of a function the branch did not change. Everything
about changed functions comes from Diffsense's own engine.
</details>

<details>
<summary><b>Does it see my uncommitted edits?</b></summary>
<br>
No. It compares commits. Commit your work, then click <b>Refresh</b>.
</details>

<details>
<summary><b>Where are my reviewed marks kept?</b></summary>
<br>
In VS Code's storage for the workspace, per branch. A mark clears by itself
when a later commit changes that function again.
</details>

<details>
<summary><b>How does it know what an entry point is?</b></summary>
<br>
It reads route decorators and route tables (FastAPI, Flask, aiohttp and
similar), and you can add patterns, such as job handlers, in
<code>.diffsense.yml</code>.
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

For a pull request, run the checks first:

```sh
npm install
npx tsc -b && npx tsc -p packages/vscode/tsconfig.json --noEmit
npx vitest run
```

<details>
<summary><b>Project layout</b></summary>
<br>

```text
packages/
  engine/   reads two git commits and builds the report (tree-sitter, Python rules)
  cli/      the diffsense command line: text, Markdown and JSON output
  vscode/   the VS Code extension: Changes list, overview, call graph, compare
docs/       reference pages and README images
```

</details>

<p align="right"><a href="#top">Back to top ↑</a></p>

## 📄 License

Diffsense is released under the [MIT License](LICENSE).

<p align="center">
  <img src="packages/vscode/media/icon.png" width="48" alt="">
  <br>
  <sub>If Diffsense saves you review time, a ⭐ helps others find it.</sub>
</p>

<p align="right"><a href="#top">Back to top ↑</a></p>
