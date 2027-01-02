import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  isPlainRecord,
  nonEmptyString,
  safeFiniteNumber,
  safeString,
  safeStringArray,
} from "@/lib/payload-records";

type CompanionEntitlement =
  components["schemas"]["CompanionEntitlementResponse"];
type CompanionGardenDeployment =
  components["schemas"]["CompanionGardenDeployment"];
type CompanionMode = components["schemas"]["CompanionMode"];
type CompanionRelayStatus =
  components["schemas"]["CompanionRelayStatusResponse"];
type CompanionRollbackResponse =
  components["schemas"]["CompanionRollbackResponse"];
type CompanionSnapshotSummary =
  components["schemas"]["CompanionSnapshotSummary"];
type CompanionStatus = components["schemas"]["CompanionStatusResponse"];
type CompanionSyncConflict = components["schemas"]["CompanionSyncConflict"];
type CompanionSyncResponse = components["schemas"]["CompanionSyncResponse"];
type PublishCompanionGardenResponse =
  components["schemas"]["PublishCompanionGardenResponse"];

export { isPlainRecord, nonEmptyString, safeString };

export class CompanionPayloadError extends Error {
  constructor() {
    super("Companion response was not a usable record.");
    this.name = "CompanionPayloadError";
  }
}

export function requirePlainRecord(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new CompanionPayloadError();
  return value;
}

function nonNegativeInt(value: unknown, fallback = 0): number {
  const numeric = safeFiniteNumber(value, fallback);
  return numeric > 0 ? Math.trunc(numeric) : 0;
}

function normalizePublicUrlInput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return "invalid:non-string";
}

function normalizeCompanionMode(value: unknown): CompanionMode {
  if (
    value === "official" ||
    value === "self_hosted" ||
    value === "local_only"
  ) {
    return value;
  }
  return "local_only";
}

function normalizeEntitlementState(
  value: unknown,
): CompanionEntitlement["state"] {
  if (
    value === "active" ||
    value === "grace_period" ||
    value === "expired" ||
    value === "free" ||
    value === "self_hosted"
  ) {
    return value;
  }
  return "free";
}

function normalizeEntitlementPlan(
  value: unknown,
): CompanionEntitlement["plan"] {
  if (
    value === "free" ||
    value === "companion_sync" ||
    value === "companion_pro" ||
    value === "self_hosted"
  ) {
    return value;
  }
  return "free";
}

export function normalizeCompanionEntitlement(
  value: unknown,
): CompanionEntitlement {
  const record = isPlainRecord(value) ? value : {};
  const quotas = isPlainRecord(record.quotas) ? record.quotas : {};
  return {
    expires_at: nonEmptyString(record.expires_at) ?? undefined,
    features: safeStringArray(record.features),
    grace_until: nonEmptyString(record.grace_until) ?? undefined,
    key_id: nonEmptyString(record.key_id) ?? undefined,
    local_features_free: record.local_features_free !== false,
    plan: normalizeEntitlementPlan(record.plan),
    quotas: {
      max_devices: nonNegativeInt(quotas.max_devices, 0),
      max_gardens: nonNegativeInt(quotas.max_gardens, 0),
      snapshot_retention_days: nonNegativeInt(
        quotas.snapshot_retention_days,
        0,
      ),
      sync_storage_bytes: nonNegativeInt(quotas.sync_storage_bytes, 0),
    },
    state: normalizeEntitlementState(record.state),
  };
}

export function normalizeCompanionGarden(
  value: unknown,
): CompanionGardenDeployment | null {
  if (!isPlainRecord(value)) return null;
  const slug = nonEmptyString(value.slug)?.trim();
  if (!slug) return null;
  const domainStatus =
    value.custom_domain_status === "pending" ||
    value.custom_domain_status === "verified" ||
    value.custom_domain_status === "failed"
      ? value.custom_domain_status
      : "none";
  return {
    bundle_sha256: safeString(value.bundle_sha256),
    custom_domain: safeString(value.custom_domain),
    custom_domain_status: domainStatus,
    page_count: nonNegativeInt(value.page_count, 0),
    public_url: normalizePublicUrlInput(value.public_url),
    published_at: safeString(value.published_at),
    slug,
    status: value.status === "published" ? "published" : "unpublished",
    title: safeString(value.title),
    updated_at: safeString(value.updated_at),
    verification_token: safeString(value.verification_token),
  };
}

