import { defineConfig } from "vitest/config";

import { resolveVitestMaxWorkers } from "../../scripts/vitest-max-workers.mjs";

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
