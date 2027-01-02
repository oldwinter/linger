export const DEVICE_AUDIT_RETENTION_DAYS = 30;
export const DEVICE_AUDIT_MAX_ENTRIES = 500;
export const DEVICE_INACTIVITY_AUTO_REVOKE_DAYS = 90;
export const DEVICE_INACTIVITY_WARNING_LEAD_DAYS = 7;
export const DEVICE_INACTIVITY_WARNING_THRESHOLD_DAYS =
  DEVICE_INACTIVITY_AUTO_REVOKE_DAYS - DEVICE_INACTIVITY_WARNING_LEAD_DAYS;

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

export interface DesktopDeviceAuditBridge {
  get(): Promise<DeviceAuditResult>;
  sweep(): Promise<DeviceAuditSweepResult>;
  previewRelayImpact(input: {
    readonly relayId: string;
    readonly action: "disable" | "remove";
  }): Promise<RelayImpactResult>;
}

export interface PairedDeviceLite {
  readonly id: string;
  readonly name: string;
  readonly connected?: boolean;
  readonly pending?: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function deviceAuditQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "device-audit-lingerx"] as const;
}

function isDeviceAuditBridge(
  value: unknown,
): value is DesktopDeviceAuditBridge {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.get === "function" &&
    typeof candidate.sweep === "function" &&
    typeof candidate.previewRelayImpact === "function"
  );
}

export function getDeviceAuditDesktopBridge():
  | DesktopDeviceAuditBridge
  | undefined {
  if (typeof window === "undefined" || !("lingerDesktop" in window)) {
    return undefined;
  }
  const desktop: unknown = Reflect.get(window, "lingerDesktop");
  if (typeof desktop !== "object" || desktop === null) return undefined;
  const bridge: unknown = Reflect.get(desktop, "deviceAudit");
  return isDeviceAuditBridge(bridge) ? bridge : undefined;
}

/**
 * Evaluates 90-day inactivity state from device timestamps (falling back to
 * pairedAt when lastSeenAt is unset or earlier). Matches the TeamHub Go cutoff:
 *   - 0..82 days inactive -> healthy (warning = false)
 *   - 83..89 days inactive -> warning = true, daysUntilAutoRevoke in 1..7
 *   - >= 90 days inactive -> daysUntilAutoRevoke = 0, warning = false (expired)
 */
export function evaluateLocalInactivity(
  deviceId: string,
  deviceName: string,
  lastSeenAt: string | undefined,
  pairedAt: string | undefined,
  connected: boolean,
  nowMs: number = Date.now(),
): DeviceInactivityStatus | null {
  const seenMs = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN;
  const pairedMs = pairedAt ? Date.parse(pairedAt) : Number.NaN;
  let effectiveMs = Number.NaN;
  if (
    Number.isFinite(seenMs) &&
    (!Number.isFinite(pairedMs) || seenMs >= pairedMs)
  ) {
    effectiveMs = seenMs;
  } else if (Number.isFinite(pairedMs)) {
    effectiveMs = pairedMs;
  }
  if (!Number.isFinite(effectiveMs)) return null;

  const elapsedMs = Math.max(0, nowMs - effectiveMs);
  const inactiveDays = Math.floor(elapsedMs / DAY_MS);
  if (inactiveDays >= DEVICE_INACTIVITY_AUTO_REVOKE_DAYS) {
    return {
      deviceId,
      deviceName,
      connected,
      lastActiveAt: new Date(effectiveMs).toISOString(),
      inactiveDays,
      warning: false,
      daysUntilAutoRevoke: 0,
    };
  }
  return {
    deviceId,
    deviceName,
    connected,
    lastActiveAt: new Date(effectiveMs).toISOString(),
    inactiveDays,
    warning: inactiveDays >= DEVICE_INACTIVITY_WARNING_THRESHOLD_DAYS,
    daysUntilAutoRevoke: DEVICE_INACTIVITY_AUTO_REVOKE_DAYS - inactiveDays,
  };
}

/**
 * Computes a local fallback offline-device impact preview when the Desktop
 * impact preview bridge is unavailable or still loading.
 */
export function computeFallbackRelayImpact(params: {
  readonly relayId: string;
  readonly relayLabel: string;
  readonly relayEnabled: boolean;
  readonly remainingEnabledRelays: number;
  readonly action: "disable" | "remove";
  readonly pairedDevices: readonly PairedDeviceLite[];
  readonly auditDevices?: readonly DeviceInactivityStatus[];
}): RelayImpactPreview {
  const wouldLeaveNoEnabledRelays =
    params.relayEnabled && params.remainingEnabledRelays === 0;
  const auditById = new Map<string, DeviceInactivityStatus>();
  for (const dev of params.auditDevices ?? []) {
    auditById.set(dev.deviceId, dev);
  }
  const affected: AffectedRelayDevice[] = [];
  let connectedViaRelayCount = 0;

  for (const dev of params.pairedDevices) {
    if (dev.pending) continue;
    const audit = auditById.get(dev.id);
    const connectedViaRelay =
      audit?.route === "relay" && audit.relayId === params.relayId;
    const onLan = audit?.route === "lan";
    const remoteOnlyRisk = wouldLeaveNoEnabledRelays && !onLan;
    if (!connectedViaRelay && !remoteOnlyRisk) continue;
    if (connectedViaRelay) connectedViaRelayCount += 1;
    affected.push({
      deviceId: dev.id,
      deviceName: dev.name || dev.id,
      connectedViaRelay,
      remoteOnlyRisk,
    });
  }

  return {
    relayId: params.relayId,
    relayLabel: params.relayLabel,
    action: params.action,
    remainingEnabledRelays: params.remainingEnabledRelays,
    wouldLeaveNoEnabledRelays,
    connectedViaRelayCount,
    affectedCount: affected.length,
    affectedDevices: affected,
  };
}
