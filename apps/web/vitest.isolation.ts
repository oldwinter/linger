import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

// A module cache shared across files makes a later file's vi.mock ineffective
// once an earlier file imported the real module, so files that mock modules
// keep a fresh module graph. Detecting them from the source at config load
// means a new mocking file can never land in a shared project by omission.
const MODULE_MOCK_PATTERN = /\bvi\.(mock|doMock|resetModules)\(/;

// Vitest only reuses a non-isolated worker when consecutive tasks match on
// project, environment name, and environment options. Grouping files by their
// declared @vitest-environment pragma (and isolating custom environment
// options) prevents worker teardown/respawn thrashing across mixed suites.
const ENV_PRAGMA_PATTERN = /^\s*\/\/\s*@vitest-environment\s+(jsdom|node)\b/m;
const ENV_OPTIONS_PRAGMA_PATTERN = /^\s*\/\/\s*@vitest-environment-options\b/m;

export function usesModuleMocks(source: string): boolean {
  return MODULE_MOCK_PATTERN.test(source);
}

export interface TestFilePartition {
  isolated: string[];
  shared: string[];
}

export interface WebTestPartitions {
  jsdom: TestFilePartition;
  node: TestFilePartition;
}

export function partitionWebTestFiles(root: string): WebTestPartitions {
  const jsdom: TestFilePartition = { isolated: [], shared: [] };
  const node: TestFilePartition = { isolated: [], shared: [] };
  const files = [
    ...globSync("src/**/*.test.ts", { cwd: root }),
    ...globSync("src/**/*.test.tsx", { cwd: root }),
  ]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.endsWith(".build.test.ts"))
    .sort();

  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    const header = source.slice(0, 512);
    const pragmaMatch = ENV_PRAGMA_PATTERN.exec(header);
    const environment =
      pragmaMatch?.[1] ?? (file.endsWith(".tsx") ? "jsdom" : "node");
    const isolated =
      usesModuleMocks(source) || ENV_OPTIONS_PRAGMA_PATTERN.test(header);
    const bucket = environment === "jsdom" ? jsdom : node;
    (isolated ? bucket.isolated : bucket.shared).push(file);
  }
  return { jsdom, node };
}