export function normalizeCompanionGardenList(
  items: unknown,
): CompanionGardenDeployment[] {
  if (!Array.isArray(items)) return [];
  const normalized: CompanionGardenDeployment[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const garden = normalizeCompanionGarden(item);
    if (!garden || seen.has(garden.slug)) continue;
    seen.add(garden.slug);
    normalized.push(garden);
  }
  return normalized;
}

export function normalizeCompanionStatus(value: unknown): CompanionStatus {
  const record = requirePlainRecord(value);
  const relay = normalizeRelay(record.relay) ?? {
    air_gapped: record.air_gapped === true,
    connected: false,
    enabled: false,
    lan_addresses: [],
    relay_url: "",
    spki_pins: [],
    static_public_key: "",
    tailscale_addresses: [],
  };
  const usedBytes =
    typeof record.sync_storage_used_bytes === "number" &&
    Number.isFinite(record.sync_storage_used_bytes) &&
    record.sync_storage_used_bytes >= 0
      ? record.sync_storage_used_bytes
      : undefined;
  return {
    air_gapped: record.air_gapped === true,
    air_gapped_by_env: record.air_gapped_by_env === true,
    authenticated: record.authenticated === true,
    configured: record.configured === true,
    custom_entitlement_public_key: safeString(
      record.custom_entitlement_public_key,
    ),
    device_id: safeString(record.device_id),
    device_name: safeString(record.device_name),
    endpoint_url: safeString(record.endpoint_url),
    entitlement: normalizeCompanionEntitlement(record.entitlement),
    gardens: normalizeCompanionGardenList(record.gardens),
    intranet_tunnel_enabled: record.intranet_tunnel_enabled === true,
    last_head_commit_id: safeString(record.last_head_commit_id),
    last_server_seq: nonNegativeInt(record.last_server_seq, 0),
    last_sync_error: safeString(record.last_sync_error),
    last_synced_at: nonEmptyString(record.last_synced_at) ?? undefined,
    mode: normalizeCompanionMode(record.mode),
    open_conflict_count: nonNegativeInt(record.open_conflict_count, 0),
    relay,
    relay_enabled: record.relay_enabled === true,
    sync_enabled: record.sync_enabled === true,
    ...(usedBytes !== undefined ? { sync_storage_used_bytes: usedBytes } : {}),
    vault_id: safeString(record.vault_id),
    vault_unlocked: record.vault_unlocked === true,
  };
}

export function normalizeCompanionSyncResponse(
  value: unknown,
): CompanionSyncResponse {
  const record = requirePlainRecord(value);
  const hasSyncIdentity =
    Boolean(nonEmptyString(record.commit_id)) ||
    Boolean(nonEmptyString(record.synced_at)) ||
    (typeof record.server_seq === "number" &&
      Number.isFinite(record.server_seq));
  if (!hasSyncIdentity) {
    throw new CompanionPayloadError();
  }
  return {
    commit_id: safeString(record.commit_id),
    conflicts_created: nonNegativeInt(record.conflicts_created, 0),
    reused_blobs: nonNegativeInt(record.reused_blobs, 0),
    server_seq: nonNegativeInt(record.server_seq, 0),
    synced_at: safeString(record.synced_at),
    synced_files: nonNegativeInt(record.synced_files, 0),
    uploaded_blobs: nonNegativeInt(record.uploaded_blobs, 0),
  };
}

export function normalizePublishCompanionGardenResponse(
  value: unknown,
): PublishCompanionGardenResponse {
  const record = requirePlainRecord(value);
  const slug = nonEmptyString(record.slug)?.trim();
  if (!slug) {
    throw new CompanionPayloadError();
  }
  const files = Array.isArray(record.files)
    ? record.files.flatMap((entry) => {
        if (!isPlainRecord(entry)) return [];
        const filePath = nonEmptyString(entry.path);
        if (!filePath) return [];
        return [
          {
            content_base64: safeString(entry.content_base64),
            content_type: safeString(entry.content_type),
            path: filePath,
            sha256: safeString(entry.sha256),
            size_bytes: nonNegativeInt(entry.size_bytes, 0),
          },
        ];
      })
    : [];
  return {
    bundle_sha256: safeString(record.bundle_sha256),
    csp_policy: safeString(record.csp_policy),
    files,
    local_only: record.local_only === true,
    page_count: nonNegativeInt(record.page_count, 0),
    public_url: normalizePublicUrlInput(record.public_url),
    published_at: safeString(record.published_at),
    slug,
    title: safeString(record.title),
  };
}

