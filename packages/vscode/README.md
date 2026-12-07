# Diffsense: Branch Review Map

**Make sense of a big diff before you review it.** Diffsense reads a Python
git branch and shows its reviewer which functions changed, what changed in
each one, and which API routes, jobs and commands reach them.

![The branch overview](https://raw.githubusercontent.com/algometrix/diffsense/main/docs/screenshots/overview.png)

## Features

- **Branch overview**: a review progress bar, "Read these first" (the 7
  functions most worth reading, with the reasons), one story card per API
  route, job or command, and "Same edit in many places".
- **Reviewed checkmarks** per branch. <kbd>Alt</kbd>+<kbd>Enter</kbd> marks the
  function reviewed and opens the next one.
- **Filters** hide tests, moves and renames, same-behaviour edits,
  import-only, log-only and unreached functions.
- **Hover** a changed function for what changed, how many entry points reach
  it, and whether a test calls it.
- **Status bar**: what changed under the cursor, and your review progress.
- **Copy summary for PR**: a Markdown summary for the pull request.
- **Likely no behaviour change**: functions only extracted, inlined, renamed,
  moved or reformatted.
- **Call graph page** in three columns, with the function's code diff.
- **Compare with base** that opens on the right line.
- **What changed in each function**: conditions, error handling, calls added
  or removed, signatures, return values, data writes and outside-service calls.

![The call graph page](https://raw.githubusercontent.com/algometrix/diffsense/main/docs/screenshots/call-graph.png)

## Getting started

1. Check out the branch to review, and open the repository folder.
2. Click the Diffsense icon in the activity bar, then **Show changes on this
   branch**.
3. Start with **Read these first** in the overview.

Diffsense runs locally. It makes no network calls and uses no AI. It reads
Python only, and it needs `git` on your `PATH`. The call graph of a function
the branch did not change uses your Python language server (for example
Pylance).

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `diffsense.baseRef` | `""` | The git ref to compare against. Empty means the merge base of HEAD with `main` (or `master`). |
| `diffsense.overview.openAutomatically` | `true` | Open the branch overview by itself the first time a branch is analysed. |
| `diffsense.hover.enabled` | `true` | Show what changed when the mouse is on the name of a changed function. |
| `diffsense.statusBar.enabled` | `true` | Show what changed in the function under the cursor in the status bar. |

More, including the command line and the known limits:
[github.com/algometrix/diffsense](https://github.com/algometrix/diffsense).
