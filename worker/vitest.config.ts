import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Each file starts its own local D1; running them one at a time keeps the output readable and the machine calm.
    fileParallelism: false,
    testTimeout: 20_000,
    // The Worker logs failed sends on purpose; only show that output when a test fails.
    silent: "passed-only",
    hookTimeout: 60_000,
  },
});
