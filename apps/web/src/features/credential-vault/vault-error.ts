import type { Message } from "@/i18n/messages";

import { credentialVaultMessages as m } from "./credential-vault.messages";

const OFFLINE_ERRNO_RE =
  /\b(?:ENOENT|ECONNREFUSED|ENOTSOCK|EPIPE)\b|\\\\\.\\pipe\\/u;
const UNSAFE_BRIDGE_OR_RUNTIME_RE =
  /Error invoking remote method|DaemonControlRequestError|\b(?:credential-vault|local-vaults|local-daemon|desktop-bridge|secure-form|ipc-main)\.[A-Za-z0-9_-]+\b|\b(?:ENOENT|ECONNREFUSED|ENOTSOCK|EPIPE|EACCES|EPERM|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EISDIR|ENOTDIR|EROFS|EBUSY|EMFILE|ENOSPC|EADDRINUSE|EADDRNOTAVAIL|EAI_AGAIN)\b|\.sock\b|\\\\\.\\pipe\\|\\\\[A-Za-z0-9._-]+\\[^\s'"]+|(?:^|[\s'"(:=])[A-Za-z]:[\\/][^\s'"]+|(?:^|[\s'"(:=])~\/[^\s'"]+|(?:^|[\s'"(:=])\/(?!\/)(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|(?:^|[\s'"(:=])\/\.[A-Za-z0-9._-]+|\b(?:TypeError|ReferenceError|SyntaxError|RangeError):|Cannot (?:read|destructure) propert|\bis not a function\b/u;

/**
 * Maps Desktop credential-vault IPC / daemon failures to localized user-facing
 * messages. Never returns raw bridge error prose so Electron IPC wrappers,
 * Unix socket paths, Windows pipe names, and filesystem paths cannot leak.
 */
export function vaultErrorMessage(
  cause: unknown,
  fallback: Message<string> = m.actionError,
): Message<string> {
  const detail = cause && typeof cause === "object" ? cause : null;
  if (detail && "kind" in detail && detail.kind === "daemon_offline") {
    return m.serviceUnavailable;
  }
  // Electron may preserve only the errno in the wrapped message. Never
  // display bridge text itself: even an unknown failure can contain paths.
  const values = [
    detail && "code" in detail && detail.code,
    detail && "errnoCode" in detail && detail.errnoCode,
    detail && "reason" in detail && detail.reason,
    detail && "error" in detail && detail.error,
    detail && "message" in detail ? detail.message : cause,
  ];
  return values.some(
    (value) => typeof value === "string" && OFFLINE_ERRNO_RE.test(value),
  )
    ? m.serviceUnavailable
    : fallback;
}

/**
 * Detects raw Electron IPC wrappers, host socket/pipe paths, or uncaught JS
 * runtime errors so they never bypass sanitization into user-visible UI.
 */
export function hasUnsafeVaultErrorDetail(text: string): boolean {
  return UNSAFE_BRIDGE_OR_RUNTIME_RE.test(text);
}
