export const DEVICE_AUDIT_RETENTION_DAYS = 30;
export const DEVICE_AUDIT_MAX_ENTRIES = 500;
export const DEVICE_AUDIT_MAX_LABEL_CHARS = 32;
export const DEVICE_AUDIT_MAX_LABEL_TOKENS = 4;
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

const DEVICE_AUDIT_MAX_ASCII_TOKEN_RUN = 19;
const DEVICE_AUDIT_MAX_CJK_RUN = 12;
const DEVICE_AUDIT_MAX_TOTAL_CJK = 14;

// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\x00-\x1f\x7f]/u;
const ALPHANUM_CHAR_RE = /^[\p{L}\p{N}]$/u;
const SUB_SEP_CHAR_RE = /^[-_()\uFF08\uFF09]$/u;
const ASCII_TOKEN_CHAR_RE = /^[A-Za-z0-9_-]$/;
const CJK_CHAR_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const SECRET_PREFIX_RE =
  /\b(?:sk[-_][a-z0-9_-]{6,}|(?:pk|rk)_(?:live|test)_[a-z0-9_-]{6,}|gh[pousr]_[a-z0-9]{8,}|github_pat_[a-z0-9_]{8,}|xox[baprs]-[a-z0-9-]{8,}|eyj[a-z0-9_-]{6,}|akia[a-z0-9]{12,})/iu;
const FORBIDDEN_LABEL_COMPOUNDS = new Set([
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "api_key",
  "access_key",
  "secret_key",
  "private_key",
  "auth_token",
  "session_token",
  "refresh_token",
  "ssh_key",
  "authorized_keys",
]);
const FORBIDDEN_LABEL_KEYWORDS = new Set([
  "password",
  "passwd",
  "secret",
  "token",
  "bearer",
  "apikey",
  "ssh",
  "shadow",
  "credential",
  "credentials",
  "privatekey",
  "authorization",
  "cookie",
  "jwt",
  "oauth",
  "ed25519",
]);
const FORBIDDEN_LABEL_LEAD_COMMANDS = new Set([
  "curl",
  "wget",
  "bash",
  "sh",
  "zsh",
  "powershell",
  "sudo",
  "rm",
]);

export function isSafeDeviceAuditLabel(raw: string): boolean {
  if (raw === "") return true;
  if (CTRL_RE.test(raw)) return false;
  const trimmed = raw.replace(/^ +| +$/gu, "");
  if (trimmed === "") return false;
  const chars = [...trimmed];
  if (chars.length > DEVICE_AUDIT_MAX_LABEL_CHARS) return false;

  let hasAlphaNum = false;
  let prevSpace = false;
  let asciiRun = 0;
  let cjkRun = 0;
  let totalCJK = 0;

  for (const ch of chars) {
    if (ch === " ") {
      if (prevSpace) return false;
      prevSpace = true;
      asciiRun = 0;
      cjkRun = 0;
      continue;
    }
    prevSpace = false;
    const isAlphaNum = ALPHANUM_CHAR_RE.test(ch);
    if (!isAlphaNum && !SUB_SEP_CHAR_RE.test(ch)) {
      return false;
    }
    if (isAlphaNum) hasAlphaNum = true;

    if (ASCII_TOKEN_CHAR_RE.test(ch)) {
      asciiRun += 1;
      if (asciiRun > DEVICE_AUDIT_MAX_ASCII_TOKEN_RUN) return false;
    } else {
      asciiRun = 0;
    }
    if (CJK_CHAR_RE.test(ch)) {
      cjkRun += 1;
      totalCJK += 1;
      if (
        cjkRun > DEVICE_AUDIT_MAX_CJK_RUN ||
        totalCJK > DEVICE_AUDIT_MAX_TOTAL_CJK
      ) {
        return false;
      }
    } else {
      cjkRun = 0;
    }
  }
  if (!hasAlphaNum) return false;

  const tokens = trimmed.split(" ");
  if (tokens.length > DEVICE_AUDIT_MAX_LABEL_TOKENS) return false;
  if (SECRET_PREFIX_RE.test(trimmed)) return false;

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx] ?? "";
    const stripped = tok.replace(/^[()\uFF08\uFF09]+|[()\uFF08\uFF09]+$/gu, "");
    const compound = stripped.toLowerCase().replaceAll("-", "_");
    if (FORBIDDEN_LABEL_COMPOUNDS.has(compound)) return false;

    const subs = tok.split(/[-_()\uFF08\uFF09]+/u).filter(Boolean);
    for (let i = 0; i < subs.length; i += 1) {
      const sub = (subs[i] ?? "").toLowerCase();
      if (FORBIDDEN_LABEL_KEYWORDS.has(sub)) return false;
      if (
        idx === 0 &&
        tokens.length >= 2 &&
        i === 0 &&
        FORBIDDEN_LABEL_LEAD_COMMANDS.has(sub)
      ) {
        return false;
      }
      if (i + 1 < subs.length) {
        const pair = `${sub}_${(subs[i + 1] ?? "").toLowerCase()}`;
        if (FORBIDDEN_LABEL_COMPOUNDS.has(pair)) return false;
      }
    }
  }
  return true;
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
