export const MAX_SUGGESTED_COMMAND_LENGTH = 500;
const SUGGESTED_COMMAND_PREFIX_RE = /^teamhub [A-Za-z0-9]/u;
// Reject control chars (\p{Cc}, including \u0085 NEL), format/Bidi/zero-width/
// BOM chars (\p{Cf}), any non-ASCII whitespace or line/paragraph separator
// ([^\S ], covering all \p{Zs} except ASCII space 0x20 plus \u2028/\u2029/
// \ufeff), POSIX/cmd/PowerShell shell metacharacters, PowerShell
// SpecialCharacters dashes (IsDash: U+2013..U+2015), PowerShell Unicode quotes
// (IsSingleQuote: U+2018..U+201B; IsDoubleQuote: U+201C..U+201E), and quote
// confusables (U+201F, angle quotes U+00AB/U+00BB/U+2039/U+203A, primes
// U+2032/U+2033, fullwidth quotes/backtick U+FF02/U+FF07/U+FF40).
export const UNSAFE_SUGGESTED_COMMAND_CHAR_RE =
  /[^\S ]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u00ab\u00bb\u2013-\u2015\u2018-\u201f\u2032\u2033\u2039\u203a\uff02\uff07\uff40`$;|&<>(){}*?[\]!%^#]/u;
const UNSAFE_DISPLAY_NAME_EXTRA_RE = /["~\\]/u;
const WINDOWS_DRIVE_BACKSLASH_RE = /^[A-Za-z]:\\/u;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/u;
const WINDOWS_DRIVE_FORWARD_SLASH_RE = /^[A-Za-z]:\//u;
const WINDOWS_DRIVE_COLON_RE = /^[A-Za-z]:/u;
const UNC_OR_DEVICE_PREFIX_RE = /^[\\/]{2}/u;
const SAFE_URI_TOKEN_RE =
  /^(?:https?|linger|teamhub):\/\/[A-Za-z0-9][^\s\\~]*$/u;
const UNSAFE_URI_SCHEME_RE = /^(?:javascript|data|vbscript):/iu;
const WINDOWS_SHORT_NAME_SEGMENT_RE =
  /^[A-Za-z0-9_-]{1,6}~[1-9][0-9]{0,5}(?:\.[A-Za-z0-9_-]{1,3})?$/u;
const SAFE_TEAMHUB_VERSIONED_ID_RE =
  /^[a-z][a-z0-9_-]*\.v[0-9]+:[A-Za-z0-9_-]+$/u;
const SAFE_TEAMHUB_STATE_VERSION_RE =
  /^(?:mmemo1|mtrans1|mspk1|mhide1|galv1|roomarc1):[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*$/u;
const SAFE_ISO_8601_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const ADS_NAMED_STREAM_RE = /:(?:\$data|zone\.identifier)(?:$|[^A-Za-z0-9_])/iu;
const ADS_DOT_BEFORE_COLON_RE = /[^:\s]+\.[^:\s]+:/u;
const ADS_DOT_AFTER_COLON_RE = /:[^:\s]*\.[A-Za-z0-9_$]+/u;
const ADS_STREAM_TYPE_RE = /(?:^|\s)[^:\s]+:[^:\s]*:\$?[A-Za-z]+(?:\s|$|=)/u;
const PATH_VALUE_FLAGS = new Set([
  "-o",
  "-f",
  "-d",
  "--output",
  "--file",
  "--path",
  "--out",
  "--input",
  "--target",
  "--dest",
  "--destination",
  "--src",
  "--source",
  "--dir",
  "--directory",
  "--cwd",
  "--root",
  "--passphrase-file",
  "--content-path",
  "--content-file",
  "--attach",
  "--attachment",
  "--media",
  "--video",
  "--audio",
  "--image",
  "--artifact",
]);
const PATH_VALUE_FLAG_SUFFIX_RE = /^--[a-z0-9-]+-(?:file|path|dir|directory)$/u;
const URI_CAPABLE_PATH_FLAGS = new Set(["--source"]);

interface SuggestedCommandToken {
  readonly prefix: string;
  readonly value: string;
  readonly quote: "'" | '"' | null;
}

export function isSafeSuggestedDisplayName(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 120 &&
    !UNSAFE_SUGGESTED_COMMAND_CHAR_RE.test(value) &&
    !UNSAFE_DISPLAY_NAME_EXTRA_RE.test(value)
  );
}

function isPathValueFlag(flag: string): boolean {
  const normalized = flag.startsWith("--") ? flag.toLowerCase() : flag;
  return (
    PATH_VALUE_FLAGS.has(normalized) ||
    PATH_VALUE_FLAG_SUFFIX_RE.test(normalized)
  );
}

function isUriCapablePathFlag(flag: string): boolean {
  const normalized = flag.startsWith("--") ? flag.toLowerCase() : flag;
  return URI_CAPABLE_PATH_FLAGS.has(normalized);
}

function isValidWindowsShortPathSegment(segment: string): boolean {
  if (!WINDOWS_SHORT_NAME_SEGMENT_RE.test(segment)) return false;
  const dotIndex = segment.indexOf(".");
  const baseName = dotIndex === -1 ? segment : segment.slice(0, dotIndex);
  return baseName.length <= 8;
}

function hasOnlySafeWindowsShortPathTildes(token: string): boolean {
  if (!token.includes("~")) return true;
  if (!token.includes("\\") && !WINDOWS_DRIVE_FORWARD_SLASH_RE.test(token)) {
    return false;
  }
  return token
    .split(/[\\/]/u)
    .every(
      (segment) =>
        !segment.includes("~") || isValidWindowsShortPathSegment(segment),
    );
}

function isValidWindowsDrivePathColon(value: string): boolean {
  return WINDOWS_DRIVE_PREFIX_RE.test(value) && value.indexOf(":", 2) === -1;
}

function isSafeLocalWindowsDriveBackslashPath(value: string): boolean {
  return (
    WINDOWS_DRIVE_BACKSLASH_RE.test(value) &&
    !value.includes("\\\\") &&
    !value.endsWith("\\") &&
    !value.includes('"') &&
    !value.includes("'") &&
    value.indexOf(":", 2) === -1 &&
    hasOnlySafeWindowsShortPathTildes(value)
  );
}

function hasUniversalNtfsAdsPattern(
  rawValue: string,
  candidate: string,
): boolean {
  if (candidate.startsWith(":") || candidate.includes("::")) {
    return true;
  }
  if (ADS_NAMED_STREAM_RE.test(candidate)) {
    return true;
  }
  if (
    ADS_DOT_BEFORE_COLON_RE.test(candidate) &&
    !SAFE_TEAMHUB_VERSIONED_ID_RE.test(rawValue)
  ) {
    return true;
  }
  if (
    ADS_DOT_AFTER_COLON_RE.test(candidate) &&
    !SAFE_ISO_8601_TIMESTAMP_RE.test(rawValue)
  ) {
    return true;
  }
  if (
    ADS_STREAM_TYPE_RE.test(candidate) &&
    !SAFE_TEAMHUB_STATE_VERSION_RE.test(rawValue)
  ) {
    return true;
  }
  return false;
}

function hasUnsafePathSegment(
  rawValue: string,
  quote: "'" | '"' | null,
  isPathValue: boolean,
  allowSafeUri: boolean,
): boolean {
  const candidate = rawValue.trimStart();
  // Reject UNC paths (\\host\share, //host/share, \/..., /\...), Windows
  // device/extended paths (\\?\..., \\.\..., //?/, //./), and root-relative
  // Windows paths (\Windows\..., /dir\file).
  if (
    candidate.startsWith("\\") ||
    UNC_OR_DEVICE_PREFIX_RE.test(candidate) ||
    (candidate.startsWith("/") && candidate.includes("\\"))
  ) {
    return true;
  }

  if (candidate.includes(":")) {
    if (UNSAFE_URI_SCHEME_RE.test(candidate)) {
      return true;
    }
    if (candidate.includes("://")) {
      // Allow only explicit non-filesystem URI schemes on non-path arguments
      // (or URI-capable flags such as --source), with a non-empty authority
      // and no leading/trailing spaces, backslashes, or tildes.
      return !allowSafeUri || !SAFE_URI_TOKEN_RE.test(rawValue);
    }
    // Inside single-quoted tokens or explicit path-flag values, colons are
    // valid ONLY as a Windows drive-letter prefix (C:\... or C:/...) with zero
    // additional NTFS ADS colons.
    if (quote === "'" || isPathValue) {
      return !isValidWindowsDrivePathColon(rawValue);
    }
    if (WINDOWS_DRIVE_COLON_RE.test(candidate)) {
      return !isValidWindowsDrivePathColon(rawValue);
    }
    const firstSlash = candidate.indexOf("/");
    if (firstSlash !== -1 && candidate.indexOf(":", firstSlash) !== -1) {
      return true;
    }
    if (hasUniversalNtfsAdsPattern(rawValue, candidate)) {
      return true;
    }
  }

  return false;
}

function hasUnsafeTokenValue(
  rawValue: string,
  quote: "'" | '"' | null,
  isPathValue: boolean,
  allowSafeUri: boolean,
): boolean {
  const eqIndex = rawValue.indexOf("=");
  const key = eqIndex > 0 ? rawValue.slice(0, eqIndex) : "";
  const isCleanAssignment =
    key.length > 0 &&
    !key.includes("/") &&
    !key.includes("\\") &&
    !key.includes(":");

  if (quote === null && isCleanAssignment) {
    const rest = rawValue.slice(eqIndex + 1);
    const keyIsPathFlag = isPathValueFlag(key);
    const childIsPathValue = isPathValue || keyIsPathFlag;
    const childAllowSafeUri =
      allowSafeUri && (!keyIsPathFlag || isUriCapablePathFlag(key));
    return (
      hasUnsafePathSegment(key, null, false, true) ||
      hasUnsafeTokenValue(rest, null, childIsPathValue, childAllowSafeUri)
    );
  }

  if (hasUnsafePathSegment(rawValue, quote, isPathValue, allowSafeUri)) {
    return true;
  }

  if (isCleanAssignment) {
    const rest = rawValue.slice(eqIndex + 1);
    const keyIsPathFlag = isPathValueFlag(key);
    const childIsPathValue = isPathValue || keyIsPathFlag;
    const childAllowSafeUri =
      allowSafeUri && (!keyIsPathFlag || isUriCapablePathFlag(key));
    return hasUnsafeTokenValue(
      rest,
      quote,
      childIsPathValue,
      childAllowSafeUri,
    );
  }

  return false;
}

function parseSuggestedCommandTokens(
  trimmed: string,
): SuggestedCommandToken[] | undefined {
  const tokens: SuggestedCommandToken[] = [];
  let i = 0;

  while (i < trimmed.length) {
    while (i < trimmed.length && trimmed[i] === " ") i++;
    if (i >= trimmed.length) break;

    const tokenStart = i;
    let prefix = "";
    let quote: "'" | '"' | null = null;

    while (i < trimmed.length && trimmed[i] !== " ") {
      const ch = trimmed[i]!;
      if (ch === "\\" || ch === "~") return undefined;
      if (ch === "'" || ch === '"') {
        if (i > tokenStart) {
          if (trimmed[i - 1] !== "=" || i - 1 === tokenStart) {
            return undefined;
          }
          prefix = trimmed.slice(tokenStart, i - 1);
        }
        quote = ch;
        break;
      }
      i++;
    }

    if (quote === null) {
      tokens.push({
        prefix: "",
        value: trimmed.slice(tokenStart, i),
        quote: null,
      });
      continue;
    }

    const valueStart = i + 1;
    i = valueStart;
    let closed = false;
    while (i < trimmed.length) {
      const ch = trimmed[i]!;
      if (quote === '"') {
        if (ch === '"') {
          // Reject trailing `\` before closing `"` (POSIX/fish/CommandLineToArgvW
          // quote-escape differential vs cmd.exe).
          if (trimmed[i - 1] === "\\") return undefined;
          const next = trimmed[i + 1];
          if (next !== undefined && next !== " ") return undefined;
          closed = true;
          break;
        }
      } else {
        // Windows cmd.exe does NOT treat `'` as a quote delimiter, so any
        // whitespace inside `'...'` splits into extra argv tokens or flags.
        // Also reject `"` (cmd.exe unquoted delimiter) and a trailing `\`
        // immediately before closing `'` (fish / backslash-lexer escape hazard).
        if (ch === " " || ch === '"') return undefined;
        if (ch === "'") {
          if (trimmed[i - 1] === "\\") return undefined;
          const next = trimmed[i + 1];
          if (next !== undefined && next !== " ") return undefined;
          closed = true;
          break;
        }
      }
      i++;
    }

    if (!closed) return undefined;
    tokens.push({
      prefix,
      value: trimmed.slice(valueStart, i),
      quote,
    });
    i++;
  }

  return tokens;
}

