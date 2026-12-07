import { describe, expect, test } from "vitest";
import { resolveCall, type Resolution } from "../src/resolve.js";
import { callsOf, indexFiles, unitById } from "./helpers/symbols.js";

/** Target and certainty of every call the unit makes, keyed by callee text (trees are already disposed). */
function resolutionsIn(files: Record<string, string>, unitId: string): Record<string, Resolution[]> {
  const indexed = indexFiles(files);
  const caller = unitById(indexed, unitId);
  return Object.fromEntries(callsOf(indexed, unitId).map((call) => [call.text, resolveCall(call, caller, indexed.index).map(({ target, certainty }) => ({ target, certainty }))]));
}

const confirmed = (target: string): Resolution[] => [{ target, certainty: "confirmed" }];
const possible = (...targets: string[]): Resolution[] => targets.map((target) => ({ target, certainty: "possible" as const }));
const lines = (...source: string[]): string => `${source.join("\n")}\n`;

describe("resolveCall", () => {
  test("same-module function call is confirmed", () => {
    const calls = resolutionsIn({ "m.py": lines("def g(): ...", "def f():", "    g()") }, "m.py::f");
    expect(calls).toEqual({ g: confirmed("m.py::g") });
  });

  test("imported function resolves across files, with an alias", () => {
    const calls = resolutionsIn(
      {
        "app/repo.py": lines("def save(): ..."),
        "app/api.py": lines("from app.repo import save as s", "def h():", "    s()"),
      },
      "app/api.py::h",
    );
    expect(calls).toEqual({ s: confirmed("app/repo.py::save") });
  });

  test("self.method resolves to a base class method in another file", () => {
    const calls = resolutionsIn(
      {
        "base.py": lines("class Base:", "    def load(self): ..."),
        "svc.py": lines("from base import Base", "class Svc(Base):", "    def run(self):", "        self.load()"),
      },
      "svc.py::Svc.run",
    );
    expect(calls).toEqual({ "self.load": confirmed("base.py::Base.load") });
  });

  test("an annotated parameter resolves an injected object", () => {
    const calls = resolutionsIn(
      {
        "clients.py": lines("class PaymentsClient:", "    async def search_catalog(self, x): ..."),
        "api.py": lines(
          "from clients import PaymentsClient",
          "async def search(payments_client: PaymentsClient = Depends(get_client)):",
          "    await payments_client.search_catalog(x)",
        ),
      },
      "api.py::search",
    );
    expect(calls).toEqual({
      get_client: [{ target: null, certainty: "unresolved" }], // the provider the framework calls; not defined here
      "payments_client.search_catalog": confirmed("clients.py::PaymentsClient.search_catalog"),
    });
  });

  test("an attribute set in __init__ from an annotated parameter resolves", () => {
    const calls = resolutionsIn(
      {
        "repo.py": lines("class ReceiptRepo:", "    def insert(self, r): ..."),
        "svc.py": lines(
          "from repo import ReceiptRepo",
          "class Svc:",
          "    def __init__(self, repo: ReceiptRepo):",
          "        self.repo = repo",
          "    def go(self):",
          "        self.repo.insert(1)",
        ),
      },
      "svc.py::Svc.go",
    );
    expect(calls).toEqual({ "self.repo.insert": confirmed("repo.py::ReceiptRepo.insert") });
  });

  test("an unannotated receiver with two candidate methods gives two possible entries", () => {
    const calls = resolutionsIn(
      {
        "a.py": lines("class A:", "    def fetch(self): ..."),
        "b.py": lines("class B:", "    def fetch(self): ..."),
        "c.py": lines("import a, b", "def f(client):", "    client.fetch()"),
      },
      "c.py::f",
    );
    expect(calls).toEqual({ "client.fetch": possible("a.py::A.fetch", "b.py::B.fetch") });
  });

  test("a name with no definition is unresolved", () => {
    const calls = resolutionsIn({ "m.py": lines("def f():", "    missing()") }, "m.py::f");
    expect(calls).toEqual({ missing: [{ target: null, certainty: "unresolved" }] });
  });

  test("a builtin call produces no edge", () => {
    const calls = resolutionsIn(
      {
        "store.py": lines("class Store:", "    def get(self, k): ...", "    def upper(self): ...", "def length(x): ..."),
        "m.py": lines("def f(x):", "    len(x)", '    "a".upper()', '    d = {"k": 1}', '    d.get("k")', '    {"k": 1}.get("k")'),
      },
      "m.py::f",
    );
    expect(calls).toEqual({ len: [], '"a".upper': [], "d.get": [], '{"k": 1}.get': [] });
  });
});

