import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

import { resolveVitestMaxWorkers } from "../../scripts/vitest-max-workers.mjs";
import { partitionTeamhubCliTestFiles } from "./vitest.isolation.js";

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
