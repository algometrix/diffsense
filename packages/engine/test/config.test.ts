import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG, loadConfig, parseConfig } from "../src/config.js";
import { DiffsenseError, ConfigError } from "../src/errors.js";
import { openRepo } from "../src/git.js";
import { makeRepo } from "./helpers/repo.js";

const SPEC_YAML = `base: main
services:
  - name: PaymentsGateway
    wrappers: [http_get, http_post]
    path_table: app/payments/client.py:PaymentsGateway.PATHS
entry_points:
  - "app/checkout/handlers.py::CheckoutHandler.on_*"
tests:
  roots: [tests]
ai:
  tools:
    claude: "claude -p"
    codex: "codex exec"
`;

async function configAt(files: Record<string, string>) {
  const { dir } = await makeRepo([files]);
  return loadConfig(await openRepo(dir), "main");
}

describe("loadConfig", () => {
  test("absent file gives DEFAULT_CONFIG", async () => {
    expect(await configAt({ "a.py": "x = 1\n" })).toEqual(DEFAULT_CONFIG);
  });

  test("services, entry_points and ai tools are read", async () => {
    const config = await configAt({ ".diffsense.yml": SPEC_YAML });
    expect(config).toEqual({
      base: "main",
      services: [
        {
          name: "PaymentsGateway",
          wrappers: ["http_get", "http_post"],
          path_table: "app/payments/client.py:PaymentsGateway.PATHS",
        },
      ],
      entry_points: ["app/checkout/handlers.py::CheckoutHandler.on_*"],
      source_roots: [],
      tests: { roots: ["tests"] },
      ai: { tools: { claude: "claude -p", codex: "codex exec" } },
    });
  });

  test("an unknown key is rejected with its name", async () => {
    await expect(configAt({ ".diffsense.yml": "servces: []\n" })).rejects.toThrow(/servces/);
  });
});

describe("parseConfig", () => {
  test("source_roots is a list of folders", () => {
    expect(parseConfig("source_roots: [app/infra, lib]\n").source_roots).toEqual(["app/infra", "lib"]);
    expect(() => parseConfig("source_roots: app\n")).toThrow(/source_roots must be a list/);
  });

  test("missing keys come from DEFAULT_CONFIG", () => {
    expect(parseConfig("entry_points: [a.py::f]\n")).toEqual({ ...DEFAULT_CONFIG, entry_points: ["a.py::f"] });
    expect(parseConfig("")).toEqual(DEFAULT_CONFIG);
  });

  test("the result is a copy; changing it leaves DEFAULT_CONFIG alone", async () => {
    const parsed = parseConfig("");
    parsed.tests.roots.push("extra");
    parsed.ai.tools.claude = "changed";
    const loaded = await configAt({ "a.py": "x = 1\n" });
    loaded.entry_points.push("x");
    expect(DEFAULT_CONFIG.tests.roots).toEqual(["tests", "test"]);
    expect(DEFAULT_CONFIG.ai.tools.claude).toBe("claude -p");
    expect(DEFAULT_CONFIG.entry_points).toEqual([]);
    expect(parseConfig("")).toEqual(DEFAULT_CONFIG);
  });

  test("a wrong value type is rejected with the key name", () => {
    expect(() => parseConfig("tests:\n  roots: nope\n")).toThrow(/tests\.roots/);
    expect(() => parseConfig("services:\n  - name: A\n    wrappers: [1]\n")).toThrow(/services\[0\]\.wrappers/);
    expect(() => parseConfig("base: 3\n")).toThrow(/base/);
  });

  test("invalid YAML is an Error", () => {
    expect(() => parseConfig("base: [unclosed\n")).toThrow(/\.diffsense\.yml/);
  });
});

describe("parseConfig limits", () => {
  test("an entry_points pattern without :: is rejected with the pattern named", () => {
    expect(() => parseConfig("entry_points: ['app/handlers.py']\n")).toThrow(/entry_points\[0\].*app\/handlers\.py.*::/);
  });

  test("a pattern over 200 characters and more than 200 patterns are rejected", () => {
    expect(() => parseConfig(`entry_points: ['${"a".repeat(200)}::f']\n`)).toThrow(/entry_points\[0\] is longer than 200 characters/);
    const many = Array.from({ length: 201 }, (_, i) => `'m${i}.py::f'`).join(", ");
    expect(() => parseConfig(`entry_points: [${many}]\n`)).toThrow(/entry_points has more than 200 patterns/);
  });
});

test("a bad setup file throws ConfigError, a DiffsenseError; invalid YAML keeps the parser's error as cause", () => {
  expect(() => parseConfig("bogus: 1\n")).toThrow(ConfigError);
  let failure: unknown;
  try {
    parseConfig("base: [unclosed\n");
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(DiffsenseError);
  expect((failure as Error).message).toMatch(/^\.diffsense\.yml is not valid YAML: /);
  expect((failure as Error).cause).toBeInstanceOf(Error);
});