/**
 * Validates that a suggested CLI command starts with `teamhub <alnum>`, fits
 * within 500 characters, contains no control/format/non-ASCII-whitespace/shell
 * metacharacters or PowerShell Unicode quotes/dashes, uses balanced
 * token-delimited quotes, forbids whitespace inside single-quoted tokens (which
 * Windows `cmd.exe` splits into separate arguments), rejects UNC/device/
 * root-relative paths and NTFS ADS or drive-relative colons across all quoting
 * styles and flags, preserves explicit non-filesystem URI-scheme arguments
 * (`https://`, `http://`, `linger://`, `teamhub://`) on non-path or
 * URI-capable flags, permits `\` strictly inside quoted safe local Windows
 * drive paths (`^[A-Za-z]:\\` with no consecutive `\\`, no trailing `\`, no
 * embedded quotes, and no extra colons), and permits `~` strictly inside valid
 * Windows 8.3 short-name path segments within quoted local Windows drive paths
 * (e.g. `RUNNER~1`, `ADMINI~1`, `PROGRA~1`).
 */
export function sanitizeSuggestedCommand(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (UNSAFE_SUGGESTED_COMMAND_CHAR_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length > MAX_SUGGESTED_COMMAND_LENGTH ||
    !SUGGESTED_COMMAND_PREFIX_RE.test(trimmed)
  ) {
    return undefined;
  }

  const tokens = parseSuggestedCommandTokens(trimmed);
  if (!tokens) return undefined;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1] : undefined;

    if (token.prefix.length > 0) {
      if (
        token.prefix.startsWith("@") ||
        hasUnsafeTokenValue(token.prefix, null, false, true)
      ) {
        return undefined;
      }
    } else if (token.quote === null && token.value.startsWith("@")) {
      return undefined;
    }

    const prevIsPathFlag =
      prev !== undefined &&
      prev.prefix === "" &&
      prev.quote === null &&
      isPathValueFlag(prev.value);
    const prefixFlag = token.prefix.includes("=")
      ? token.prefix.slice(0, token.prefix.indexOf("="))
      : token.prefix;
    const prefixIsPathFlag = isPathValueFlag(prefixFlag);
    const isPathValue = prevIsPathFlag || prefixIsPathFlag;
    const allowSafeUri =
      !isPathValue ||
      ((!prevIsPathFlag || isUriCapablePathFlag(prev.value)) &&
        (!prefixIsPathFlag || isUriCapablePathFlag(prefixFlag)));

    if (
      token.value.includes("\\") &&
      !isSafeLocalWindowsDriveBackslashPath(token.value)
    ) {
      return undefined;
    }

    if (token.value.includes("~")) {
      if (
        !hasOnlySafeWindowsShortPathTildes(token.value) ||
        !isValidWindowsDrivePathColon(token.value) ||
        token.value.includes("'") ||
        token.value.includes('"')
      ) {
        return undefined;
      }
    }

    if (
      hasUnsafeTokenValue(token.value, token.quote, isPathValue, allowSafeUri)
    ) {
      return undefined;
    }
  }

  return trimmed;
}
