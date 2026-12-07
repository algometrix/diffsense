// Calls to outside systems that are not plain HTTP library calls.
import { describe, expect, test } from "vitest";
import { buildReport, type Report } from "../src/index.js";
import { makeRepo, type FileSpec } from "./helpers/repo.js";

const lines = (...source: string[]): string => `${source.join("\n")}\n`;

async function report(base: Record<string, FileSpec>, head: Record<string, FileSpec>): Promise<Report> {
  const { dir } = await makeRepo([base, head]);
  return buildReport({ repoDir: dir, base: "main", head: "feature" });
}

const servicesOf = (r: Report): string[] => r.services.flatMap((s) => s.after.map((c) => `${s.service} ${c.method} ${c.path}`));
const entries = (r: Report, reason: string): string[] => r.unrecognised.filter((u) => u.reason === reason).map((u) => `${u.line} ${u.text}`);

describe("a gRPC stub held on self", () => {
  test("the stub call is listed under its entry point", async () => {
    const cls = (call: string): string =>
      lines(
        "import ticketing_pb2_grpc",
        "from fastapi import APIRouter",
        "router = APIRouter()",
        "class Payments:",
        "    def __init__(self, channel):",
        "        self.stub = ticketing_pb2_grpc.TicketingStub(channel)",
        "    def refund(self, req):",
        call,
        "@router.post('/refund')",
        "def refund(p: Payments, req):",
        "    return p.refund(req)",
      );
    const r = await report({ "p.py": cls("        return None") }, { "p.py": cls("        return self.stub.Refund(req, timeout=3)") });
    expect(servicesOf(r)).toEqual(["Ticketing gRPC TicketingStub/Refund"]);
  });
});

describe("ORM and document-store writes are flagged as queries", () => {
  const model = lines("from sqlalchemy.orm import declarative_base", "Base = declarative_base()", "class User(Base):", "    __tablename__ = 'users'");
  test("session and db writes, collection ops and a model's save()", async () => {
    const f = (...body: string[]): string => lines("from models import User", "def f(session, db, mongo):", "    u = User()", ...body, "    return u");
    const r = await report(
      { "models.py": model, "m.py": f() },
      {
        "m.py": f(
          "    session.add(u)",
          "    session.commit()",
          "    self_db = db",
          "    db.delete(u)",
          "    session.merge(u)",
          "    mongo.users.insert_one({'a': 1})",
          "    mongo.users.update_many({}, {})",
          "    u.save()",
          "    other.save()",
        ),
      },
    );
    expect(entries(r, "query")).toEqual([
      "4 session.add(u)",
      "5 session.commit()",
      "7 db.delete(u)",
      "8 session.merge(u)",
      "9 mongo.users.insert_one({'a': 1})",
      "10 mongo.users.update_many({}, {})",
      "11 u.save()",
    ]);
  });
});

describe("other outside systems", () => {
  test("urllib.request.urlopen and http.client are HTTP service calls", async () => {
    const f = (...body: string[]): string =>
      lines("import urllib.request", "import http.client", "from fastapi import APIRouter", "router = APIRouter()", "@router.get('/a')", "def f():", ...body, "    return 1");
    const r = await report(
      { "m.py": f() },
      { "m.py": f("    urllib.request.urlopen('https://x.example/a')", "    c = http.client.HTTPSConnection('y.example')", "    c.request('POST', '/b')") },
    );
    expect(servicesOf(r).sort()).toEqual(["unknown POST '/b'", "x.example GET 'https://x.example/a'"]);
  });

  test("a call into redis, kafka, boto3, smtplib, subprocess, socket or os.system is flagged outside-system", async () => {
    const f = (...body: string[]): string =>
      lines("import os", "import subprocess", "import boto3", "from redis import Redis", "from kafka import KafkaProducer", "import smtplib", "def f(x):", ...body, "    return 1");
    const r = await report(
      { "m.py": f() },
      {
        "m.py": f(
          "    Redis().publish('c', x)",
          "    KafkaProducer().send('t', x)",
          "    boto3.client('sqs').send_message(QueueUrl=x)",
          "    smtplib.SMTP('h').sendmail(x, x, x)",
          "    subprocess.run(['rm', x])",
          "    os.system('ls')",
          "    os.path.join(x, x)",
        ),
      },
    );
    expect(entries(r, "outside-system")).toEqual([
      "8 Redis().publish('c', x)",
      "9 KafkaProducer().send('t', x)",
      "10 boto3.client('sqs').send_message(QueueUrl=x)",
      "11 smtplib.SMTP('h').sendmail(x, x, x)",
      "12 subprocess.run(['rm', x])",
      "13 os.system('ls')",
    ]);
  });
});

