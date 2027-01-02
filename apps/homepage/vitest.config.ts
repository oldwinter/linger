import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

import { resolveVitestMaxWorkers } from "../../scripts/vitest-max-workers.mjs";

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
