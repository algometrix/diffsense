# Report format

What `diffsense` prints, and what each part of the report means. The VS Code extension shows the same report. Back to the [README](../README.md).

## Commands and options

```
diffsense [command] [options]
```

| Command | Prints |
| --- | --- |
| `report` (default) | All sections |
| `calls` | Changed calls only |
| `services` | Outside services only |
| `data` | Data only |
| `contracts` | Contracts only |
| `tests`, `trace`, `explain` | Not available yet (planned for a later version). They exit with code 2 |

Options:

| Option | Meaning |
| --- | --- |
| `--base <ref>` | Compare against this ref. Default: `base` from `.diffsense.yml`, else `main`, else `master` |
| `--head <ref>` | The branch to read. Default: `HEAD` |
| `--format <format>` | `text` (default), `json` or `md`. With `json`, every command prints the whole report |
| `--out <file>` | Write the output to this file instead of the screen |
| `--path <prefix>` | Only changed files under this folder. Repeat the option for more folders |
| `--config <file>` | Read the setup file from this path instead of `.diffsense.yml` at head |
| `--fail-on unrecognised` | Exit 1 when the report lists anything the engine could not read |
| `--verbose` | Print a stack trace when something fails |
| `--help`, `--version` | Show the help text or the version |

The report compares the head with the merge base of the base and the head, so it shows what the branch changed, not what the base branch changed since.

## An example run

