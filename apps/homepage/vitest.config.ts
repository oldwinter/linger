import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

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

function rawScriptImportPlugin() {
  return {
    name: "lingerx-homepage-raw-scripts",
    load(id: string) {
      if (id.endsWith(".sh") || id.endsWith(".ps1")) {
        const text = readFileSync(id, "utf8");
        return `export default ${JSON.stringify(text)};`;
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [rawScriptImportPlugin()],
  test: {
    include: ["src/**/*.test.ts"],
    testTimeout: 10_000,
    maxWorkers: resolveVitestMaxWorkers(undefined),
  },
});
