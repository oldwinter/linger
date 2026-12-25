import { lstat, statfs } from "node:fs/promises";
import path from "node:path";
import type { InstallOutcome } from "./events.js";

// PostgreSQL expands %e to SQLSTATE, independently of lc_messages.
export const POSTGRES_LOG_PREFIX = "[linger-pg:%e] %m [%p] ";
export const POSTGRES_DISK_FULL = "postgres.disk-full";

export async function postgresSpaceBlocked(root: string): Promise<boolean> {
  const marker = path.join(root, "native", "processes", POSTGRES_DISK_FULL);
  const info = await lstat(marker).catch(() => undefined);
  if (info?.isFile() && info.size === 0) return true;
  // The volume may be too full even to rename the supervisor's marker.
  const space = await statfs(root).catch(() => undefined);
  return (
    !!space && (space.bavail === 0 || (space.files > 0 && space.ffree === 0))
  );
}

export function isDiskFullError(error: unknown): boolean {
  for (
    let depth = 0;
    depth < 5 && error && typeof error === "object";
    depth++
  ) {
    if ("code" in error && error.code === "ENOSPC") return true;
    error = "cause" in error ? error.cause : undefined;
  }
  return false;
}

export function diskFullOutcome() {
  return {
    code: 1,
    state: "failed",
    message:
      "Local service paused because the disk is full. Free up some disk space, then restart the local service.",
    details: { code: "LOCAL_DISK_FULL", causeCode: "ENOSPC" },
  } as const satisfies InstallOutcome;
}
