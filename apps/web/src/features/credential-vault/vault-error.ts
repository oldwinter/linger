import type { Message } from "@/i18n/messages";

import { credentialVaultMessages as m } from "./credential-vault.messages";

const OFFLINE_ERRNO_RE =
  /\b(?:ENOENT|ECONNREFUSED|ENOTSOCK|EPIPE)\b|\\\\\.\\pipe\\/u;
const ELECTRON_OR_IPC_RE =
  /Error invoking remote method|DaemonControlRequestError|\b(?:ipcRenderer|ipcMain|contextBridge|webContents|lingerDesktop)\.[A-Za-z0-9_.-]+\b|\b(?:credential-vault|local-vaults|local-daemon|desktop-bridge|secure-form|ipc-main|ipc-renderer)[.:/-][A-Za-z0-9_.-]+\b/u;
const ERRNO_RE =
  /\b(?:E2BIG|EACCES|EADDRINUSE|EADDRNOTAVAIL|EAFNOSUPPORT|EAGAIN|EAI_AGAIN|EAI_BADFLAGS|EAI_FAIL|EAI_FAMILY|EAI_MEMORY|EAI_NODATA|EAI_NONAME|EAI_OVERFLOW|EAI_SERVICE|EAI_SOCKTYPE|EALREADY|EAUTH|EBADF|EBADMSG|EBUSY|ECANCELED|ECHILD|ECONNABORTED|ECONNREFUSED|ECONNRESET|EDEADLK|EDEADLOCK|EDESTADDRREQ|EDOM|EDQUOT|EEXIST|EFAULT|EFBIG|EFTYPE|EHOSTDOWN|EHOSTUNREACH|EIDRM|EILSEQ|EINPROGRESS|EINTR|EINVAL|EIO|EISCONN|EISDIR|EKEYEXPIRED|EKEYREJECTED|EKEYREVOKED|ELOOP|EMFILE|EMLINK|EMSGSIZE|EMULTIHOP|ENAMETOOLONG|ENEEDAUTH|ENETDOWN|ENETRESET|ENETUNREACH|ENFILE|ENOBUFS|ENODATA|ENODEV|ENOENT|ENOEXEC|ENOKEY|ENOLCK|ENOMEM|ENOMSG|ENOPROTOOPT|ENOSPC|ENOSR|ENOSTR|ENOSYS|ENOTCONN|ENOTDIR|ENOTEMPTY|ENOTRECOVERABLE|ENOTSOCK|ENOTSUP|ENOTTY|ENXIO|EOPNOTSUPP|EOVERFLOW|EOWNERDEAD|EPERM|EPFNOSUPPORT|EPIPE|EPROCLIM|EPROTO|EPROTONOSUPPORT|EPROTOTYPE|ERANGE|EREMOTEIO|EROFS|ESHUTDOWN|ESOCKTNOSUPPORT|ESPIPE|ESRCH|ESTALE|ETIME|ETIMEDOUT|ETOOMANYREFS|ETXTBSY|EWOULDBLOCK|EXDEV|ERR_IPC_CHANNEL_CLOSED|ERR_SOCKET_CLOSED|ERR_STREAM_DESTROYED|SQLITE_[A-Z_]+|UV_E[A-Z0-9_]+)\b/u;
const PATH_OR_SOCKET_RE =
  /\.sock\b|\bfile:\/\/|\\\\[.?]\\[^\s'"\])}>;,]+|\\\\[^\s\\'"\])}>;,][^\\'"\])}>;,\r\n]*\\[^\s\\'"\])}>;,]+|(?:^|[\s'"([{<:=,;])[A-Za-z]:[\\/][^\s'"\])}>;,]+|(?:^|[\s'"([{<:=,;])~[\\/][^\s'"\])}>;,]+|(?:^|[\s'"([{<:=,;])(?:%[A-Za-z0-9_]+%|\$(?:HOME|TMPDIR|TEMP|TMP|XDG_[A-Z_]+))[\\/][^\s'"\])}>;,]+|(?:^|[\s'"([{<:=,;])\/[^\s'"\])}>;,/]+\/[^\s'"\])}>;,]+|(?:^|[\s'"([{<:=,;])\/\.[^\s'"\])}>;,]+|(?:^|[\s'"([{<:=,;])\/(?:tmp|var|etc|home|Users|srv|opt|proc|sys|dev|run|root|private|mnt|Volumes|Library|Applications|usr|bin|sbin|lib|boot|media|snap|nix)(?=$|[\s'"\])}>:,;./\\])|\b(?:open|openat|stat|lstat|fstat|access|unlink|mkdir|rmdir|chmod|chown|readlink|realpath|connect|bind|listen|dial)\s+(?:unix\b|\[?\/[^\s'"\])}>;,]+)/u;
const JS_RUNTIME_ERROR_RE =
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError|AssertionError):|Cannot (?:read|set|destructure) propert|\bis not (?:a function|defined|iterable|a constructor)\b|\b(?:undefined|null) is not an object\b|\bat\s+\S+\s+\([^)\r\n]+:\d+:\d+\)/u;
const UNSAFE_DETAIL_PATTERNS = [
  ELECTRON_OR_IPC_RE,
  ERRNO_RE,
  PATH_OR_SOCKET_RE,
  JS_RUNTIME_ERROR_RE,
] as const;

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
 * Detects raw Electron IPC wrappers, host socket/pipe/filesystem paths, POSIX
 * errno codes, or uncaught JS runtime errors so they never bypass sanitization.
 */
export function hasUnsafeVaultErrorDetail(text: string): boolean {
  return UNSAFE_DETAIL_PATTERNS.some((pattern) => pattern.test(text));
}
