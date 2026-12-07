// Builds a Report by hand, so renderer tests can use values the engine would not easily produce from a repo.
import type { Report } from "@diffsense/engine";

export function emptyReport(overrides: Partial<Report> = {}): Report {
  return {
    schema: 1, repo: "repo", base: "aaaaaaa", head: "bbbbbbb", base_source: null, language: ["python"],
    units: [], call_edges: [], services: [], service_routes: [], data: [], contracts: [],
    field_traces: [], tour: [], unrecognised: [],
    ...overrides,
  };
}
