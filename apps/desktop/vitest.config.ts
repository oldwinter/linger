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
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/test/wait-for-interval.ts"],
    pool: "forks",
    // Cap fork workers so 4-vCPU CI runners keep 1 vCPU free for the Vitest
    // coordinator and loopback HTTP timing checks (e.g. pocket-handoff.test.ts),
    // and local multi-agent runs stay bounded unless LINGER_LOCAL_MAX_WORKERS is set.
    maxWorkers: resolveVitestMaxWorkers(3),
    slowTestThreshold: 300,
    testTimeout: 15_000,
  },
});
