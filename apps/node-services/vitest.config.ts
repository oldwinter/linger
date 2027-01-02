import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

import { partitionNodeServicesTestFiles } from "./vitest.isolation.js";

function resolveVitestMaxWorkers(
  ciMaxWorkers: number | undefined,
): number | undefined {
  const ci = process.env.CI?.trim() ?? "";
  if (ci !== "" && !/^(?:0|false)$/i.test(ci)) {
    return ciMaxWorkers;
  }
  const raw = process.env.LINGER_LOCAL_MAX_WORKERS?.trim() ?? "";
  if (/^[1-9]\d*$/.test(raw)) {
    return Number.parseInt(raw, 10);
  }
  const defaultCap = Math.max(1, Math.min(2, availableParallelism()));
  return ciMaxWorkers === undefined
    ? defaultCap
    : Math.min(ciMaxWorkers, defaultCap);
}

const AGENT_PROCESS_TEST = "tests/agent/executor/agent-manager-process.test.ts";

const root = fileURLToPath(new URL(".", import.meta.url));
const partitioned = partitionNodeServicesTestFiles(root);

export default defineConfig({
  root: import.meta.dirname,
  test: {
    // Real conversion workers run alongside the existing process tests; use 3
    // workers on 4-vCPU CI runners while keeping agent-process isolated via
    // fileParallelism: false and groupOrder.
    maxWorkers: resolveVitestMaxWorkers(3),
    slowTestThreshold: 300,
    testTimeout: 15_000,
    hookTimeout: 15_000,
    setupFiles: ["tests/wait-for-interval.ts"],
    environment: "node",
    // Files sharing a worker must never inherit each other's env/global stubs.
    unstubEnvs: true,
    unstubGlobals: true,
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
            ...partitioned.roles.isolated,
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "roles-isolated",
          isolate: true,
          include: partitioned.roles.isolated,
        },
      },
      {
        extends: true,
        test: {
          name: "agent",
          isolate: false,
          include: ["tests/agent/**/*.test.ts"],
          exclude: [
            ...configDefaults.exclude,
            AGENT_PROCESS_TEST,
            ...partitioned.agent.isolated,
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "agent-isolated",
          isolate: true,
          include: partitioned.agent.isolated,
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
          exclude: [
            ...configDefaults.exclude,
            ...partitioned.document.isolated,
          ],
          fileParallelism: true,
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: "document-isolated",
          isolate: true,
          include: partitioned.document.isolated,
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
          isolate: true,
        },
      },
    ],
  },
});
