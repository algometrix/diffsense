# The setup file `.diffsense.yml`

Back to the [README](../README.md).

The file is optional. Put it in the root of the repository you review. The engine reads it from the head commit, or from the path you give with `--config`.
Without it, the tool uses `main` (or `master`) as base, the built-in patterns, and `tests/` and `test/` as the test folders.
The branch under review supplies this file, so the tool treats it with care:
- a setup file that changed between base and head, or that differs from (or is missing on) `main` (else `master`), is listed in Unrecognised (`config-changed`), and counts for `--fail-on unrecognised`;
- a `base` taken from it is always shown (the first line of the report, `base_source` in the JSON); it is not in Unrecognised and does not count for `--fail-on`;
- a `base` that points at the reviewed commit, or that already contains it, is an error that asks for `--base`.

In CI, pass `--base` explicitly: then the branch under review cannot choose what it is compared against. A job that runs on the base branch itself (for example on `main` after a merge) needs `--base` too, because `main` compared against `main` is empty.

The keys:

| Key | Meaning |
| --- | --- |
| `base` | The base ref when you pass no `--base` |
| `services` | A list. Each item has `name`, `wrappers` (method names that make the outside call) and `path_table` (see the note below) |
| `entry_points` | A list of patterns `<file path>::<qualified name>`. A `*` matches any text in either part. At most 200 patterns of at most 200 characters, each with `::` |
| `source_roots` | Folders that are import roots besides the repository root and `src/`. A module found only deeper in another package is matched as `possible` unless its folder is listed here (or has no `__init__.py`). Default: none |
| `tests.roots` | Folder names that hold tests; a folder of that name at any depth counts (`app/tests/x.py` for `tests`). Default: `tests`, `test`. A configured list replaces the defaults (write `[tests, test, qa]` to keep them). Files named `test_*.py`, `*_test.py` and `conftest.py` are test files wherever they are |
| `ai.tools` | Commands for a planned AI mode. Not used yet |

Unknown keys are an error and name the key. `path_table` is read and checked, but nothing uses it yet.

## An example

The setup file of `box-office-demo`, the small made-up repository used in the [example run](report-format.md#an-example-run):

```yaml
services:
  - name: PaymentsGateway
    # Methods of PaymentsGateway that every payments call goes through.
    wrappers: [http_get, http_post]
entry_points:
  # Background jobs are plain functions named run_<job> in box_office/jobs.py.
  - "box_office/jobs.py::run_*"
tests:
  roots: [tests]
```

Why it matters: `PaymentsGateway.http_post` makes the httpx call with `settings.payments_url + url`, where `url` is a parameter. Without `wrappers`, the services section shows that call, to the service `unknown`, with the path `settings.payments_url + url`. With the file, the call in `charge` shows as `POST "/charges"` to PaymentsGateway, under the entry point `POST /tickets`. The [report format](report-format.md#an-example-run) page shows both outputs.
