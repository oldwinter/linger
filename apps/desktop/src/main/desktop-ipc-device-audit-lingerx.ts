import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import {
  DEVICE_AUDIT_IPC,
  DEVICE_AUDIT_MAX_ENTRIES,
  DEVICE_AUDIT_MAX_LABEL_CHARS,
  DEVICE_AUDIT_RETENTION_DAYS,
  DEVICE_INACTIVITY_AUTO_REVOKE_DAYS,
  DEVICE_INACTIVITY_WARNING_LEAD_DAYS,
  isSafeDeviceAuditLabel,
  type AffectedRelayDevice,
  type DeviceAuditEntry,
  type DeviceAuditFailureCode,
  type DeviceAuditResult,
  type DeviceAuditSnapshot,
  type DeviceAuditSweepResult,
  type DeviceInactivityStatus,
  type RelayImpactPreview,
  type RelayImpactResult,
} from "../shared/device-audit-lingerx.js";
import { rejectForbiddenKeys } from "./desktop-ipc-sanitizers.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const RELAY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const CONTROL_TIMEOUT_MS = 4_000;
const AUDIT_SIDECAR_FILENAME = "device-audit-lingerx.json";
const MAX_SIDECAR_BYTES = 256 * 1024;
const RETENTION_MS = DEVICE_AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const safeLabelSchema = z
  .string()
  .max(DEVICE_AUDIT_MAX_LABEL_CHARS)
  .refine(isSafeDeviceAuditLabel, "unsafe label");

const auditEventTypeSchema = z.enum([
  "device_paired",
  "device_connected",
  "device_disconnected",
  "device_revoked_manual",
  "device_revoked_inactive_90d",
  "relay_switched",
  "relay_disabled",
  "relay_removed",
]);

const auditOutcomeSchema = z.enum(["ok", "blocked", "warning"]);

const previewImpactInputSchema = z
  .object({
    relayId: z.string().trim().regex(RELAY_ID_RE),
    action: z.enum(["disable", "remove"]),
  })
  .strict();

const teamHubAuditEntrySchema = z
  .object({
    id: z.string().regex(ID_RE),
    occurred_at: z.string().min(1).max(64),
    device_id: z.string().regex(ID_RE).optional(),
    device_name: safeLabelSchema.optional(),
    event_type: auditEventTypeSchema,
    outcome: auditOutcomeSchema,
    relay_label: safeLabelSchema.optional(),
    inactive_days: z.number().int().min(0).max(36_500).optional(),
  })
  .strict();

const teamHubDeviceInactivitySchema = z
  .object({
    device_id: z.string().regex(ID_RE),
    device_name: safeLabelSchema,
    connected: z.boolean(),
    route: z.enum(["", "lan", "relay"]).optional(),
    relay_id: z.string().max(64).optional(),
    relay_label: safeLabelSchema.optional(),
    last_active_at: z.string().max(64),
    inactive_days: z.number().int().min(0).max(36_500),
    warning: z.boolean(),
    days_until_auto_revoke: z
      .number()
      .int()
      .min(0)
      .max(DEVICE_INACTIVITY_AUTO_REVOKE_DAYS),
  })
  .strict();

const teamHubSnapshotSchema = z
  .object({
    retention_days: z.number().int().min(1).max(DEVICE_AUDIT_RETENTION_DAYS),
    max_entries: z.number().int().min(1).max(DEVICE_AUDIT_MAX_ENTRIES),
    inactivity_auto_revoke_days: z
      .number()
      .int()
      .min(1)
      .max(DEVICE_INACTIVITY_AUTO_REVOKE_DAYS),
    inactivity_warning_lead_days: z
      .number()
      .int()
      .min(1)
      .max(DEVICE_INACTIVITY_WARNING_LEAD_DAYS),
    devices: z.array(teamHubDeviceInactivitySchema).max(200),
    entries: z.array(teamHubAuditEntrySchema).max(DEVICE_AUDIT_MAX_ENTRIES * 2),
  })
  .strict();

const teamHubSweepSchema = teamHubSnapshotSchema
  .extend({
    revoked_count: z.number().int().min(0).max(10_000),
  })
  .strict();

const teamHubAffectedDeviceSchema = z
  .object({
    device_id: z.string().regex(ID_RE),
    device_name: safeLabelSchema,
    connected_via_relay: z.boolean(),
    remote_only_risk: z.boolean(),
  })
  .strict();

const teamHubRelayImpactSchema = z
  .object({
    relay_id: z.string().regex(RELAY_ID_RE),
    relay_label: safeLabelSchema,
    action: z.enum(["disable", "remove"]),
    remaining_enabled_relays: z.number().int().min(0).max(16),
    would_leave_no_enabled_relays: z.boolean(),
    connected_via_relay_count: z.number().int().min(0).max(200),
    affected_count: z.number().int().min(0).max(200),
    affected_devices: z.array(teamHubAffectedDeviceSchema).max(200),
  })
  .strict();

