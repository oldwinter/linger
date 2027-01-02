import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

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
