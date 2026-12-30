import type { Message } from "@/i18n/messages";

import { credentialVaultMessages as m } from "./credential-vault.messages";

const OFFLINE_ERRNO_RE =
  /\b(?:ENOENT|ECONNREFUSED|ENOTSOCK|EPIPE)\b|\\\\\.\\pipe\\/u;
const ELECTRON_OR_IPC_RE =
  /Error invoking remote method|DaemonControlRequestError|\bNo handler registered for\b|\b(?:ipcRenderer|ipcMain|contextBridge|webContents|lingerDesktop|BrowserWindow|safeStorage)\.[A-Za-z0-9_.-]+\b|\b(?:credential-vault|local-vaults|local-daemon|desktop-bridge|secure-form|ipc-main|ipc-renderer)[.:/-][A-Za-z0-9_.-]+\b|\bnode:(?:internal\/|fs\b|net\b|http\b|https\b|tls\b|crypto\b|child_process\b|worker_threads\b|vm\b|path\b|os\b)|\b(?:dial|connect|listen)\s+(?:unix|unixpacket|unixgram|tcp[46]?|udp[46]?|ip[46]?)\b|\b(?:unix|unixpacket|unixgram|ipc):\/\//u;
const ERRNO_RE =
  /\b(?:E2BIG|EACCES|EADDRINUSE|EADDRNOTAVAIL|EADV|EAFNOSUPPORT|EAGAIN|EALREADY|EAUTH|EBADARCH|EBADE|EBADEXEC|EBADF|EBADFD|EBADMACHO|EBADMSG|EBADR|EBADRPC|EBADRQC|EBADSLT|EBFONT|EBUSY|ECANCELED|ECANCELLED|ECHILD|ECHRNG|ECOMM|ECONNABORTED|ECONNREFUSED|ECONNRESET|EDEADLK|EDEADLOCK|EDESTADDRREQ|EDEVERR|EDOM|EDOTDOT|EDQUOT|EEXIST|EFAULT|EFBIG|EFTYPE|EHOSTDOWN|EHOSTUNREACH|EHWPOISON|EIDRM|EILSEQ|EINPROGRESS|EINTEGRITY|EINTR|EINVAL|EIO|EISCONN|EISDIR|EISNAM|EKEYEXPIRED|EKEYREJECTED|EKEYREVOKED|EL2HLT|EL2NSYNC|EL3HLT|EL3RST|ELIBACC|ELIBBAD|ELIBEXEC|ELIBMAX|ELIBSCN|ELNRNG|ELOOP|EMEDIUMTYPE|EMFILE|EMLINK|EMSGSIZE|EMULTIHOP|ENAMETOOLONG|ENAVAIL|ENEEDAUTH|ENETDOWN|ENETRESET|ENETUNREACH|ENFILE|ENOANO|ENOATTR|ENOBUFS|ENOCSI|ENODATA|ENODEV|ENOENT|ENOEXEC|ENOKEY|ENOLCK|ENOLINK|ENOMEDIUM|ENOMEM|ENOMSG|ENONET|ENOPKG|ENOPOLICY|ENOPROTOOPT|ENOSPC|ENOSR|ENOSTR|ENOSYS|ENOTBLK|ENOTCONN|ENOTDIR|ENOTEMPTY|ENOTNAM|ENOTRECOVERABLE|ENOTSOCK|ENOTSUP|ENOTTY|ENOTUNIQ|ENXIO|EOPNOTSUPP|EOVERFLOW|EOWNERDEAD|EPERM|EPFNOSUPPORT|EPIPE|EPROCLIM|EPROCUNAVAIL|EPROGMISMATCH|EPROGUNAVAIL|EPROTO|EPROTONOSUPPORT|EPROTOTYPE|EPWROFF|EQFULL|ERANGE|EREMCHG|EREMOTE|EREMOTEIO|ERESTART|ERFKILL|EROFS|ERPCMISMATCH|ESHLIBVERS|ESHUTDOWN|ESOCKTNOSUPPORT|ESPIPE|ESRCH|ESRMNT|ESTALE|ESTRPIPE|ETIME|ETIMEDOUT|ETOOMANYREFS|ETXTBSY|EUCLEAN|EUNATCH|EUSERS|EWOULDBLOCK|EXDEV|EXFULL|(?:ERR|EAI|UV_E|SQLITE|ERROR|NTSTATUS)_[A-Z0-9_]+|WSA[A-Z0-9_]{3,}|0x[Cc]000[0-9A-Fa-f]{4})\b|\bSQLSTATE\s+[0-9A-Z]{5}\b/u;
