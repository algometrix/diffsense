# Diffsense: Branch Review Map

**Make sense of a big diff before you review it.** Diffsense reads a Python
git branch and shows its reviewer which functions changed, what changed in
each one, and which API routes, jobs and commands reach them.

![The branch overview](https://raw.githubusercontent.com/algometrix/diffsense/main/docs/screenshots/overview.png)

## Features

- **Branch overview**: a review progress bar, filter chips, "Read these
  first" with the reasons in words, one story card per API route, job or
  command, "Same edit in many places", "No test found that calls it",
  "Likely no behaviour change", and "Copy summary for PR".
- **What changed in each function**: conditions, error handling, calls added
  or removed, signatures, return values, data writes and outside-service calls.
- **Call graph page** in three columns, with the function's code diff.
- **Compare with base** that lands on the right line.
- **Reviewed checkmarks** per branch. <kbd>Alt</kbd>+<kbd>Enter</kbd> marks the
  function reviewed and opens the next one.
- **Hover, CodeLens and status bar** in Python editors.

![The call graph page](https://raw.githubusercontent.com/algometrix/diffsense/main/docs/screenshots/call-graph.png)

## Getting started

1. Open a Python repository that is a git repository.
2. Click the Diffsense icon in the activity bar, then **Show changes on this
   branch**.
3. Start with **Read these first** in the overview.

Diffsense runs locally and makes no network calls. It needs `git` on your
`PATH`. The call graph of a function the branch did not change uses your
Python language server (for example Pylance).

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `diffsense.baseRef` | `""` | The git ref to compare against. Empty means the merge base of HEAD with `main` (or `master`). |
| `diffsense.overview.openAutomatically` | `true` | Open the branch overview by itself the first time a branch is analysed. |
| `diffsense.hover.enabled` | `true` | Show what changed when the mouse is on the name of a changed function. |
| `diffsense.statusBar.enabled` | `true` | Show what changed in the function under the cursor in the status bar. |

More, including the command line and the known limits:
[github.com/algometrix/diffsense](https://github.com/algometrix/diffsense).
