import type { Translate } from "@/i18n/language";

import { credentialVaultMessages as m } from "./credential-vault.messages";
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

export function vaultBackendLabelMessage(backend: CredentialVaultBackend) {
  switch (backend) {
    case "safe_storage":
      return m.backendSafeStorage;
    case "keychain":
      return m.backendKeychain;
    case "privatefs":
      return m.backendPrivateFS;
    default:
      return m.backendUnavailable;
  }
}

export function vaultKindMessage(kind: string) {
  switch (kind) {
    case "login":
      return m.kindLogin;
    case "totp":
      return m.kindTotp;
    case "contact":
      return m.kindContact;
    default:
      return m.kindUnknown;
  }
}

const CONTACT_FIELD_LABEL_MAP = {
  full_name: m.contactFullName,
  email: m.contactEmail,
  phone: m.contactPhone,
  address: m.contactAddress,
  company: m.contactCompany,
  postal_code: m.contactPostalCode,
  city: m.contactCity,
  country: m.contactCountry,
} as const;

export function vaultContactFieldLabel(key: string, t: Translate): string {
  if (Object.prototype.hasOwnProperty.call(CONTACT_FIELD_LABEL_MAP, key)) {
    return t(
      CONTACT_FIELD_LABEL_MAP[key as keyof typeof CONTACT_FIELD_LABEL_MAP],
    );
  }
  return key;
}

export interface RevealExpectation {
  readonly vaultRef: string;
  readonly kind?: unknown;
  readonly availableFields?: readonly unknown[];
}

function isVaultKind(value: unknown): value is CredentialVaultKind {
  return value === "login" || value === "totp" || value === "contact";
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalNonNegativeNumber(
  value: unknown,
): value is number | undefined {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isFinite(value) && value >= 0)
  );
}

function hasNonEmptyTrimmedString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeDeclaredFields(fields: readonly unknown[] | undefined) {
  if (!Array.isArray(fields)) return [];
  const normalized: string[] = [];
  for (const field of fields) {
    if (typeof field !== "string") continue;
    const trimmed = field.trim();
    if (trimmed.length > 0) normalized.push(trimmed);
  }
  return normalized;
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
      available_fields: normalizeDeclaredFields(entry.available_fields),
    }));
}

function hasSufficientRevealedData(
  kind: CredentialVaultKind,
  record: Record<string, unknown>,
  contactFields: Record<string, string> | undefined,
  declaredFields: readonly string[],
): boolean {
  if (kind === "login") {
    const hasUser = hasNonEmptyTrimmedString(record.username);
    const hasPass =
      typeof record.password === "string" && record.password.length > 0;
    if (!hasUser && !hasPass) return false;
    if (declaredFields.includes("username") && !hasUser) return false;
    if (declaredFields.includes("password") && !hasPass) return false;
    return true;
  }
  if (kind === "totp") {
    const hasCode = hasNonEmptyTrimmedString(record.totp_code);
    const hasSecret = hasNonEmptyTrimmedString(record.totp_secret);
    if (!hasCode && !hasSecret) return false;
    if (declaredFields.includes("totp_code") && !hasCode) return false;
    if (declaredFields.includes("totp_secret") && !hasSecret) return false;
    return true;
  }
  if (!contactFields) return false;
  const hasAnyContactValue = Object.values(contactFields).some(
    (value) => value.trim().length > 0,
  );
  if (!hasAnyContactValue) return false;
  for (const field of declaredFields) {
    if (!hasNonEmptyTrimmedString(contactFields[field])) return false;
  }
  return true;
}

/**
 * Validates and normalizes a revealed secret payload fail-closed so cross-entry,
 * explicit-null, or incomplete responses never render under the wrong entry or
 * populate an incomplete edit form that could erase existing fields or notes.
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
  if (!isVaultKind(record.kind)) return null;
  if (expected) {
    if (vaultRef !== expected.vaultRef.trim()) return null;
    if (!isVaultKind(expected.kind) || record.kind !== expected.kind) {
      return null;
    }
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
  if (record.contact_fields !== undefined) {
    if (
      !record.contact_fields ||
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
  const declaredFields = normalizeDeclaredFields(expected?.availableFields);
  if (
    !hasSufficientRevealedData(
      record.kind,
      record,
      contactFields,
      declaredFields,
    )
  ) {
    return null;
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
