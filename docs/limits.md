# Known limits

Diffsense reads code with a parser and fixed rules. These are the cases it does not read, or reads only partly. Back to the [README](../README.md).

- **Data written through an unchanged function.** A new call into an unchanged function that writes to the database (for example `wipe()` running `DELETE FROM users`) shows only as a call edge, not in the Data view.
- **A decorator that replaces the function.** When a decorator returns a different function (`@replace def replaced(): ...`), a call to `replaced()` is still `confirmed` to the original body.
- **Expanded arguments.** Values come only from plain and augmented assignments of the same local name inside the calling unit. Other bindings (a `for` target, a `with` target, a tuple target) are not expanded.
- **Rename plus edit.** A unit that was renamed and edited at once appears as one removed and one added unit. When at least 80% of its statements match, the added unit gets an `origin` (`renamed-from`, or `extracted-from` / `inlined-into` for code moved between a function and its caller), and the extension lists it as likely no behaviour change. This is a strong hint from matching statements, not a proof. Smaller bodies, and bodies that changed more, still show as removed and added.
- **SQL built at run time.** An f-string, `%`, `+` or `.format(...)` query names no table. An edit to it shows the differing text.
- **SQL given to a helper.** `helper("SELECT ...")` inside a function is not in the Data view unless the helper has the name of a method that runs a query. SQL in a file that is not Python is not read.
- **Table definitions.** Only columns are compared, not indexes and constraints. A column a model takes from a base class or mixin is not seen.
- **Writes into a JSON column key** are not in the Data view.
- **`path_table`.** The key is accepted but not used.
- **Languages.** Python only. A file in another language is listed as `unsupported-language`.
- **Calls into other libraries.** A call into a library the rules do not know gets no line in Unrecognised. When its name is imported from outside the repository, it gets no call edge either.
- **A moved guard.** A condition that moves unchanged inside a unit (for example out of a `with` block, so it runs earlier) gives no `condition` kind. The unit is still listed as changed, and its kind list can be empty.
- **Targets known only as `possible`.** When an alias or a match by method name changes where a call may go, the calling unit is not listed as `call-target`. Only the unit that holds the changed line is listed (for a module-level alias, the module unit), with no kind and no detail; the line itself is not named.
- **A new class that only a name links to a call.** A call that is written in a function in both versions keeps the name matches that exist in both, so a new class with a method of that name is not shown as newly reached by it. The class itself is listed, with its own service calls.
- **Interfaces.** A call through a type that names `Protocol` or `ABC` as a base, or to an `@abstractmethod`, also reaches up to 5 overrides as `possible`, only in classes that name the type as a base. A class that fits a `Protocol` without naming it gets no edge.
- **Dependency injection.** `Depends(provider)` is followed in a parameter, in `Annotated` and in a route's `dependencies=[...]`. An alias (`Db = Annotated[Session, Depends(get_session)]`) and the `dependencies=` of a router or app are not.
- **URLs.** Locals and string constants of the same file are written into the URL. A constant imported from another file, a setting and `self.base_url` stay as written, so a changed value there gives no service row. `user:password@` and the values of secret query parameters are shown as `***`.
- **A pure file rename.** A file renamed with no change to its content, and with no caller whose target changed, gives an empty report.
- **A pure reorder.** Statements that only change order inside a unit give a changed unit with no kind.
- **Routes.** A route added in a loop, or by a helper that is not named `add_route`, gets no line unless its table is written as `(method, path, handler)` tuples. Routes in test files are listed only when a decorator makes them. The prefix of an aiohttp sub-application is read only when it is mounted in the function that adds the route.
- **Inherited fields.** A field added to a settings class or model is shown on that class, not on its subclasses.
- **Reordered import names.** An `import` kind can appear when the names in one import statement are only reordered.
- **A changed module-level alias.** Only the module unit is listed, not the units that call through the alias.
- **Git time limit.** A git command is stopped after 120 seconds, and there is no option to raise the limit; a helper process that git started may keep running after it.
- **`--out` to a missing folder.** The command does not create the folder; it prints the write error as a failure and exits with 2.
- **A setup file changed on the default branch.** When the default branch changes the setup file after a branch forked from it, that branch gets a `config-changed` line until it is rebased.