describe("resolveCall: imports and modules", () => {
  test("relative imports resolve against the importing file's package", () => {
    const calls = resolutionsIn(
      {
        "pkg/__init__.py": "",
        "pkg/util.py": lines("def f(): ..."),
        "pkg/sub/__init__.py": "",
        "pkg/sub/sibling.py": lines("def g(): ..."),
        "pkg/sub/mod.py": lines(
          "from . import sibling",
          "from ..util import f",
          "from .sibling import g",
          "def h():",
          "    f()",
          "    g()",
          "    sibling.g()",
        ),
      },
      "pkg/sub/mod.py::h",
    );
    expect(calls).toEqual({
      f: confirmed("pkg/util.py::f"),
      g: confirmed("pkg/sub/sibling.py::g"),
      "sibling.g": confirmed("pkg/sub/sibling.py::g"),
    });
  });

  test("absolute imports find files under a source root, as a name, a dotted module or an imported module", () => {
    const calls = resolutionsIn(
      {
        "src/app/repo.py": lines("def save(): ..."),
        "src/app/api.py": lines(
          "from app.repo import save",
          "import app.repo",
          "from app import repo",
          "def h():",
          "    save()",
          "    app.repo.save()",
          "    repo.save()",
        ),
      },
      "src/app/api.py::h",
    );
    expect(calls).toEqual({
      save: confirmed("src/app/repo.py::save"),
      "app.repo.save": confirmed("src/app/repo.py::save"),
      "repo.save": confirmed("src/app/repo.py::save"),
    });
  });

  test("a module that matches several repo files gives a possible entry for each", () => {
    const calls = resolutionsIn(
      {
        "a/util.py": lines("def f(): ..."),
        "b/util.py": lines("def f(): ..."),
        "c.py": lines("from util import f", "def h():", "    f()"),
      },
      "c.py::h",
    );
    expect(calls).toEqual({ f: possible("a/util.py::f", "b/util.py::f") });
  });

  test("a name re-exported by a package __init__ resolves to its definition", () => {
    const calls = resolutionsIn(
      {
        "app/__init__.py": lines("from .repo import save"),
        "app/repo.py": lines("def save(): ..."),
        "main.py": lines("from app import save", "def h():", "    save()"),
      },
      "main.py::h",
    );
    expect(calls).toEqual({ save: confirmed("app/repo.py::save") });
  });

  test("names, modules and objects from outside the repo produce no edge", () => {
    const calls = resolutionsIn(
      {
        "names.py": lines("def get(u): ...", "def dumps(x): ...", "def post(u): ...", "def send(r): ...", "def close(): ...", "def Client(): ..."),
        "m.py": lines(
          "import httpx",
          "import json",
          "from httpx import get",
          "CLIENT = httpx.Client()",
          "def h(c: httpx.AsyncClient):",
          "    get(u)",
          "    json.dumps(x)",
          "    httpx.AsyncClient().send(u)",
          "    CLIENT.post(u)",
          "    c.send(r)",
          "    local = httpx.Client()",
          "    local.close()",
        ),
      },
      "m.py::h",
    );
    expect(calls).toEqual({
      get: [],
      "json.dumps": [],
      "httpx.AsyncClient": [],
      "httpx.AsyncClient().send": [],
      "CLIENT.post": [],
      "c.send": [],
      "httpx.Client": [],
      "local.close": [],
    });
  });

  test("a parameter that shadows a module function, or a name both defined and imported, is only possible", () => {
    const calls = resolutionsIn(
      {
        "other.py": lines("def load(): ..."),
        "m.py": lines("from other import load", "def load(): ...", "def save(): ...", "def f(save):", "    save()", "    load()"),
      },
      "m.py::f",
    );
    expect(calls).toEqual({ save: possible("m.py::save"), load: possible("m.py::load", "other.py::load") });
  });

  test("calling a class resolves to the class unit", () => {
    const calls = resolutionsIn(
      { "repo.py": lines("class Repo: ..."), "m.py": lines("from repo import Repo", "def f():", "    Repo()") },
      "m.py::f",
    );
    expect(calls).toEqual({ Repo: confirmed("repo.py::Repo") });
  });

  test("a module name that shadows a builtin resolves normally", () => {
    const calls = resolutionsIn(
      {
        "helpers.py": lines("def len(x): ..."),
        "m.py": lines("from helpers import len", "def print(): ...", "def f(x):", "    len(x)", "    print()"),
      },
      "m.py::f",
    );
    expect(calls).toEqual({ len: confirmed("helpers.py::len"), print: confirmed("m.py::print") });
  });
});

