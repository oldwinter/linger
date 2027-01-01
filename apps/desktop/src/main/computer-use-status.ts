import type {
  ComputerUseApp,
  ExternalForegroundLeaseStatus,
} from "./modules.js";

export function parseComputerUseApps(raw: unknown): ComputerUseApp[] {
  if (!Array.isArray(raw)) return [];
  const apps: ComputerUseApp[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const bundleId =
      typeof record.bundle_id === "string" ? record.bundle_id.trim() : "";
    const pid =
      typeof record.pid === "number" && Number.isFinite(record.pid)
        ? Math.trunc(record.pid)
        : 0;
    const rawName =
      typeof record.app_name === "string" ? record.app_name.trim() : "";
    const appName = rawName || bundleId || (pid > 0 ? `PID ${pid}` : "");
    if (!appName && !bundleId && pid <= 0) continue;
    const windowIds = Array.isArray(record.window_ids)
      ? record.window_ids
          .filter(
            (id): id is number =>
              typeof id === "number" && Number.isFinite(id) && id > 0,
          )
          .map((id) => Math.trunc(id))
      : [];
    apps.push({ bundleId, appName, pid, windowIds });
  }
  return apps;
}

export function sameComputerUseApps(
  left: readonly ComputerUseApp[],
  right: readonly ComputerUseApp[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.bundleId !== b.bundleId ||
      a.appName !== b.appName ||
      a.pid !== b.pid ||
      a.windowIds.length !== b.windowIds.length
    ) {
      return false;
    }
    for (let j = 0; j < a.windowIds.length; j++) {
      if (a.windowIds[j] !== b.windowIds[j]) return false;
    }
  }
  return true;
}

export function parseForegroundLease(
  raw: unknown,
): ExternalForegroundLeaseStatus | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (record.active !== true) return undefined;
  const holderId =
    typeof record.holder_id === "string" ? record.holder_id.trim() : "";
  if (!holderId) return undefined;
  const ownerKind =
    typeof record.owner_kind === "string" && record.owner_kind.trim()
      ? record.owner_kind.trim()
      : "skydive";
  const mode =
    typeof record.mode === "string" && record.mode.trim()
      ? record.mode.trim()
      : "drive";
  const deferLocalUnifiedMemory = record.defer_local_unified_memory === true;
  const expiresAt =
    typeof record.expires_at === "string" && record.expires_at.trim()
      ? record.expires_at.trim()
      : undefined;
  return {
    active: true,
    holderId,
    ownerKind,
    mode,
    deferLocalUnifiedMemory,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

export function sameForegroundLease(
  left: ExternalForegroundLeaseStatus | undefined,
  right: ExternalForegroundLeaseStatus | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (
    left.active === right.active &&
    left.holderId === right.holderId &&
    left.ownerKind === right.ownerKind &&
    left.mode === right.mode &&
    left.deferLocalUnifiedMemory === right.deferLocalUnifiedMemory &&
    left.expiresAt === right.expiresAt
  );
}