describe("urlopen given a Request object", () => {
  const f = (...body: string[]): string =>
    lines("import urllib.request", "from urllib.request import Request, urlopen", "def f(u, thing):", ...body, "    return 1");
  const methods = async (...body: string[]): Promise<string[]> =>
    servicesOf(await report({ "m.py": f() }, { "m.py": f(...body) })).sort();

  test("a local built from Request: method= wins, else POST with data=, else GET; the path is Request's first argument", async () => {
    expect(await methods("    req = urllib.request.Request(u, data=b'x', method='PUT')", "    urllib.request.urlopen(req)")).toEqual(["unknown PUT u"]);
    expect(await methods("    req = Request('https://h.example/p', data=b'x')", "    urlopen(req)")).toEqual(["h.example POST 'https://h.example/p'"]);
    expect(await methods("    req = Request(u)", "    urlopen(req)")).toEqual(["unknown GET u"]);
  });

  test("a Request built in the call itself", async () => {
    expect(await methods("    urlopen(Request(u, method='DELETE'))")).toEqual(["unknown DELETE u"]);
    expect(await methods("    urllib.request.urlopen(urllib.request.Request(url=u, method='PATCH'))")).toEqual(["unknown PATCH u"]);
  });

  test("urlopen with data is POST; an unknown name gives no guessed method", async () => {
    expect(await methods("    urlopen('https://h.example/p', data=b'x')")).toEqual(["h.example POST 'https://h.example/p'"]);
    expect(await methods("    urlopen(thing)")).toEqual(["unknown null thing"]);
  });

  describe("a Request local that may hold another request when urlopen runs", () => {
    const calls = async (...body: string[]): Promise<string[]> => {
      const r = await report({ "m.py": f() }, { "m.py": f(...body) });
      return r.services.flatMap((s) => s.after.map((c) => `${c.method} ${c.path} ${c.certainty}`));
    };

    test("assigned twice, it has no method and is only possible", async () => {
      const body = ["    req = Request(u, method='DELETE')", "    if thing:", "        req = Request(u)", "    urlopen(req)"];
      expect(await calls(...body)).toEqual(["null u possible"]);
    });

    test("with its method set after it was built, it has no method and is only possible", async () => {
      expect(await calls("    req = Request(u)", "    req.method = 'DELETE'", "    urlopen(req)")).toEqual(["null u possible"]);
    });

    test("with its data set after it was built, it has no method and is only possible", async () => {
      expect(await calls("    req = Request(u)", "    req.data = b'x'", "    urlopen(req)")).toEqual(["null u possible"]);
    });

    test("also bound by a with statement, it has no method and is only possible", async () => {
      const body = ["    with open(u) as req:", "        pass", "    req = Request(u, method='DELETE')", "    urlopen(req)"];
      expect(await calls(...body)).toEqual(["null u possible"]);
    });

    test("also bound inside a with statement's tuple target, it has no method and is only possible", async () => {
      const body = ["    with pair() as (req, y):", "        pass", "    req = Request(u, method='DELETE')", "    urlopen(req)"];
      expect(await calls(...body)).toEqual(["null u possible"]);
    });

    test("also bound inside an unpacking, it has no method and is only possible", async () => {
      expect(await calls("    req = Request(u, method='DELETE')", "    req, x = thing", "    urlopen(req)")).toEqual(["null u possible"]);
    });

    test("changed by an augmented assignment, it has no method and is only possible", async () => {
      expect(await calls("    req = Request(u, method='DELETE')", "    req += thing", "    urlopen(req)")).toEqual(["null u possible"]);
    });

    test("assigned once and never changed, it keeps its method and stays confirmed", async () => {
      expect(await calls("    req = Request(u, method='DELETE')", "    urlopen(req)")).toEqual(["DELETE u confirmed"]);
    });

    test.each([
      ["a for loop target", ["    for req in thing:", "        urlopen(req)"]],
      ["an assignment expression", ["    if (req := thing):", "        pass", "    urlopen(req)"]],
      ["an except clause", ["    try:", "        pass", "    except Exception as req:", "        pass", "    urlopen(req)"]],
      ["a starred unpacking", ["    a, *req = thing", "    urlopen(req)"]],
      ["a parenthesised with target", ["    with thing as (req):", "        pass", "    urlopen(req)"]],
      ["a del statement", ["    del req", "    urlopen(req)"]],
      ["an import alias", ["    import json as req", "    urlopen(req)"]],
    ])("also bound by %s, it has no method and is only possible", async (_form, rest) => {
      expect(await calls("    req = Request(u, method='DELETE')", ...rest)).toEqual(["null u possible"]);
    });

    test("a parameter reassigned under a condition may still hold the caller's value and is only possible", async () => {
      const g = (...body: string[]): string => lines("from urllib.request import Request, urlopen", "def g(u, req, c):", ...body, "    return 1");
      const r = await report({ "m.py": g() }, { "m.py": g("    if c:", "        req = Request(u, method='DELETE')", "    urlopen(req)") });
      expect(r.services.flatMap((s) => s.after.map((c) => `${c.method} ${c.path} ${c.certainty}`))).toEqual(["null u possible"]);
    });

    test("first set to None, it keeps the method of its one real value and stays confirmed", async () => {
      expect(await calls("    req = None", "    req = Request(u, method='DELETE')", "    urlopen(req)")).toEqual(["DELETE u confirmed"]);
    });

    test("assigned once in each of two sibling class bodies, each keeps its method and stays confirmed", async () => {
      const body = [
        "    class C:",
        "        req = Request(u, method='DELETE')",
        "        urlopen(req)",
        "    class D:",
        "        req = Request(u, method='PUT')",
        "        urlopen(req)",
      ];
      expect((await calls(...body)).sort()).toEqual(["DELETE u confirmed", "PUT u confirmed"]);
    });
  });
});

