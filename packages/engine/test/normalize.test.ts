import { afterEach, describe, expect, test } from "vitest";
import { disposeTree, getParser, parse, type Tree } from "../src/parse.js";
import { fingerprint } from "../src/norm.js";
import { normalizeUnit } from "../src/rules/python/normalize.js";
import { extractUnits } from "../src/rules/python/units.js";
import { pairUnits, type Unit } from "../src/units.js";

const parser = await getParser("python");

const trees: Tree[] = [];
afterEach(() => {
  trees.splice(0).forEach(disposeTree);
});

function unitsOf(file: string, source: string): Unit[] {
  const tree = parse(parser, source);
  trees.push(tree);
  return extractUnits(tree, file);
}

/** Normalizes the first top-level definition, then frees the tree: the result must be plain data. */
function normalizeFirst(source: string): { fp: string; notes: string[] } {
  const tree = parse(parser, source);
  const { norm, notes } = normalizeUnit(tree.rootNode.namedChildren[0]!);
  disposeTree(tree);
  return { fp: fingerprint(norm), notes };
}

/** Fingerprint of the unit with this qualified name. */
function unitFp(source: string, qualifiedName: string): string {
  const unit = unitsOf("m.py", source).find((u) => u.qualifiedName === qualifiedName);
  if (!unit) throw new Error(`no unit ${qualifiedName}`);
  return unit.fingerprint;
}

const fp = (source: string): string => normalizeFirst(source).fp;
const same = (a: string, b: string) => expect(fp(a)).toBe(fp(b));
const differ = (a: string, b: string) => expect(fp(a)).not.toBe(fp(b));

