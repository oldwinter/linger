import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

import { partitionTeamhubCliTestFiles } from "./vitest.isolation.js";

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

const root = fileURLToPath(new URL(".", import.meta.url));
const { isolated: isolatedTestFiles } = partitionTeamhubCliTestFiles(root);

const sharedProjectConfig = {
  testTimeout: process.env.CI ? 15_000 : 5_000,
  pool: "forks" as const,
  retry: 0,
  slowTestThreshold: 300,
  setupFiles: ["./vitest.setup.ts"],
  unstubEnvs: true,
  unstubGlobals: true,
  maxConcurrency: process.platform === "win32" ? 3 : 5,
};

export default defineConfig({
  test: {
    // These suites exercise real filesystem locks, fsync, and directory syncs.
    // Bound worker concurrency and give shared CI disks 15 s headroom while
    // keeping local runs strict at 5 s. Cap per-worker concurrent tests on
    // Windows so two workers do not trigger a simultaneous PowerShell 5.1 CLR
    // startup storm on 4-vCPU runners.
    ...sharedProjectConfig,
    maxWorkers: resolveVitestMaxWorkers(2),
    projects: [
      {
        test: {
          ...sharedProjectConfig,
          name: "shared",
          include: ["src/**/*.test.ts"],
          exclude: isolatedTestFiles,
          isolate: false,
        },
      },
      {
        test: {
          ...sharedProjectConfig,
          name: "isolated",
          include: isolatedTestFiles,
          isolate: true,
        },
      },
    ],
  },
});