describe("resolveCall: classes and annotations", () => {
  const hierarchy = {
    "base.py": lines("class Base:", "    def save(self): ..."),
    "child.py": lines(
      "from base import Base",
      "class Child(Base):",
      "    def save(self):",
      "        super().save()",
      "    def run(self):",
      "        self.save()",
    ),
    "grand.py": lines("from child import Child", "class Grand(Child):", "    def save(self): ...", "    def go(self):", "        self.run()"),
  };

  test("super() resolves to the nearest base that defines the method", () => {
    expect(resolutionsIn(hierarchy, "child.py::Child.save")).toEqual({ super: [], "super().save": confirmed("base.py::Base.save") });
  });

  test("self.method keeps the static target; a subclass override gets no edge", () => {
    expect(resolutionsIn(hierarchy, "child.py::Child.run")).toEqual({ "self.save": confirmed("child.py::Child.save") });
    expect(resolutionsIn(hierarchy, "grand.py::Grand.go")).toEqual({ "self.run": confirmed("child.py::Child.run") });
  });

  test("annotations are unwrapped; a union of two repo classes is possible for each", () => {
    const calls = resolutionsIn(
      {
        "models.py": lines("class A:", "    def go(self): ...", "class B:", "    def go(self): ..."),
        "use.py": lines(
          "from typing import Annotated, Optional, Union",
          "from models import A, B",
          'def f(a: Optional[A], b: "A", c: A | None, d: Annotated[A, "x"], e: Union[A, B]):',
          "    a.go()",
          "    b.go()",
          "    c.go()",
          "    d.go()",
          "    e.go()",
        ),
      },
      "use.py::f",
    );
    expect(calls).toEqual({
      "a.go": confirmed("models.py::A.go"),
      "b.go": confirmed("models.py::A.go"),
      "c.go": confirmed("models.py::A.go"),
      "d.go": confirmed("models.py::A.go"),
      "e.go": possible("models.py::A.go", "models.py::B.go"),
    });
  });

  test("a class-level annotated attribute resolves self.<attr> calls", () => {
    const calls = resolutionsIn(
      {
        "models.py": lines("class ReceiptRepo:", "    def insert(self): ..."),
        "svc.py": lines("from models import ReceiptRepo", "class Svc:", "    repo: ReceiptRepo", "    def go(self):", "        self.repo.insert()"),
      },
      "svc.py::Svc.go",
    );
    expect(calls).toEqual({ "self.repo.insert": confirmed("models.py::ReceiptRepo.insert") });
  });

  test("an object built from a repo class in a local is possible, not confirmed", () => {
    const calls = resolutionsIn(
      {
        "models.py": lines("class Repo:", "    def save(self): ...", "class Other:", "    def save(self): ..."),
        "m.py": lines("from models import Repo", "def f():", "    r = Repo()", "    r.save()"),
      },
      "m.py::f",
    );
    expect(calls).toEqual({ Repo: confirmed("models.py::Repo"), "r.save": possible("models.py::Repo.save") });
  });

  test("more than five candidates by name is unresolved", () => {
    const classes = Object.fromEntries(
      ["a", "b", "c", "d", "e", "g"].map((name) => [`${name}.py`, lines(`class ${name.toUpperCase()}:`, "    def run(self): ...")]),
    );
    const calls = resolutionsIn({ ...classes, "m.py": lines("def f(x):", "    x.run()") }, "m.py::f");
    expect(calls).toEqual({ "x.run": [{ target: null, certainty: "unresolved" }] });
  });
});

