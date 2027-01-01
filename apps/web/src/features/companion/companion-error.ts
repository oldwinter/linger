import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { companionMessages as m } from "./companion.messages";

const COMPANION_CODE_MESSAGES: Readonly<Record<string, Message<string>>> = {
  COMMIT_CONFLICT: m.errorCommitConflict,
  COMPANION_AIR_GAPPED: m.errorAirGapped,
  COMPANION_CLOUD_ERROR: m.errorCloudUpstream,
  COMPANION_CONFLICT_NOT_FOUND: m.errorConflictNotFound,
  COMPANION_ENTITLEMENT_REQUIRED: m.errorEntitlementRequired,
  COMPANION_GARDEN_NOT_FOUND: m.errorGardenNotFound,
  COMPANION_NOT_CONFIGURED: m.errorNotConfigured,
  COMPANION_RECOVERY_PHRASE_MISMATCH: m.errorRecoveryPhraseMismatch,
  COMPANION_SNAPSHOT_NOT_FOUND: m.errorSnapshotNotFound,
  COMPANION_UNAUTHENTICATED: m.errorUnauthenticated,
  COMPANION_UNAVAILABLE: m.errorUnavailable,
  COMPANION_VAULT_LOCKED: m.errorVaultLocked,
  COMPANION_VAULT_NOT_FOUND: m.errorVaultNotFound,
  SECRET_STORAGE_UNAVAILABLE: m.errorSecretStorageUnavailable,
};

const ALREADY_LOCALIZED_TEAMHUB_CODES = new Set([
  "INTERNAL_ERROR",
  "LOCAL_COMPUTER_OFFLINE",
  "RATE_LIMITED",
  "UNAUTHENTICATED",
]);

function extractRawError(error: unknown): {
  readonly code?: string;
  readonly message?: string;
} {
  if (
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError ||
    (error instanceof Error && error.name === "CompanionPayloadError")
  ) {
    return {};
  }
  if (typeof error === "string") {
    return { message: error.trim() || undefined };
  }
  if (error instanceof TeamHubError) {
    return {
      code: error.code,
      message: (error.serverMessage ?? error.message).trim() || undefined,
    };
  }
  if (error && typeof error === "object") {
    const code =
      "code" in error && typeof error.code === "string"
        ? error.code
        : undefined;
    const rawMessage =
      "serverMessage" in error && typeof error.serverMessage === "string"
        ? error.serverMessage
        : "message" in error && typeof error.message === "string"
          ? error.message
          : undefined;
    return {
      code,
      message: rawMessage?.split(/[\r\n]/u, 1)[0]?.trim() || undefined,
    };
  }
  return {};
}

