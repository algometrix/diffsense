# Diffsense Review

**Make sense of a big diff before you review it.** Diffsense reads a Python
git branch and shows you which functions changed, what changed in each one,
and which API routes, jobs and commands reach them. Then it walks you through
the review, one function at a time.

![The branch overview](https://raw.githubusercontent.com/algometrix/diffsense/main/docs/screenshots/overview.png)

## Start in 30 seconds

1. Check out the branch you want to review, and open the repository folder in
   VS Code.
2. Click the **Diffsense** icon in the activity bar (the left edge of the
   window).
3. Diffsense analyses the branch by itself, in a few seconds. If the view is
   empty, click **Show changes on this branch**.
4. The **branch overview** opens by itself the first time. Start at
   **Read these first**.
5. To review function by function, click the **telescope** icon on the
   **Changes** title bar. That switches the list from changed files to the
   analysis view (see **Changes list: two views** below).

The branch is compared with where it left `main` (or `master`). To compare
with something else, open the **...** menu on the **Changes** view and pick
**Choose base ref...**.

## How to use each feature

### Branch overview: the whole branch on one page

**Open it:** click **Open branch overview** at the top of the Changes list,
the dashboard icon on the Changes title bar, or the Diffsense item in the
status bar (bottom left). It also opens by itself the first time a branch is
analysed.

**Use it:**

- **Read these first** lists the changed functions most worth reading, with
  the reason for each: a condition changed, a database write, no test calls
  it. Work down the list. Click **Show all** for the rest.
- **What this branch does** has one card per API route, background job or
  command that reaches a changed function. Read one card to follow one flow
  from start to end. "also in 2 other stories" marks shared code.
- **Same edit in many places** groups functions that got the same mechanical
  edit. Read one, check the ones under **Nearly the same**, then click
  **Mark all N reviewed**.
- In **Read these first**, each row has a **checkbox** to mark it reviewed,
  **Compare** to see it next to the base, **Call graph** to see who calls it,
  and a `file:line` link that opens the code. Elsewhere on the page, click a
  function's name to compare it with the base.

### Review one function after another

1. Click **Go to the next change** at the top of the Changes list, or press
   <kbd>Alt</kbd>+<kbd>]</kbd>. The next changed function opens next to its
   base version, on the right line.
2. Read it. Press <kbd>Alt</kbd>+<kbd>Enter</kbd> to mark it reviewed and open
   the next one you have not reviewed.
