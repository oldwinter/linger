import {
  isPlainRecord,
  nonEmptyString,
  safeString,
} from "@/lib/payload-records";

import type {
  CompanionRelayStatus,
  CompanionRollbackResponse,
  CompanionSnapshotSummary,
  CompanionSyncConflict,
} from "./companion-queries";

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

export function normalizeConflict(
  value: unknown,
): CompanionSyncConflict | null {
  if (!isPlainRecord(value)) return null;
  const id = nonEmptyString(value.id);
  if (!id) return null;
  return {
    ...value,
    conflict_path: safeString(value.conflict_path),
    created_at: safeString(value.created_at),
    id,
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
    created_at: safeString(value.created_at),
    id,
    kind: safeString(value.kind),
    source: safeString(value.source),
    summary: safeString(value.summary),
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
    pre_rollback_snapshot_id: safeString(record.pre_rollback_snapshot_id),
    restored_files:
      typeof record.restored_files === "number" &&
      Number.isFinite(record.restored_files)
        ? record.restored_files
        : 0,
  } as unknown as CompanionRollbackResponse;
}

export function normalizeRelay(value: unknown): CompanionRelayStatus | null {
  if (!isPlainRecord(value)) return null;
  return {
    ...value,
    relay_url: safeString(value.relay_url),
    static_public_key: safeString(value.static_public_key),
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
}

export function normalizeRecoveryPhrase(value: unknown): SafeRecoveryPhrase {
  const record = requirePlainRecord(value);
  const mnemonic = nonEmptyString(record.mnemonic);
  if (!mnemonic) throw new CompanionPayloadError();
  return {
    mnemonic,
    vault_id: safeString(record.vault_id),
  };
}
