import { realpathSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { defineConfig } from "vitest/config";

const windows = process.platform === "win32";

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
    include: ["src/**/*.test.ts"],
    // Real Windows ACL and listener checks launch PowerShell processes.
    testTimeout: windows ? 90_000 : 5_000,
    maxWorkers: resolveVitestMaxWorkers(windows ? 2 : 6),
    // macOS can return a symlinked temporary directory.
    env: windows ? {} : { TMPDIR: realpathSync(tmpdir()) },
    ...(windows
      ? {
          globalSetup: ["./test/windows-global-setup.ts"],
          setupFiles: ["./test/windows-setup.ts"],
        }
      : {}),
  },
});
