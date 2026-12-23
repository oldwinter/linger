/** Uniform redaction token used in command previews, tooltips, and diagnostics. */
export const COMMAND_REDACTED_PLACEHOLDER = "[REDACTED]";

/**
 * Collapses OS home-directory prefixes (`/Users/<name>/`, `/home/<name>/`,
 * `C:\Users\<name>\`) to `~/` or `~\`.
 */
export function redactHomePrefix(value: string): string {
  return value
    .replace(/\/(?:Users|home)\/[^/\s'"<>)}\]]+\//gu, "~/")
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"<>)}\]]+\\/gu, "~\\");
}

/**
 * Redacts credentials, tokens, headers, embedded URL userinfo, sensitive CLI
 * flags, env assignments, and query parameters from shell command text while
 * preserving host/path structure and normal benign commands.
 */
export function redactCommandCredentials(value: string): string {
  const R = COMMAND_REDACTED_PLACEHOLDER;
  return (
    value
      // PEM private key blocks (case-insensitive, including truncated blocks).
      .replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/giu,
        R,
      )
      // Embedded URL credentials: both https://user:pass@host and http://token@host.
      // Anchors scheme start and bounds scheme length to prevent quadratic backtracking.
      // Forbids '/' before '@' so paths like https://example.com/users/alice@example.com stay intact.
      .replace(
        /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@"'<>]+@/giu,
        `$1${R}@`,
      )
      // Authorization / Proxy-Authorization headers with Bearer / Basic / Token scheme.
      .replace(
        /(\b(?:proxy-)?authorization(?:%3A|[:=])(?:%20|\+|[ \t])*(?:Bearer|Basic|Token)(?:%20|\+|[ \t])+)(?:\[REDACTED\]|[^\s,;"'&<>)}\]]+)/giu,
        `$1${R}`,
      )
      // Authorization / Proxy-Authorization headers with a raw (schemeless) secret value.
      .replace(
        /(\b(?:proxy-)?authorization[ \t]*[:=][ \t]*)(?!(?:Bearer|Basic|Token)(?:[ \t]+|%20|\+)\[REDACTED\])(?:\[REDACTED\]|[^\s,;"'&<>)}\]]+)/giu,
        `$1${R}`,
      )
      // Bare Bearer tokens outside an explicit Authorization header.
      .replace(
        /(\bBearer(?:[ \t]+|%20))(?!\[REDACTED\])[^\s,;"'&<>)}\]]+/giu,
        `$1${R}`,
      )
      // GitHub personal access / OAuth / server / refresh / fine-grained tokens.
      .replace(
        /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_-]{10,})\b/gu,
        R,
      )
      // Stripe / OpenAI / Anthropic / similar secret keys (sk-..., sk-ant-..., sk_live_..., rk_test_...).
      .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/gu, R)
      .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}\b/gu, R)
      // Slack bot, user, app-level, and legacy tokens (xoxb-, xoxp-, xoxa-, xoxr-, xoxs-, xapp-).
      .replace(/\b(?:xox[baprs]|xapp)-[0-9A-Za-z-]{8,}\b/gu, R)
      // Google API keys (AIza...).
      .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, R)
      // AWS access key IDs (AKIA..., ASIA...).
      .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, R)
      // GitLab, Hugging Face, npm, and Linger internal context/session tokens.
      .replace(/\bglpat-[A-Za-z0-9_-]{12,}\b/gu, R)
      .replace(/\b(?:hf_|npm_)[A-Za-z0-9]{20,}\b/gu, R)
      .replace(/\b(?:mcp|cli)_ctx_[A-Za-z0-9_-]{32,}\b/gu, R)
      .replace(/\b(?:th_run|th_agent|th_sess|lmc)_[A-Za-z0-9_-]{12,}\b/gu, R)
      // JWTs (three base64url segments starting with eyJ).
      .replace(
        /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/gu,
        R,
      )
      // URL query parameters carrying secrets (?token=, &api_key=, &access_token=, etc.).
      .replace(
        /([?&#](?:token|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|password|passwd|secret|access[_-]?key|private[_-]?key|secret[_-]?key|x-amz-signature|x-amz-security-token)=)(?!\[REDACTED\])[^&#\s"'<>)}\]]+/giu,
        `$1${R}`,
      )
      // curl-style -u / --user user:pass credentials.
      .replace(
        /((?:^|[\s;|&'"])(?:-u|--user)[ \t]+)(?!\[REDACTED\])[^\s,;"':]+:[^\s,;"']+/giu,
        `$1${R}`,
      )
      // Sensitive CLI flags (--token, --password, --api-key, --secret, --access-key, etc.).
      .replace(
        /((?:^|[\s;|&'"])--(?:token|api[_-]?key|password|passwd|secret|access[_-]?key(?:[_-]?id)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key)(?:[ \t]*=[ \t]*|[ \t]+))(?!\[REDACTED\])(?!(?:true|false|null)(?=$|[\s,;&#'"]))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;"'#]+)/giu,
        `$1${R}`,
      )
      // Sensitive env assignments / key=value pairs (TOKEN=, API_KEY=, SECRET=, PASSWORD=, ACCESS_KEY=, etc.).
      .replace(
        /((?:^|[\s;|&,('"])(?:[A-Za-z][A-Za-z0-9_]{0,40}_)?(?:token|api[_-]?key|secret|password|passwd|access[_-]?key(?:[_-]?id)?|private[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|session[_-]?token|bearer[_-]?token|signing[_-]?key|webhook[_-]?secret)(?:_(?:hex|b64))?[ \t]*=[ \t]*)(?!\[REDACTED\])(?!(?:true|false|null)(?=$|[\s,;&#"']))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&#"')}\]]+)/giu,
        `$1${R}`,
      )
      // Shell headers quote the whole field, including spaces in the value.
      .replace(
        /((["'])(?:[A-Za-z0-9_.-]{1,42}[._-])?(?:api[_-]?key|auth[_-]?token|access[_-]?token|token|password|secret)[ \t]*:[ \t]*)(?:\\.|(?!\2)[^\\\r\n])+/giu,
        `$1${R}`,
      )
      // Quoted keys may occur inline. Unquoted fields need a structural
      // boundary (including a preceding colon) to preserve ordinary prose.
      .replace(
        /((?:(["'])|(?:^|[\r\n,;{(:])[ \t]*(?:-[ \t]+)?)([A-Za-z0-9_.-]{0,42}?)(token|api[_-]?key|secret|password|passwd|access[_-]?key(?:[_-]?id)?|private[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|session[_-]?token|bearer[_-]?token|signing[_-]?key|webhook[_-]?secret)(?:[_-](?:hex|b64))?\2[ \t]*:[ \t]*)(?!(?:true|false|null)(?=$|[\s,;)}\]]))(?:"(?:\\.|[^"\\\r\n])*\\?(")?|'(?:\\.|[^'\\\r\n])*\\?(')?|[^\s,;"'{}[\])]+)/giu,
        (
          match,
          prefix: string,
          keyQuote: string | undefined,
          namespace: string,
          field: string,
          doubleEnd: string | undefined,
          singleEnd: string | undefined,
        ) => {
          // Recognize camelCase suffixes, but leave words like "nonsecret" alone.
          if (namespace && !/[._-]$/u.test(namespace) && !/^[A-Z]/u.test(field))
            return match;
          if (!keyQuote) return prefix + R;
          // Quote masked numbers to keep JSON valid. Do not invent the end
          // of a truncated string or treat an escaped quote as its end.
          const start = match[prefix.length];
          if (start !== '"' && start !== "'") return prefix + JSON.stringify(R);
          return prefix + start + R + (doubleEnd ?? singleEnd ?? "");
        },
      )
  );
}

/** Redacts both embedded credentials and OS home-directory prefixes from command text. */
export function redactCommandText(value: string): string {
  return redactHomePrefix(redactCommandCredentials(value));
}
