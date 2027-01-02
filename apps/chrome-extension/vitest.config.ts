import { availableParallelism } from "node:os";
import process from "node:process";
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
    include: ["tests/**/*.test.ts"],
    pool: "forks",
    maxWorkers: resolveVitestMaxWorkers(2),
    slowTestThreshold: 300,
    // Extension UI defaults follow navigator.language (derived from host locale
    // in Node). Pin tests to an English locale; locale-specific tests stub
    // navigator.language explicitly.
    setupFiles: ["tests/locale-setup.ts"],
  },
});
