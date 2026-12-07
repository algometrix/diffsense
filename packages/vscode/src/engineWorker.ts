// Runs the engine on its own thread: reading a large repository takes seconds of pure computing, which on the
// extension host's thread would hold up every other extension.
import { parentPort, workerData } from "node:worker_threads";
import { buildReport, type BuildOptions } from "../../engine/src/index.js";
import type { WorkerAnswer } from "./source.js";

async function answer(): Promise<WorkerAnswer> {
  try {
    return { ok: true, report: await buildReport(workerData as BuildOptions) };
  } catch (error) {
    const { name, message, stack } = error instanceof Error ? error : new Error(String(error));
    return { ok: false, name, message, stack };
  }
}

parentPort!.postMessage(await answer());
