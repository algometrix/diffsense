import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    globalSetup: ["packages/cli/test/global-setup.ts"],
    // Some engine tests build many small git repositories (data-changes, outside-systems); shared CI runners are slow.
    testTimeout: 15000,
  },
});