describe("resolveCall: more cases", () => {
  test("a function-local import is confirmed in its own function and invisible to the others", () => {
    const files = {
      "lib.py": lines("def print(*a): ..."),
      "m.py": lines("def one():", "    from lib import print", "    print(1)", "def two():", "    print('x')"),
    };
    expect(resolutionsIn(files, "m.py::one")).toEqual({ print: confirmed("lib.py::print") });
    expect(resolutionsIn(files, "m.py::two")).toEqual({ print: [] });
  });

  test("a nested function sees its enclosing function's local imports", () => {
    const calls = resolutionsIn(
      {
        "a.py": lines("def f(): ..."),
        "names.py": lines("def dumps(x): ..."),
        "m.py": lines("def outer():", "    from a import f", "    import json", "    def inner():", "        f()", "        json.dumps(1)"),
      },
      "m.py::outer.inner",
    );
    expect(calls).toEqual({ f: confirmed("a.py::f"), "json.dumps": [] });
  });

  test("a nested repo file named like a standard-library module does not capture the library", () => {
    const files = {
      "x/json.py": lines("def dumps(o): ...", "def loads(s): ..."),
      "m.py": lines("import json", "def run():", "    json.dumps(1)", "    json.loads('1')"),
      "n.py": lines("from json import dumps", "def run():", "    dumps(1)"),
    };
    expect(resolutionsIn(files, "m.py::run")).toEqual({ "json.dumps": [], "json.loads": [] });
    expect(resolutionsIn(files, "n.py::run")).toEqual({ dumps: [] });
  });

  test("a module path from the repo root or src/ is confirmed even when nested files also match", () => {
    const calls = resolutionsIn(
      {
        "src/app/repo.py": lines("def save(): ..."),
        "vendor/app/repo.py": lines("def save(): ..."),
        "main.py": lines("from app.repo import save", "def h():", "    save()"),
      },
      "main.py::h",
    );
    expect(calls).toEqual({ save: confirmed("src/app/repo.py::save") });
  });

  test("a dotted module that matches one nested file is confirmed, two nested files possible", () => {
    const one = resolutionsIn(
      { "services/app/repo.py": lines("def save(): ..."), "main.py": lines("from app.repo import save", "def h():", "    save()") },
      "main.py::h",
    );
    expect(one).toEqual({ save: confirmed("services/app/repo.py::save") });
    const two = resolutionsIn(
      {
        "a/app/repo.py": lines("def save(): ..."),
        "b/app/repo.py": lines("def save(): ..."),
        "main.py": lines("from app.repo import save", "def h():", "    save()"),
      },
      "main.py::h",
    );
    expect(two).toEqual({ save: possible("a/app/repo.py::save", "b/app/repo.py::save") });
  });

  test("a single-segment module that matches only a nested file is possible", () => {
    const calls = resolutionsIn(
      { "pkg/helpers.py": lines("def f(): ..."), "m.py": lines("from helpers import f", "def h():", "    f()") },
      "m.py::h",
    );
    expect(calls).toEqual({ f: possible("pkg/helpers.py::f") });
  });

  test("an imported name rebound at module level is possible, except to None", () => {
    const calls = (rebind: string) =>
      resolutionsIn(
        {
          "a.py": lines("def f(): ..."),
          "other.py": lines("def fn(): ..."),
          "m.py": lines("from a import f", "import other", rebind, "def run():", "    f()"),
        },
        "m.py::run",
      );
    expect(calls("f = None")).toEqual({ f: confirmed("a.py::f") }); // controller ruling: None does not lower certainty
    expect(calls("f = wrap(f)")).toEqual({ f: possible("a.py::f") });
    expect(calls("f = other.fn")).toEqual({ f: possible("a.py::f", "other.py::fn") });
  });

  test("super() with no repo base defining the method gives no edge", () => {
    const files = {
      "x.py": lines("class X:", "    def __init__(self): ..."),
      "s.py": lines(
        "from pydantic import BaseModel",
        "class S(BaseModel):",
        "    def __init__(self):",
        "        super().__init__()",
        "class T:",
        "    def __init__(self):",
        "        super().__init__()",
      ),
    };
    expect(resolutionsIn(files, "s.py::S.__init__")).toEqual({ super: [], "super().__init__": [] });
    expect(resolutionsIn(files, "s.py::T.__init__")).toEqual({ super: [], "super().__init__": [] });
  });

  test("a parameter rebound in the function is possible for its declared and its assigned type", () => {
    const calls = resolutionsIn(
      {
        "models.py": lines("class A:", "    def save(self): ...", "class B:", "    def save(self): ..."),
        "m.py": lines("from models import A, B", "def go(x: A):", "    x = B()", "    x.save()"),
      },
      "m.py::go",
    );
    expect(calls).toEqual({ B: confirmed("models.py::B"), "x.save": possible("models.py::A.save", "models.py::B.save") });
  });

  test("an annotated attribute assigned again in another method is possible", () => {
    const calls = resolutionsIn(
      {
        "repo.py": lines("class Repo:", "    def save(self): ..."),
        "other.py": lines("class Other:", "    def save(self): ..."),
        "svc.py": lines(
          "from repo import Repo",
          "from other import Other",
          "class Svc:",
          "    def __init__(self, repo: Repo):",
          "        self.repo: Repo = repo",
          "    def swap(self):",
          "        self.repo = Other()",
          "    def go(self):",
          "        self.repo.save()",
        ),
      },
      "svc.py::Svc.go",
    );
    expect(calls).toEqual({ "self.repo.save": possible("repo.py::Repo.save", "other.py::Other.save") });
  });

  test("an __init__ parameter rebound before it is copied to an attribute is possible", () => {
    const calls = resolutionsIn(
      {
        "repo.py": lines("class Repo:", "    def save(self): ..."),
        "svc.py": lines(
          "from repo import Repo",
          "class Svc:",
          "    def __init__(self, repo: Repo = None):",
          "        repo = repo or make()",
          "        self.repo = repo",
          "    def go(self):",
          "        self.repo.save()",
        ),
      },
      "svc.py::Svc.go",
    );
    expect(calls).toEqual({ "self.repo.save": possible("repo.py::Repo.save") });
  });

  test("cls() in a classmethod is the class; an unmatched callback parameter gives no edge", () => {
    const files = {
      "m.py": lines("class Foo:", "    @classmethod", "    def make(cls):", "        return cls()", "def run(cb):", "    cb()"),
    };
    expect(resolutionsIn(files, "m.py::Foo.make")).toEqual({ cls: confirmed("m.py::Foo") });
    expect(resolutionsIn(files, "m.py::run")).toEqual({ cb: [] });
  });
});

