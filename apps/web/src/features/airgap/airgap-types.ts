import { isRecord } from "@linger/service-kit";

export type AirgapEnforcementStatus = "active" | "inactive" | "unreachable";

export interface AirgapEnforcementSnapshot {
  readonly desktop?: AirgapEnforcementStatus;
  readonly daemon?: AirgapEnforcementStatus;
  readonly teamhub: AirgapEnforcementStatus;
  readonly nodeServices: AirgapEnforcementStatus;
}

export interface NormalizeAirgapEnforcementOptions {
  /**
   * Desktop IPC manages desktop and daemon processes alongside TeamHub and
   * Node Services, so missing or malformed entries degrade to `"unreachable"`
   * instead of being omitted.
   */
  readonly includeDesktopProcesses?: boolean;
}

export interface AirgapSyncHandlers {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly busy: boolean;
  readonly error?: string | null;
  readonly orgPolicyLocked?: boolean;
  readonly updatedAt?: string;
  readonly source?: string;
  readonly blockedCount: number;
  readonly enforcement: AirgapEnforcementSnapshot;
  readonly setEnabled: (enabled: boolean, source?: string) => Promise<void>;
  readonly refresh: () => Promise<void>;
}

export interface AirgapRuntimeState extends AirgapSyncHandlers {
  readonly error?: string | null;
  readonly orgPolicyLocked: boolean;
  readonly hasUnreachableProcess: boolean;
  readonly toggle: (source?: string) => Promise<void>;
}

export function isAirgapEnforcementStatus(
  value: unknown,
): value is AirgapEnforcementStatus {
  return value === "active" || value === "inactive" || value === "unreachable";
}

function normalizeAirgapEnforcementStatus(
  value: unknown,
): AirgapEnforcementStatus {
  return isAirgapEnforcementStatus(value) ? value : "unreachable";
}

export function normalizeAirgapBlockedCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

export function normalizeAirgapEnforcement(
  raw: unknown,
  options?: NormalizeAirgapEnforcementOptions,
): AirgapEnforcementSnapshot {
  const includeDesktop = options?.includeDesktopProcesses === true;
  const record = isRecord(raw) ? raw : undefined;

  const desktop =
    includeDesktop || (record !== undefined && record.desktop !== undefined)
      ? normalizeAirgapEnforcementStatus(record?.desktop)
      : undefined;
  const daemon =
    includeDesktop || (record !== undefined && record.daemon !== undefined)
      ? normalizeAirgapEnforcementStatus(record?.daemon)
      : undefined;

  const rawNodeServices =
    record?.nodeServices !== undefined
      ? record.nodeServices
      : record?.node_services;

  return {
    ...(desktop !== undefined ? { desktop } : {}),
    ...(daemon !== undefined ? { daemon } : {}),
    // Missing or malformed enforcement metadata cannot attest that a process
    // is enforcing the policy, so degrade fail-closed to "unreachable".
    teamhub: normalizeAirgapEnforcementStatus(record?.teamhub),
    nodeServices: normalizeAirgapEnforcementStatus(rawNodeServices),
  };
}

export function normalizeAirgapPatch(
  raw: unknown,
  options?: NormalizeAirgapEnforcementOptions,
): Partial<AirgapSyncHandlers> {
  const enforcement = normalizeAirgapEnforcement(
    isRecord(raw) ? raw.enforcement : null,
    options,
  );
  if (!isRecord(raw)) {
    return { available: true, enforcement };
  }
  const rawUpdatedAt =
    raw.updatedAt !== undefined ? raw.updatedAt : raw.updated_at;
  const rawBlockedCount =
    raw.blockedCount !== undefined ? raw.blockedCount : raw.blocked_count;
  return {
    available: true,
    ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
    updatedAt: typeof rawUpdatedAt === "string" ? rawUpdatedAt : undefined,
    source: typeof raw.source === "string" ? raw.source : undefined,
    blockedCount: normalizeAirgapBlockedCount(rawBlockedCount),
    enforcement,
  };
}

export function defaultEnforcement(
  enabled: boolean,
): AirgapEnforcementSnapshot {
  const status: AirgapEnforcementStatus = enabled ? "active" : "inactive";
  return {
    desktop: status,
    daemon: status,
    teamhub: status,
    nodeServices: status,
  };
}
