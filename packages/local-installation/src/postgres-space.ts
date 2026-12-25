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
  return space?.bavail === 0;
}

export function isDiskFullError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOSPC";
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