describe("resolveCall: further cases", () => {
  const withMain = (...main: string[]) =>
    resolutionsIn(
      {
        "a.py": lines("def f(): ..."),
        "other.py": lines("def fn(): ..."),
        "m.py": lines(...main, "def run():", "    f()"),
      },
      "m.py::run",
    );

  test("an imported name rebound in an except block is possible", () => {
    expect(withMain("try:", "    from a import f", "except ImportError:", "    f = fallback")).toEqual({ f: possible("a.py::f") });
  });

  test("an imported name rebound under a module-level if is possible", () => {
    expect(withMain("import sys", "from a import f", "if sys.x:", "    f = other")).toEqual({ f: possible("a.py::f") });
  });

  test("an imported name rebound under a module-level with is possible", () => {
    expect(withMain("import other", "from a import f", "with ctx():", "    f = other.fn")).toEqual({
      f: possible("a.py::f", "other.py::fn"),
    });
  });

  test("a fallback of None does not lower certainty", () => {
    expect(withMain("try:", "    from a import f", "except ImportError:", "    f = None")).toEqual({ f: confirmed("a.py::f") });
  });

  test("a dotted module whose first segment is a standard-library name matches only from the root or src/", () => {
    const call = (pathFile: string) =>
      resolutionsIn(
        { [pathFile]: lines("def join(*p): ..."), "m.py": lines("import os.path", "def run():", "    os.path.join('a')") },
        "m.py::run",
      );
    expect(call("x/os/path.py")).toEqual({ "os.path.join": [] });
    expect(call("os/path.py")).toEqual({ "os.path.join": confirmed("os/path.py::join") });
  });
});
