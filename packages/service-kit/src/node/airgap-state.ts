/**
 * Node-only atomic persistence for `<LINGER_HOME>/airgap-state.json`, matching
 * Go's `packages/secguard-go/airgap` file format and 0600 permissions.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  AIRGAP_STATE_FILENAME,
  parseAirgapStateFile,
  type AirgapStateFile,
} from "../airgap.js";

export function airgapStatePathForHome(
  homeDir: string | undefined,
): string | undefined {
  const trimmed = homeDir?.trim();
  if (!trimmed) return undefined;
  return path.join(trimmed, AIRGAP_STATE_FILENAME);
}

export function readAirgapStateFileSync(
  filePath: string | undefined,
): AirgapStateFile | undefined {
  if (!filePath?.trim()) return undefined;
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "ENOENT") {
      return undefined;
    }
    return {
      version: 1,
      enabled: true,
      updatedAt: new Date().toISOString(),
      source: "corrupt_state_fail_closed",
    };
  }
  const parsed = parseAirgapStateFile(raw);
  if (!parsed) {
    // An existing but corrupt or truncated state file fails closed.
    return {
      version: 1,
      enabled: true,
      updatedAt: new Date().toISOString(),
      source: "corrupt_state_fail_closed",
    };
  }
  return parsed;
}

export function writeAirgapStateFileAtomicSync(
  filePath: string,
  state: AirgapStateFile,
): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(
    {
      version: 1,
      enabled: state.enabled,
      ...(state.updatedAt ? { updatedAt: state.updatedAt } : {}),
      ...(state.source ? { source: state.source } : {}),
    },
    null,
    2,
  )}\n`;
  const tmpPath = path.join(
    dir,
    `.${AIRGAP_STATE_FILENAME}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}
