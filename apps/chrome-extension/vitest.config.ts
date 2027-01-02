import { defineConfig } from "vitest/config";

import { resolveVitestMaxWorkers } from "../../scripts/vitest-max-workers.mjs";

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
