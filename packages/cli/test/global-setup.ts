// Builds the CLI bundle once, before any test file runs, so test files never race on dist/.
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export default async function setup(): Promise<void> {
  const cliDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  await promisify(execFile)(process.execPath, [join(cliDir, "build.mjs")], { cwd: cliDir });
}
