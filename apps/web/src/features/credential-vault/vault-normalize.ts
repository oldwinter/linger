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

// Mirrors apps/computer/local-daemon/internal/credentialvault/store.go.
const CONTACT_FIELD_KEY_RE = /^[a-z0-9_]{1,48}$/u;
const MAX_CONTACT_FIELDS = 20;
const MAX_FIELD_VALUE_CHARS = 4096;
const MAX_NOTES_CHARS = 2048;

// Preserves the raw un-scrubbed `available_fields` value from `bridge.list()`
// so downstream reveal/edit validation can detect absent, empty, or malformed
// field declarations without losing type-safe `string[]` access on entries.
const rawDeclaredFieldsByEntry = new WeakMap<
  CredentialVaultEntrySummary,
  unknown
>();

/** Returns the un-scrubbed `available_fields` declaration for an entry. */
export function rawEntryAvailableFields(
  entry: CredentialVaultEntrySummary,
): unknown {
  return rawDeclaredFieldsByEntry.has(entry)
    ? rawDeclaredFieldsByEntry.get(entry)
    : entry.available_fields;
}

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
  readonly availableFields?: unknown;
  readonly requireDeclaredFields?: boolean;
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

function isValidContactFieldKey(key: string): boolean {
  return CONTACT_FIELD_KEY_RE.test(key);
}

function hasDisallowedMultilineControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code < 0x20 && code !== 0x0a && code !== 0x09) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Filters listed vault entries by kind and search query. */
export function filterVaultEntries(
  entries: readonly CredentialVaultEntrySummary[],
  kindFilter: CredentialVaultKind | "all",
  searchQuery: string,
): readonly CredentialVaultEntrySummary[] {
  const q = searchQuery.trim().toLowerCase();
  return entries.filter((entry) => {
    if (kindFilter !== "all" && entry.kind !== kindFilter) return false;
    if (!q) return true;
    return (
      entry.title.toLowerCase().includes(q) ||
      entry.vault_ref.toLowerCase().includes(q) ||
      entry.domains.some((d) => d.toLowerCase().includes(q)) ||
      (entry.tags?.some((tag) => tag.toLowerCase().includes(q)) ?? false)
    );
  });
}

/**
 * Validates an `available_fields` declaration strictly: must be a non-empty
 * array where every element is a non-empty string. Returns `null` when absent,
 * empty, non-array, or containing any null/non-string/blank element.
 */
function parseStrictDeclaredFields(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const normalized: string[] = [];
  for (const field of raw) {
    if (typeof field !== "string") return null;
    const trimmed = field.trim();
    if (trimmed.length === 0) return null;
    normalized.push(trimmed);
  }
  return normalized;
}

function safeDisplayDeclaredFields(raw: unknown): readonly string[] {
  return parseStrictDeclaredFields(raw) ?? [];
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
  const normalized: CredentialVaultEntrySummary[] = [];
  for (const item of raw) {
    if (!isValidSavedVaultEntry(item)) continue;
    const rawFields = (item as { readonly available_fields?: unknown })
      .available_fields;
    const entry: CredentialVaultEntrySummary = {
      ...item,
      title: typeof item.title === "string" ? item.title : "",
      domains: Array.isArray(item.domains)
        ? item.domains.filter((d): d is string => typeof d === "string")
        : [],
      tags: Array.isArray(item.tags)
        ? item.tags.filter((tag): tag is string => typeof tag === "string")
        : undefined,
      available_fields: safeDisplayDeclaredFields(rawFields),
    };
    rawDeclaredFieldsByEntry.set(entry, rawFields);
    normalized.push(entry);
  }
  return normalized;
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
    for (const field of declaredFields) {
      if (field === "username") {
        if (!hasUser) return false;
      } else if (field === "password") {
        if (!hasPass) return false;
      } else {
        return false;
      }
    }
    return true;
  }
  if (kind === "totp") {
    const hasCode = hasNonEmptyTrimmedString(record.totp_code);
    const hasSecret = hasNonEmptyTrimmedString(record.totp_secret);
    if (!hasCode && !hasSecret) return false;
    for (const field of declaredFields) {
      if (field === "totp_code") {
        if (!hasCode) return false;
      } else if (field === "totp_secret") {
        if (!hasSecret) return false;
      } else {
        return false;
      }
    }
    return true;
  }
  if (!contactFields || declaredFields.length === 0) return false;
  if (declaredFields.length > MAX_CONTACT_FIELDS) return false;
  const hasAnyContactValue = Object.values(contactFields).some(
    (value) => value.trim().length > 0,
  );
  if (!hasAnyContactValue) return false;
  for (const field of declaredFields) {
    if (!isValidContactFieldKey(field)) return false;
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
  if (
    typeof record.notes === "string" &&
    (record.notes.length > MAX_NOTES_CHARS ||
      hasDisallowedMultilineControlChars(record.notes))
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
    if (
      record.kind === "contact" &&
      (entries.length === 0 || entries.length > MAX_CONTACT_FIELDS)
    ) {
      return null;
    }
    for (const [key, value] of entries) {
      if (typeof value !== "string") return null;
      if (
        record.kind === "contact" &&
        (!isValidContactFieldKey(key) ||
          value.length > MAX_FIELD_VALUE_CHARS ||
          hasDisallowedMultilineControlChars(value))
      ) {
        return null;
      }
    }
    contactFields = Object.fromEntries(entries as [string, string][]);
  }
  let declaredFields: readonly string[] = [];
  if (expected) {
    const rawFields = expected.availableFields;
    const mustHaveValidDeclaration =
      record.kind === "contact" ||
      expected.requireDeclaredFields === true ||
      rawFields !== undefined;
    if (mustHaveValidDeclaration) {
      const parsed = parseStrictDeclaredFields(rawFields);
      if (!parsed) return null;
      declaredFields = parsed;
    }
  }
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

/** Tracks per-entry and global reveal invalidation epochs across mutations. */
export interface RevealEpochTracker {
  readonly snapshot: (vaultRef: string) => {
    readonly all: number;
    readonly ref: number;
  };
  readonly isCurrent: (
    vaultRef: string,
    snap: { readonly all: number; readonly ref: number },
  ) => boolean;
  readonly invalidate: (vaultRef?: string) => void;
}

export function createRevealEpochTracker(): RevealEpochTracker {
  let all = 0;
  const byRef = new Map<string, number>();
  return {
    snapshot: (vaultRef) => ({ all, ref: byRef.get(vaultRef) ?? 0 }),
    isCurrent: (vaultRef, snap) =>
      all === snap.all && (byRef.get(vaultRef) ?? 0) === snap.ref,
    invalidate: (vaultRef) => {
      if (vaultRef === undefined) {
        all += 1;
        return;
      }
      byRef.set(vaultRef, (byRef.get(vaultRef) ?? 0) + 1);
    },
  };
}

/** Computes remaining TOTP seconds for a revealed secret at the given timestamp. */
export function liveTotpRemainingSeconds(
  secret: CredentialVaultRevealedSecret | undefined,
  revealedAt: number | undefined,
  nowMs: number,
): number | null {
  if (
    secret?.kind !== "totp" ||
    typeof secret.totp_remaining_seconds !== "number" ||
    revealedAt === undefined
  ) {
    return null;
  }
  return Math.max(
    0,
    Math.ceil(
      secret.totp_remaining_seconds - Math.max(0, nowMs - revealedAt) / 1000,
    ),
  );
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
