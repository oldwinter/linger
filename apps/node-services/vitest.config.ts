import { configDefaults, defineConfig } from "vitest/config";

const AGENT_PROCESS_TEST = "tests/agent/executor/agent-manager-process.test.ts";

export default defineConfig({
  root: import.meta.dirname,
  test: {
    // Real conversion workers run alongside the existing process tests; use 3
    // workers on 4-vCPU CI runners while keeping agent-process isolated via
    // fileParallelism: false and groupOrder.
    maxWorkers: process.env.CI ? 3 : 2,
    slowTestThreshold: 300,
    testTimeout: 15_000,
    setupFiles: ["tests/wait-for-interval.ts"],
    environment: "node",
    // Memory's days follow the process time zone; pin one so dates in tests
    // hold on every machine. A test that needs another zone stubs TZ.
    env: { TZ: "Asia/Shanghai" },
    projects: [
      {
        extends: true,
        test: {
          name: "roles",
          isolate: false,
          include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
          exclude: [
            ...configDefaults.exclude,
            "tests/agent/**",
            "tests/document/**",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "agent",
          isolate: false,
          include: ["tests/agent/**/*.test.ts"],
          exclude: [...configDefaults.exclude, AGENT_PROCESS_TEST],
        },
      },
      {
        // Document Runtime tests isolate temp directories and ephemeral
        // listen(0) ports per file, so they run in parallel across workers.
        extends: true,
        test: {
          name: "document",
          isolate: false,
          include: ["tests/document/**/*.test.ts"],
          fileParallelism: true,
          sequence: { groupOrder: 1 },
        },
      },
      {
        // The real Agent Service process test runs alone, after every other
        // suite, so load from the parallel pool cannot delay its startup.
        extends: true,
        test: {
          name: "agent-process",
          include: [AGENT_PROCESS_TEST],
          fileParallelism: false,
          sequence: { groupOrder: 3 },
        },
      },
    ],
  },
});
