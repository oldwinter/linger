import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { hugeiconsPerIconImports } from "./vitest.hugeicons-imports";
import { partitionWebTestFiles } from "./vitest.isolation";

const root = fileURLToPath(new URL(".", import.meta.url));
const { jsdom: domFiles, node: nodeFiles } = partitionWebTestFiles(root);
const domSharedTsFiles = domFiles.shared.filter((file) => file.endsWith(".ts"));
const nodeSharedTsxFiles = nodeFiles.shared.filter((file) =>
  file.endsWith(".tsx"),
);
const baseExclude = [...configDefaults.exclude, "src/**/*.build.test.ts"];

export default defineConfig({
  plugins: [react(), hugeiconsPerIconImports()],
  test: {
    // @mantine/hooks imports react-dom without declaring it as a peer dependency,
    // so Node ESM cannot resolve it from pnpm's global virtual store unless
    // Vitest transforms it through Vite's resolver.
    server: {
      deps: {
        inline: [/@blocknote\/mantine/, /@mantine\//],
      },
    },
    testTimeout: 15_000,
    hookTimeout: 15_000,
    slowTestThreshold: 300,
    setupFiles: ["src/test/setup.ts"],
    exclude: baseExclude,
    // Files sharing a worker must not see each other's stubs, spies, or env.
    unstubGlobals: true,
    unstubEnvs: true,
    restoreMocks: true,
    // Four workers leave room for the dev stack.
    maxWorkers: 4,
    // Threads share one process: about half the system CPU of forks.
    pool: "threads",
    // Logic tests skip jsdom; files with `// @vitest-environment jsdom` are
    // routed into the jsdom project at config load so every project has a
    // uniform environment and distinct sequence.groupOrder. That lets Vitest
    // reuse its 4 warm worker threads and module caches across the entire
    // shared suite instead of tearing down and respawning workers on every
    // project/environment boundary.
    projects: [
      {
        extends: true,
        test: {
          name: "jsdom",
          environment: "jsdom",
          include: ["src/**/*.test.tsx", ...domSharedTsFiles],
          exclude: [
            ...baseExclude,
            ...domFiles.isolated,
            ...nodeFiles.isolated,
            ...nodeSharedTsxFiles,
          ],
          isolate: false,
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: ["src/**/*.test.ts", ...nodeSharedTsxFiles],
          exclude: [
            ...baseExclude,
            ...nodeFiles.isolated,
            ...domFiles.isolated,
            ...domSharedTsFiles,
          ],
          isolate: false,
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: "jsdom-isolated",
          environment: "jsdom",
          include: domFiles.isolated,
          sequence: { groupOrder: 2 },
        },
      },
      {
        extends: true,
        test: {
          name: "node-isolated",
          environment: "node",
          include: nodeFiles.isolated,
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "react/jsx-dev-runtime": fileURLToPath(
        new URL("./src/test/fast-jsx-runtime.ts", import.meta.url),
      ),
      "react/jsx-runtime": fileURLToPath(
        new URL("./src/test/fast-jsx-runtime.ts", import.meta.url),
      ),
    },
    dedupe: ["react", "react-dom"],
  },
});
