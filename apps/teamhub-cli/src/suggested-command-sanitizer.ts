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
const SAFE_DECISION_ID_RE = /^dec\.v[0-9]+:[A-Za-z0-9_-]+$/u;
const SAFE_TEAMHUB_STATE_VERSION_RE =
  /^(?:mmemo1|mtrans1|mspk1|mhide1|galv1|galitemv1|galrav1|roomarc1|roomupd1|roomv1|wannov1|pwidv1):[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*$/u;
const SAFE_ISO_8601_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const SAFE_MODEL_TAG_RE =
  /^[A-Za-z0-9][A-Za-z0-9._/-]+:[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const ADS_NAMED_STREAM_RE = /:(?:\$data|zone\.identifier)(?:$|[^A-Za-z0-9_])/iu;
const ADS_DOT_BEFORE_COLON_RE = /[^:\s]+\.[^:\s]+:/u;
const MODEL_TAG_EXTENSION_DOT_RE = /\.[A-Za-z]/u;
const PROSE_COLON_PREV_CHAR_RE = /[^\s:./\\]/u;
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
const MODEL_VALUE_FLAGS = new Set([
  "--model",
  "--model-id",
  "--local-model-id",
  "--default-model-id",
]);
const MODEL_FLAG_SINGLE_COMMANDS = new Set([
  "video-gen",
  "image-gen",
  "audio-gen",
  "tts",
  "stt",
  "transcribe",
  "ocr",
]);
const MODEL_POSITIONAL_GROUPS = new Set(["models", "local-models"]);
const MODEL_POSITIONAL_ACTIONS = new Set([
  "load",
  "unload",
  "cancel",
  "download",
  "remove",
  "pull",
  "show",
  "info",
]);
const MODELS_FLAG_ALLOWED_SUBCOMMANDS = new Set([
  ...MODEL_POSITIONAL_ACTIONS,
  "list",
  "status",
  "switch",
  "routes",
  "preset",
  "health",
  "hub-search",
  "multimodal",
]);
const AUTOMATION_MODEL_ACTIONS = new Set(["create", "update", "watch-pr"]);
const PROSE_VALUE_FLAGS = new Set([
  "--display-name",
  "--rationale",
  "--reason",
  "--title",
  "--summary",
  "--description",
  "--note",
  "--content",
  "--message",
  "--query",
  "--name",
  "--text",
]);

interface SuggestedCommandToken {
  readonly prefix: string;
  readonly value: string;
  readonly quote: "'" | '"' | null;
}

interface TokenValidationContext {
  readonly quote: "'" | '"' | null;
  readonly isPathValue: boolean;
  readonly allowSafeUri: boolean;
  readonly allowModelFlags: boolean;
  readonly isModelValue: boolean;
  readonly isProseValue: boolean;
}

export function isSafeSuggestedDisplayName(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 120 &&
    !UNSAFE_SUGGESTED_COMMAND_CHAR_RE.test(value) &&
    !UNSAFE_DISPLAY_NAME_EXTRA_RE.test(value)
  );
}

function normalizeLongFlag(flag: string): string {
  return flag.startsWith("--") ? flag.toLowerCase() : flag;
}

function isPathValueFlag(flag: string): boolean {
  const normalized = normalizeLongFlag(flag);
  return (
    PATH_VALUE_FLAGS.has(normalized) ||
    PATH_VALUE_FLAG_SUFFIX_RE.test(normalized)
  );
}

function isUriCapablePathFlag(flag: string): boolean {
  return URI_CAPABLE_PATH_FLAGS.has(normalizeLongFlag(flag));
}

function isModelValueFlag(flag: string): boolean {
  return MODEL_VALUE_FLAGS.has(normalizeLongFlag(flag));
}

function isProseValueFlag(flag: string): boolean {
  return PROSE_VALUE_FLAGS.has(normalizeLongFlag(flag));
}

type KnownValueFlagKind = "path" | "uri_path" | "model" | "prose" | null;

function bareTokenValue(
  token: SuggestedCommandToken | undefined,
): string | undefined {
  return token !== undefined && token.prefix === "" && token.quote === null
    ? token.value
    : undefined;
}

/**
 * Returns true strictly for explicitly allowlisted model-capable CLI command
 * paths where `--model` / `--model-id` / `--local-model-id` /
 * `--default-model-id` accept colon-tagged model identifiers. Explicitly
 * excludes `connector`, `docs`, `files`, `models custom *`, `local-models
 * custom *`, global-flag-prefixed invocations, and unknown commands.
 */
function isModelFlagAllowedCommand(
  tokens: readonly SuggestedCommandToken[],
): boolean {
  const cmd1 = bareTokenValue(tokens[1]);
  if (cmd1 === undefined) return false;
  if (MODEL_FLAG_SINGLE_COMMANDS.has(cmd1)) return true;

  const cmd2 = bareTokenValue(tokens[2]);
  if (cmd2 === undefined) return false;
  const cmd3 = bareTokenValue(tokens[3]);

  if (MODEL_POSITIONAL_GROUPS.has(cmd1)) {
    if (MODELS_FLAG_ALLOWED_SUBCOMMANDS.has(cmd2)) return true;
    if (cmd2 === "byok" && cmd3 === "test") return true;
    if (cmd2 === "magpie" && cmd3 === "takeover") return true;
    return false;
  }
  if (cmd1 === "briefing") {
    return (
      (cmd2 === "asr" && cmd3 === "action") ||
      (cmd2 === "tts" && (cmd3 === "action" || cmd3 === "speak"))
    );
  }
  if (cmd1 === "jury" && cmd2 === "run") return true;
  if (
    (cmd1 === "automation" || cmd1 === "routine") &&
    AUTOMATION_MODEL_ACTIONS.has(cmd2)
  ) {
    return true;
  }
  if (cmd1 === "agent") {
    return cmd2 === "create" || (cmd2 === "package" && cmd3 === "import");
  }
  return false;
}

function classifyKnownFlag(
  flag: string,
  allowModelFlags: boolean,
): KnownValueFlagKind {
  if (isPathValueFlag(flag)) {
    return isUriCapablePathFlag(flag) ? "uri_path" : "path";
  }
  if (allowModelFlags && isModelValueFlag(flag)) return "model";
  if (isProseValueFlag(flag)) return "prose";
  return null;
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
  return (
    WINDOWS_DRIVE_PREFIX_RE.test(value) &&
    !value.includes("//") &&
    value.indexOf(":", 2) === -1
  );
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

function isSafeModelTagToken(value: string): boolean {
  if (
    !SAFE_MODEL_TAG_RE.test(value) ||
    value.includes("..") ||
    value.includes("//") ||
    ADS_NAMED_STREAM_RE.test(value)
  ) {
    return false;
  }
  const colonIndex = value.indexOf(":");
  const namePart = value.slice(0, colonIndex);
  const lastSlash = namePart.lastIndexOf("/");
  const modelLeaf = lastSlash === -1 ? namePart : namePart.slice(lastSlash + 1);
  const tag = value.slice(colonIndex + 1);
  return (
    !MODEL_TAG_EXTENSION_DOT_RE.test(modelLeaf) &&
    !MODEL_TAG_EXTENSION_DOT_RE.test(tag)
  );
}

function isSafeProseColonValue(value: string): boolean {
  const trimmedStart = value.trimStart();
  if (
    trimmedStart.startsWith(":") ||
    WINDOWS_DRIVE_COLON_RE.test(trimmedStart) ||
    ADS_NAMED_STREAM_RE.test(trimmedStart) ||
    ADS_DOT_BEFORE_COLON_RE.test(trimmedStart)
  ) {
    return false;
  }
  const firstSlash = trimmedStart.indexOf("/");
  if (firstSlash !== -1 && trimmedStart.indexOf(":", firstSlash) !== -1) {
    return false;
  }
  let idx = value.indexOf(":");
  while (idx !== -1) {
    const prevCh = idx > 0 ? value[idx - 1] : undefined;
    const nextCh = value[idx + 1];
    if (
      prevCh === undefined ||
      !PROSE_COLON_PREV_CHAR_RE.test(prevCh) ||
      nextCh !== " "
    ) {
      return false;
    }
    idx = value.indexOf(":", idx + 1);
  }
  return true;
}

function hasUnsafePathPrefix(rawValue: string): boolean {
  const candidate = rawValue.trimStart();
  // Reject UNC paths (\\host\share, //host/share, \/..., /\...), Windows
  // device/extended paths (\\?\..., \\.\..., //?/, //./), and root-relative
  // Windows paths (\Windows\..., /dir\file).
  return (
    candidate.startsWith("\\") ||
    UNC_OR_DEVICE_PREFIX_RE.test(candidate) ||
    (candidate.startsWith("/") && candidate.includes("\\"))
  );
}

function hasUnsafePathPrefixRecursive(rawValue: string): boolean {
  if (hasUnsafePathPrefix(rawValue)) return true;
  const eqIndex = rawValue.indexOf("=");
  const key = eqIndex > 0 ? rawValue.slice(0, eqIndex) : "";
  if (
    key.length > 0 &&
    !key.includes("/") &&
    !key.includes("\\") &&
    !key.includes(":")
  ) {
    return hasUnsafePathPrefixRecursive(rawValue.slice(eqIndex + 1));
  }
  return false;
}

/**
 * Fail-closed allowlist for any token value containing `:`. Every colon-bearing
 * value is rejected unless it matches one of 5 narrow, explicitly justified
 * categories:
 *   (a) Safe local Windows drive path (`^[A-Za-z]:[\\/]` with no extra colons)
 *   (b) Safe non-filesystem URI (`https://`, `http://`, `linger://`, `teamhub://`)
 *       on non-path or URI-capable flags
 *   (c) Unquoted verified TeamHub decision ID (`dec.vN:...`), state-version
 *       token (`mmemo1:...`, `mtrans1:...`, `mspk1:...`, `mhide1:...`,
 *       `galv1:...`, `galitemv1:...`, `galrav1:...`, `roomarc1:...`,
 *       `roomupd1:...`, `roomv1:...`, `wannov1:...`, `pwidv1:...`), or
 *       ISO-8601 timestamp, strictly outside path flags
 *   (d) Unquoted model/tag identifier strictly in explicit model contexts
 *   (e) Double-quoted prose colons (`": "`) strictly in explicit prose flags
 */
function isAllowedColonToken(
  rawValue: string,
  ctx: TokenValidationContext,
): boolean {
  const candidate = rawValue.trimStart();
  if (
    UNSAFE_URI_SCHEME_RE.test(candidate) ||
    candidate.startsWith(":") ||
    candidate.includes("::")
  ) {
    return false;
  }

  // (b) Explicit non-filesystem URI schemes.
  if (candidate.includes("://")) {
    return ctx.allowSafeUri && SAFE_URI_TOKEN_RE.test(rawValue);
  }

  // (a) Safe local Windows drive path (`C:\...` or `C:/...`, single colon only).
  if (isValidWindowsDrivePathColon(rawValue)) {
    return true;
  }

  // Path flags and single-quoted tokens accept ONLY (a) and URI-capable (b).
  if (ctx.isPathValue || ctx.quote === "'") {
    return false;
  }

  // (d) Model/tag identifiers strictly in explicit unquoted model contexts.
  if (ctx.quote === null && ctx.isModelValue && isSafeModelTagToken(rawValue)) {
    return true;
  }

  // Reject Windows drive-relative colons (C:foo) and slash-then-colon paths.
  if (WINDOWS_DRIVE_COLON_RE.test(candidate)) {
    return false;
  }
  const firstSlash = candidate.indexOf("/");
  if (firstSlash !== -1 && candidate.indexOf(":", firstSlash) !== -1) {
    return false;
  }

  // (c) Unquoted verified TeamHub structured IDs, state versions, and ISO-8601 timestamps.
  if (
    ctx.quote === null &&
    (SAFE_DECISION_ID_RE.test(rawValue) ||
      SAFE_TEAMHUB_STATE_VERSION_RE.test(rawValue) ||
      SAFE_ISO_8601_TIMESTAMP_RE.test(rawValue))
  ) {
    return true;
  }

  // (e) Double-quoted prose colons strictly in explicit non-path text flags.
  if (
    ctx.quote === '"' &&
    ctx.isProseValue &&
    isSafeProseColonValue(rawValue)
  ) {
    return true;
  }

  return false;
}

function hasUnsafeTokenValue(
  rawValue: string,
  ctx: TokenValidationContext,
): boolean {
  if (hasUnsafePathPrefixRecursive(rawValue)) {
    return true;
  }

  if (ctx.quote === null) {
    const eqIndex = rawValue.indexOf("=");
    const key = eqIndex > 0 ? rawValue.slice(0, eqIndex) : "";
    const isCleanKey =
      key.length > 0 &&
      !key.includes("/") &&
      !key.includes("\\") &&
      !key.includes(":");

    if (
      isCleanKey &&
      key.startsWith("-") &&
      !ctx.isPathValue &&
      !ctx.isModelValue
    ) {
      const rest = rawValue.slice(eqIndex + 1);
      const keyIsPathFlag = isPathValueFlag(key);
      const childIsPathValue = ctx.isPathValue || keyIsPathFlag;
      const childCtx: TokenValidationContext = {
        quote: null,
        isPathValue: childIsPathValue,
        allowSafeUri:
          ctx.allowSafeUri && (!keyIsPathFlag || isUriCapablePathFlag(key)),
        allowModelFlags: ctx.allowModelFlags,
        isModelValue:
          ctx.allowModelFlags && !childIsPathValue && isModelValueFlag(key),
        isProseValue: false,
      };
      return rest.includes(":") && !isAllowedColonToken(rest, childCtx);
    }

    if (isCleanKey && ctx.isPathValue) {
      const rest = rawValue.slice(eqIndex + 1);
      return rest.includes(":") && !isAllowedColonToken(rest, ctx);
    }
  }

  if (rawValue.includes(":")) {
    return !isAllowedColonToken(rawValue, ctx);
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
 * root-relative paths, enforces a strict fail-closed allowlist for any colon
 * (local Windows drive paths, non-filesystem URIs on non-path/URI-capable
 * flags, unquoted verified TeamHub decision/state-version/ISO-8601 tokens,
 * unquoted model tags strictly in model contexts, and double-quoted prose
 * colons `": "` strictly in explicit prose flags), permits `\` strictly inside
 * quoted safe local Windows drive paths (`^[A-Za-z]:\\` with no consecutive
 * `\\`, no trailing `\`, no embedded quotes, and no extra colons), and permits
 * `~` strictly inside valid Windows 8.3 short-name path segments within quoted
 * local Windows drive paths (e.g. `RUNNER~1`, `ADMINI~1`, `PROGRA~1`).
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

  const groupValue = bareTokenValue(tokens[1]);
  const actionValue = bareTokenValue(tokens[2]);
  const isModelPositionalCommand =
    groupValue !== undefined &&
    MODEL_POSITIONAL_GROUPS.has(groupValue) &&
    actionValue !== undefined &&
    MODEL_POSITIONAL_ACTIONS.has(actionValue);
  const allowModelFlags = isModelFlagAllowedCommand(tokens);

  let prevFlagKind: KnownValueFlagKind = null;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;

    if (token.prefix.length > 0) {
      if (
        token.prefix.startsWith("@") ||
        token.prefix.includes(":") ||
        hasUnsafePathPrefixRecursive(token.prefix)
      ) {
        return undefined;
      }
    } else if (token.quote === null && token.value.startsWith("@")) {
      return undefined;
    }

    const prevIsPathFlag =
      prevFlagKind === "path" || prevFlagKind === "uri_path";
    const prevAllowsSafeUri = prevFlagKind !== "path";
    const prevIsModelFlag = prevFlagKind === "model";
    const prevIsProseFlag = prevFlagKind === "prose";

    const outerPrefixFlag = token.prefix.includes("=")
      ? token.prefix.slice(0, token.prefix.indexOf("="))
      : token.prefix;
    const prefixIsPathFlag = isPathValueFlag(outerPrefixFlag);
    const prefixAllowsSafeUri =
      !prefixIsPathFlag || isUriCapablePathFlag(outerPrefixFlag);
    const prefixIsProseFlag =
      !token.prefix.includes("=") && isProseValueFlag(token.prefix);

    const isPathValue = prevIsPathFlag || prefixIsPathFlag;
    const allowSafeUri = prevAllowsSafeUri && prefixAllowsSafeUri;
    const isModelPositional =
      i === 3 &&
      isModelPositionalCommand &&
      token.prefix === "" &&
      token.quote === null &&
      !token.value.startsWith("-") &&
      !token.value.includes("=");
    const isModelValue =
      !isPathValue &&
      token.quote === null &&
      token.prefix === "" &&
      (prevIsModelFlag || isModelPositional);
    const isProseValue =
      !isPathValue &&
      token.quote === '"' &&
      (prevIsProseFlag || prefixIsProseFlag);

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
      hasUnsafeTokenValue(token.value, {
        quote: token.quote,
        isPathValue,
        allowSafeUri,
        allowModelFlags,
        isModelValue,
        isProseValue,
      })
    ) {
      return undefined;
    }

    prevFlagKind =
      prevFlagKind === null && token.prefix === "" && token.quote === null
        ? classifyKnownFlag(token.value, allowModelFlags)
        : null;
  }

  return trimmed;
}