describe("normalizeUnit", () => {
  test("a renamed local is the same program", () =>
    same("def f(a):\n    total = a + 1\n    return total\n", "def f(a):\n    amount = a + 1\n    return amount\n"));

  test("a renamed keyword-callable parameter is a different program", () =>
    differ("def f(a):\n    return a\n", "def f(b):\n    return b\n"));

  test("a renamed keyword-only parameter is a different program", () =>
    differ("def f(*, a):\n    return a\n", "def f(*, b):\n    return b\n"));

  test("a renamed positional-only parameter is the same program", () =>
    same("def f(a, /):\n    return a\n", "def f(b, /):\n    return b\n"));

  test("renamed *args and **kwargs are the same program", () =>
    same("def f(*a, **k):\n    return g(*a, **k)\n", "def f(*xs, **opts):\n    return g(*xs, **opts)\n"));

  test("comments, blank lines, wrapping, parentheses and quote style do not matter", () =>
    same(
      "def f(a):\n    # add one\n    return g(a, 'x', (a + 1))\n",
      'def f(a):\n\n    return g(\n        a,\n        "x",\n        a + 1,\n    )  # done\n',
    ));

  test("a docstring edit and an added pass do not matter", () =>
    same('def f():\n    "one"\n    return 1\n', 'def f():\n    """two"""\n    pass\n    return 1\n'));

  test("a local annotation does not matter, a parameter annotation does", () => {
    same("def f(a):\n    x: int = a\n    return x\n", "def f(a):\n    x = a\n    return x\n");
    differ("def f(a: int):\n    return a\n", "def f(a: str):\n    return a\n");
    differ("def f(a) -> int:\n    return a\n", "def f(a) -> str:\n    return a\n");
  });

  test("1, 1.0 and True are different constants", () => {
    const one = fp("def f():\n    return 1\n");
    const oneFloat = fp("def f():\n    return 1.0\n");
    const yes = fp("def f():\n    return True\n");
    expect(new Set([one, oneFloat, yes]).size).toBe(3);
  });

  test("a literal is compared by value, not by spelling", () => {
    same("def f():\n    return 16\n", "def f():\n    return 0x1_0\n");
    same("def f():\n    return '\\x41'\n", "def f():\n    return 'A'\n");
    same("def f():\n    return 'ab'\n", "def f():\n    return 'a' 'b'\n");
    differ("def f():\n    return 'a'\n", "def f():\n    return b'a'\n");
    differ("def f():\n    return r'\\n'\n", "def f():\n    return '\\n'\n");
  });

  test("an f-string keeps its parts", () => {
    same("def f(a, /):\n    return f'x{a!r:>4}'\n", 'def f(b, /):\n    return f"x{b!r:>4}"\n');
    differ("def f(a, /):\n    return f'x{a}'\n", "def f(a, /):\n    return f'y{a}'\n");
    differ("def f(a, /):\n    return f'{a:>4}'\n", "def f(a, /):\n    return f'{a:<4}'\n");
  });

  test("a renamed attribute or called function is a different program", () => {
    differ("def f(self):\n    return self.a\n", "def f(self):\n    return self.b\n");
    differ("def f():\n    return g()\n", "def f():\n    return h()\n");
    differ("def f():\n    return g(x=1)\n", "def f():\n    return g(y=1)\n");
  });

  test("a name declared global is not renamed", () =>
    differ("def f():\n    global x\n    x = 1\n", "def f():\n    global y\n    y = 1\n"));

  test("an imported name keeps its spelling", () =>
    differ("def f():\n    from m import x\n    return x\n", "def f():\n    from m import y\n    return y\n"));

  test("an import alias is a local", () =>
    same("def f():\n    import m as a\n    return a\n", "def f():\n    import m as b\n    return b\n"));

  test("a comprehension variable is renamed inside its own scope", () =>
    same("def f(xs):\n    return [x + 1 for x in xs]\n", "def f(xs):\n    return [y + 1 for y in xs]\n"));

  test("a walrus target in a comprehension binds in the function", () =>
    same(
      "def f(xs):\n    ys = [(last := x) for x in xs]\n    return last\n",
      "def f(xs):\n    ys = [(final := x) for x in xs]\n    return final\n",
    ));

  test("with, except and for targets are locals", () =>
    same(
      "def f(p):\n    with open(p) as fh:\n        for line in fh:\n            try:\n                g(line)\n            except E as err:\n                h(err)\n",
      "def f(p):\n    with open(p) as handle:\n        for row in handle:\n            try:\n                g(row)\n            except E as exc:\n                h(exc)\n",
    ));

  test("match capture names are locals, value patterns are not", () => {
    same(
      "def f(p):\n    match p:\n        case Point(x=0, y=yy) as pt:\n            return yy, pt\n",
      "def f(p):\n    match p:\n        case Point(x=0, y=v) as q:\n            return v, q\n",
    );
    differ(
      "def f(p):\n    match p:\n        case Point(x=0):\n            return 1\n",
      "def f(p):\n    match p:\n        case Point(y=0):\n            return 1\n",
    );
    differ(
      "def f(p):\n    match p:\n        case Color.RED:\n            return 1\n",
      "def f(p):\n    match p:\n        case Color.BLUE:\n            return 1\n",
    );
  });

  test("a closure variable is renamed consistently in the nested function", () => {
    const base = "def f(a):\n    total = a\n    def g():\n        return total + 1\n    return g\n";
    const head = "def f(a):\n    amount = a\n    def g():\n        return amount + 1\n    return g\n";
    expect(unitFp(base, "f")).toBe(unitFp(head, "f"));
    expect(unitFp(base, "f.g")).toBe(unitFp(head, "f.g"));
  });

  test("a closure variable and a module name with the same use are different programs", () =>
    expect(unitFp("def f():\n    x = 1\n    def g():\n        return x\n", "f.g")).not.toBe(
      unitFp("def f():\n    y = 1\n    def g():\n        return x\n", "f.g"),
    ));

  test("a nonlocal name is renamed consistently with its owner", () =>
    expect(unitFp("def f():\n    n = 0\n    def g():\n        nonlocal n\n        n += 1\n", "f.g")).toBe(
      unitFp("def f():\n    m = 0\n    def g():\n        nonlocal m\n        m += 1\n", "f.g"),
    ));

  test("a nested definition is a placeholder in its parent", () => {
    const parent = "def f():\n    def g():\n        return 1\n    return g\n";
    same(parent, "def f():\n    def g():\n        return 2\n    return g\n");
    differ(parent, "def f():\n    def h():\n        return 1\n    return h\n");
    differ(parent, "def f():\n    return g\n");
  });

  test("two nested definitions keep their own references apart", () =>
    differ(
      "def f():\n    def g():\n        pass\n    def h():\n        pass\n    return g\n",
      "def f():\n    def g():\n        pass\n    def h():\n        pass\n    return h\n",
    ));

  test("a positional-only parameter of a nested lambda does not collide with the unit's own", () =>
    differ("def f(*a):\n    return lambda *b: a\n", "def f(*a):\n    return lambda *b: b\n"));

  test("a recursive call follows a renamed function", () =>
    same("def f(n):\n    return f(n - 1)\n", "def g(n):\n    return g(n - 1)\n"));

  test("decorators are part of the unit", () =>
    differ("@a\ndef f():\n    return 1\n", "@b\ndef f():\n    return 1\n"));

  test("names bound in a class body keep their spelling", () =>
    differ("class C:\n    a = 1\n    b = a\n", "class C:\n    x = 1\n    b = x\n"));

  test("locals are not renamed when the unit calls locals()", () => {
    const base = normalizeFirst("def f():\n    x = 1\n    return locals()\n");
    const head = normalizeFirst("def f():\n    y = 1\n    return locals()\n");
    expect(base.fp).not.toBe(head.fp);
    expect(base.notes).toEqual(["locals not renamed: unit calls locals()"]);
  });

  test("locals are not renamed when the unit reads a frame or passes eval around", () => {
    expect(normalizeFirst("def f():\n    x = 1\n    return sys._getframe()\n").notes).toEqual([
      "locals not renamed: unit reads ._getframe",
    ]);
    expect(normalizeFirst("def f(s):\n    run = eval\n    return run(s)\n").notes).toEqual([
      "locals not renamed: unit refers to eval without calling it",
    ]);
    expect(normalizeFirst("def f():\n    x = 1\n    return vars(x)\n").notes).toEqual([]);
  });

  test("a nested function that calls locals() stops renaming in its parent", () => {
    const base = "def f():\n    x = 1\n    def g():\n        return locals()\n    return x\n";
    const head = "def f():\n    y = 1\n    def g():\n        return locals()\n    return y\n";
    differ(base, head);
  });

  test("swapping two different locals' uses is a different program", () =>
    differ(
      "def f(a, b):\n    x = a\n    y = b\n    return x - y\n",
      "def f(a, b):\n    x = a\n    y = b\n    return y - x\n",
    ));
});

