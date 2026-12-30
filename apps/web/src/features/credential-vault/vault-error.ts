import type { Message } from "@/i18n/messages";
import {
  hasUnsafeErrorDetail,
  isDaemonOfflineCause,
} from "@/lib/safe-error-detail";

import { credentialVaultMessages as m } from "./credential-vault.messages";

/**
 * Maps Desktop credential-vault IPC / daemon failures to localized user-facing
 * messages. Never returns raw bridge error prose so Electron IPC wrappers,
 * Unix socket paths, Windows pipe names, and filesystem paths cannot leak.
 */
export function vaultErrorMessage(
  cause: unknown,
  fallback: Message<string> = m.actionError,
): Message<string> {
  return isDaemonOfflineCause(cause) ? m.serviceUnavailable : fallback;
}

/**
 * Detects raw Electron IPC wrappers, host socket/pipe/filesystem paths, POSIX
 * errno codes, or uncaught JS runtime errors so they never bypass sanitization.
 */
export function hasUnsafeVaultErrorDetail(text: string): boolean {
  return hasUnsafeErrorDetail(text);
}
