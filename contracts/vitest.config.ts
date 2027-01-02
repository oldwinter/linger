import { defineConfig } from "vitest/config";

import { resolveVitestMaxWorkers } from "../scripts/vitest-max-workers.mjs";

export default defineConfig({
  test: {
    testTimeout: 5_000,
    globals: true,
    maxWorkers: resolveVitestMaxWorkers(undefined),
    include: ["contracts/tests/**/*.contract.test.ts"],
  },
});
