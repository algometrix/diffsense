// Bundles the CLI and the engine into dist/main.js and puts the Python grammar next to it,
// where the engine looks for it (dist/grammars/).
import { copyFile, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "dist");
const engineDir = join(here, "..", "engine");

await rm(dist, { recursive: true, force: true });
await build({
  entryPoints: [join(here, "src", "main.ts")],
  outfile: join(dist, "main.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  banner: {
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __createRequire } from "node:module";',
      "const require = __createRequire(import.meta.url);",
    ].join("\n"),
  },
  alias: { "@diffsense/engine": join(engineDir, "src", "index.ts") },
  logLevel: "warning",
});
await mkdir(join(dist, "grammars"), { recursive: true });
await copyFile(
  join(engineDir, "grammars", "tree-sitter-python.wasm"),
  join(dist, "grammars", "tree-sitter-python.wasm"),
);
// web-tree-sitter loads its own runtime wasm from beside the bundle.
const treeSitterWasm = createRequire(join(engineDir, "package.json")).resolve("web-tree-sitter/web-tree-sitter.wasm");
await copyFile(treeSitterWasm, join(dist, "web-tree-sitter.wasm"));
