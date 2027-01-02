import { defineConfig } from "vitest/config";

import { resolveVitestMaxWorkers } from "../../scripts/vitest-max-workers.mjs";

export default defineConfig({
  test: {
    testTimeout: 5_000,
    environment: "jsdom",
    maxWorkers: resolveVitestMaxWorkers(undefined),
    include: ["src/**/*.test.ts"],
  },
});
