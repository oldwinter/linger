export const DEVICE_AUDIT_RETENTION_DAYS = 30;
export const DEVICE_AUDIT_MAX_ENTRIES = 500;
export const DEVICE_AUDIT_MAX_LABEL_CHARS = 80;
export const DEVICE_INACTIVITY_AUTO_REVOKE_DAYS = 90;
export const DEVICE_INACTIVITY_WARNING_LEAD_DAYS = 7;

export const DEVICE_AUDIT_IPC = {
  deviceAuditGet: "device-audit.get",
  deviceAuditSweep: "device-audit.sweep",
  deviceAuditPreviewRelayImpact: "device-audit.preview-relay-impact",
} as const;

export type DeviceAuditEventType =
  | "device_paired"
  | "device_connected"
  | "device_disconnected"
  | "device_revoked_manual"
  | "device_revoked_inactive_90d"
  | "relay_switched"
  | "relay_disabled"
  | "relay_removed";

export type DeviceAuditOutcome = "ok" | "blocked" | "warning";

export type DeviceAuditFailureCode =
  | "hostOnly"
  | "invalid"
  | "relay_not_found"
  | "unavailable";

export interface DeviceAuditEntry {
  readonly id: string;
  readonly occurredAt: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly eventType: DeviceAuditEventType;
  readonly outcome: DeviceAuditOutcome;
  readonly relayLabel?: string;
  readonly inactiveDays?: number;
}

export interface DeviceInactivityStatus {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly connected: boolean;
  readonly route?: string;
  readonly relayId?: string;
  readonly relayLabel?: string;
  readonly lastActiveAt: string;
  readonly inactiveDays: number;
  readonly warning: boolean;
  readonly daysUntilAutoRevoke: number;
}

export interface DeviceAuditSnapshot {
  readonly retentionDays: number;
  readonly maxEntries: number;
  readonly inactivityAutoRevokeDays: number;
  readonly inactivityWarningLeadDays: number;
  readonly devices: readonly DeviceInactivityStatus[];
  readonly entries: readonly DeviceAuditEntry[];
}

export interface AffectedRelayDevice {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly connectedViaRelay: boolean;
  readonly remoteOnlyRisk: boolean;
}

export interface RelayImpactPreview {
  readonly relayId: string;
  readonly relayLabel: string;
  readonly action: "disable" | "remove";
  readonly remainingEnabledRelays: number;
  readonly wouldLeaveNoEnabledRelays: boolean;
  readonly connectedViaRelayCount: number;
  readonly affectedCount: number;
  readonly affectedDevices: readonly AffectedRelayDevice[];
}

export interface RelayImpactPreviewInput {
  readonly relayId: string;
  readonly action: "disable" | "remove";
}

export type DeviceAuditResult =
  | { readonly ok: true; readonly snapshot: DeviceAuditSnapshot }
  | { readonly ok: false; readonly reason: DeviceAuditFailureCode };

export type DeviceAuditSweepResult =
  | {
      readonly ok: true;
      readonly snapshot: DeviceAuditSnapshot;
      readonly revokedCount: number;
    }
  | { readonly ok: false; readonly reason: DeviceAuditFailureCode };

export type RelayImpactResult =
  | { readonly ok: true; readonly preview: RelayImpactPreview }
  | { readonly ok: false; readonly reason: DeviceAuditFailureCode };

export interface DesktopDeviceAuditApi {
  get(): Promise<DeviceAuditResult>;
  sweep(): Promise<DeviceAuditSweepResult>;
  previewRelayImpact(
    input: RelayImpactPreviewInput,
  ): Promise<RelayImpactResult>;
}

export interface DeviceAuditPreloadInvoker {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}

// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\x00-\x1f\x7f]/u;
const WINDOWS_PATH_RE =
  /(?:^|[\s"'([])(?:[a-zA-Z]:[\\/]|\\\\[a-zA-Z0-9._-]+\\)/u;
const POSIX_ABS_PATH_RE =
  /(?:^|[\s"'([])(?:\/(?:Users|home|etc|var|tmp|root|opt|private|usr|bin|sbin|System|Library|Volumes|proc|sys|dev)(?:\/|$)|~\/\S+)/u;
const URL_SCHEME_RE = /\b(?:https?|wss?|file|ssh|ftp):\/\//iu;
const SECRET_TOKEN_RE =
  /(?:\bbearer\s+\S+|\bbasic\s+\S+|\bauthorization\s*:|\b(?:token|secret|password|passwd|api_?key|access_key)\s*[=:]\s*\S+|\bsk-[a-z0-9_-]{8,}|\bgh[po]_[a-z0-9]{8,}|\bgithub_pat_[a-z0-9_]{8,}|\bxox[baprs]-[a-z0-9-]{8,}|\beyJ[a-zA-Z0-9_-]{6,}\.[a-zA-Z0-9_-]{6,})/iu;
const SHELL_SNIPPET_RE =
  /(?:&&|\|\||;\s*\S|\$\(|`|(?:^|\s)(?:curl|wget|bash|sh|zsh|powershell|cmd\.exe|rm\s+-rf|sudo)\s+)/u;

export function isSafeDeviceAuditLabel(raw: string): boolean {
  if (raw === "") return true;
  if (CTRL_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if ([...trimmed].length > DEVICE_AUDIT_MAX_LABEL_CHARS) return false;
  if (trimmed.startsWith("/") || /[?#]/u.test(trimmed)) return false;
  return !(
    WINDOWS_PATH_RE.test(trimmed) ||
    POSIX_ABS_PATH_RE.test(trimmed) ||
    URL_SCHEME_RE.test(trimmed) ||
    SECRET_TOKEN_RE.test(trimmed) ||
    SHELL_SNIPPET_RE.test(trimmed)
  );
}

export function createDeviceAuditPreloadApi(
  invoker: DeviceAuditPreloadInvoker,
): DesktopDeviceAuditApi {
  return {
    get: () =>
      invoker.invoke(
        DEVICE_AUDIT_IPC.deviceAuditGet,
      ) as Promise<DeviceAuditResult>,
    sweep: () =>
      invoker.invoke(
        DEVICE_AUDIT_IPC.deviceAuditSweep,
      ) as Promise<DeviceAuditSweepResult>,
    previewRelayImpact: (input) =>
      invoker.invoke(
        DEVICE_AUDIT_IPC.deviceAuditPreviewRelayImpact,
        input,
      ) as Promise<RelayImpactResult>,
  };
}
