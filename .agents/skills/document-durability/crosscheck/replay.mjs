#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runCrosscheckSkillCli } from "../../../../scripts/formal/crosscheck-runner.mjs";

const manifestPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "manifest.json",
);

try {
  process.exitCode = await runCrosscheckSkillCli({ manifestPath });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
