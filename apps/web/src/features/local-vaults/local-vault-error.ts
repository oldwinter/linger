import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import {
  hasUnsafeErrorDetail,
  isLocalDaemonSocketOffline,
} from "@/lib/safe-error-detail";

import { localVaultsMessages as m } from "./local-vaults.messages";

const STRUCTURED_TEAMHUB_ERROR_MESSAGES: Readonly<
  Record<string, Message<string>>
> = {
  INTERNAL_ERROR: teamHubErrorMessages.internal,
  LOCAL_COMPUTER_OFFLINE: m.localComputerUnavailable,
  LOCAL_COMPUTER_UNAVAILABLE: m.localComputerUnavailable,
  RATE_LIMITED: teamHubErrorMessages.rateLimited,
  SERVICE_UNAVAILABLE: teamHubErrorMessages.unavailable,
  UNAUTHENTICATED: teamHubErrorMessages.unauthenticated,
  UNAVAILABLE: teamHubErrorMessages.unavailable,
};

function mapKnownVaultError(
  key: unknown,
  t: Translate,
  fallback: string,
): string | null {
  switch (key) {
    case "LOCAL_COMPUTER_OFFLINE":
    case "LOCAL_COMPUTER_UNAVAILABLE":
      return t(m.localComputerUnavailable);
    case "VAULT_INVALID_PATH":
    case "Vault path is invalid.":
    case "Vault path must be a directory.":
      return t(m.vaultInvalidPath);
    case "Path traversal and empty segments are not allowed.":
    case "Relative path is invalid.":
    case "Vault path must be a relative POSIX path.":
    case "Drive-qualified paths are not allowed.":
    case "Writable inbox subpath must be a directory.":
      return t(m.vaultInvalidSubpath);
    case "VAULT_SYMLINK_ESCAPE":
    case "Writable inbox subpath must not contain symlinks.":
    case "Symlinks inside local vaults are blocked.":
    case "Resolved file path escapes mounted vault root.":
      return t(m.vaultSymlinkEscape);
    case "VAULT_SENSITIVE_PATH":
    case "Hidden or ignored vault paths are not accessible.":
    case "Sensitive credential or database files are blocked.":
      return t(m.vaultSensitivePath);
    case "VAULT_NOT_FOUND":
    case "Vault directory does not exist.":
    case "No mounted local vaults are available.":
    case "No mounted local vault is available.":
      return t(m.vaultNotFound);
    case "VAULT_INVALID_RESPONSE":
      return fallback;
    default:
      return null;
  }
}

export function formatActionError(
  error: unknown,
  t: Translate,
  fallback = t(m.vaultActionFailed),
): string {
  if (error instanceof TeamHubTransportError) {
    return t(teamHubErrorMessages.unreachable);
  }
  if (error instanceof TeamHubError) {
    const code = typeof error.code === "string" ? error.code : "";
    const mappedVaultCode = mapKnownVaultError(code, t, fallback);
    if (mappedVaultCode !== null) return mappedVaultCode;
    if (Object.hasOwn(STRUCTURED_TEAMHUB_ERROR_MESSAGES, code)) {
      return t(STRUCTURED_TEAMHUB_ERROR_MESSAGES[code]!);
    }
    if (typeof error.status === "number" && error.status >= 500) {
      return t(teamHubErrorMessages.unavailable);
    }
    const trimmed =
      typeof error.message === "string" ? error.message.trim() : "";
    if (trimmed && !hasUnsafeErrorDetail(trimmed)) {
      return trimmed;
    }
    return fallback;
  }

  const detail = error && typeof error === "object" ? error : null;
  const code = detail && "code" in detail ? detail.code : undefined;
  const raw = detail && "message" in detail ? detail.message : error;
  const message =
    typeof raw === "string"
      ? raw
          .split(/[\r\n]/, 1)[0]
          ?.replace(/^Error invoking remote method '[^']+':\s*/, "")
          .replace(/^Error:\s*/, "")
          .trim()
      : undefined;

  // Desktop throws only the daemon's English message on some IPC channels.
  // Translate those source strings for display when no code survived IPC.
  const embeddedCode = message?.match(/^(VAULT_[A-Z_]+):/u)?.[1];
  const known = mapKnownVaultError(
    code ?? embeddedCode ?? message,
    t,
    fallback,
  );
  if (known !== null) return known;
  if (!code && message?.startsWith("Mounted vault not found: ")) {
    return t(m.vaultNotFound);
  }

  if (isLocalDaemonSocketOffline(error)) {
    return t(m.localComputerUnavailable);
  }

  if (
    !message ||
    hasUnsafeErrorDetail(message) ||
    (typeof code === "string" && hasUnsafeErrorDetail(code))
  ) {
    return fallback;
  }
  return message;
}
