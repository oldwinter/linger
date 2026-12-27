import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    fileParallelism: true,
    pool: "forks",
    maxWorkers: 4,
    slowTestThreshold: 300,
    testTimeout: Number(process.env.COMPUTER_TEST_TIMEOUT_MS ?? 15_000),
    include: ["tests/**/*.test.ts"],
  },
});
