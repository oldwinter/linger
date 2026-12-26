export type AirgapEnforcementStatus = "active" | "inactive" | "unreachable";

export interface AirgapEnforcementSnapshot {
  readonly desktop?: AirgapEnforcementStatus;
  readonly daemon?: AirgapEnforcementStatus;
  readonly teamhub: AirgapEnforcementStatus;
  readonly nodeServices: AirgapEnforcementStatus;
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