3. <kbd>Alt</kbd>+<kbd>[</kbd> goes back one.

In the plain file list, <kbd>Alt</kbd>+<kbd>]</kbd> and
<kbd>Alt</kbd>+<kbd>[</kbd> go file by file. Switch to the analysis view to go
one function at a time. <kbd>Alt</kbd>+<kbd>Enter</kbd> always goes function by
function.

In a compare tab you can also click the **double tick** icon at the top right,
or right-click and pick **Diffsense: Mark reviewed and go to next**. The
overview's progress bar and the **2 / 54 reviewed** count on the Changes view
keep up as you go.

Marks are saved per branch. If a later commit changes what changed in a
function you marked, its mark is cleared so that you see it again.

On macOS, <kbd>Alt</kbd> is <kbd>Option</kbd>.

### Changes list: two views

The **Changes** view in the side bar has two views. The **telescope** icon on
its title bar switches between them (so does the **What does this change do?
Open the analysis...** row at the bottom of the file list).

- **Plain file list** (the first view you see): the changed files as git shows
  them, with the changed functions under each file.
- **Analysis view**: the changed functions grouped by what they do. Filters
  apply here, and it notes edits you have not committed.

In both views:

- **Click a function** to compare it with the base.
- **Tick its checkbox** to mark it reviewed.
- **Right-click it** for **Show call graph** and **Mark reviewed and go to
  next**.
- The **...** menu on the title bar holds the rest: next and previous change,
  copy summary, filters, clear reviewed marks, compare another branch, choose
  base, and open or load the report JSON.

### Hide what needs less attention

**Open it:** in the overview, click a chip after **HIDE**. Or pick
**Filter changes...** in the Changes **...** menu.

Each chip says how many functions it hides: **Tests**, **Moves and renames**,
**Same behaviour**, **Import-only**, **Log-only** and **Unreached** (no API
route, job or command leads to it). Hidden functions leave the analysis view,
the overview, and the order that **Mark reviewed and go to next** follows. The
plain file list and <kbd>Alt</kbd>+<kbd>]</kbd>/<kbd>Alt</kbd>+<kbd>[</kbd>
still include them. Click the chip again to bring them back.

### Call graph: who calls this, and what it calls

**Open it:** click **Call graph** in the overview, on the line above a changed
function, or in its hover. Or right-click any Python function and pick
**Diffsense: Show call graph**.

![The call graph page](https://raw.githubusercontent.com/algometrix/diffsense/main/docs/screenshots/call-graph.png)

The page has three columns, with the code below them:

- **Left:** who calls the function, with the API request, job or command that
  starts each path. A call added on this branch is marked **new call**. Long
  lists are cut, and the page says how many are not shown.
- **Middle:** the function and what changed in it. A function added on this
  branch is tagged **NEW FUNCTION**.
- **Right:** what it calls, sorted into **New calls**, **No longer called**
  and **Still called**.
- **Below the columns:** its code, with the removed and added lines.

Click any name to open that line in the editor.

### In the editor, without leaving your code

- **The line above each changed function** says what changed, for example
  `Diffsense: a condition changed, calls something new`. Click it to compare
  with the base, or click **call graph** next to it.
- **Hover the function's name** to see what changed, how many entry points
  reach it and whether a test calls it. The hover has **Compare** and
  **Call graph** links, and **Mark reviewed** until it is reviewed.
- **The status bar** shows the function under the cursor, like
  `changed: condition, +1 call · 3 starts · 12/61 reviewed`. Click it for the
  call graph.

### Copy a summary for the pull request

Click **Copy summary for PR** at the top right of the overview, or pick it in
the Changes **...** menu, and paste it into the pull request description. It
has these sections: what the branch does, read these first, data changes,
outside calls, signature changes, repeated edits, untested changes and what
is not listed above.

### Review another branch without checking it out

Open the Changes **...** menu and pick **Compare another branch...**, then
pick the branch. Diffsense reads it from git, so your working copy stays as it
is.

## Keys

| Action | Keys | Where |
| --- | --- | --- |
| Next change | <kbd>Alt</kbd>+<kbd>]</kbd> | Anywhere |
| Previous change | <kbd>Alt</kbd>+<kbd>[</kbd> | Anywhere |
| Mark reviewed and go to next | <kbd>Alt</kbd>+<kbd>Enter</kbd> | The Changes list, or a Diffsense compare tab |

Every feature is also in the Command Palette
(<kbd>Cmd</kbd>/<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>): type
**Diffsense**.

## Good to know

- **Local only.** Diffsense makes no network calls and uses no AI. A parser
  and fixed rules read your git history.
- **Python only** for now. It needs `git` on your `PATH`.
- **Committed code only.** Edits you have not committed are not in the
  analysis. The analysis view of the Changes list says how many files have
  them.
- **New commits** are picked up by themselves. Click the refresh icon to run
  the analysis again by hand.
- The call graph of a function the branch did not change uses your Python
  language server (for example Pylance).

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `diffsense.baseRef` | `""` | The git ref to compare against. Empty means where the branch left `main` (or `master`). |
| `diffsense.overview.openAutomatically` | `true` | Open the branch overview by itself the first time a branch is analysed. |
| `diffsense.hover.enabled` | `true` | Show what changed when the mouse is on the name of a changed function. |
| `diffsense.statusBar.enabled` | `true` | Show what changed in the function under the cursor in the status bar. |

The command line, the report format, how routes and jobs are found, and the
known limits are on
[github.com/algometrix/diffsense](https://github.com/algometrix/diffsense).