function matchCompanionValidationMessage(
  rawMessage: string,
  t: Translate,
): string | null {
  const normalized = rawMessage
    .replace(/^invalid companion configuration:\s*/iu, "")
    .trim();

  const unknownWordMatch = normalized.match(
    /recovery phrase contains an unknown BIP-39 word:\s*word\s+(\d+)/iu,
  );
  if (unknownWordMatch?.[1]) {
    return t(m.errorMnemonicUnknownWordAt, { index: unknownWordMatch[1] });
  }
  if (/recovery phrase contains an unknown BIP-39 word/iu.test(normalized)) {
    return t(m.errorMnemonicUnknownWord);
  }
  if (/recovery phrase must contain exactly 24 words/iu.test(normalized)) {
    return t(m.errorMnemonicWordCount);
  }
  if (/recovery phrase checksum is invalid/iu.test(normalized)) {
    return t(m.errorMnemonicChecksum);
  }
  if (
    /recovery phrase does not match this vault/iu.test(normalized) ||
    /24-word recovery phrase does not match/iu.test(normalized)
  ) {
    return t(m.errorRecoveryPhraseMismatch);
  }
  if (/invalid LGRENT1 entitlement token format/iu.test(normalized)) {
    return t(m.errorInvalidEntitlementFormat);
  }
  if (/unknown entitlement signing key id/iu.test(normalized)) {
    return t(m.errorUnknownEntitlementKey);
  }
  if (/invalid entitlement Ed25519 signature/iu.test(normalized)) {
    return t(m.errorInvalidEntitlementSignature);
  }
  if (
    /custom_entitlement_public_key is only permitted in self_hosted mode/iu.test(
      normalized,
    )
  ) {
    return t(m.errorCustomPublicKeySelfHostedOnly);
  }
  if (
    /invalid Ed25519 public key/iu.test(normalized) ||
    /TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY/u.test(normalized)
  ) {
    return t(m.errorInvalidPublicKey);
  }
  if (
    /endpoint_url must be/iu.test(normalized) ||
    /TEAMHUB_COMPANION_ENDPOINT/u.test(normalized)
  ) {
    return t(m.errorInvalidEndpointUrl);
  }
  if (/unsupported mode/iu.test(normalized)) {
    return t(m.errorUnsupportedMode);
  }
  if (/device_name contains invalid characters/iu.test(normalized)) {
    return t(m.errorInvalidDeviceName);
  }
  if (/email and password are required/iu.test(normalized)) {
    return t(m.errorAuthCredentialsRequired);
  }
  if (/code or token is required/iu.test(normalized)) {
    return t(m.errorRedeemInputRequired);
  }
  if (/invalid garden slug/iu.test(normalized)) {
    return t(m.errorInvalidGardenDomain);
  }
  if (/relay_url/iu.test(normalized)) {
    return t(m.errorInvalidRelayUrl);
  }
  if (
    /only organization administrators can configure a custom Companion endpoint/iu.test(
      normalized,
    )
  ) {
    return t(m.errorOrgAdminRequired);
  }
  if (
    /Configure a Companion Cloud endpoint first/iu.test(normalized) ||
    /companion cloud endpoint is not configured/iu.test(normalized)
  ) {
    return t(m.errorNotConfigured);
  }
  if (
    /Outbound Companion traffic is blocked while Air-Gapped mode is enabled/iu.test(
      normalized,
    ) ||
    /outbound companion traffic is blocked in air-gapped mode/iu.test(
      normalized,
    )
  ) {
    return t(m.errorAirGapped);
  }
  if (
    /Sign into your Companion Cloud endpoint first/iu.test(normalized) ||
    /companion cloud session is not authenticated/iu.test(normalized)
  ) {
    return t(m.errorUnauthenticated);
  }
  if (/companion entitlement is required/iu.test(normalized)) {
    return t(m.errorEntitlementRequired);
  }
  if (
    /Unlock your E2EE vault/iu.test(normalized) ||
    /companion E2EE vault is locked/iu.test(normalized)
  ) {
    return t(m.errorVaultLocked);
  }
  if (
    /No initialized Companion E2EE vault/iu.test(normalized) ||
    /companion E2EE vault not found/iu.test(normalized)
  ) {
    return t(m.errorVaultNotFound);
  }
  if (
    /Companion Cloud returned an error/iu.test(normalized) ||
    /companion cloud request failed/iu.test(normalized)
  ) {
    return t(m.errorCloudUpstream);
  }
  if (
    /Concurrent sync conflict/iu.test(normalized) ||
    /companion commit conflict/iu.test(normalized)
  ) {
    return t(m.errorCommitConflict);
  }
  if (/local secret encryption/iu.test(normalized)) {
    return t(m.errorSecretStorageUnavailable);
  }
  if (/^invalid companion configuration/iu.test(rawMessage)) {
    return t(m.errorInvalidConfig);
  }
  return null;
}

/**
 * Formats Companion API and persisted sync errors into localized UI copy.
 * Structured TeamHub error codes take priority; TeamHub INVALID_REQUEST
 * validation errors (which wrap companioncrypto/companionclient sentinels)
 * are mapped to localized messages with a safe localized fallback.
 */
export function formatCompanionError(
  error: unknown,
  t: Translate,
  fallback = t(m.errorActionFailed),
): string {
  if (error instanceof TeamHubTransportError) {
    return error.message || fallback;
  }

  const { code, message } = extractRawError(error);

  if (code && Object.hasOwn(COMPANION_CODE_MESSAGES, code)) {
    return t(COMPANION_CODE_MESSAGES[code]!);
  }

  if (
    error instanceof TeamHubError &&
    (ALREADY_LOCALIZED_TEAMHUB_CODES.has(error.code) ||
      /^HTTP_\d+$/u.test(error.code))
  ) {
    return error.message || fallback;
  }

  if (message) {
    const localized = matchCompanionValidationMessage(message, t);
    if (localized) return localized;
  }

  return fallback;
}