The examples below are real output, from a small made-up demo repository, `shop-demo`. It is a FastAPI shop service: routes for `POST /orders` and `GET /orders/{order_id}`, an `OrdersRepo` that writes to an `orders` table with SQLAlchemy, alembic migrations, and an httpx client class, `PaymentsGateway`, for an outside payment service. Its `.diffsense.yml` names the two wrapper methods of that class (see [the setup file](setup-file.md#an-example)).
The branch `checkout-through-gateway` changes 11 files in one commit: `POST /orders` now saves the order, charges it through `PaymentsGateway.charge`, and marks the order `cancelled` when the charge fails; a migration adds a `shipped_at` column with a partial index; a new route `POST /orders/{order_id}/ship` sets it; a job reads the payment status in a new way; and a new setting gives the HTTP calls a timeout.

```
cd ~/shop-demo
diffsense report --base main --head checkout-through-gateway
```

```
DIFFSENSE  shop-demo  bffaecc..79f323d

Changed units (27)
  added  alembic/versions/0002_add_shipped_at.py::<module>
  added  alembic/versions/0002_add_shipped_at.py::downgrade
  added  alembic/versions/0002_add_shipped_at.py::upgrade
  added  shop/clients/payments.py::PaymentFailed
  added  shop/clients/payments.py::PaymentFailed.__init__
  added  shop/clients/payments.py::PaymentsGateway.charge
  changed  shop/clients/payments.py::PaymentsGateway.http_get
           response: added timeout=settings.payments_timeout_seconds (line 17)
  changed  shop/clients/payments.py::PaymentsGateway.http_post
           response: added timeout=settings.payments_timeout_seconds (line 22)
  changed  shop/db/orders_repo.py::<module>  [import]
           import added: from sqlalchemy import insert, select, update
           import removed: from sqlalchemy import insert, select
  added  shop/db/orders_repo.py::OrdersRepo.mark_shipped
  changed  shop/db/orders_repo.py::OrdersRepo.save  [constant]
           stmt.status: "new" -> "pending" (line 14)
  added  shop/db/orders_repo.py::OrdersRepo.set_status
  changed  shop/db/tables.py::<module>  [constant]
           orders: added Column("shipped_at", DateTime, nullable=True) (line 5)
  changed  shop/jobs.py::run_payment_check  [return-value, call-added]
  added  shop/metrics.py::<module>
  changed  shop/routes/orders.py::<module>  [import]
           import added: from shop.clients.payments import PaymentsGateway
           import added: from shop.deps import get_orders_repo, get_payments_gateway
           import added: from shop.services.checkout import checkout
           import removed: from shop.deps import get_orders_repo
  added  shop/routes/orders.py::ship_order
  changed  shop/routes/orders.py::submit_order  [signature, condition, error-handling, return-value, call-added, call-removed]
  added  shop/services/checkout.py::<module>
  added  shop/services/checkout.py::checkout
  changed  shop/settings.py::Settings
           field added: payments_timeout_seconds: float = 5.0 (line 7)
  added  tests/helpers.py::add_order
  added  tests/helpers.py::status_of
  added  tests/test_checkout.py::<module>
  added  tests/test_checkout.py::FailingGateway
  added  tests/test_checkout.py::FailingGateway.charge
  added  tests/test_checkout.py::test_checkout_cancels_on_failure

Changed calls (21)
  ~ shop/clients/payments.py::PaymentFailed.__init__ -> shop/clients/payments.py::PaymentsGateway.__init__  (possible)
  ~ shop/clients/payments.py::PaymentFailed.__init__ -> shop/db/orders_repo.py::OrdersRepo.__init__  (possible)
  + shop/clients/payments.py::PaymentsGateway.charge -> shop/clients/payments.py::PaymentsGateway.http_post  (confirmed)
  ? shop/jobs.py::run_payment_check -> unresolved:payment.get  (unresolved)
  + shop/routes/orders.py::ship_order -> shop/db/orders_repo.py::OrdersRepo.mark_shipped  (confirmed)
  + shop/routes/orders.py::ship_order -> shop/deps.py::get_orders_repo  (confirmed)
  - shop/routes/orders.py::submit_order -> shop/db/orders_repo.py::OrdersRepo.save  (confirmed)
  + shop/routes/orders.py::submit_order -> shop/deps.py::get_payments_gateway  (confirmed)
  + shop/routes/orders.py::submit_order -> shop/services/checkout.py::checkout  (confirmed)
  + shop/services/checkout.py::checkout -> shop/clients/payments.py::PaymentsGateway.charge  (confirmed)
  + shop/services/checkout.py::checkout -> shop/db/orders_repo.py::OrdersRepo.save  (confirmed)
  + shop/services/checkout.py::checkout -> shop/db/orders_repo.py::OrdersRepo.set_status  (confirmed)
  ? shop/services/checkout.py::checkout -> unresolved:checkouts.labels  (unresolved)
  ? shop/services/checkout.py::checkout -> unresolved:checkouts.labels(result="cancelled").inc  (unresolved)
  ? shop/services/checkout.py::checkout -> unresolved:checkouts.labels(result="paid").inc  (unresolved)
  ? tests/helpers.py::add_order -> unresolved:session.add  (unresolved)
  ? tests/helpers.py::add_order -> unresolved:session.commit  (unresolved)
  ? tests/helpers.py::status_of -> unresolved:session.execute  (unresolved)
  ? tests/helpers.py::status_of -> unresolved:session.execute("SELECT status FROM orders WHERE id = :id", {"id": order_id}).scalar  (unresolved)
  + tests/test_checkout.py::test_checkout_cancels_on_failure -> shop/services/checkout.py::checkout  (confirmed)
  + tests/test_checkout.py::test_checkout_cancels_on_failure -> tests/test_checkout.py::FailingGateway  (confirmed)

Outside services (1 direct, 3 through helper functions)
  POST /orders  PaymentsGateway: 0 call site(s) before, 1 now
    now  POST "/charges"  when: always  (confirmed)
  Through helper functions (3)
    + shop/routes/orders.py::submit_order  (confirmed)  checkout(repo, gateway, body.buyer_id, body.total_cents)  when: always  entry points: POST /orders  reaches: POST "/charges" (confirmed)
    + shop/services/checkout.py::checkout  (confirmed)  gateway.charge(order_id [expanded: repo.save(buyer_id, total_cents)], total_cents)  when: always  entry points: POST /orders  reaches: POST "/charges" (confirmed)
    + tests/test_checkout.py::test_checkout_cancels_on_failure  (confirmed)  checkout(repo, FailingGateway(), buyer_id=1, total_cents=500)  when: always  entry points: none  reaches: POST "/charges" (confirmed)

Data (1 tables)
  orders
    structure  add_column shipped_at
    structure  create_index ix_orders_shipped_at (shipped_at) WHERE shipped_at IS NOT NULL
    structure  column added in code shipped_at DateTime, nullable=True
    use        new update columns: status, shipped_at  where: orders.c.id == order_id and orders.c.status == "paid"
    use        new update columns: status  where: orders.c.id == order_id
    use        new select columns: status  where: id = :id

Contracts (10)
  raises  shop/clients/payments.py::PaymentsGateway.charge  - => PaymentFailed
  metric  shop/metrics.py::<module>  - => shop_checkouts_total
  log-line  shop/routes/orders.py::submit_order  "order created" => -
  raises  shop/routes/orders.py::submit_order  - => HTTPException
  signature  shop/routes/orders.py::submit_order  (body: NewOrder, repo: OrdersRepo = Depends(get_orders_repo)) => (body: NewOrder, repo: OrdersRepo = Depends(get_orders_repo), gateway: PaymentsGateway = Depends(get_payments_gateway))
  log-line  shop/routes/orders.py::ship_order  - => "order shipped"
  route  shop/routes/orders.py::ship_order  - => POST /orders/{order_id}/ship
  log-line  shop/services/checkout.py::checkout  - => "checkout cancelled"
  config-key  shop/settings.py::Settings  - => payments_timeout_seconds
  raises  tests/test_checkout.py::FailingGateway.charge  - => RuntimeError

Unrecognised (2)
  head  tests/helpers.py:6  query  session.add(order)
  head  tests/helpers.py:7  query  session.commit()
```

The `POST /orders` group counts every PaymentsGateway call the entry point can reach, before and after: the route made no payment call before, and now makes one. The "Through helper functions" block names each new call on the way to it. The test `test_checkout_cancels_on_failure` is there too, with `entry points: none`: `checkout` types its `gateway` parameter as `PaymentsGateway`, so the call is followed to the real class, even though the test passes a fake.
The two `~` lines in Changed calls are `possible`: `super().__init__(...)` in `PaymentFailed` matched two `__init__` methods by name. The two Unrecognised lines are session writes in a test helper that the tool has no rule for.

On this demo, a run took about half a second (measured on `shop-demo` only: five runs of the command above, 0.36 to 0.49 s).

Look at only the changes under one folder:

```
diffsense report --base main --head checkout-through-gateway --path shop/db
```

```
DIFFSENSE  shop-demo  bffaecc..79f323d

Changed units (5)
  changed  shop/db/orders_repo.py::<module>  [import]
           import added: from sqlalchemy import insert, select, update
           import removed: from sqlalchemy import insert, select
  added  shop/db/orders_repo.py::OrdersRepo.mark_shipped
  changed  shop/db/orders_repo.py::OrdersRepo.save  [constant]
           stmt.status: "new" -> "pending" (line 14)
  added  shop/db/orders_repo.py::OrdersRepo.set_status
  changed  shop/db/tables.py::<module>  [constant]
           orders: added Column("shipped_at", DateTime, nullable=True) (line 5)

Changed calls (0)

Outside services (1)
  POST /orders  PaymentsGateway: 0 call site(s) before, 1 now
    now  POST "/charges"  when: always  (confirmed)

Data (1 tables)
  orders
    structure  column added in code shipped_at DateTime, nullable=True
    use        new update columns: status, shipped_at  where: orders.c.id == order_id and orders.c.status == "paid"
    use        new update columns: status  where: orders.c.id == order_id

Contracts (0)

Unrecognised (0)
```

Units, calls, data and contracts are limited to files under `shop/db`. The migration is under `alembic/`, so its structure lines are gone; the column added to the `Table(...)` in `shop/db/tables.py` and the two new updates in `OrdersRepo` remain. The services section still shows the `POST /orders` group, with its call in `shop/clients/payments.py`, outside `shop/db`.

Get Markdown or JSON, and write it to a file:

```
diffsense contracts --base main --head checkout-through-gateway --format md
diffsense report --base main --head checkout-through-gateway --format json --out report.json
```

The Markdown output of `contracts`:

```
## Contracts

| Kind | Unit | Before | After |
| --- | --- | --- | --- |
| raises | `shop/clients/payments.py::PaymentsGateway.charge` | `-` | `PaymentFailed` |
| metric | `shop/metrics.py::<module>` | `-` | `shop_checkouts_total` |
| log-line | `shop/routes/orders.py::submit_order` | `"order created"` | `-` |
| raises | `shop/routes/orders.py::submit_order` | `-` | `HTTPException` |
| signature | `shop/routes/orders.py::submit_order` | `(body: NewOrder, repo: OrdersRepo = Depends(get_orders_repo))` | `(body: NewOrder, repo: OrdersRepo = Depends(get_orders_repo), gateway: PaymentsGateway = Depends(get_payments_gateway))` |
| log-line | `shop/routes/orders.py::ship_order` | `-` | `"order shipped"` |
| route | `shop/routes/orders.py::ship_order` | `-` | `POST /orders/{order_id}/ship` |
| log-line | `shop/services/checkout.py::checkout` | `-` | `"checkout cancelled"` |
| config-key | `shop/settings.py::Settings` | `-` | `payments_timeout_seconds` |
| raises | `tests/test_checkout.py::FailingGateway.charge` | `-` | `RuntimeError` |
```

Use a setup file for services that are called through your own wrapper methods (see [the setup file](setup-file.md)). The tool reads `.diffsense.yml` at the head commit; `--config` reads another file instead. Give `--config` the full path: a relative path is read against the folder you run the command in.
To see what the wrappers in `shop-demo` do, run `services` with a setup file that has only `tests: {roots: [tests]}` in it:

```
diffsense services --base main --head checkout-through-gateway --config ~/no-wrappers.diffsense.yml
```

```
Outside services (2 direct, 4 through helper functions)
  POST /orders  unknown: 0 call site(s) before, 1 now
    now  POST settings.payments_url + url  when: always  timeout: settings.payments_timeout_seconds  (confirmed)
  No known entry point  unknown: 2 call site(s) before, 1 now
    now  GET settings.payments_url + url  when: always  timeout: settings.payments_timeout_seconds  (confirmed)
  Through helper functions (4)
    + shop/clients/payments.py::PaymentsGateway.charge  (confirmed)  self.http_post("/charges", {"order_id": order_id, "amount": total_cents})  when: always  entry points: POST /orders  reaches: POST settings.payments_url + url (confirmed)
    + shop/routes/orders.py::submit_order  (confirmed)  checkout(repo, gateway, body.buyer_id, body.total_cents)  when: always  entry points: POST /orders  reaches: POST settings.payments_url + url (confirmed)
    + shop/services/checkout.py::checkout  (confirmed)  gateway.charge(order_id [expanded: repo.save(buyer_id, total_cents)], total_cents)  when: always  entry points: POST /orders  reaches: POST settings.payments_url + url (confirmed)
    + tests/test_checkout.py::test_checkout_cancels_on_failure  (confirmed)  checkout(repo, FailingGateway(), buyer_id=1, total_cents=500)  when: always  entry points: none  reaches: POST settings.payments_url + url (confirmed)
```

Without the wrappers, the tool sees the httpx calls inside `http_get` and `http_post`, where the path is a parameter, so each call shows `settings.payments_url + url` and the service is `unknown`. With the committed setup file (the first run above), the same change shows as one call, `POST "/charges"`, to PaymentsGateway, and `http_get`, whose only change is the timeout, gives no group: the calls that go through it still have the same paths. The group `No known entry point` holds calls that no known entry point reaches. Without the `entry_points` pattern, the job `run_payment_check` is not an entry point, so its `GET` is in that group.

## What each view means

**Changed units.** A unit is a function, a method, a class, or a file's module-level code (every top-level statement that is not a definition, shown as `<file>::<module>`). Units in test files (inside a folder named like one of `tests.roots` at any depth, or named `test_*.py`, `*_test.py`, `conftest.py`) are marked `is_test` in the JSON and printed after the other units in every section. Each changed unit has a status (`added`, `removed`, `changed`, `moved`, `renamed`) and, for changed units, one or more kinds:

| Kind | The unit now differs in |
| --- | --- |
| `signature` | its parameters or return type |
| `condition` | the set of conditions in `if`, `while` and similar (a condition that only moved does not count) |
| `comparison`, `boundary` | one comparison or one number limit (the text shows before and after) |
| `error-handling` | the errors it raises or catches |
| `return-value` | what it returns (in module-level code: the body of a lambda) |
| `call-added`, `call-removed` | the functions it calls |
| `constant` | a number, string or `True`/`False`/`None` in its body; the details give the old and new value |
| `decorator` | its decorators |
| `import` | the import statements of a file's module-level code; the details list each one added and removed |
| `call-target` | nothing in its own text, but a call in it now goes for sure (`confirmed`) to another function, or lost or gained its only sure target (an import or re-export elsewhere changed); the details name the old and new targets. Targets matched only by method name never count |
| `moved`, `renamed`, `rename-only`, `layout-only`, `docs-only` | no behaviour change (only place, name, spacing or comments) |

**Changed calls.** Each line is one call from a unit to another unit. `+` is a call added by the branch, `-` is a call it removed, `~` is a call with a `possible` target, `?` is a call the tool could not resolve. The word in brackets is the certainty (see below).

**Outside services.** For each entry point (a route, a job, a command, or a pattern you configure), the calls to outside services that it can reach, before and after, each with the certainty of the weakest call on its best path. A group appears only when its calls differ. The block "Through helper functions" lists a call that is new or removed in a changed unit and reaches an outside service through other units, for example a new call to an unchanged HTTP wrapper method. An argument that is a local name is shown with every value the assignments before the call can give it (`'/a' | '/b'`, `'/x' + '/y'` for `+=`). When the search stops after 8 hops with a service call further on, the line says `(search stopped after 8 hops)`.

**Data.** Per database table: structure changes, and each new or changed read and write with its columns and conditions.

| | What is read |
| --- | --- |
| Structure | Alembic operations in `upgrade()` (`add_column`, `create_index` and similar), also in a loop over a literal list; SQL in `op.execute(...)` and `conn.execute(text(CONSTANT))` (`ALTER`, `CREATE` and `DROP TABLE`, `CREATE INDEX`); columns added, removed or changed in a `Table("name", ...)` or in a model class with `__tablename__` ("column added in code"). An edited migration lists only the operations that differ ("no longer drop_column" for one that is gone) |
| SQL text | A string given to `execute`, `fetch`, `fetch_one`, `fetch_all`, `iterate`, `scalar` and similar, also through `text(...)`, a local, a class attribute or a constant of another file. Any edit except layout, comments and letter case is a change. An edited constant shows at the function that runs it, also when that function did not change; when no function is known to run it, at the module that holds it |
| SQLAlchemy | `select`, `insert`, `update`, `delete`, and the same methods on an object known to be a `Table(...)` (a variable of any file, a local or an attribute bound to one) |

**Contracts.** What other code can depend on: changed signatures, raised errors, routes, config keys, log lines and metric names, each with before and after.

- *Routes* come from decorators (`@router.get`, `@routes.view`), from aiohttp calls (`app.router.add_get`, `add_route`, `web.get`), and from tables of `(method, path, handler)` tuples. Constants in a path are read through imports. The prefix of an `APIRouter` or `Blueprint` is part of the path. The prefix of `include_router` is added only when the router is included once and the whole chain is known; otherwise the path is shown without it.
- *Config keys* are environment lookups, the fields of pydantic `BaseSettings` classes, and lookups such as `config["db"]["host"]` (shown as `db.host`).
- A changed field of a pydantic model or a dataclass is in the details of its class.
- A value with a name that looks secret (password, secret, token, credential, key) is never printed: the tool shows "(value hidden)".

**Unrecognised.** What the tool saw and could not read: a syntax error, a client call or database query it has no rule for, a call into an outside system that is not read as a service, a changed setup file, a file in another language, a file that is too large or not text. Each line says whether it is in the base or the head version, and whether its file is part of the change. A changed source file where the tool found no changed unit and nothing else to report gets a line `no-unit-change` with its first changed line (not for a rename with equal content, nor for a file whose only change is a unit moved to another file, which is listed as `moved`). So a changed source file shows up in the report as a changed unit or as a line here, with one exception: a file renamed with no change to its content and with no callers whose target changed gives an empty report (see [Known limits](limits.md)). Inside a listed unit, not everything the rules cannot read gets a line; the known gaps are in [Known limits](limits.md).

When the base came from a setup file (you passed no `--base`), the text and markdown output print the ref and its commit as the first line of the report (`Note: base "main" (1a2b3c4) was taken from the setup file of the reviewed commit`). The JSON has it in `base_source`, right after `head`: `{"from": "reviewed-commit", "ref": ..., "sha": ...}`, or `{"from": "config-flag", "path": ..., "ref": ..., "sha": ...}` for a setup file given with `--config` (then the note says `given with --config`). With `--base`, or with no `base` in the setup file, `base_source` is `null`. It is not a line in Unrecognised: the engine read it.

What the tool does with calls to outside systems:

| | Systems |
| --- | --- |
| Detected as a service call | `requests`, `httpx`, `aiohttp` (module functions and client objects, also built and used in one chain such as `httpx.Client().post(u)`, given as `client or httpx.AsyncClient()`, set by a base class in another file, held by a typed object as in `state.session.post(u)`, or sending a built request), `urllib.request.urlopen` (the method of a `Request` it is given; method unknown when the argument is a name the tool cannot read, and unknown with the call marked `possible` when the `Request` is held in a local the function assigns more than once or changes after building), `http.client` connections, gRPC stubs (`*_pb2_grpc.<Name>Stub`, held in a local or on `self`), and your own wrapper methods named in the setup file. A call read as a service call gets no `unresolved` call edge |
| Only flagged in Unrecognised | `redis`, `kafka`, `confluent_kafka`, `boto3`, `botocore`, `pika`, `smtplib`, `subprocess`, `socket`, `paramiko`, `ftplib`, `aioredis`, `asyncssh`, `aio_pika`, `aiokafka`, `aiobotocore`, `aioboto3`, `nats`, `os.system`, `os.popen`, also through a client held in a local, at module level or on `self` (reason `outside-system`); database queries it cannot read, ORM session writes (`add`, `commit`, `delete`, `merge`; not `delete` on what looks like an HTTP session), document-store writes (`insert_one`, `update_many` and the like) and `save()` on a model object (reason `query`); calls named like an HTTP call on an object of unknown type (reason `client-call`). The client may also be known by its annotation, or by what a base class in another file sets. Also flagged: a class of an installed library whose module path has the word `client`, `sdk` or `api` (metrics and tracing libraries excepted), and `x.publish(...)` with a `routing_key` |
| Not seen | Any other library: a call into it gets no line in Unrecognised, and a call through a name imported from outside the repository gets no call edge either |

## The three certainty words

Every call carries one of these words.

- **`confirmed`**: the tool followed the name to exactly one definition in the repository (for example a function imported by name, `self.method` in the same class, or a parameter whose type is written in the code). You can rely on it.
- **`possible`**: the tool found one or more definitions that could be the target, but could not prove which one. The receiver has no written type, so it matched by method name. Check these by hand. A name counts as a match only when the two files can be part of one program (one imports the other, or a third file that is no test imports both), source code never matches test code, and for names that dicts, lists, strings and files also have (`get`, `update`, `append`, ...) the receiver must be named like the class (`repo.update()` and `OrdersRepo`). With more than 5 matches the call is `unresolved`.
- **`unresolved`**: the tool could not find any definition. The call goes to a library, to an object whose type it cannot follow, or to code it could not read. The call is listed so you know it exists.

In the `shop-demo` example above, 11 of the 21 changed calls are `confirmed`, 2 `possible` and 8 `unresolved` (measured on that demo only; most of the unresolved ones are calls into libraries such as the metrics client and the database session).
Every certainty also carries a source, `certainty_source: "engine"` in the JSON. A later version may add a second source.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The report was built |
| 1 | A `--fail-on` condition matched |
| 2 | Bad input or a failure: git not installed, not a git repository, an unknown ref (`Unknown git ref: nosuchref`), a setup-file `base` that points at or already contains the reviewed commit, a git command that ran longer than 120 s, a bad option, an unreadable setup file, too many changed files, or a command that is not built yet |

`--fail-on unrecognised` gives exit code 1 when the report lists anything the engine could not read. This is for CI.
Files in a language the engine does not read (reason `unsupported-language`), such as a changed README, do not count. Nor do lines from the base version (code the branch removed) or from files outside the change. They all stay in the report.
In the example run above, `diffsense report --base main --head checkout-through-gateway --fail-on unrecognised` exits with 1 (two unrecognised queries, in a test helper of the head version). With `--path shop/db` added it exits with 0.
`--fail-on untested` is planned for a later version and exits with code 2 today.

A change with more than 500 changed Python files stops with an error. Narrow it with `--path`.
