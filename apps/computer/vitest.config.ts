import { defineConfig } from "vitest/config";

import { resolveVitestMaxWorkers } from "../../scripts/vitest-max-workers.mjs";

export default defineConfig({
  test: {
    environment: "node",
    fileParallelism: true,
    pool: "forks",
    maxWorkers: resolveVitestMaxWorkers(4),
    slowTestThreshold: 300,
    testTimeout: Number(process.env.COMPUTER_TEST_TIMEOUT_MS ?? 15_000),
    include: ["tests/**/*.test.ts"],
  },
});
