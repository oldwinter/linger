import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { configDefaults, defineConfig } from "vitest/config";

import { resolveVitestMaxWorkers } from "./scripts/vitest-max-workers.mjs";

export default defineConfig({
  test: {
    testTimeout: 5_000,
    maxWorkers: resolveVitestMaxWorkers(4),
    // Security fixtures require physical roots; macOS /var aliases /private/var.
    env: { TMPDIR: realpathSync(tmpdir()) },
    exclude: [
      ...configDefaults.exclude,
      ".worktrees/**",
      ".orchestrator/**",
      ".linger-runtime/**",
      ".pnpm-store/**",
    ],
  },
});
