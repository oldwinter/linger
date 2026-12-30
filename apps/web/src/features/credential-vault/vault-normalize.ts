import type {
  CredentialVaultBackend,
  CredentialVaultEntrySummary,
  CredentialVaultKind,
  CredentialVaultRevealedSecret,
  CredentialVaultStatus,
  DesktopCredentialVaultBridge,
} from "./desktop-bridge";

const bridgeKeys = new WeakMap<DesktopCredentialVaultBridge, number>();
let nextBridgeKey = 1;

/** Returns a stable React key per Desktop bridge object instance. */
export function bridgeInstanceKey(
  bridge: DesktopCredentialVaultBridge | null | undefined,
): string {
  if (!bridge) return "none";
  let id = bridgeKeys.get(bridge);
  if (id === undefined) {
    id = nextBridgeKey++;
    bridgeKeys.set(bridge, id);
  }
  return `bridge-${id}`;
}

export interface RevealExpectation {
  readonly vaultRef: string;
  readonly kind?: string;
}

function isVaultKind(value: unknown): value is CredentialVaultKind {
  return value === "login" || value === "totp" || value === "contact";
}

function isOptionalString(value: unknown): value is string | undefined | null {
  return value === undefined || value === null || typeof value === "string";
}

function isOptionalNonNegativeNumber(
  value: unknown,
): value is number | undefined | null {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isFinite(value) && value >= 0)
  );
}

/** Checks that a saved or listed vault entry has a usable non-empty vault_ref. */
export function isValidSavedVaultEntry(
  value: unknown,
): value is CredentialVaultEntrySummary {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Partial<CredentialVaultEntrySummary>).vault_ref ===
      "string" &&
    (value as Partial<CredentialVaultEntrySummary>).vault_ref!.trim().length > 0
  );
}

/** Normalizes Desktop vault status payloads against null or malformed shapes. */
export function normalizeVaultStatus(
  raw: unknown,
): CredentialVaultStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Partial<CredentialVaultStatus>;
  const storageBackend: CredentialVaultBackend =
    record.storageBackend === "safe_storage" ||
    record.storageBackend === "keychain" ||
    record.storageBackend === "privatefs" ||
    record.storageBackend === "unavailable"
      ? record.storageBackend
      : "unavailable";
  return {
    available: Boolean(record.available),
    storageBackend,
    locked: Boolean(record.locked),
    entryCount:
      typeof record.entryCount === "number" &&
      Number.isSafeInteger(record.entryCount) &&
      record.entryCount >= 0
        ? record.entryCount
        : 0,
    ...(typeof record.degradedReason === "string" &&
    record.degradedReason.trim().length > 0
      ? { degradedReason: record.degradedReason }
      : {}),
  };
}

/** Normalizes Desktop vault list responses, dropping null or malformed rows. */
export function normalizeVaultEntries(
  raw: unknown,
): readonly CredentialVaultEntrySummary[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is CredentialVaultEntrySummary =>
      isValidSavedVaultEntry(entry),
    )
    .map((entry) => ({
      ...entry,
      title: typeof entry.title === "string" ? entry.title : "",
      domains: Array.isArray(entry.domains)
        ? entry.domains.filter((d): d is string => typeof d === "string")
        : [],
      tags: Array.isArray(entry.tags)
        ? entry.tags.filter((tag): tag is string => typeof tag === "string")
        : undefined,
    }));
}

/**
 * Validates and normalizes a revealed secret payload fail-closed so cross-entry
 * responses or corrupt fields never render under the wrong entry or populate an
 * incomplete edit form that could erase existing notes.
 */
export function normalizeRevealedSecret(
  raw: unknown,
  expected?: RevealExpectation,
): CredentialVaultRevealedSecret | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.vault_ref !== "string") return null;
  const vaultRef = record.vault_ref.trim();
  if (vaultRef.length === 0) return null;
  if (expected && vaultRef !== expected.vaultRef.trim()) return null;
  if (!isVaultKind(record.kind)) return null;
  if (expected?.kind !== undefined && record.kind !== expected.kind) {
    return null;
  }
  if (
    !isOptionalString(record.username) ||
    !isOptionalString(record.password) ||
    !isOptionalString(record.totp_secret) ||
    !isOptionalString(record.totp_code) ||
    !isOptionalString(record.notes) ||
    !isOptionalNonNegativeNumber(record.totp_remaining_seconds) ||
    !isOptionalNonNegativeNumber(record.totp_period)
  ) {
    return null;
  }
  let contactFields: Record<string, string> | undefined;
  if (record.contact_fields !== undefined && record.contact_fields !== null) {
    if (
      typeof record.contact_fields !== "object" ||
      Array.isArray(record.contact_fields)
    ) {
      return null;
    }
    const entries = Object.entries(
      record.contact_fields as Record<string, unknown>,
    );
    if (entries.some(([, value]) => typeof value !== "string")) {
      return null;
    }
    contactFields = Object.fromEntries(entries as [string, string][]);
  }
  return {
    vault_ref: vaultRef,
    kind: record.kind,
    ...(typeof record.username === "string"
      ? { username: record.username }
      : {}),
    ...(typeof record.password === "string"
      ? { password: record.password }
      : {}),
    ...(typeof record.totp_secret === "string"
      ? { totp_secret: record.totp_secret }
      : {}),
    ...(typeof record.totp_code === "string"
      ? { totp_code: record.totp_code }
      : {}),
    ...(typeof record.totp_remaining_seconds === "number"
      ? { totp_remaining_seconds: record.totp_remaining_seconds }
      : {}),
    ...(typeof record.totp_period === "number"
      ? { totp_period: record.totp_period }
      : {}),
    ...(contactFields ? { contact_fields: contactFields } : {}),
    ...(typeof record.notes === "string" ? { notes: record.notes } : {}),
  };
}

/** Checks whether a Desktop delete/clear bridge response explicitly refused the action. */
export function isBridgeActionRefused(result: unknown): boolean {
  return (
    result !== null &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    "ok" in result &&
    (result as { readonly ok?: unknown }).ok === false
  );
}
