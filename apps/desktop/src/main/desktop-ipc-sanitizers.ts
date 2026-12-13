import os from "node:os";

import { homeRedactor } from "./diagnostics.js";
import { redactDiagnostics } from "./diagnostics-redaction.js";

const FORBIDDEN_OBJECT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const MAX_IPC_ERROR_CHARS = 500;
const MAX_INSPECT_DEPTH = 6;

export function hasForbiddenObjectKeys(value: unknown, depth = 0): boolean {
  if (depth > MAX_INSPECT_DEPTH) return true;
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenObjectKeys(item, depth + 1));
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) return true;
    if (
      hasForbiddenObjectKeys((value as Record<string, unknown>)[key], depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

export function sanitizeErrorForRenderer(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const withoutHome = homeRedactor(os.homedir());
  const redacted = withoutHome(redactDiagnostics(raw)).trim();
  if (!redacted) return "Operation failed";
  return redacted.length > MAX_IPC_ERROR_CHARS
    ? `${redacted.slice(0, MAX_IPC_ERROR_CHARS - 3)}...`
    : redacted;
}

export function rejectForbiddenKeys(value: unknown): unknown {
  if (hasForbiddenObjectKeys(value)) {
    throw new Error("Invalid IPC payload");
  }
  return value;
}
