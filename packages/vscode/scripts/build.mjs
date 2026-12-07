// Bundles the extension (CJS, `vscode` external) and the engine's thread as dist/engine.mjs (ESM, so the engine's
// import.meta.url lookups keep working).
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const engine = join(root, "..", "engine");
const dist = join(root, "dist");
const require = createRequire(import.meta.url);

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "grammars"), { recursive: true });

await build({
  entryPoints: [join(root, "src/extension.ts")],
  outfile: join(dist, "extension.js"),
  bundle: true, platform: "node", format: "cjs", target: "node20",
  external: ["vscode"], sourcemap: true,
});

await build({
  entryPoints: [join(root, "src/engineWorker.ts")],
  outfile: join(dist, "engine.mjs"),
  bundle: true, platform: "node", format: "esm", target: "node20", sourcemap: true,
  // web-tree-sitter and yaml may use require() internally.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});

// Not packaged: a command-line check of the extension's code on real repositories.
await build({
  entryPoints: [join(root, "scripts/sweep.ts")],
  outfile: join(dist, "sweep.mjs"),
  bundle: true, platform: "node", format: "esm", target: "node22",
});

// The engine finds grammars/<file> in an ancestor of its module; web-tree-sitter finds its wasm beside the module.
cpSync(join(engine, "grammars/tree-sitter-python.wasm"), join(dist, "grammars/tree-sitter-python.wasm"));
cpSync(join(dirname(require.resolve("web-tree-sitter")), "web-tree-sitter.wasm"), join(dist, "web-tree-sitter.wasm"));
console.log("built", dist);
