// A smoke test that runs on a local repo you point it at with two environment variables; skipped otherwise.
// It asserts structure only, never the content of that repository, and prints the numbers it saw.
import { describe, expect, test } from "vitest";
import { buildReport } from "../src/index.js";

const repoDir = process.env.DIFFSENSE_SMOKE_REPO;
const range = process.env.DIFFSENSE_SMOKE_RANGE;
const MAX_MILLISECONDS = 30_000;

function splitRange(value: string): { base: string; head: string } {
  const [base, head] = value.split("..");
  if (!base || !head) throw new Error(`DIFFSENSE_SMOKE_RANGE must look like <base>..<head>, got "${value}"`);
  return { base, head };
}

describe("smoke run on a local repo", () => {
  test.skipIf(!repoDir || !range)(
    "builds a report with certainty on every edge, in under 30 seconds",
    async () => {
      const { base, head } = splitRange(range as string);
      const started = performance.now();
      const report = await buildReport({ repoDir: repoDir as string, base, head });
      const milliseconds = Math.round(performance.now() - started);

      const edgesByCertainty = { confirmed: 0, possible: 0, unresolved: 0 };
      for (const edge of report.call_edges) edgesByCertainty[edge.certainty] += 1;
      console.log(
        JSON.stringify({
          changedUnits: report.units.length,
          callEdges: report.call_edges.length,
          edgesByCertainty,
          serviceChanges: report.services.length,
          serviceRoutes: report.service_routes.length,
          tables: report.data.length,
          contracts: report.contracts.length,
          unrecognised: report.unrecognised.length,
          milliseconds,
        }),
      );

      expect(report.schema).toBe(1);
      expect(report.units.length).toBeGreaterThan(0);
      for (const edge of report.call_edges) {
        expect(["confirmed", "possible", "unresolved"]).toContain(edge.certainty);
      }
      expect(milliseconds).toBeLessThan(MAX_MILLISECONDS);
    },
    MAX_MILLISECONDS + 10_000,
  );
});