export function normalizeConflict(
  value: unknown,
): CompanionSyncConflict | null {
  if (!isPlainRecord(value)) return null;
  const id = nonEmptyString(value.id);
  if (!id) return null;
  return {
    ...value,
    base_content: safeString(value.base_content),
    conflict_path: safeString(value.conflict_path),
    created_at: safeString(value.created_at),
    id,
    local_content: safeString(value.local_content),
    remote_content: safeString(value.remote_content),
    remote_device_id: safeString(value.remote_device_id),
    resolution: safeString(value.resolution),
    source_path: safeString(value.source_path),
    status: safeString(value.status),
    title: safeString(value.title),
    updated_at: safeString(value.updated_at),
  } as unknown as CompanionSyncConflict;
}

export function normalizeConflictList(items: unknown): CompanionSyncConflict[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const conflict = normalizeConflict(item);
    return conflict ? [conflict] : [];
  });
}

export function normalizeSnapshot(
  value: unknown,
): CompanionSnapshotSummary | null {
  if (!isPlainRecord(value)) return null;
  const id = nonEmptyString(value.id);
  if (!id) return null;
  return {
    ...value,
    commit_id: safeString(value.commit_id),
    created_at: safeString(value.created_at),
    device_id: safeString(value.device_id),
    file_count: safeFiniteNumber(value.file_count, 0),
    head_commit_id: safeString(value.head_commit_id),
    id,
    kind: safeString(value.kind),
    source: safeString(value.source),
    summary: safeString(value.summary),
    total_bytes: safeFiniteNumber(value.total_bytes, 0),
  } as unknown as CompanionSnapshotSummary;
}

export function normalizeSnapshotList(
  items: unknown,
): CompanionSnapshotSummary[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const snapshot = normalizeSnapshot(item);
    return snapshot ? [snapshot] : [];
  });
}

export function normalizeRollback(value: unknown): CompanionRollbackResponse {
  const record = requirePlainRecord(value);
  return {
    ...record,
    commit_id: safeString(record.commit_id),
    pre_rollback_snapshot_id: safeString(record.pre_rollback_snapshot_id),
    restored_files: safeFiniteNumber(record.restored_files, 0),
    snapshot_id: safeString(record.snapshot_id),
  } as unknown as CompanionRollbackResponse;
}

export function normalizeRelay(value: unknown): CompanionRelayStatus | null {
  if (!isPlainRecord(value)) return null;
  return {
    air_gapped: value.air_gapped === true,
    connected: value.connected === true,
    enabled: value.enabled === true,
    lan_addresses: safeStringArray(value.lan_addresses),
    ...(value.manual_virtual_net_hosts !== undefined
      ? {
          manual_virtual_net_hosts: safeStringArray(
            value.manual_virtual_net_hosts,
          ),
        }
      : {}),
    relay_url: safeString(value.relay_url),
    spki_pins: safeStringArray(value.spki_pins),
    static_public_key: safeString(value.static_public_key),
    tailscale_addresses: safeStringArray(value.tailscale_addresses),
    ...(value.vpn_addresses !== undefined
      ? { vpn_addresses: safeStringArray(value.vpn_addresses) }
      : {}),
  };
}

export interface SafePairedPhone {
  readonly confirmation_code: string;
  readonly connected: boolean;
  readonly device_name: string;
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly status: string;
}

export function normalizePairedPhone(value: unknown): SafePairedPhone | null {
  if (!isPlainRecord(value)) return null;
  const id = nonEmptyString(value.id);
  if (!id) return null;
  return {
    confirmation_code: safeString(value.confirmation_code),
    connected: value.connected === true,
    device_name: safeString(value.device_name),
    id,
    name: safeString(value.name),
    platform: safeString(value.platform),
    status: safeString(value.status),
  };
}

export function normalizePairedPhones(items: unknown): SafePairedPhone[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const phone = normalizePairedPhone(item);
    return phone ? [phone] : [];
  });
}

export interface SafeRecoveryPhrase {
  readonly mnemonic: string;
  readonly vault_id: string;
  readonly verify_tag: string;
}

export function normalizeRecoveryPhrase(value: unknown): SafeRecoveryPhrase {
  const record = requirePlainRecord(value);
  const mnemonic = nonEmptyString(record.mnemonic);
  if (!mnemonic) throw new CompanionPayloadError();
  return {
    mnemonic,
    vault_id: safeString(record.vault_id),
    verify_tag: safeString(record.verify_tag),
  };
}
