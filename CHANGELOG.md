# Changelog

All notable changes to Diffsense are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-07

The first public preview.

### Added

- **Engine** for Python: compares the base and head commits of a branch
  function by function, with tree-sitter and fixed rules. No AI, no network
  calls, and the code under review is never run.
- **What changed in each function**: conditions, comparisons and limits,
  error handling, calls added or removed, signatures, return values,
  constants, decorators and imports, plus moves, renames and
  formatting-only edits.
- **Outside services, data and contracts**: HTTP and gRPC calls (also through
  your own wrapper methods), database reads, writes and migrations, routes,
  config keys, log lines and metric names.
- **Entry points** that reach each change: API routes, jobs, commands and
  patterns from `.diffsense.yml`.
- **Command line** `diffsense` with text, Markdown and JSON output, `--path`
  filters and `--fail-on unrecognised` for CI.
- **VS Code extension** `AshishNagar.diffsense-review`:
  - a Changes list with filters, next and previous change, and a plain-files mode;
  - a branch overview with a review progress bar, filter chips,
    "Read these first" with reasons, story cards per entry point,
    "Same edit in many places", "No test found that calls it",
    "Likely no behaviour change" and "Copy summary for PR";
  - reviewed checkmarks kept per branch, and <kbd>Alt</kbd>+<kbd>Enter</kbd>
    to mark reviewed and go to the next function;
  - a three-column call graph page with the function's code diff;
  - compare with base that lands on the right line, even when the code moved;
  - a hover, a CodeLens and a status bar item in Python editors.

[0.1.0]: https://github.com/algometrix/diffsense/releases/tag/v0.1.0