const PATH_OR_SOCKET_RE =
  /\.sock\b|\b[Ff][Ii][Ll][Ee]:\/|\\\\[.?]\\[^\s'"\p{Pe}\p{Pf};,\r\n]+|\\\\[^\s\\'"\p{Pe}\p{Pf};,\r\n][^\\'"\p{Pe}\p{Pf};,\r\n]*\\[^\s\\'"\p{Pe}\p{Pf};,\r\n]+|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])\\(?:[^\\\s'"\p{Pe}\p{Pf};,\r\n]+\\)+[^\\\s'"\p{Pe}\p{Pf};,\r\n]+|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])[A-Za-z]:(?:\\|\/(?!\/))|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])~[A-Za-z0-9._-]*[\\/]|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])\.{1,2}[\\/][^\s'"\p{Pe}\p{Pf};,\r\n]+|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])(?:%[A-Za-z0-9_]+%|\$(?:HOME|TMPDIR|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_[A-Z_]+))[\\/]|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])\/(?:[^/\s'"\p{Pe}\p{Pf};,\r\n][^/'"\p{Pe}\p{Pf};,\r\n]{0,80}\/)+[^/\s'"\p{Pe}\p{Pf};,\r\n]+|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])\/\.[^\s'"\p{Pe}\p{Pf};,\r\n]+|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])\/(?:tmp|var|etc|home|Users|srv|opt|proc|sys|dev|run|root|private|mnt|Volumes|Library|Applications|System|usr|bin|sbin|lib|lib64|boot|media|snap|nix)(?=$|[\s\p{P}\p{S}])|\b(?:open|openat|stat|lstat|fstat|statx|access|unlink|rmdir|mkdir|chmod|chown|readlink|realpath|readdir|scandir|symlink|truncate|umount|chdir|chroot)\s+["'\p{Pi}\p{Ps}]?\/(?:(?=$|[\s:,;"'\p{Pe}\p{Pf}])|[^\s'"\p{Pe}\p{Pf};,\r\n])|\b(?:read|write|remove|rename|connect|bind|listen|dial|link|mount|exec|spawn)\s+["'\p{Pi}\p{Ps}]?\/(?:(?=$|[:,;"'\p{Pe}\p{Pf}])|[^\s'"\p{Pe}\p{Pf};,\r\n])/u;
const JS_RUNTIME_ERROR_RE =
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError|AssertionError|SystemError|InternalError|DOMException)\b|[Cc]annot (?:read|set|destructure|convert|redefine|delete|assign|create|access|call|invoke)\s+(?:propert|undefined\b|null\b|a Symbol|a BigInt|'[^']+' before initialization)|\bis not (?:a function|defined|iterable|a constructor|valid JSON|extensible)\b|\b(?:undefined|null) is not an (?:object|iterable)\b|\bhas no properties\b|\bJSON\.parse:|\bUnexpected (?:end of JSON input|token\b.*\bJSON)\b|\b(?:Maximum call stack size exceeded|Converting circular structure to JSON|Assignment to constant variable|nil pointer dereference|index out of range|slice bounds out of range|segmentation fault|fatal error:)\b|\b(?:panic:|goroutine\s+\d+|runtime error:)|\bat\s+(?:\S+\s+\([^)\r\n]+:\d+:\d+\)|(?:file:\/\/|\/|[A-Za-z]:[\\/])\S+:\d+:\d+)|\.go:\d+\b/u;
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