export interface DeviceAuditHostControl {
  readonly owns: () => Promise<boolean>;
  readonly serverUrl: () => string | undefined;
  readonly token: () => string | undefined;
  readonly storageDir?: () => string | undefined;
  readonly now?: () => number;
}

async function atomicWriteFile0600(
  targetPath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await fs.writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(tempPath, 0o600);
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function pruneAndCapEntries(
  entries: readonly DeviceAuditEntry[],
  nowMs: number,
): DeviceAuditEntry[] {
  const cutoffMs = nowMs - RETENTION_MS;
  const filtered: DeviceAuditEntry[] = [];
  for (const entry of entries) {
    const parsedMs = Date.parse(entry.occurredAt);
    if (!Number.isFinite(parsedMs) || parsedMs < cutoffMs) {
      continue;
    }
    filtered.push(entry);
    if (filtered.length >= DEVICE_AUDIT_MAX_ENTRIES) {
      break;
    }
  }
  return filtered;
}

async function persistBoundedAuditSidecar(
  host: DeviceAuditHostControl,
  snapshot: DeviceAuditSnapshot,
): Promise<void> {
  const dir = host.storageDir?.();
  if (!dir) return;
  let entries = [...snapshot.entries];
  let serialized = JSON.stringify(
    {
      version: 1,
      retentionDays: snapshot.retentionDays,
      maxEntries: snapshot.maxEntries,
      inactivityAutoRevokeDays: snapshot.inactivityAutoRevokeDays,
      inactivityWarningLeadDays: snapshot.inactivityWarningLeadDays,
      entries,
    },
    null,
    2,
  );
  while (
    Buffer.byteLength(serialized, "utf8") > MAX_SIDECAR_BYTES &&
    entries.length > 0
  ) {
    entries = entries.slice(0, Math.floor(entries.length * 0.8));
    serialized = JSON.stringify(
      {
        version: 1,
        retentionDays: snapshot.retentionDays,
        maxEntries: snapshot.maxEntries,
        inactivityAutoRevokeDays: snapshot.inactivityAutoRevokeDays,
        inactivityWarningLeadDays: snapshot.inactivityWarningLeadDays,
        entries,
      },
      null,
      2,
    );
  }
  await atomicWriteFile0600(
    path.join(dir, AUDIT_SIDECAR_FILENAME),
    serialized,
  ).catch(() => undefined);
}

function mapTeamHubErrorCode(code: string): DeviceAuditFailureCode {
  switch (code) {
    case "relay_not_found":
      return "relay_not_found";
    case "RELAY_PRIVATE_FROM_PHONE":
    case "HOST_CONTROL_REQUIRED":
      return "hostOnly";
    case "invalid_relay_chain":
    case "INVALID_REQUEST":
      return "invalid";
    default:
      return "unavailable";
  }
}

function normalizeSnapshotData(
  d: z.infer<typeof teamHubSnapshotSchema>,
  nowMs: number,
): DeviceAuditSnapshot {
  const devices: DeviceInactivityStatus[] = d.devices.map((item) => ({
    deviceId: item.device_id,
    deviceName: item.device_name,
    connected: item.connected,
    ...(item.route ? { route: item.route } : {}),
    ...(item.relay_id ? { relayId: item.relay_id } : {}),
    ...(item.relay_label ? { relayLabel: item.relay_label } : {}),
    lastActiveAt: item.last_active_at,
    inactiveDays: item.inactive_days,
    warning: item.warning,
    daysUntilAutoRevoke: item.days_until_auto_revoke,
  }));
  const mappedEntries: DeviceAuditEntry[] = d.entries.map((item) => ({
    id: item.id,
    occurredAt: item.occurred_at,
    ...(item.device_id ? { deviceId: item.device_id } : {}),
    ...(item.device_name ? { deviceName: item.device_name } : {}),
    eventType: item.event_type,
    outcome: item.outcome,
    ...(item.relay_label ? { relayLabel: item.relay_label } : {}),
    ...(item.inactive_days !== undefined
      ? { inactiveDays: item.inactive_days }
      : {}),
  }));
  return {
    retentionDays: d.retention_days,
    maxEntries: d.max_entries,
    inactivityAutoRevokeDays: d.inactivity_auto_revoke_days,
    inactivityWarningLeadDays: d.inactivity_warning_lead_days,
    devices,
    entries: pruneAndCapEntries(mappedEntries, nowMs),
  };
}

function normalizeImpactData(
  d: z.infer<typeof teamHubRelayImpactSchema>,
): RelayImpactPreview {
  const affectedDevices: AffectedRelayDevice[] = d.affected_devices.map(
    (item) => ({
      deviceId: item.device_id,
      deviceName: item.device_name,
      connectedViaRelay: item.connected_via_relay,
      remoteOnlyRisk: item.remote_only_risk,
    }),
  );
  return {
    relayId: d.relay_id,
    relayLabel: d.relay_label,
    action: d.action,
    remainingEnabledRelays: d.remaining_enabled_relays,
    wouldLeaveNoEnabledRelays: d.would_leave_no_enabled_relays,
    connectedViaRelayCount: d.connected_via_relay_count,
    affectedCount: d.affected_count,
    affectedDevices,
  };
}

async function resolveLoopbackTarget(host: DeviceAuditHostControl): Promise<
  | {
      readonly ok: true;
      readonly baseUrl: URL;
      readonly rawUrl: string;
      readonly token: string;
    }
  | { readonly ok: false; readonly reason: "hostOnly" | "unavailable" }
> {
  const raw = host.serverUrl();
  if (!raw || !(await host.owns()) || raw !== host.serverUrl()) {
    return { ok: false, reason: "hostOnly" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "hostOnly" };
  }
  if (
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    return { ok: false, reason: "hostOnly" };
  }
  const token = host.token();
  if (!token) {
    return { ok: false, reason: "unavailable" };
  }
  return { ok: true, baseUrl: url, rawUrl: raw, token };
}

async function fetchTeamHubJson(
  host: DeviceAuditHostControl,
  method: "GET" | "POST",
  pathname:
    | "/v0/local/device-audit"
    | "/v0/local/device-audit/sweep"
    | "/v0/local/device-audit/relay-impact",
  payload?: Record<string, unknown>,
): Promise<
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly reason: DeviceAuditFailureCode }
> {
  try {
    const target = await resolveLoopbackTarget(host);
    if (!target.ok) return target;
    const response = await fetch(new URL(pathname, target.baseUrl), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${target.token}`,
        "Content-Type": "application/json",
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    if (target.rawUrl !== host.serverUrl()) {
      return { ok: false, reason: "unavailable" };
    }
    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      const parsedErr = z
        .object({ error: z.object({ code: z.string() }) })
        .safeParse(errorBody);
      if (parsedErr.success) {
        return {
          ok: false,
          reason: mapTeamHubErrorCode(parsedErr.data.error.code),
        };
      }
      return { ok: false, reason: "unavailable" };
    }
    const body = (await response.json()) as unknown;
    try {
      rejectForbiddenKeys(body);
    } catch {
      return { ok: false, reason: "invalid" };
    }
    return { ok: true, body };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

export function registerDeviceAuditIpc(
  handle: (channel: string, handler: (...args: unknown[]) => unknown) => void,
  host: DeviceAuditHostControl,
): void {
  const currentNowMs = (): number => host.now?.() ?? Date.now();

  handle(
    DEVICE_AUDIT_IPC.deviceAuditGet,
    async (): Promise<DeviceAuditResult> => {
      const res = await fetchTeamHubJson(host, "GET", "/v0/local/device-audit");
      if (!res.ok) return res;
      const parsed = teamHubSnapshotSchema.safeParse(res.body);
      if (!parsed.success) {
        return { ok: false, reason: "invalid" };
      }
      const snapshot = normalizeSnapshotData(parsed.data, currentNowMs());
      await persistBoundedAuditSidecar(host, snapshot);
      return { ok: true, snapshot };
    },
  );

  handle(
    DEVICE_AUDIT_IPC.deviceAuditSweep,
    async (): Promise<DeviceAuditSweepResult> => {
      const res = await fetchTeamHubJson(
        host,
        "POST",
        "/v0/local/device-audit/sweep",
      );
      if (!res.ok) return res;
      const parsed = teamHubSweepSchema.safeParse(res.body);
      if (!parsed.success) {
        return { ok: false, reason: "invalid" };
      }
      const snapshot = normalizeSnapshotData(parsed.data, currentNowMs());
      await persistBoundedAuditSidecar(host, snapshot);
      return { ok: true, snapshot, revokedCount: parsed.data.revoked_count };
    },
  );

  handle(
    DEVICE_AUDIT_IPC.deviceAuditPreviewRelayImpact,
    async (rawInput): Promise<RelayImpactResult> => {
      try {
        rejectForbiddenKeys(rawInput);
      } catch {
        return { ok: false, reason: "invalid" };
      }
      const parsedInput = previewImpactInputSchema.safeParse(rawInput);
      if (!parsedInput.success) {
        return { ok: false, reason: "invalid" };
      }
      const res = await fetchTeamHubJson(
        host,
        "POST",
        "/v0/local/device-audit/relay-impact",
        {
          id: parsedInput.data.relayId,
          action: parsedInput.data.action,
        },
      );
      if (!res.ok) return res;
      const parsedPreview = teamHubRelayImpactSchema.safeParse(res.body);
      if (!parsedPreview.success) {
        return { ok: false, reason: "invalid" };
      }
      return { ok: true, preview: normalizeImpactData(parsedPreview.data) };
    },
  );
}
