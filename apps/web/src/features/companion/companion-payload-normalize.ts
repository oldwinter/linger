import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  isPlainRecord,
  nonEmptyString,
  safeString,
} from "@/lib/payload-records";

type CompanionRelayStatus =
  components["schemas"]["CompanionRelayStatusResponse"];
type CompanionRollbackResponse =
  components["schemas"]["CompanionRollbackResponse"];
type CompanionSnapshotSummary =
  components["schemas"]["CompanionSnapshotSummary"];
type CompanionSyncConflict = components["schemas"]["CompanionSyncConflict"];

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

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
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
    file_count: finiteNumber(value.file_count, 0),
    head_commit_id: safeString(value.head_commit_id),
    id,
    kind: safeString(value.kind),
    source: safeString(value.source),
    summary: safeString(value.summary),
    total_bytes: finiteNumber(value.total_bytes, 0),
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
    restored_files: finiteNumber(record.restored_files, 0),
    snapshot_id: safeString(record.snapshot_id),
  } as unknown as CompanionRollbackResponse;
}

export function normalizeRelay(value: unknown): CompanionRelayStatus | null {
  if (!isPlainRecord(value)) return null;
  return {
    ...value,
    lan_addresses: stringArray(value.lan_addresses),
    manual_virtual_net_hosts: stringArray(value.manual_virtual_net_hosts),
    relay_url: safeString(value.relay_url),
    spki_pins: stringArray(value.spki_pins),
    static_public_key: safeString(value.static_public_key),
    tailscale_addresses: stringArray(value.tailscale_addresses),
  } as unknown as CompanionRelayStatus;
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
