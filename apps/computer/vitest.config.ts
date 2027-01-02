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
    environment: "node",
    fileParallelism: true,
    pool: "forks",
    maxWorkers: resolveVitestMaxWorkers(4),
    slowTestThreshold: 300,
    testTimeout: Number(process.env.COMPUTER_TEST_TIMEOUT_MS ?? 15_000),
    include: ["tests/**/*.test.ts"],
  },
});
