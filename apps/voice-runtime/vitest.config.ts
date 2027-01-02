import { defineConfig } from "vitest/config";

import { resolveVitestMaxWorkers } from "../../scripts/vitest-max-workers.mjs";

export default defineConfig({
  test: {
    testTimeout: 5_000,
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: ["test/wait-for-interval.ts"],
    pool: "forks",
    maxWorkers: resolveVitestMaxWorkers(undefined),
    slowTestThreshold: 300,
  },
});