describe("outside-system clients held at module level or on self, and one-chain clients", () => {
  test("a redis client built at module level", async () => {
    const m = (...body: string[]): string => lines("import redis", "r = redis.Redis()", "def f(m):", ...body, "    return 1");
    const r = await report({ "m.py": m() }, { "m.py": m("    r.publish('chan', m)") });
    expect(entries(r, "outside-system")).toEqual(["4 r.publish('chan', m)"]);
  });

  test("a parameter with the same name as a module-level client is not that client", async () => {
    const m = (...body: string[]): string => lines("import redis", "r = redis.Redis()", "def f(r, m):", ...body, "    return 1");
    const r = await report({ "m.py": m() }, { "m.py": m("    r.publish('chan', m)") });
    expect(entries(r, "outside-system")).toEqual([]);
  });

  test("a redis client built on self in __init__", async () => {
    const cls = (...body: string[]): string =>
      lines("import redis", "class C:", "    def __init__(self):", "        self.r = redis.Redis()", "    def go(self, m):", ...body, "        return 1");
    const r = await report({ "m.py": cls() }, { "m.py": cls("        self.r.publish('c', m)") });
    expect(entries(r, "outside-system")).toEqual(["6 self.r.publish('c', m)"]);
  });

  test("an HTTP client built and used in one chain is a service call", async () => {
    const f = (...body: string[]): string => lines("import http.client", "import httpx", "import requests", "def f(u):", ...body, "    return 1");
    const r = await report(
      { "m.py": f() },
      { "m.py": f("    http.client.HTTPConnection('h').request('GET', '/z')", "    httpx.Client().post(u)", "    requests.Session().delete(u)") },
    );
    expect(servicesOf(r).sort()).toEqual(["unknown DELETE u", "unknown GET '/z'", "unknown POST u"]);
  });
});

describe("one entry per construct", () => {
  test("session.delete(u) is a query, not also a client call", async () => {
    const f = (...body: string[]): string => lines("def f(session, u):", ...body, "    return 1");
    const r = await report({ "m.py": f() }, { "m.py": f("    session.delete(u)") });
    expect(r.unrecognised.map((u) => `${u.reason} ${u.text}`)).toEqual(["query session.delete(u)"]);
  });

  test("a gRPC stub on self is a service call and leaves no unresolved edge", async () => {
    const cls = (call: string): string =>
      lines("import ticketing_pb2_grpc", "class P:", "    def __init__(self, channel):", "        self.stub = ticketing_pb2_grpc.TicketingStub(channel)", "    def refund(self, req):", call);
    const r = await report({ "p.py": cls("        return None") }, { "p.py": cls("        return self.stub.Refund(req)") });
    expect(r.services.flatMap((s) => s.after.map((c) => `${c.unit} ${c.method} ${c.path}`))).toEqual(["p.py::P.refund gRPC TicketingStub/Refund"]);
    expect(r.call_edges.filter((e) => e.to.startsWith("unresolved:"))).toEqual([]);
  });
});
