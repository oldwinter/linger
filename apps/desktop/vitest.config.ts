import { defineConfig } from "vitest/config";

const isCi = /^(?:1|true)$/i.test((process.env.CI ?? "").trim());

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/test/wait-for-interval.ts"],
    pool: "forks",
    // Cap fork workers so 4-vCPU CI runners keep 1 vCPU free for the Vitest
    // coordinator and loopback HTTP timing checks (e.g. pocket-handoff.test.ts),
    // and high-core hosts do not spawn an uncapped fork storm across 250+ files.
    maxWorkers: isCi ? 3 : 4,
    slowTestThreshold: 300,
    testTimeout: 15_000,
  },
});