describe("pairs that must not collide", () => {
  test("a lone trailing comma that makes a one-element tuple matters", () => {
    differ("def f(a, i):\n    return a[i,]\n", "def f(a, i):\n    return a[i]\n");
    differ("def f(a):\n    return a[1:2,]\n", "def f(a):\n    return a[1:2]\n");
    differ("def f(a):\n    a[1,] = 2\n", "def f(a):\n    a[1] = 2\n");
    differ("def f(x):\n    return x,\n", "def f(x):\n    return x\n");
    differ("def f(y):\n    x, = y\n    return x\n", "def f(y):\n    x = y\n    return x\n");
    differ("def f(ys):\n    for x, in ys:\n        g(x)\n", "def f(ys):\n    for x in ys:\n        g(x)\n");
    differ(
      "def f(p):\n    match p:\n        case (x,):\n            return x\n",
      "def f(p):\n    match p:\n        case (x):\n            return x\n",
    );
  });

  test("a trailing comma after several elements, or in calls, signatures, displays and imports, does not matter", () => {
    same("def f(a, b):\n    return a, b,\n", "def f(a, b):\n    return a, b\n");
    same("def f(a, i, j):\n    return a[i, j,]\n", "def f(a, i, j):\n    return a[i, j]\n");
    same("def f(a,):\n    return g(a,), [a,], {a: 1,}\n", "def f(a):\n    return g(a), [a], {a: 1}\n");
    same("def f():\n    from m import (x,)\n    return x\n", "def f():\n    from m import x\n    return x\n");
  });

  test("a self-documenting f-string prints its expression's source text", () => {
    differ("def f(a):\n    x = a\n    return f'{x=}'\n", "def f(a):\n    y = a\n    return f'{y=}'\n");
    differ("def f(a):\n    return f'{a=}'\n", "def f(a):\n    return f'{a = }'\n");
    differ("def f(a, b):\n    return f'{(a+b)=}'\n", "def f(a, b):\n    return f'{a+b=}'\n");
    same("def f(a):\n    x = a\n    return f'{x}'\n", "def f(a):\n    y = a\n    return f'{y}'\n");
  });

  test("a named escape never equals an escaped backslash followed by N", () => {
    differ("def f():\n    return '\\\\N{DIGIT ONE}'\n", "def f():\n    return '\\N{DIGIT ONE}'\n");
    same("def f():\n    return '\\N{DIGIT ONE}'\n", 'def f():\n    return "\\N{DIGIT ONE}"\n');
  });

  test("a generated key never equals a name spelled the same way", () => {
    differ("def f(a, /):\n    return lambda _p0: _p0\n", "def f(a, /):\n    return lambda _p0: a\n");
    // f calls locals(), so its local `_v0` keeps its spelling inside g; g's own `z` is renamed.
    const outer = (body: string) => `def f():\n    _v0 = 1\n    def g():\n        z = 2\n        return ${body}\n    return locals()\n`;
    expect(unitFp(outer("_v0"), "f.g")).not.toBe(unitFp(outer("z"), "f.g"));
  });

  test("a parent changes when a nested function starts rebinding its local through nonlocal", () =>
    differ(
      "def f():\n    n = 0\n    def g():\n        nonlocal n\n        n = 1\n    g()\n    return n\n",
      "def f():\n    n = 0\n    def g():\n        n = 1\n    g()\n    return n\n",
    ));

  test("a parent changes when a nested class reads its local instead of a module name", () =>
    differ(
      "def f():\n    x = 1\n    class C:\n        y = x\n    return C\n",
      "def f():\n    z = 1\n    class C:\n        y = x\n    return C\n",
    ));

  test("a nested body edit that touches no enclosing binding leaves the parent equal", () =>
    same(
      "def f(a):\n    def g(b):\n        return b + a\n    return g\n",
      "def f(a):\n    def g(b):\n        c = b * 2\n        return c + a\n    return g\n",
    ));

  test("a nested global x versus a nested local x leaves the parent equal and changes the nested unit", () => {
    const base = "def f():\n    x = 1\n    def g():\n        global x\n        x = 2\n    g()\n    return x\n";
    const head = "def f():\n    x = 1\n    def g():\n        x = 2\n    g()\n    return x\n";
    same(base, head);
    expect(unitFp(base, "f.g")).not.toBe(unitFp(head, "f.g"));
  });

  test("reading a code object's local names stops renaming", () =>
    expect(normalizeFirst("def f():\n    x = 1\n    return f.__code__.co_varnames\n").notes).toEqual([
      "locals not renamed: unit reads .co_varnames",
    ]));
});

