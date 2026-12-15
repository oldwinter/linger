const REDACTED = "[Redacted]";

/**
 * Masks credentials that appear inside free text such as an error message,
 * where no field name marks them as secret.
 */
export function redactSensitiveText(value: string): string {
  return value
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu,
      "[Redacted private key]",
    )
    .replace(
      /data:[^\s,;]+;base64,[A-Za-z0-9+/=_-]+/gi,
      "[Redacted binary data]",
    )
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, REDACTED)
    .replace(/\bsk-[A-Za-z0-9_-]+/g, REDACTED)
    .replace(/(?:mcp|cli)_ctx_[A-Za-z0-9_-]{43}/gu, REDACTED)
    .replace(
      /\b(?:th_run|th_agent|th_sess|lmc)_[A-Za-z0-9_-]{12,}\b/g,
      REDACTED,
    )
    .replace(
      /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
      REDACTED,
    )
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, REDACTED)
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED)
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, REDACTED)
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED)
    .replace(/\b(?:hf_|npm_)[A-Za-z0-9]{24,}\b/g, REDACTED)
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      REDACTED,
    )
    .replace(
      /(PLAYWRIGHT_MCP_EXTENSION_TOKEN\s*=\s*)["']?[A-Za-z0-9_-]+["']?/giu,
      `$1${REDACTED}`,
    )
    .replace(
      /(\b(?:proxy-)?authorization(?:%3A|:)(?:%20|\+|[ \t])*(?:Bearer|Basic)(?:%20|\+|[ \t])+)[^\s,;"'&]+/gi,
      `$1${REDACTED}`,
    )
    .replace(
      /(\bBearer(?:[ \t]+|\r?\n[ \t]+|%20))[^\s,;"'&]+/gi,
      `$1${REDACTED}`,
    )
    .replace(
      /(\b(?:proxy-)?authorization[ \t]*[:=][ \t]*Basic[ \t]+)[^\s,;"']+/gi,
      `$1${REDACTED}`,
    )
    .replace(
      /\b((?:proxy-)?authorization)\b([ \t]*[:=][ \t]*)(?![ \t]*(?:Bearer|Basic)(?:[ \t]+|\r?\n[ \t]+)\[Redacted\](?=$|[\s,;"'}\])<>]))(?![ \t]*["'[])[^\s\r\n][^\r\n]*/giu,
      `$1$2${REDACTED}`,
    )
    .replace(
      /\b((?:set-)?cookie)\b([ \t]*[:=][ \t]*)(?![ \t]*["'[])[^\s\r\n][^\r\n]*/giu,
      `$1$2${REDACTED}`,
    )
    .replace(
      /((?:^|[\s;|&])(?:-u|--user)[ \t]+)(?!\[Redacted\])[^\s,;"':]+:[^\s,;"']+/gi,
      `$1${REDACTED}:${REDACTED}`,
    )
    .replace(/otpauth:\/\/[^\s"'<>)}\]]+/giu, "[Redacted TOTP URI]")
    .replace(
      /(--(?:password|passwd|api[_-]?key|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|totp[_-]?secret|vault[_-]?master[_-]?key|secret)(?:[ \t]+|[ \t]*=[ \t]*))(?!\[Redacted\])(?!(?:true|false|null)(?=$|[\s,;&#]))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;"'#]+)/gi,
      `$1${REDACTED}`,
    )
    .replace(
      /(((?:\\){1,4}")[A-Za-z0-9_-]{0,40}(?:access[_-]?token|api[_-]?key|(?:proxy[_-])?authorization|client[_-]?secret|(?:set[_-])?cookie|password|passwd|private[_-]?key|refresh[_-]?token|service[_-]?token|signing[_-]?key|totp[_-]?secret|totp[_-]?input|vault[_-]?master[_-]?key|master[_-]?key[_-]?base64|webhook[_-]?secret|secret|token)\2\s*:\s*\2)(?!\[Redacted\])(?:(?!\2)[^"\r\n])+(\2)/gi,
      `$1${REDACTED}$3`,
    )
    .replace(
      /("auth"\s*:\s*")(?!\[Redacted\])[A-Za-z0-9+/]{16,}={0,2}(")/g,
      `$1${REDACTED}$2`,
    )
    .replace(
      /((?:"|')?(?:access[_-]?token|api[_-]?key|(?:proxy[_-])?authorization|client[_-]?secret|(?:set[_-])?cookie|password|passwd|private[_-]?key|refresh[_-]?token|service[_-]?token|signing[_-]?key|totp[_-]?secret|totp[_-]?input|vault[_-]?master[_-]?key|master[_-]?key[_-]?base64|webhook[_-]?secret|secret|token)(?:"|')?\s*:\s*)(?!(?:Bearer|Basic)[ \t]+\[Redacted\])(?!\[Redacted\])(?!(?:true|false|null)(?=$|[\s,}\]]))(?:\[(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"'[\]])*\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,\s}\]]+)/gi,
      `$1"${REDACTED}"`,
    )
    .replace(
      /((?:\b(?:[A-Za-z][A-Za-z0-9_]{0,40}_)?|_)(?:access[_-]?token|api[_-]?key|auth[_-]?token|bearer[_-]?token|(?:proxy[_-])?authorization|client[_-]?secret|(?:set[_-])?cookie|password|passwd|private[_-]?key|refresh[_-]?token|service[_-]?token|signing[_-]?key|totp[_-]?secret|vault[_-]?master[_-]?key|webhook[_-]?secret|secret[_-]?access[_-]?key|secret[_-]?key|secret|token)(?:_(?:hex|b64))?\s*=\s*)(?!\[Redacted\])(?!(?:true|false|null)(?=$|[\s,;&#]))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&#]+)/gi,
      `$1${REDACTED}`,
    )
    .replace(
      /([?&#](?:access[_-]?token|api[_-]?key|client[_-]?secret|refresh[_-]?token|id[_-]?token|auth[_-]?token|private[_-]?token|x-amz-signature|x-amz-security-token|password|secret|token|key)=)(?!\[Redacted\])[^&#\s]*/gi,
      `$1${REDACTED}`,
    )
    .replace(
      /([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]*:[^\s/@]+@/gi,
      `$1${REDACTED}:${REDACTED}@`,
    );
}
