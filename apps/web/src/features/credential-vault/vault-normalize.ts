import type {
  CredentialVaultBackend,
  CredentialVaultEntrySummary,
  CredentialVaultRevealedSecret,
  CredentialVaultStatus,
} from "./desktop-bridge";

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
      Number.isFinite(record.entryCount) &&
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

/** Normalizes a revealed secret payload so malformed bridge values never crash render. */
export function normalizeRevealedSecret(
  raw: unknown,
): CredentialVaultRevealedSecret | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Partial<CredentialVaultRevealedSecret>;
  const rawContact = record.contact_fields;
  const contactFields =
    rawContact && typeof rawContact === "object" && !Array.isArray(rawContact)
      ? Object.fromEntries(
          Object.entries(rawContact).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : undefined;
  return {
    vault_ref: typeof record.vault_ref === "string" ? record.vault_ref : "",
    kind:
      record.kind === "login" ||
      record.kind === "totp" ||
      record.kind === "contact"
        ? record.kind
        : "login",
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
    ...(typeof record.totp_remaining_seconds === "number" &&
    Number.isFinite(record.totp_remaining_seconds)
      ? { totp_remaining_seconds: record.totp_remaining_seconds }
      : {}),
    ...(typeof record.totp_period === "number" &&
    Number.isFinite(record.totp_period)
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
