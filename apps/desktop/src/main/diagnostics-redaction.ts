import { redact } from "@linger/local-installation/redaction";

const PEM_COMPLETE_RE =
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_UNTERMINATED_RE =
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----[\s\S]*/g;

// Values of keys that look secret in JSON ("accessToken": "...").
// Segment lengths are bounded to keep matching strictly linear-time (no ReDoS).
const SECRET_JSON_KEY =
  /("[\w.-]{0,64}(?:token|secret|password|passwd|passphrase|cookie|credential|api[_-]?key|apikey|fal[_-]?key|gateway[_-]?key|magpie[_-]?key|caller[_-]?key|callerkey|authorization|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|auth[_-]?key|master[_-]?key|session[_-]?(?:id|token|key)|jwt)[\w.-]{0,64}"[ \t]*:[ \t]*)("(?:[^"\\\r\n]|\\.)*"|\[REDACTED\]|[^\s,}\]]+)/gi;

// HTTP Cookie / Set-Cookie headers (full line so multi-cookie values never leak).
const COOKIE_LINE_RE =
  /(^|[^\w-])((?:set-cookie|cookie)[ \t]*:[ \t]*)[^\r\n]+/gi;

// HTTP Authorization / Proxy-Authorization headers with any common auth scheme
// (Bearer, Basic, Token, ApiKey, Key [Fal], Bot, OAuth, Digest, AWS4-HMAC-SHA256, etc.).
const AUTH_HEADER_RE =
  /(\b(?:proxy-)?authorization[ \t]*[:=][ \t]*)(?:Bearer|Basic|Token|ApiKey|Key|Bot|OAuth|Digest|NTLM|Negotiate|AWS4-HMAC-SHA256|MAC|HOBA|Mutual|SCRAM-SHA-256)[ \t]+[^\r\n"',}]+/gi;

// Custom API/session key HTTP headers (e.g. x-api-key, x-fal-key, x-gateway-key, anthropic-api-key).
const CUSTOM_SECRET_HEADER_RE =
  /(^|[^\w-])((?:x-(?:api|fal|auth|access|session|csrf|gateway|magpie|caller)[-_]?(?:key|token)|anthropic-api-key)[ \t]*[:=][ \t]*)[^\r\n"',}\s]+/gi;

// Standalone Authorization scheme values (e.g. `Bearer <tok>` or `Basic <b64>`).
const AUTH_SCHEME_RE = /\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{4,}/gi;

// URL userinfo credentials, both `scheme://user:pass@` and token-only `scheme://token@`.
const URL_USERINFO_RE =
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,15}:\/\/)[^\s/@"'<>]+@/gi;

// Sensitive URL query and fragment parameters (`?token=`, `&api_key=`, `#access_token=`, etc.).
const URL_PARAM_SECRET_RE =
  /([?&#](?:[\w.-]{0,32}[_-])?(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|gateway[_-]?key|magpie[_-]?key|caller[_-]?key|callerkey|key|secret|client[_-]?secret|password|passwd|auth|session|sig|signature|code|jwt|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature)=)[^&#\s"'<>]+/gi;

// Space-separated CLI secret flags (e.g. `--api-key secret`, `--token secret`, `--fal-key secret`).
const CLI_SECRET_FLAG_RE =
  /((?:^|[ \t])--[a-z0-9_-]{0,32}(?:api[_-]?key|apikey|fal[_-]?key|gateway[_-]?key|magpie[_-]?key|caller[_-]?key|callerkey|token|password|passwd|passphrase|secret)[ \t]+)(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s"']+)/gim;

// KV / env secrets not already covered by `@linger/local-installation/redaction`.
// Skip already-redacted quoted JSON values (`"[REDACTED]"`) so JSON stays valid
// and repeated `redactDiagnostics` passes are strictly idempotent.
const EXTRA_KV_SECRET_RE =
  /(\b(?:[A-Z_][\w.-]{0,64}[_-])?(?:passphrase|private[_-]?key|access[_-]?key|signing[_-]?key|encryption[_-]?key|auth[_-]?key|master[_-]?key|fal[_-]?key|gateway[_-]?key|magpie[_-]?key|caller[_-]?key|callerkey)\b["']?[ \t]*[:=][ \t]*)(?!"\[REDACTED\]")(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s,;}]+)/gi;

// Loopback proxy capability prefix paths (`/p/<>=16 hex>`), matching Go redact
// semantics: terminated by any char outside `[A-Za-z0-9_-]` (including `\\`, `` ` ``,
// `&`, `.`, `/`, `?`, `#`, whitespace, or EOF). Idempotent once replaced.
const CAPABILITY_PREFIX_RE = /(\/p\/)[0-9a-f]{16,}(?![A-Za-z0-9_-])/gi;

// Known API key / OAuth secret / cloud credential prefixes, webhooks, and JWTs.
const WEBHOOK_URL_SECRET_RE =
  /https?:\/\/(?:hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]+|(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9._-]+)/gi;

const KNOWN_SECRET_PREFIX_RE =
  /\b(?:sk-lx-[A-Za-z0-9_-]{8,}|sk[-_][A-Za-z0-9_-]{8,}|rk_(?:live|test)_[A-Za-z0-9_-]{10,}|whsec_[A-Za-z0-9_-]{10,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[0-9]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|GOCSPX-[A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|fal_[A-Za-z0-9_-]{16,}|(?:th_(?:agent|run|sess|usr|api|pat)|thk|lng|lmc|mcp_ctx|cli_ctx)_[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?|SG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|ya29\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)*|pypi-[A-Za-z0-9_-]{16,})\b/g;

const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g;

export function redactDiagnostics(text: string): string {
  let preRedacted = text;
  if (preRedacted.includes("-----BEGIN ")) {
    if (preRedacted.includes("-----END ")) {
      preRedacted = preRedacted.replace(
        PEM_COMPLETE_RE,
        "[REDACTED_PRIVATE_KEY]",
      );
    }
    preRedacted = preRedacted.replace(
      PEM_UNTERMINATED_RE,
      "[REDACTED_PRIVATE_KEY]",
    );
  }
  preRedacted = preRedacted
    .replace(SECRET_JSON_KEY, '$1"[REDACTED]"')
    .replace(COOKIE_LINE_RE, "$1$2[REDACTED]")
    .replace(AUTH_HEADER_RE, "$1[REDACTED]")
    .replace(CUSTOM_SECRET_HEADER_RE, "$1$2[REDACTED]")
    .replace(URL_USERINFO_RE, "$1[REDACTED]@")
    .replace(URL_PARAM_SECRET_RE, "$1[REDACTED]")
    .replace(CLI_SECRET_FLAG_RE, "$1[REDACTED]")
    .replace(EXTRA_KV_SECRET_RE, "$1[REDACTED]")
    .replace(CAPABILITY_PREFIX_RE, "$1[REDACTED]")
    .replace(WEBHOOK_URL_SECRET_RE, "[REDACTED]")
    .replace(KNOWN_SECRET_PREFIX_RE, "[REDACTED]")
    .replace(JWT_RE, "[REDACTED]");
  return redact(preRedacted).replace(AUTH_SCHEME_RE, "$1 [REDACTED]");
}
