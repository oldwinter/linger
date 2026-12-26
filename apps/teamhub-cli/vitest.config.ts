import { defineConfig } from "vitest/config";

const mockedTestFiles = [
  "src/connector-behavior.test.ts",
  "src/cli.errors.test.ts",
  "src/business-routes.test.ts",
  "src/files/host-file-system.test.ts",
  "src/files/teamhub-workspace-files.test.ts",
];

const sharedProjectConfig = {
  testTimeout: process.env.CI ? 15_000 : 5_000,
  pool: "forks" as const,
  retry: 0,
  slowTestThreshold: 300,
  setupFiles: ["./vitest.setup.ts"],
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
    maxWorkers: process.env.CI ? 2 : 4,
    projects: [
      {
        test: {
          ...sharedProjectConfig,
          name: "shared",
          include: ["src/**/*.test.ts"],
          exclude: mockedTestFiles,
          isolate: false,
        },
      },
      {
        test: {
          ...sharedProjectConfig,
          name: "isolated",
          include: mockedTestFiles,
          isolate: true,
        },
      },
    ],
  },
});
