import os from "node:os";
import path from "node:path";

import {
  isAirgapEnvEnabled,
  isAirgapPermittedUrl,
} from "@linger/service-kit/airgap";
import {
  airgapStatePathForHome,
  readAirgapStateFileSync,
} from "@linger/service-kit/airgap-state";

let airgapEnvOverrideForTest: NodeJS.ProcessEnv | undefined;

/** Test-only override to avoid mutating `process.env` at runtime. */
export function setVoiceAirgapEnvOverrideForTest(
  env: NodeJS.ProcessEnv | undefined,
): void {
  airgapEnvOverrideForTest = env;
}

/**
 * Checks whether Air-Gapped Mode is currently enabled via environment variable
 * or the atomic `<LINGER_HOME>/airgap-state.json` state file. Reading the tiny
 * state file on new cloud session opens ensures zero-restart enforcement in
 * isolated voice worker child processes.
 */
export function isVoiceAirgapEnabled(
  env: NodeJS.ProcessEnv = airgapEnvOverrideForTest ?? process.env,
): boolean {
  if (isAirgapEnvEnabled(env)) {
    return true;
  }
  const home = env.LINGER_HOME?.trim() || path.join(os.homedir(), ".linger");
  const statePath = airgapStatePathForHome(home);
  const disk = readAirgapStateFileSync(statePath);
  return disk?.enabled === true;
}

/**
 * Returns true when Air-Gapped Mode is active and `rawUrl` targets a
 * non-loopback destination.
 */
export function isVoiceAirgapBlockedUrl(
  rawUrl: string,
  env: NodeJS.ProcessEnv = airgapEnvOverrideForTest ?? process.env,
): boolean {
  if (!isVoiceAirgapEnabled(env)) {
    return false;
  }
  return !isAirgapPermittedUrl(rawUrl);
}
