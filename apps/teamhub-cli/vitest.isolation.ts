import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Files that mock modules, reset modules, stub env/globals, or mutate
// process.env directly run in an isolated project so shared workers never leak
// module graphs or environment state across files.
const ISOLATION_PATTERN =
  /\bvi\.(mock|doMock|unmock|resetModules|stubEnv|stubGlobal)\(|\bprocess\.env(?:\.[A-Za-z0-9_]+|\[[^\]]+\])\s*=|\bdelete\s+process\.env(?:\.[A-Za-z0-9_]+|\[[^\]]+\])/;

export function needsTeamhubCliIsolation(source: string): boolean {
  return ISOLATION_PATTERN.test(source);
}

export interface TeamhubCliTestPartition {
  isolated: string[];
  shared: string[];
}

export function partitionTeamhubCliTestFiles(
  root: string,
): TeamhubCliTestPartition {
  const isolated: string[] = [];
  const shared: string[] = [];
  const files = globSync("src/**/*.test.ts", { cwd: root })
    .map((file) => file.replaceAll("\\", "/"))
    .sort();

  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    (needsTeamhubCliIsolation(source) ? isolated : shared).push(file);
  }
  return { isolated, shared };
}
