// Where a Report comes from. The extension only renders what these return.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { Report } from "../../engine/src/report.js";

export interface ReportSource {
  load(repoRoot: string, base: string | undefined, head: string, signal?: AbortSignal): Promise<Report>;
}

export class InvalidReportError extends Error {
  constructor(detail: string) {
    super(`Not a valid Diffsense report: ${detail}`);
    this.name = "InvalidReportError";
  }
}

const ARRAY_FIELDS = [
  "language", "units", "call_edges", "services", "data", "contracts", "tour", "unrecognised",
] as const;
const CERTAINTIES = new Set(["confirmed", "possible", "unresolved"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBaseSource(value: unknown): boolean {
  if (!isRecord(value) || typeof value["ref"] !== "string" || typeof value["sha"] !== "string") return false;
  return value["from"] === "reviewed-commit" || (value["from"] === "config-flag" && typeof value["path"] === "string");
}

/** Parses untyped JSON into a Report, checking the parts the tree depends on. */
export function parseReport(value: unknown): Report {
  if (!isRecord(value)) throw new InvalidReportError("expected a JSON object");
  if (value["schema"] !== 1) throw new InvalidReportError(`unsupported schema ${String(value["schema"])}`);
  for (const key of ["repo", "base", "head"]) {
    if (typeof value[key] !== "string") throw new InvalidReportError(`"${key}" must be a string`);
  }
  for (const key of ARRAY_FIELDS) {
    if (!Array.isArray(value[key])) throw new InvalidReportError(`"${key}" must be an array`);
  }
  for (const edge of value["call_edges"] as unknown[]) {
    if (!isRecord(edge) || !CERTAINTIES.has(String(edge["certainty"]))) {
      throw new InvalidReportError("a call edge has no valid certainty");
    }
  }
  for (const unit of value["units"] as unknown[]) {
    if (!isRecord(unit) || typeof unit["id"] !== "string" || typeof unit["file"] !== "string") {
      throw new InvalidReportError("a unit has no id or file");
    }
    if (!Array.isArray(unit["kinds"]) || !Array.isArray(unit["details"]) || !Array.isArray(unit["callers"])) {
      throw new InvalidReportError(`unit ${unit["id"]} is missing kinds, details or callers`);
    }
  }
  const routes = value["service_routes"] ?? [];
  if (!Array.isArray(routes)) throw new InvalidReportError('"service_routes" must be an array');
  const callers = value["callers"] ?? [];
  if (!Array.isArray(callers) || callers.some((place) => !isRecord(place) || (place["side"] !== "base" && place["side"] !== "head"))) {
    throw new InvalidReportError("the report is from an older version; create it again");
  }
  const baseSource = value["base_source"] ?? null;
  if (baseSource !== null && !isBaseSource(baseSource)) throw new InvalidReportError('"base_source" is not valid');
  // A report written before these two fields existed has neither.
  return { ...value, service_routes: routes, base_source: baseSource } as unknown as Report;
}

export class FileReportSource implements ReportSource {
  constructor(private readonly path: string) {}

  async load(): Promise<Report> {
    return parseReport(JSON.parse(await readFile(this.path, "utf8")) as unknown);
  }
}

/** What the engine's thread sends back, once. */
export type WorkerAnswer = { ok: true; report: Report } | { ok: false; name: string; message: string; stack: string | undefined };

/** Runs the engine, bundled next to the extension as `engine.mjs` (by scripts/build.mjs), on its own thread. */
export class EngineReportSource implements ReportSource {
  constructor(private readonly extensionDir: string) {}

  /** Rejects with the signal's reason, and stops the engine, when `signal` is aborted. */
  load(repoRoot: string, base: string | undefined, head: string, signal?: AbortSignal): Promise<Report> {
    const options = { repoDir: repoRoot, ...(base ? { base } : {}), head };
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const worker = new Worker(pathToFileURL(join(this.extensionDir, "dist", "engine.mjs")), { workerData: options });
      const stop = (): void => {
        reject(signal!.reason);
        void worker.terminate();
      };
      signal?.addEventListener("abort", stop, { once: true });
      worker.once("message", (answer: WorkerAnswer) => {
        if (answer.ok) resolve(answer.report);
        else reject(Object.assign(new Error(answer.message), { name: answer.name, ...(answer.stack ? { stack: answer.stack } : {}) }));
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        signal?.removeEventListener("abort", stop);
        // After an answer this does nothing: the promise is settled.
        reject(new Error(`The engine stopped without a report (exit code ${code}).`));
      });
    });
  }
}