describe("more pairs that must not collide", () => {
  test("a trailing comma after a single case pattern or match subject makes a sequence", () => {
    differ(
      "def f(p):\n    match p:\n        case x,:\n            return x\n",
      "def f(p):\n    match p:\n        case x:\n            return x\n",
    );
    differ(
      "def f(p):\n    match p:\n        case x, if x:\n            return x\n",
      "def f(p):\n    match p:\n        case x if x:\n            return x\n",
    );
    differ(
      "def f(p):\n    match p,:\n        case (x,):\n            return x\n",
      "def f(p):\n    match p:\n        case (x,):\n            return x\n",
    );
  });

  test("a trailing comma after a lone starred subscript does not matter", () =>
    same("def f(a, i):\n    return a[*i,]\n", "def f(a, i):\n    return a[*i]\n"));

  test("a trailing comma after several case patterns or subjects does not matter", () => {
    same(
      "def f(p):\n    match p:\n        case a, b,:\n            return a\n",
      "def f(p):\n    match p:\n        case a, b:\n            return a\n",
    );
    same(
      "def f(p, q):\n    match p, q,:\n        case _:\n            return 1\n",
      "def f(p, q):\n    match p, q:\n        case _:\n            return 1\n",
    );
  });

  test("a nested unit tells apart two different locals of its parent", () => {
    const parent = (read: string) =>
      `def f(a):\n    n = a\n    m = a + 1\n    def g():\n        return ${read}\n    return g\n`;
    expect(unitFp(parent("n"), "f.g")).not.toBe(unitFp(parent("m"), "f.g"));
  });

  test("a consistent rename of a parent's local leaves the parent and the nested unit equal", () => {
    const base = "def f(a):\n    n = a\n    m = a + 1\n    def g():\n        return n\n    return g\n";
    const head = "def f(a):\n    k = a\n    m = a + 1\n    def g():\n        return k\n    return g\n";
    expect(unitFp(base, "f")).toBe(unitFp(head, "f"));
    expect(unitFp(base, "f.g")).toBe(unitFp(head, "f.g"));
  });

  test("reordering the reads inside a nested body does not change the parent", () =>
    same(
      "def f():\n    def g():\n        return n, m\n    n = 1\n    m = 2\n    return g\n",
      "def f():\n    def g():\n        return m, n\n    n = 1\n    m = 2\n    return g\n",
    ));
});

describe("pairUnits with fingerprints", () => {
  test("a moved unit with renamed locals pairs as moved", () => {
    const base = unitsOf("a.py", "def f(a):\n    total = a + 1\n    return total\n");
    const head = unitsOf("b.py", "def f(a):\n    amount = a + 1\n    return amount\n");
    const pairs = pairUnits(base, head, new Map());
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.status).toBe("moved");
  });

  test("two unrelated functions with empty bodies do not pair as renamed", () => {
    const base = unitsOf("a.py", "def a():\n    pass\n");
    const head = unitsOf("a.py", "def b():\n    pass\n");
    const statuses = pairUnits(base, head, new Map()).map((p) => p.status).sort();
    expect(statuses).toEqual(["added", "removed"]);
  });

  test("the unit's norm and fingerprint are filled", () => {
    const [unit] = unitsOf("a.py", "def f():\n    return 1\n");
    expect(unit!.norm).not.toBeNull();
    expect(unit!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(unit!.normNotes).toEqual([]);
  });
});
