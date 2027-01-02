const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const C1_CSI = String.fromCharCode(0x9b);
const C1_ST = String.fromCharCode(0x9c);
const C1_OSC = String.fromCharCode(0x9d);
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC}(?:\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|\\[[0-?]*[ -/]*[@-~]|[@-Z\\\\-_])|${C1_CSI}[0-?]*[ -/]*[@-~]|${C1_OSC}[^${BEL}${ESC}${C1_ST}]*(?:${BEL}|${ESC}\\\\|${C1_ST})|\\ufffd(?:\\[[0-?]*[ -.]*[@-~]|[0-9;?]+[ -.]*[@-~]|[A-Za-z](?=$|[\\s"'/\\\\([\\]{}:;,.-]))|\\ufffd`,
  "gu",
);

export function stripAnsiEscapes(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function stripAnsiEscapesToSpace(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, " ");
}

const OFFLINE_VAULT_ERRNO_RE =
  /\b(?:ENOENT|ECONNREFUSED|ENOTSOCK|EPIPE)\b|\\\\\.\\pipe\\/u;
const ELECTRON_OR_IPC_RE =
  /Error invoking remote method|DaemonControlRequestError|\bNo handler registered for\b|\b(?:getaddrinfo|getnameinfo)\s+[A-Z0-9_]+\b|\b(?:ipcRenderer|ipcMain|contextBridge|webContents|lingerDesktop|BrowserWindow|safeStorage)\.[A-Za-z0-9_.-]+\b|\b(?:credential-vault|local-vaults|local-daemon|desktop-bridge|secure-form|ipc-main|ipc-renderer)[.:/-][A-Za-z0-9_.-]+\b|\bnode:(?:internal\/|fs\b|net\b|http\b|https\b|tls\b|crypto\b|child_process\b|worker_threads\b|vm\b|path\b|os\b)|\b(?:dial|connect|listen)\s+(?:unix|unixpacket|unixgram|tcp[46]?|udp[46]?|ip[46]?)\b|\b(?:unix|unixpacket|unixgram|ipc):\/\//u;
const ERRNO_RE =
  /\b(?:E2BIG|EACCES|EADDRINUSE|EADDRNOTAVAIL|EADV|EAFNOSUPPORT|EAGAIN|EALREADY|EASYNC|EAUTH|EBADARCH|EBADE|EBADEXEC|EBADF|EBADFD|EBADMACHO|EBADMSG|EBADR|EBADRPC|EBADRQC|EBADSLT|EBFONT|EBUSY|ECANCELED|ECANCELLED|ECAPMODE|ECHILD|ECHRNG|ECOMM|ECONNABORTED|ECONNREFUSED|ECONNRESET|EDEADLK|EDEADLOCK|EDESTADDRREQ|EDEVERR|EDOM|EDOOFUS|EDOTDOT|EDQUOT|EEXIST|EFAULT|EFBIG|EFTYPE|EHOSTDOWN|EHOSTUNREACH|EHWPOISON|EIDRM|EILSEQ|EINPROGRESS|EINTEGRITY|EINTR|EINVAL|EIO|EIPSEC|EISCONN|EISDIR|EISNAM|EKEYEXPIRED|EKEYREJECTED|EKEYREVOKED|EL2HLT|EL2NSYNC|EL3HLT|EL3RST|ELAST|ELIBACC|ELIBBAD|ELIBEXEC|ELIBMAX|ELIBSCN|ELNRNG|ELOOP|EMEDIUMTYPE|EMFILE|EMLINK|EMSGSIZE|EMULTIHOP|ENAMETOOLONG|ENAVAIL|ENEEDAUTH|ENETDOWN|ENETRESET|ENETUNREACH|ENFILE|ENOANO|ENOATTR|ENOBUFS|ENOCSI|ENODATA|ENODEV|ENOENT|ENOEXEC|ENOKEY|ENOLCK|ENOLINK|ENOMEDIUM|ENOMEM|ENOMSG|ENONET|ENOPKG|ENOPOLICY|ENOPROTOOPT|ENOSPC|ENOSR|ENOSTR|ENOSYS|ENOTBLK|ENOTCAPABLE|ENOTCONN|ENOTDIR|ENOTEMPTY|ENOTFOUND|ENOTNAM|ENOTRECOVERABLE|ENOTSOCK|ENOTSUP|ENOTTY|ENOTUNIQ|ENXIO|EOPNOTSUPP|EOVERFLOW|EOWNERDEAD|EPERM|EPFNOSUPPORT|EPIPE|EPROCLIM|EPROCUNAVAIL|EPROGMISMATCH|EPROGUNAVAIL|EPROTO|EPROTONOSUPPORT|EPROTOTYPE|EPWROFF|EQFULL|ERANGE|EREMCHG|EREMOTE|EREMOTEIO|ERESTART|ERFKILL|EROFS|ERPCMISMATCH|ESHLIBVERS|ESHUTDOWN|ESOCKTNOSUPPORT|ESPIPE|ESRCH|ESRMNT|ESTALE|ESTRPIPE|ETIME|ETIMEDOUT|ETOOMANYREFS|ETXTBSY|EUCLEAN|EUNATCH|EUNUSED\d+|EUSERS|EWOULDBLOCK|EXDEV|EXFULL|(?:ERR|EAI|SQLITE|ERROR|NTSTATUS|STATUS)_[A-Z0-9_]+|E_[A-Z0-9_]{3,}|UV_E[A-Z0-9_]+|WSA[A-Z0-9_]{3,}|0x[8Cc][0-9A-Fa-f]{7})\b|\b(?:WinError|Win32\s+error)\s+\d+\b|\bSQLSTATE\s+[0-9A-Z]{5}\b/u;
const PATH_OR_SOCKET_RE =
  /\.sock\b|\b[Ff][Ii][Ll][Ee]:\/|\\\\[.?]\\[^\s'"\p{Pe}\p{Pf};,\r\n]+|\\\\[^\s\\'"\p{Pe}\p{Pf};,\r\n][^\\'"\p{Pe}\p{Pf};,\r\n]*\\[^\s\\'"\p{Pe}\p{Pf};,\r\n]+|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])\\(?:[^\\\s'"\p{Pe}\p{Pf};,\r\n]+\\)+[^\\\s'"\p{Pe}\p{Pf};,\r\n]+|(?:^|[\s\p{P}\p{S}\p{Lo}])[A-Za-z0-9._-]+\\[A-Za-z0-9._-]+|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])[A-Za-z]:(?:\\|\/(?!\/))|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])~[A-Za-z0-9._-]*[\\/]|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])\.{1,2}[\\/][^\s'"\p{Pe}\p{Pf};,\r\n]+|(?:^|(?![\\/])[\s\p{P}\p{S}])\.[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+|(?:^|[\s"'([{:=,])[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]*\.[A-Za-z0-9]{1,8}(?=$|[\s\p{P}\p{S}])|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])(?:%[A-Za-z0-9_]+%|\$(?:HOME|TMPDIR|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_[A-Z_]+))[\\/]|(?:^|(?![\\/])[\s\p{P}\p{S}])\/(?:[^/\s'"\p{Pe}\p{Pf};,\r\n][^/'"\p{Pe}\p{Pf};,\r\n]{0,80}\/)+[^/\s'"\p{Pe}\p{Pf};,\r\n]+|\p{Lo}\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])\/\.[^\s'"\p{Pe}\p{Pf};,\r\n]+|(?:^|(?![\\/])[\s\p{P}\p{S}\p{Lo}])\/(?:tmp|var|etc|home|Users|srv|opt|proc|sys|dev|run|root|private|mnt|Volumes|Library|Applications|System|usr|bin|sbin|lib|lib64|boot|media|snap|nix|sandbox|scratch)(?=$|[\s\p{P}\p{S}/])|^\s*["'\p{Pi}\p{Ps}]?\/[^\s'"\p{Pe}\p{Pf};,\r\n]*(?:["'\p{Pe}\p{Pf}]?\s*$|\s*:)|\b(?:open|openat|openat2|stat|lstat|fstat|statx|fstatat|access|faccessat|unlink|unlinkat|rmdir|mkdir|mkdirat|chmod|fchmod|chown|lchown|fchown|readlink|readlinkat|realpath|readdir|scandir|symlink|symlinkat|truncate|ftruncate|umount|umount2|chdir|fchdir|chroot|mkdtemp|mknod|mkfifo|statfs|fstatfs|utimes|utimensat|(?:readFile|writeFile|appendFile|opendir|readdir|stat|lstat|fstat|access|unlink|rm|rmdir|mkdir|mkdtemp|rename|copyFile|cp|chmod|chown|lchown|utimes|lutimes|realpath|readlink|symlink|link|truncate|exists|watch|watchFile|createReadStream|createWriteStream)(?:Sync)?)\s+["'\p{Pi}\p{Ps}]?(?:\/(?:(?=$|[\s:,;"'\p{Pe}\p{Pf}])|[^\s'"\p{Pe}\p{Pf};,\r\n])|[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+)|\b(?:read|write|remove|rename|connect|bind|listen|dial|link|mount|exec|spawn)\s+["'\p{Pi}\p{Ps}]?(?:\/(?:(?=$|[:,;"'\p{Pe}\p{Pf}])|[^\s'"\p{Pe}\p{Pf};,\r\n])|[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+)/u;
const JS_RUNTIME_ERROR_RE =
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError|AssertionError|SystemError|InternalError|DOMException)\b|[Cc]annot (?:read|set) propert(?:y|ies)\b[^.\r\n]*\bof (?:undefined|null)\b|[Cc]annot access '[^']+' before initialization\b|[Cc]annot destructure property\b[^.\r\n]*\b(?:undefined|null)\b|[Cc]annot convert (?:undefined or null to object|a Symbol value|a BigInt value)\b|[Cc]annot mix BigInt and other types\b|[Cc]annot (?:read|write|access) private (?:member|method)\b|[Cc]annot assign to read only property\b|[Cc]annot (?:redefine|delete|define|add) property\b[^.\r\n]*(?::|\bof\b|object is not extensible)|[Cc]annot use 'in' operator to search for\b|[Cc]annot call a class as a function\b|[Cc]annot create property '[^']+' on (?:string|number|boolean|symbol|undefined|null)\b|\bcan't (?:access property|destructure)\b[^.\r\n]*\b(?:null|undefined)\b|\bis not (?:a function|defined|iterable|a constructor|valid JSON|extensible)\b|\b(?:undefined|null) is not an (?:object|iterable)\b|\bhas no properties\b|\bInvalid (?:array length|typed array length|time value|count value|code point)\b|\bof object '#<|\bJSON\.parse:|\bUnexpected (?:end of JSON input|token\b.*\bJSON)\b|\b(?:Maximum call stack(?: size exceeded)?|Converting circular structure(?: to JSON)?|Assignment to constant variable|nil pointer dereference|index out of range|slice bounds out of range|segmentation fault|fatal error:)\b|\b(?:panic:|goroutine\s+\d+|runtime error:|Traceback\s+\(most recent call last\):)|\bFile\s+"[^"\r\n]+",\s+line\s+\d+\b|\bat\s+(?:async\s+)?<anonymous>(?:\s*\([^)\r\n]*\))?|\bat\s+(?:(?:async\s+)?\S+\s+\([^)\r\n]+:\d+:\d+\)|(?:file:\/\/|\/|[A-Za-z]:[\\/])\S+:\d+:\d+)|\.go:\d+\b/u;
const SQL_INTERNAL_RE =
  /\b(?:SQLSTATE\s*\(?[0-9A-Z]{5}\)?|SQLITE_[A-Z0-9_]+|pq:\s|pgx:\s|ERROR:\s+(?:relation|column|syntax error at or near|duplicate key value violates)|relation\s+"[^"]+"\s+does not exist|column\s+"[^"]+"\s+(?:of relation\s+"[^"]+"\s+)?does not exist|violates (?:unique|foreign key|not-null|check) constraint\s+"[^"]+")/u;
const INTERNAL_NETWORK_URL_RE =
  /\b(?:https?|wss?):\/\/(?:127\.\d|localhost\b|\[::1\]|\[::ffff:127\.\d|0\.0\.0\.0\b|10\.\d|192\.168\.\d|172\.(?:1[6-9]|2\d|3[01])\.\d)/iu;
const CREDENTIAL_HEADER_OR_TOKEN_RE =
  /\b(?:authorization|proxy-authorization|x-api-key|set-cookie|cookie)\s*:|\bbearer\s+[A-Za-z0-9._~+/=-]{6,}|\b[a-z][a-z0-9+.-]*:\/\/[^\s/@"'<>]+@/iu;
const SYSCALL_TAIL_RE =
  /\b(?:connect|dial|listen|bind|accept|read|write|open|stat|unlink|mkdir|rename):\s+(?:E[A-Z0-9_]+|no such file or directory|connection refused|connection reset by peer|connection timed out|permission denied|broken pipe|network is unreachable|host is down|no route to host|operation timed out|i\/o timeout|address already in use|not a socket|file exists|is a directory|not a directory|invalid argument)\b/iu;
const SYSCALL_OR_NET_ERROR_RE =
  /\bsyscall(?:\.[A-Za-z0-9_]+|["']?\s*[:=]\s*['"]?[A-Za-z_][A-Za-z0-9_.-]*|\s+['"]?(?:accept4?|access|bind|chdir|chmod|chown|chroot|close|connect|copyfile|dial|dup[23]?|epoll_(?:create|ctl|wait)|exec(?:ve)?|faccessat|fchdir|fchmod|fchown|fcntl|fdatasync|flock|fork|fstat(?:at|fs)?|fsync|ftruncate|getaddrinfo|getnameinfo|getpeername|getsockname|getsockopt|ioctl|kevent|kill|kqueue|lchown|link(?:at)?|listen|lseek|lstat|mkdir(?:at)?|mkdtemp|mkfifo|mknod|mmap|mount|mprotect|munmap|open(?:at2?)?|pipe2?|poll|posix_spawn|ppoll|prctl|pread|pselect|ptrace|pwrite|readdir|readlink(?:at)?|readv?|realpath|recv(?:from|msg)?|rename(?:at)?|rmdir|scandir|seccomp|select|send(?:file|msg|to)?|setsockopt|shutdown|socket(?:pair)?|spawn|stat(?:fs|x)?|symlink(?:at)?|truncate|umount2?|unlink(?:at)?|utimensat|utimes|uv_[a-z0-9_]+|vfork|wait(?:4|pid)|writev?)\b)|\berrno["']?\s*[:=]\s*-?\d+\b|\bconnect:\s*(?:connection\s+(?:refused|reset\s+by\s+peer|timed\s+out)|no\s+such\s+file\s+or\s+directory|network\s+is\s+unreachable|host\s+is\s+down|permission\s+denied)\b|\bdial\s+(?:tcp[46]?|udp[46]?|unix(?:packet|gram)?)\b/iu;
const UNSAFE_DETAIL_PATTERNS = [
  ELECTRON_OR_IPC_RE,
  ERRNO_RE,
  PATH_OR_SOCKET_RE,
  JS_RUNTIME_ERROR_RE,
  SQL_INTERNAL_RE,
  INTERNAL_NETWORK_URL_RE,
  CREDENTIAL_HEADER_OR_TOKEN_RE,
  SYSCALL_TAIL_RE,
  SYSCALL_OR_NET_ERROR_RE,
] as const;

const NATIVE_JS_RUNTIME_ERROR_NAME_RE =
  /^(?:(?:Type|Reference|Syntax|Range|URI|Eval|Aggregate)Error|DOMException)$/;

const LOCAL_DAEMON_OFFLINE_RE =
  /DaemonControlRequestError|\\\\\.\\pipe\\|\b(?:ECONNREFUSED|ENOTSOCK|EPIPE|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH)\b|\b(?:connect|dial)\s+(?:ENOENT|unix|unixpacket|unixgram|tcp[46]?)\b|\bENOENT\b[^\r\n]*\.sock\b|\.sock\b[^\r\n]*\bENOENT\b/u;

/**
 * Detects credential-vault daemon-offline failures (explicit `daemon_offline`
 * kind or socket/pipe connect errnos across structured error fields).
 */
export function isDaemonOfflineCause(cause: unknown): boolean {
  const detail = cause && typeof cause === "object" ? cause : null;
  if (detail && "kind" in detail && detail.kind === "daemon_offline") {
    return true;
  }
  const values = [
    detail && "code" in detail && detail.code,
    detail && "errnoCode" in detail && detail.errnoCode,
    detail && "reason" in detail && detail.reason,
    detail && "error" in detail && detail.error,
    detail && "message" in detail ? detail.message : cause,
  ];
  return values.some(
    (value) => typeof value === "string" && OFFLINE_VAULT_ERRNO_RE.test(value),
  );
}

/**
 * Detects local-daemon IPC socket/transport connection failures (without
 * misclassifying filesystem `ENOENT` on user vault paths as daemon offline).
 */
export function isLocalDaemonSocketOffline(cause: unknown): boolean {
  const detail = cause && typeof cause === "object" ? cause : null;
  if (detail && "kind" in detail && detail.kind === "daemon_offline") {
    return true;
  }
  const values = [
    detail && "code" in detail && detail.code,
    detail && "errnoCode" in detail && detail.errnoCode,
    detail && "reason" in detail && detail.reason,
    detail && "error" in detail && detail.error,
    detail && "message" in detail ? detail.message : cause,
  ].filter((value): value is string => typeof value === "string");
  if (values.some((value) => LOCAL_DAEMON_OFFLINE_RE.test(value))) {
    return true;
  }
  const hasEnoentCode =
    (detail !== null && "code" in detail && detail.code === "ENOENT") ||
    (detail !== null && "errnoCode" in detail && detail.errnoCode === "ENOENT");
  return (
    hasEnoentCode &&
    values.some((value) => /\.sock\b|\bconnect\b|\\\\\.\\pipe\\/u.test(value))
  );
}

/**
 * Detects raw Electron IPC wrappers, host socket/pipe/filesystem paths, POSIX
 * / Win32 / NTSTATUS errno codes, internal loopback/private URLs, credential
 * headers/tokens, syscall/network transport errors, SQL internals, or uncaught
 * JS/DOM runtime errors so they never bypass UI error sanitization.
 */
export function hasUnsafeErrorDetail(text: string): boolean {
  const cleaned = stripAnsiEscapes(text);
  if (UNSAFE_DETAIL_PATTERNS.some((pattern) => pattern.test(cleaned))) {
    return true;
  }
  const spaced = stripAnsiEscapesToSpace(text);
  return (
    spaced !== cleaned &&
    UNSAFE_DETAIL_PATTERNS.some((pattern) => pattern.test(spaced))
  );
}

function isNativeRuntimeError(error: unknown): boolean {
  if (
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError ||
    error instanceof RangeError ||
    error instanceof URIError ||
    error instanceof EvalError ||
    (typeof AggregateError !== "undefined" &&
      error instanceof AggregateError) ||
    (typeof DOMException !== "undefined" && error instanceof DOMException)
  ) {
    return true;
  }
  if (Object.prototype.toString.call(error) === "[object DOMException]") {
    return true;
  }
  return (
    error !== null &&
    typeof error === "object" &&
    "name" in error &&
    typeof (error as { name?: unknown }).name === "string" &&
    NATIVE_JS_RUNTIME_ERROR_NAME_RE.test((error as { name: string }).name)
  );
}

/**
 * Formats an error for user-facing UI alerts: rejects native JS/DOM runtime
 * exceptions, empty messages, JS engine runtime prose, host paths/sockets,
 * internal URLs, credential headers/tokens, syscall/errno codes, stack frames,
 * and SQL internals, falling back to `fallback`, while preserving clean
 * user-facing domain messages.
 */
export function formatSafeUiError(error: unknown, fallback: string): string {
  if (isNativeRuntimeError(error)) {
    return fallback;
  }
  let raw = "";
  if (error instanceof Error) {
    raw = error.message;
  } else if (
    error !== null &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    raw = (error as { message: string }).message;
  }
  const serverMessage =
    error !== null &&
    typeof error === "object" &&
    "serverMessage" in error &&
    typeof (error as { serverMessage?: unknown }).serverMessage === "string"
      ? (error as { serverMessage: string }).serverMessage
      : "";
  if (serverMessage && hasUnsafeErrorDetail(serverMessage)) {
    return fallback;
  }
  if (hasUnsafeErrorDetail(raw)) {
    return fallback;
  }
  const message = stripAnsiEscapes(raw).trim();
  if (!message) {
    return fallback;
  }
  return message;
}
