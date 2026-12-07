# Grammars

`tree-sitter-python.wasm` is copied unchanged from the npm package `tree-sitter-python` 0.25.0 (MIT licence, copyright 2016 Max Brunsfeld).

The engine loads it from here, not from `node_modules`, so installing never needs a native build. `tree-sitter-python` is a devDependency used only as the source of this file.

After changing the pinned version run `npm run sync-grammars -w @diffsense/engine`. A test fails when this copy differs from the one in `node_modules`.
