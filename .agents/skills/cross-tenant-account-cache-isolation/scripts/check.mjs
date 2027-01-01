#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTlcSkillCli } from "../../../../scripts/formal/tlc-runner.mjs";

const skillDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

try {
  process.exitCode = await runTlcSkillCli({
    skillDir,
    moduleName: "CrossTenantAccountCacheIsolation",
    modelId: "cross-tenant-account-cache-isolation",
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
