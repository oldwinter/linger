import path from "node:path";

export type LoraBackendKind = "mlx" | "unsloth_peft";

export type DatasetFormat = "sft" | "dpo";

export type ThermalState = "nominal" | "fair" | "serious" | "critical";

export type PowerSourceState = "ac" | "battery" | "unknown";

const REMOTE_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Validates that a filesystem path used by LoRA Forge is strictly local,
 * free of null bytes and traversal segments, and contained within an optional
 * allowed root directory.
 */
export function validateLocalForgePath(
  rawPath: string,
  label: string,
  allowedRootDir?: string,
): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (trimmed.includes("\0")) {
    throw new Error(`${label} contains an illegal null byte`);
  }
  if (REMOTE_SCHEME_PATTERN.test(trimmed)) {
    throw new Error(
      `${label} must be a local filesystem path, not a remote URL`,
    );
  }
  const segments = trimmed.split(/[/\\]+/u);
  if (segments.includes("..")) {
    throw new Error(
      `${label} must not contain parent-directory traversal ("..")`,
    );
  }

  const resolved = path.resolve(trimmed);
  if (allowedRootDir !== undefined) {
    const resolvedRoot = path.resolve(allowedRootDir);
    const relative = path.relative(resolvedRoot, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(
        `${label} ("${resolved}") escapes allowed root "${resolvedRoot}"`,
      );
    }
  }
  return resolved;
}

/**
 * Validates that any inference endpoint URL used by LoRA Forge sandbox runs is
 * strictly local loopback (never remote).
 */
export function assertLoopbackForgeUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid loopback forge URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Loopback forge endpoint must use http or https, got ${parsed.protocol}`,
    );
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `LoRA Forge refuses non-loopback endpoint host "${parsed.hostname}"`,
    );
  }
  return parsed;
}
