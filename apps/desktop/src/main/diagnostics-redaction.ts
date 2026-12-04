import { redact } from "@linger/local-installation/redaction";

const PEM_COMPLETE_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_UNTERMINATED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g;

// Values of keys that look secret in JSON ("accessToken": "…").
const SECRET_JSON_KEY =
  /("[\w.-]*(?:token|secret|password|passwd|passphrase|cookie|credential|api[_-]?key|authorization|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|auth[_-]?key|master[_-]?key)[\w.-]*"\s*:\s*)("(?:[^"\\\n]|\\.)*"|[^\s,}\]]+)/gi;

// HTTP Cookie / Set-Cookie headers (full line so multi-cookie values never leak).
const COOKIE_LINE_RE =
  /(^|[\r\n]\s*|\s)((?:set-cookie|cookie)\s*:\s*)[^\r\n]+/gi;

// HTTP Authorization / Proxy-Authorization headers with any scheme (Bearer, Basic, Token, ApiKey, Digest, AWS4-HMAC-SHA256, etc.).
const AUTH_HEADER_RE =
  /(\b(?:proxy-)?authorization\s*[:=]\s*(?:Bearer|Basic|Token|ApiKey|Digest|NTLM|Negotiate|AWS4-HMAC-SHA256)\s+)[^\r\n"',}]+/gi;

// Standalone Authorization scheme values (e.g. `Bearer <tok>` or `Basic <b64>`).
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;

// Space-separated CLI secret flags (e.g. `--api-key secret`, `--token secret`).
const CLI_SECRET_FLAG_RE =
  /((?:^|\s)--(?:api[_-]?key|token|access[_-]?token|refresh[_-]?token|password|passwd|passphrase|secret|client[_-]?secret)\s+)(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\s"']+)/gi;

// KV / env secrets not already covered by `@linger/local-installation/redaction`.
const EXTRA_KV_SECRET_RE =
  /(\b(?:[A-Z_][\w.-]*[_-])?(?:passphrase|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|auth[_-]?key|master[_-]?key)\b["']?\s*[:=]\s*)(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\s,;}]+)/gi;

// Known API key / OAuth secret / cloud credential prefixes and JWTs.
const KNOWN_SECRET_PREFIX_RE =
  /\b(?:sk[-_][A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|GOCSPX-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,})\b/g;

const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

export function redactDiagnostics(text: string): string {
  const preRedacted = text
    .replace(PEM_COMPLETE_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(PEM_UNTERMINATED_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(SECRET_JSON_KEY, '$1"[REDACTED]"')
    .replace(COOKIE_LINE_RE, "$1$2[REDACTED]")
    .replace(AUTH_HEADER_RE, "$1[REDACTED]")
    .replace(AUTH_SCHEME_RE, "$1 [REDACTED]")
    .replace(CLI_SECRET_FLAG_RE, "$1[REDACTED]")
    .replace(EXTRA_KV_SECRET_RE, "$1[REDACTED]")
    .replace(KNOWN_SECRET_PREFIX_RE, "[REDACTED]")
    .replace(JWT_RE, "[REDACTED]");
  return redact(preRedacted);
}
