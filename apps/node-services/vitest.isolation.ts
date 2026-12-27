import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

// In Vitest 4, module mocks and evaluated-module caches reset only when
// `isolate: true`. Any file that mocks modules, resets modules, stubs env or
// globals, or mutates `process.env` directly runs in a dedicated isolated
// project so shared workers never leak module or env state across files.
const ISOLATION_PATTERN =
  /\bvi\.(mock|doMock|unmock|resetModules|stubEnv|stubGlobal)\(|\bprocess\.env(?:\.[A-Za-z0-9_]+|\[[^\]]+\])\s*=(?!=)|\bdelete\s+process\.env(?:\.[A-Za-z0-9_]+|\[[^\]]+\])/;

export const AGENT_PROCESS_TEST =
  "tests/agent/executor/agent-manager-process.test.ts";

export function needsNodeServicesIsolation(source: string): boolean {
  return ISOLATION_PATTERN.test(source);
}

export interface NodeServicesProjectPartition {
  isolated: string[];
  shared: string[];
}

export interface NodeServicesTestPartitions {
  roles: NodeServicesProjectPartition;
  agent: NodeServicesProjectPartition;
  document: NodeServicesProjectPartition;
}

export function partitionNodeServicesTestFiles(
  root: string,
): NodeServicesTestPartitions {
  const roles: NodeServicesProjectPartition = { isolated: [], shared: [] };
  const agent: NodeServicesProjectPartition = { isolated: [], shared: [] };
  const document: NodeServicesProjectPartition = { isolated: [], shared: [] };

  const files = [
    ...globSync("tests/**/*.test.ts", { cwd: root }),
    ...globSync("src/**/*.test.ts", { cwd: root }),
  ]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file !== AGENT_PROCESS_TEST)
    .sort();

  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    const bucket = file.startsWith("tests/agent/")
      ? agent
      : file.startsWith("tests/document/")
        ? document
        : roles;
    (needsNodeServicesIsolation(source) ? bucket.isolated : bucket.shared).push(
      file,
    );
  }

  return { roles, agent, document };
}
