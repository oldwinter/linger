import type { CommandTarget } from "./command-definition.js";
import { isValidConfirmationRequestId } from "./confirmation-contract.js";
import { DRY_RUN_SUPPORTED_COMMANDS } from "./dry-run-contract.js";
import {
  CliError,
  type ErrorCode,
  type TeamHubErrorCode,
  type undeclaredTeamHubCodes,
} from "./errors.js";
import { accountIdentityText, displayText } from "./display-text.js";

export type ErrorNextAction =
  | "wait_for_approval"
  | "retry_with_operation_id"
  | "check_capabilities"
  | "narrow_scope"
  | "switch_context"
  | "reauthenticate"
  | "fix_arguments"
  | "retry_later"
  | "inspect_error";

export interface ErrorRecoveryGuidance {
  readonly next_action: ErrorNextAction;
  readonly suggested_command?: string;
  readonly retryable: boolean;
}

export interface CommandError {
  code: string;
  message: string;
  command?: string;
  target?: CommandTarget;
  details?: Record<string, unknown>;
  next_action: ErrorNextAction;
  suggested_command?: string;
  retryable: boolean;
}
const singleLine = (value: string) =>
  value
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ");
/** Codes TeamHub sends; conflict is a 409 without TeamHub's envelope. */
type RemoteCode =
  | TeamHubErrorCode
  | (typeof undeclaredTeamHubCodes)[number]
  | "conflict";

/**
 * What a caller reads instead of TeamHub's or a provider's own prose: what
 * happened and what to do next. Every code TeamHub can send has one.
 */
const templates: Record<RemoteCode, string> = {
  invalid_request:
    "TeamHub rejected the request; see the issues, or check this command's --help and --schema.",
  invalid_input:
    "TeamHub rejected the input; see the issues, or check this command's --help and --schema.",
  artifact_reference_invalid:
    "A referenced Artifact is invalid or unavailable; check its ID.",
  team_md_document_invalid:
    "The team.md document is invalid; fix each issue's path and write it again.",
  unauthenticated: "The Agent identity credential is invalid or expired.",
  agent_credential_invalid: "The Agent credential is invalid or was revoked.",
  context_identity_invalid:
    "The Context of this command is not available to this Agent.",
  forbidden: "The current Agent is not permitted to perform this operation.",
  conflict:
    "The operation conflicts with the current resource state; read it again before retrying.",
  operation_forbidden:
    "TeamHub does not allow this operation for the current Agent or Context.",
  not_found: "The requested resource is unavailable.",
  version_conflict:
    "The Document changed. Preserve local changes, download a fresh copy to a different path, and merge before retrying.",
  artifact_path_conflict:
    "Another Artifact already uses this path; choose a different path.",
  artifact_version_conflict:
    "The Artifact changed since it was read; read it again before retrying.",
  agent_limit_reached:
    "The sponsor already has the maximum number of Agents; the sponsor must delete one before another can be created.",
  agent_configuration_updating:
    "The Agent is not active right now; run this command again after it is back.",
  idempotency_conflict:
    "This Operation ID already belongs to different input; use a new --operation-id for a different operation.",
  duplicate_message:
    "You already sent a matching visible message to this Inbox in this Run. Do not repeat acknowledgements; instead deliver concrete work or your final answer, delegate long-running work with teamhub task create, or finish the turn.",
  profile_revision_conflict:
    "The Personal Profile changed since it was read. Run teamhub personal-profile show, merge into its current profile, and write again with its revision_id.",
  profile_document_invalid:
    "The Personal Profile document has an invalid field; see the issues for its path. Text is plain: no heading lines, images or scripts.",
  profile_module_empty:
    "The Personal Profile has no content across its modules; give at least one module an overview, point, or timeline entry.",
  payload_too_large:
    "The request is larger than TeamHub accepts; send less content or split it.",
  task_finish_conflict:
    "The Task is no longer in a state that can finish this way; check it with teamhub task check.",
  work_item_has_open_work:
    'Work Item still has open decisions, unresolved child items, or an active Task execution. Resolve them first or pass --force --reason "<why>".',
  task_limit_reached:
    "This Agent already has the maximum number of running Tasks. Check them with teamhub task check, send to an idle one, or stop one before creating another.",
  herdr_ask_gated:
    "Not now: quiet hours or today's reminders still hold for this herdr event. Do not tell your owner; keep the pane and state in a Tracking Item and ask when its follow-up comes.",
  connection_not_found:
    "The connected account is unavailable; choose another with --account.",
  connection_not_active:
    "The connected account is not active; the user must reconnect it before this command can run.",
  app_not_connected:
    "No active connected account of this application is available to this Agent.",
  provider_key_required:
    "The user has not set up Composio, which every connected app needs. A card asking them to add a Composio API key was posted in this chat; run this command again after they add it.",
  search_key_requested:
    "Waiting for the user to add a web search API key; a card asking for it is in the chat. End your turn: the card's result wakes you. If the user declines, don't retry.",
  search_quota_exhausted:
    "The web search account has no credit or quota left; try another backend or continue without web search.",
  local_search_disabled:
    "Local browser and free-source web search is turned off for your account. Re-enable it in Connectors -> Web search or connect a search provider with teamhub web connect <tavily|brave|firecrawl|exa>.",
  login_site_requested:
    "Waiting for the user to authorize signed-in local browser access to this site; a card asking for permission is in the chat. End your turn and wait for the decision.",
  tool_not_found: "The application tool is unavailable for this account.",
  invalid_tool_arguments:
    "The application rejected these arguments; check this command's --help and --schema.",
  provider_auth_failed:
    "The application rejected the account's authorization; the user must reconnect the account.",
  provider_rate_limited:
    "The application is rate limiting requests; wait before running this command again.",
  rate_limited: "Rate limit reached; wait before running this command again.",
  provider_unavailable:
    "The application is temporarily unavailable; run this command again later.",
  tool_execution_failed:
    "The application reported a failure, and part of the operation may have happened. Check the original objects before submitting again.",
  incomplete_response:
    "The connected application returned incomplete data; no complete result is available.",
  dependency_unavailable:
    "A service TeamHub depends on is temporarily unavailable; run this command again later.",
  sensitive_verdict_blocked:
    "The jury verdict card contained potential secrets and was blocked from posting; redact credentials and rerun.",
  jury_busy:
    "Another local jury deliberation is active under the 24 GB unified-memory guard; wait for it to finish and retry.",
  multi_local_model_blocked:
    "The 24 GB unified-memory guard allows at most 1 distinct local model per debate; reuse one local model across personas.",
  passphrase_required:
    "This backup package is encrypted; pass --passphrase-file with the backup passphrase to decrypt it.",
  invalid_passphrase:
    "The provided backup passphrase is incorrect or the encrypted archive is corrupted.",
  internal_error:
    "TeamHub could not complete the request; run this command again later.",
  tracking_item_conflict:
    "The Tracking Item changed since it was read; run teamhub tracking-items list and retry with its current revision.",
  tracking_item_not_found:
    "The Tracking Item is unavailable; run teamhub tracking-items list for the current ones.",
  path_conflict: "A file already exists at this path; choose a different path.",
  latest_not_ready:
    "The latest version is still being prepared; run this command again in a moment.",
  sharing_conflict:
    "The sharing settings changed at the same time; run this command again.",
  too_large: "The file is larger than TeamHub accepts.",
  asset_unavailable: "The file content is unavailable.",
  unavailable:
    "The file operation could not be completed; run this command again later.",
  service_upgrading:
    "TeamHub is upgrading; nothing was written—retry this command shortly.",
  outbound_circuit_open:
    "TeamHub's outbound circuit breaker paused requests to this application; nothing was sent—wait for retry_after_seconds before running this command again.",
};

/**
 * 2: fix the command or its input. 3: the current state conflicts; read it
 * again. 4: not authorized, or waiting for the user. 5: not found. 1: any
 * other failure, including an unknown outcome.
 */
const exitCodes: Record<ErrorCode, 1 | 2 | 3 | 4 | 5> = {
  usage: 2,
  invalid_input: 2,
  configuration_error: 2,
  connection_failed: 1,
  outcome_unknown: 1,
  internal_error: 1,
  invalid_response: 1,
  conflict: 3,
  target_ambiguous: 2,
  account_ambiguous: 2,
  authorization_required: 4,
  capability_unavailable: 1,
  cursor_mismatch: 2,
  unsupported_combination: 2,
  provider_error: 1,
  file_transfer_failed: 1,
  state_unavailable: 1,
  projection_pending: 1,
  page_unreadable: 1,
  approval_rejected: 4,
  approval_cancelled: 4,
  approval_expired: 3,
  approval_timeout: 1,
  invalid_request: 2,
  artifact_reference_invalid: 2,
  team_md_document_invalid: 2,
  unauthenticated: 4,
  agent_credential_invalid: 4,
  context_identity_invalid: 4,
  forbidden: 4,
  operation_forbidden: 4,
  not_found: 5,
  version_conflict: 3,
  artifact_path_conflict: 3,
  artifact_version_conflict: 3,
  agent_limit_reached: 3,
  agent_configuration_updating: 3,
  idempotency_conflict: 3,
  duplicate_message: 3,
  profile_revision_conflict: 3,
  profile_document_invalid: 2,
  profile_module_empty: 2,
  payload_too_large: 2,
  task_finish_conflict: 3,
  work_item_has_open_work: 3,
  task_limit_reached: 3,
  herdr_ask_gated: 3,
  connection_not_found: 5,
  connection_not_active: 3,
  app_not_connected: 3,
  provider_key_required: 4,
  search_key_requested: 4,
  search_quota_exhausted: 1,
  local_search_disabled: 3,
  login_site_requested: 4,
  tool_not_found: 5,
  invalid_tool_arguments: 2,
  provider_auth_failed: 3,
  provider_rate_limited: 1,
  rate_limited: 1,
  provider_unavailable: 1,
  tool_execution_failed: 1,
  incomplete_response: 1,
  dependency_unavailable: 1,
  sensitive_verdict_blocked: 2,
  jury_busy: 3,
  multi_local_model_blocked: 3,
  passphrase_required: 2,
  invalid_passphrase: 2,
  tracking_item_conflict: 3,
  tracking_item_not_found: 5,
  path_conflict: 3,
  latest_not_ready: 1,
  sharing_conflict: 3,
  too_large: 2,
  asset_unavailable: 1,
  unavailable: 1,
  service_upgrading: 1,
  outbound_circuit_open: 1,
};

const templatesWithoutIssues: Partial<Record<RemoteCode, string>> = {
  invalid_request:
    "TeamHub rejected the request; check this command's --help and --schema.",
  invalid_input:
    "TeamHub rejected the input; check this command's --help and --schema.",
};

function remoteErrorMessage(
  code: string,
  command: string | undefined,
  hasIssues: boolean,
  details?: Record<string, unknown>,
): string {
  if (code === "operation_forbidden" && details?.reason === "AIRGAP_BLOCKED") {
    return "Air-Gapped Mode is active on the Local Computer; remote network access is blocked.";
  }
  if (code === "dependency_unavailable" && details?.http_status === 504) {
    return "The Local Computer request timed out; check whether the computer is busy and run this command again.";
  }
  if (code === "version_conflict" && !command?.startsWith("docs ")) {
    return "The resource changed since it was read; read it again before retrying.";
  }
  if (!hasIssues && Object.hasOwn(templatesWithoutIssues, code)) {
    const fallback = templatesWithoutIssues[code as RemoteCode];
    if (fallback) return fallback;
  }
  return Object.hasOwn(templates, code)
    ? templates[code as RemoteCode]
    : "The TeamHub operation could not be completed.";
}

/** Every code with an exit code; the closed-set test reads it. */
export const knownErrorCodes = Object.keys(exitCodes) as ErrorCode[];
/** Every code TeamHub can send with a template; the closed-set test reads it. */
export const templatedErrorCodes = Object.keys(templates) as RemoteCode[];

const MAX_SUGGESTED_COMMAND_LENGTH = 500;
const SUGGESTED_COMMAND_PREFIX_RE = /^teamhub [A-Za-z0-9]/u;
// Reject control chars (\p{Cc}, including \u0085 NEL), format/Bidi/zero-width/
// BOM chars (\p{Cf}), any non-ASCII whitespace or line/paragraph separator
// ([^\S ], covering all \p{Zs} except ASCII space 0x20 plus \u2028/\u2029/
// \ufeff), POSIX/cmd/PowerShell shell metacharacters, PowerShell
// SpecialCharacters dashes (IsDash: U+2013..U+2015), PowerShell Unicode quotes
// (IsSingleQuote: U+2018..U+201B; IsDoubleQuote: U+201C..U+201E), and quote
// confusables (U+201F, angle quotes U+00AB/U+00BB/U+2039/U+203A, primes
// U+2032/U+2033, fullwidth quotes/backtick U+FF02/U+FF07/U+FF40).
const UNSAFE_SUGGESTED_COMMAND_CHAR_RE =
  /[^\S ]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u00ab\u00bb\u2013-\u2015\u2018-\u201f\u2032\u2033\u2039\u203a\uff02\uff07\uff40`$;|&<>(){}*?[\]!%^#]/u;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/u;
const WINDOWS_DRIVE_FORWARD_SLASH_RE = /^[A-Za-z]:\//u;
const WINDOWS_DRIVE_COLON_RE = /^[A-Za-z]:/u;
const UNC_OR_DEVICE_PREFIX_RE = /^[\\/]{2}/u;
const SAFE_URI_TOKEN_RE =
  /^(?:https?|linger|teamhub):\/\/[A-Za-z0-9][^\s\\~]*$/u;
const UNSAFE_URI_SCHEME_RE = /^(?:javascript|data|vbscript):/iu;
const WINDOWS_SHORT_NAME_SEGMENT_RE =
  /^[A-Za-z0-9_-]{1,6}~[1-9][0-9]{0,5}(?:\.[A-Za-z0-9_-]{1,3})?$/u;
const PATH_VALUE_FLAGS = new Set([
  "--output",
  "--file",
  "--path",
  "--out",
  "--input",
  "--passphrase-file",
  "--content-path",
]);

interface SuggestedCommandToken {
  readonly prefix: string;
  readonly value: string;
  readonly quote: "'" | '"' | null;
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

function hasUnsafePathSegment(
  rawValue: string,
  quote: "'" | '"' | null,
  isPathValue: boolean,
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
      // Allow only explicit non-filesystem URI schemes on non-path arguments,
      // with a non-empty authority and no leading/trailing spaces, backslashes,
      // or tildes.
      return isPathValue || !SAFE_URI_TOKEN_RE.test(rawValue);
    }
    // Inside single-quoted tokens or explicit path-flag values, colons are
    // valid ONLY as a Windows drive-letter prefix (C:\... or C:/...) with zero
    // additional NTFS ADS colons.
    if (quote === "'" || isPathValue) {
      return !isValidWindowsDrivePathColon(rawValue);
    }
    if (candidate.startsWith(":")) {
      return true;
    }
    if (WINDOWS_DRIVE_COLON_RE.test(candidate)) {
      return !isValidWindowsDrivePathColon(rawValue);
    }
    const firstSlash = candidate.indexOf("/");
    if (firstSlash !== -1 && candidate.indexOf(":", firstSlash) !== -1) {
      return true;
    }
  }

  return false;
}

function hasUnsafeTokenValue(
  rawValue: string,
  quote: "'" | '"' | null,
  isPathValue: boolean,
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
    return (
      hasUnsafePathSegment(key, null, false) ||
      hasUnsafeTokenValue(rest, null, isPathValue || PATH_VALUE_FLAGS.has(key))
    );
  }

  if (hasUnsafePathSegment(rawValue, quote, isPathValue)) {
    return true;
  }

  if (isCleanAssignment) {
    const rest = rawValue.slice(eqIndex + 1);
    return hasUnsafeTokenValue(
      rest,
      quote,
      isPathValue || PATH_VALUE_FLAGS.has(key),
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
        if (ch === "\\" || ch === "~") return undefined;
        if (ch === '"') {
          const next = trimmed[i + 1];
          if (next !== undefined && next !== " ") return undefined;
          closed = true;
          break;
        }
      } else {
        // Inside single quotes: `\` is literal in POSIX sh/bash/zsh and
        // PowerShell, and `~` is allowed strictly inside Windows 8.3
        // short-name path segments. Reject `"` (cmd.exe unquoted delimiter)
        // and reject a trailing `\` immediately before closing `'` (fish /
        // backslash-lexer escape hazard).
        if (ch === '"') return undefined;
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
 * token-delimited quotes, rejects UNC/device/root-relative paths and NTFS ADS
 * or drive-relative colons, preserves explicit non-filesystem URI-scheme
 * arguments (`https://`, `http://`, `linger://`, `teamhub://`) on non-path
 * flags, permits `\` strictly inside single-quoted local paths (never unquoted,
 * never inside double quotes, never immediately before a closing single quote,
 * and never alongside `"` inside single quotes), and permits `~` strictly
 * inside valid Windows 8.3 short-name path segments within single-quoted tokens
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
        hasUnsafeTokenValue(token.prefix, null, false)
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
      PATH_VALUE_FLAGS.has(prev.value);
    const prefixFlag = token.prefix.includes("=")
      ? token.prefix.slice(0, token.prefix.indexOf("="))
      : token.prefix;
    const isPathValue = prevIsPathFlag || PATH_VALUE_FLAGS.has(prefixFlag);

    if (hasUnsafeTokenValue(token.value, token.quote, isPathValue)) {
      return undefined;
    }
    if (
      token.quote === "'" &&
      !hasOnlySafeWindowsShortPathTildes(token.value)
    ) {
      return undefined;
    }
  }

  return trimmed;
}

function safeWaitApprovalSuggestedCommand(
  details: Record<string, unknown>,
): string | undefined {
  const candidate =
    typeof details.approval_request_id === "string"
      ? details.approval_request_id
      : typeof details.request_id === "string"
        ? details.request_id
        : undefined;
  if (!isValidConfirmationRequestId(candidate)) {
    return undefined;
  }
  return `teamhub wait approval ${candidate} --json`;
}

const GALLERY_OPAQUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const MEETING_SPEAKER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const UNSAFE_DISPLAY_NAME_EXTRA_RE = /["~\\]/u;
const SAFE_WIKI_CONTACT_RE = /^[A-Za-z0-9._:/][A-Za-z0-9._:/-]{0,255}$/u;

function isSafeDisplayName(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 120 &&
    !UNSAFE_SUGGESTED_COMMAND_CHAR_RE.test(value) &&
    !UNSAFE_DISPLAY_NAME_EXTRA_RE.test(value)
  );
}
const GALLERY_VALID_ORIGINS = new Set(["all", "generated", "uploaded"]);

function buildVersionConflictDryRunSuggestion(
  command: string | undefined,
  input?: Record<string, unknown>,
): string | undefined {
  if (command === undefined || !DRY_RUN_SUPPORTED_COMMANDS.has(command)) {
    return undefined;
  }
  if (command === "gallery hide" || command === "gallery restore") {
    const versionId =
      typeof input?.document_version_id === "string"
        ? input.document_version_id
        : undefined;
    if (!versionId || !GALLERY_OPAQUE_ID_RE.test(versionId)) {
      return undefined;
    }
    return sanitizeSuggestedCommand(
      `teamhub ${command} ${versionId} --dry-run --json`,
    );
  }
  if (command === "gallery clear") {
    if (input === undefined) {
      return undefined;
    }
    const parts = ["teamhub", "gallery", "clear"];
    if (typeof input.origin === "string") {
      if (!GALLERY_VALID_ORIGINS.has(input.origin)) {
        return undefined;
      }
      parts.push("--origin", input.origin);
    }
    if (typeof input.room_id === "string") {
      if (!GALLERY_OPAQUE_ID_RE.test(input.room_id)) {
        return undefined;
      }
      parts.push("--room-id", input.room_id);
    }
    parts.push("--dry-run", "--json");
    return sanitizeSuggestedCommand(parts.join(" "));
  }
  if (command === "meetings memo set") {
    const captureId =
      typeof input?.capture_id === "string" ? input.capture_id : undefined;
    if (!captureId || !GALLERY_OPAQUE_ID_RE.test(captureId)) {
      return undefined;
    }
    return sanitizeSuggestedCommand(
      `teamhub meetings memo get ${captureId} --json`,
    );
  }
  if (command === "meetings transcript edit") {
    const captureId =
      typeof input?.capture_id === "string" ? input.capture_id : undefined;
    if (!captureId || !GALLERY_OPAQUE_ID_RE.test(captureId)) {
      return undefined;
    }
    return sanitizeSuggestedCommand(
      `teamhub meetings transcript get ${captureId} --json`,
    );
  }
  if (command === "meetings speakers set") {
    const captureId =
      typeof input?.capture_id === "string" ? input.capture_id : undefined;
    const speakerId =
      typeof input?.speaker_id === "string" ? input.speaker_id : undefined;
    if (
      !captureId ||
      !GALLERY_OPAQUE_ID_RE.test(captureId) ||
      !speakerId ||
      !MEETING_SPEAKER_ID_RE.test(speakerId)
    ) {
      return undefined;
    }
    const formatDisplayNameOption = (value: string): string[] =>
      value.startsWith("-")
        ? [`--display-name="${value}"`]
        : ["--display-name", `"${value}"`];
    const isSafeOption = (optionParts: readonly string[]): boolean =>
      sanitizeSuggestedCommand(
        ["teamhub", "check", ...optionParts].join(" "),
      ) !== undefined;
    const rawName =
      typeof input?.display_name === "string" ? input.display_name.trim() : "";
    const candidateNameOption =
      rawName && isSafeDisplayName(rawName)
        ? formatDisplayNameOption(rawName)
        : undefined;
    const safeNameOption =
      candidateNameOption && isSafeOption(candidateNameOption)
        ? candidateNameOption
        : formatDisplayNameOption("NAME");
    const optionalParts: string[] = [];
    const rawWikiContactId =
      typeof input?.wiki_contact_id === "string"
        ? input.wiki_contact_id.trim()
        : "";
    if (
      rawWikiContactId &&
      !rawWikiContactId.startsWith("-") &&
      SAFE_WIKI_CONTACT_RE.test(rawWikiContactId)
    ) {
      const wikiOption = ["--wiki-contact-id", rawWikiContactId];
      if (isSafeOption(wikiOption)) {
        optionalParts.push(...wikiOption);
      }
    }
    const rawContactDocumentId =
      typeof input?.contact_document_id === "string"
        ? input.contact_document_id.trim()
        : "";
    if (
      rawContactDocumentId &&
      !rawContactDocumentId.startsWith("-") &&
      GALLERY_OPAQUE_ID_RE.test(rawContactDocumentId)
    ) {
      const docOption = ["--contact-document-id", rawContactDocumentId];
      if (isSafeOption(docOption)) {
        optionalParts.push(...docOption);
      }
    }
    if (input?.self === true) {
      optionalParts.push("--self");
      if (input?.no_save_self_profile === true) {
        optionalParts.push("--no-save-self-profile");
      }
    }
    const buildCandidate = (
      nameOption: readonly string[],
      extraOptions: readonly string[],
    ): string =>
      [
        "teamhub",
        "meetings",
        "speakers",
        "set",
        captureId,
        speakerId,
        ...nameOption,
        ...extraOptions,
        "--dry-run",
        "--json",
      ].join(" ");
    const fullCandidate = buildCandidate(safeNameOption, optionalParts);
    const safeFull =
      fullCandidate.length <= MAX_SUGGESTED_COMMAND_LENGTH
        ? sanitizeSuggestedCommand(fullCandidate)
        : undefined;
    if (safeFull) {
      return safeFull;
    }
    const fallbackCandidate = buildCandidate(
      formatDisplayNameOption("NAME"),
      [],
    );
    return fallbackCandidate.length <= MAX_SUGGESTED_COMMAND_LENGTH
      ? sanitizeSuggestedCommand(fallbackCandidate)
      : undefined;
  }
  if (command === "meetings speakers delete") {
    const captureId =
      typeof input?.capture_id === "string" ? input.capture_id : undefined;
    const speakerId =
      typeof input?.speaker_id === "string" ? input.speaker_id : undefined;
    if (
      !captureId ||
      !GALLERY_OPAQUE_ID_RE.test(captureId) ||
      !speakerId ||
      !MEETING_SPEAKER_ID_RE.test(speakerId)
    ) {
      return undefined;
    }
    return sanitizeSuggestedCommand(
      `teamhub meetings speakers delete ${captureId} ${speakerId} --dry-run --json`,
    );
  }
  if (command === "meetings hide") {
    const captureId =
      typeof input?.capture_id === "string" ? input.capture_id : undefined;
    if (!captureId || !GALLERY_OPAQUE_ID_RE.test(captureId)) {
      return undefined;
    }
    return sanitizeSuggestedCommand(
      `teamhub meetings hide ${captureId} --dry-run --json`,
    );
  }
  return sanitizeSuggestedCommand(`teamhub ${command} --dry-run --json`);
}

export function classifyErrorRecovery(
  error: CliError,
  sanitizedNextCommand?: string,
  command?: string,
  input?: Record<string, unknown>,
): ErrorRecoveryGuidance {
  const httpStatus =
    typeof error.details.http_status === "number"
      ? error.details.http_status
      : undefined;
  const reason =
    typeof error.details.reason === "string" ? error.details.reason : undefined;
  const code = error.code;

  if (code === "approval_timeout") {
    const suggested =
      sanitizedNextCommand ?? safeWaitApprovalSuggestedCommand(error.details);
    return {
      next_action: "wait_for_approval",
      ...(suggested ? { suggested_command: suggested } : {}),
      retryable: true,
    };
  }

  if (code === "approval_expired") {
    return {
      next_action: "retry_later",
      ...(sanitizedNextCommand
        ? { suggested_command: sanitizedNextCommand }
        : {}),
      retryable: true,
    };
  }

  if (code === "approval_rejected" || code === "approval_cancelled") {
    return {
      next_action: "inspect_error",
      ...(sanitizedNextCommand
        ? { suggested_command: sanitizedNextCommand }
        : {}),
      retryable: false,
    };
  }

  const isConfirmationError =
    error.details.exit_code === 6 ||
    error.details.status === "pending_confirmation" ||
    reason === "cli_action_confirmation";

  if (
    isConfirmationError ||
    code === "authorization_required" ||
    code === "provider_key_required" ||
    code === "search_key_requested" ||
    code === "login_site_requested"
  ) {
    const suggested =
      sanitizedNextCommand ??
      (isConfirmationError
        ? safeWaitApprovalSuggestedCommand(error.details)
        : undefined);
    return {
      next_action: "wait_for_approval",
      ...(suggested ? { suggested_command: suggested } : {}),
      retryable: false,
    };
  }

  if (code === "page_unreadable") {
    return {
      next_action: "inspect_error",
      ...(sanitizedNextCommand
        ? { suggested_command: sanitizedNextCommand }
        : {}),
      retryable: false,
    };
  }

  if (code === "context_identity_invalid") {
    return {
      next_action: "switch_context",
      suggested_command:
        sanitizedNextCommand ?? "teamhub whoami --capabilities --json",
      retryable: false,
    };
  }

  if (
    httpStatus === 401 ||
    code === "unauthenticated" ||
    code === "agent_credential_invalid" ||
    code === "configuration_error" ||
    code === "provider_auth_failed" ||
    code === "connection_not_active" ||
    code === "app_not_connected"
  ) {
    return {
      next_action: "reauthenticate",
      suggested_command: sanitizedNextCommand ?? "teamhub doctor --json",
      retryable: false,
    };
  }

  if (
    httpStatus === 403 ||
    code === "forbidden" ||
    code === "operation_forbidden" ||
    reason === "read_only_sweep" ||
    reason === "external_taint" ||
    reason === "external_non_owner" ||
    reason === "task_context"
  ) {
    return {
      next_action: "check_capabilities",
      suggested_command:
        sanitizedNextCommand ?? "teamhub whoami --capabilities --json",
      retryable: false,
    };
  }

  if (
    httpStatus === 409 ||
    code === "conflict" ||
    code === "idempotency_conflict" ||
    code === "version_conflict" ||
    code === "artifact_path_conflict" ||
    code === "artifact_version_conflict" ||
    code === "profile_revision_conflict" ||
    code === "tracking_item_conflict" ||
    code === "path_conflict" ||
    code === "sharing_conflict" ||
    code === "task_finish_conflict" ||
    code === "work_item_has_open_work" ||
    code === "duplicate_message" ||
    code === "agent_configuration_updating" ||
    code === "jury_busy"
  ) {
    const staticCmd =
      code === "profile_revision_conflict"
        ? "teamhub personal-profile show --json"
        : code === "tracking_item_conflict"
          ? "teamhub tracking-items list --json"
          : code === "task_finish_conflict"
            ? "teamhub task check --json"
            : code === "version_conflict"
              ? buildVersionConflictDryRunSuggestion(command, input)
              : undefined;
    const suggested = sanitizedNextCommand ?? staticCmd;
    return {
      next_action: "retry_with_operation_id",
      ...(suggested ? { suggested_command: suggested } : {}),
      retryable: true,
    };
  }

  if (code === "outcome_unknown") {
    if (error.details.retryable === false) {
      return {
        next_action: "inspect_error",
        ...(sanitizedNextCommand
          ? { suggested_command: sanitizedNextCommand }
          : {}),
        retryable: false,
      };
    }
    return {
      next_action: "retry_with_operation_id",
      ...(sanitizedNextCommand
        ? { suggested_command: sanitizedNextCommand }
        : {}),
      retryable: true,
    };
  }

  if (
    httpStatus === 413 ||
    code === "payload_too_large" ||
    code === "too_large" ||
    code === "target_ambiguous" ||
    code === "account_ambiguous" ||
    code === "multi_local_model_blocked" ||
    code === "sensitive_verdict_blocked"
  ) {
    return {
      next_action: "narrow_scope",
      ...(sanitizedNextCommand
        ? { suggested_command: sanitizedNextCommand }
        : {}),
      retryable: false,
    };
  }

  if (
    httpStatus === 400 ||
    httpStatus === 422 ||
    code === "usage" ||
    code === "invalid_input" ||
    code === "invalid_request" ||
    code === "invalid_tool_arguments" ||
    code === "artifact_reference_invalid" ||
    code === "team_md_document_invalid" ||
    code === "profile_document_invalid" ||
    code === "profile_module_empty" ||
    code === "cursor_mismatch" ||
    code === "unsupported_combination" ||
    code === "passphrase_required" ||
    code === "invalid_passphrase"
  ) {
    return {
      next_action: "fix_arguments",
      ...(sanitizedNextCommand
        ? { suggested_command: sanitizedNextCommand }
        : {}),
      retryable: false,
    };
  }

  if (
    httpStatus === 408 ||
    httpStatus === 429 ||
    (httpStatus !== undefined && httpStatus >= 500) ||
    code === "connection_failed" ||
    code === "rate_limited" ||
    code === "provider_rate_limited" ||
    code === "provider_unavailable" ||
    code === "dependency_unavailable" ||
    code === "internal_error" ||
    code === "service_upgrading" ||
    code === "outbound_circuit_open" ||
    code === "latest_not_ready" ||
    code === "unavailable" ||
    code === "file_transfer_failed" ||
    code === "projection_pending" ||
    code === "herdr_ask_gated"
  ) {
    return {
      next_action: "retry_later",
      ...(sanitizedNextCommand
        ? { suggested_command: sanitizedNextCommand }
        : {}),
      retryable: true,
    };
  }

  const fallbackCmd =
    code === "tracking_item_not_found"
      ? "teamhub tracking-items list --json"
      : code === "task_limit_reached"
        ? "teamhub task check --json"
        : undefined;
  const suggested = sanitizedNextCommand ?? fallbackCmd;
  return {
    next_action: "inspect_error",
    ...(suggested ? { suggested_command: suggested } : {}),
    retryable: false,
  };
}

export function formatCommandError(
  error: CliError,
  context: {
    command?: string;
    target?: CommandTarget;
    input?: Record<string, unknown>;
    usage?: string[];
  },
): CommandError {
  const code: string = error.code;
  const hasIssues =
    Array.isArray(error.details.issues) && error.details.issues.length > 0;
  // This CLI authored every local message. Backend and provider prose never
  // reaches the caller: it can reveal routing addresses or credentials, and
  // authority or existence is never inferred from it.
  const message =
    error.origin === "local"
      ? singleLine(error.message)
      : remoteErrorMessage(code, context.command, hasIssues, error.details);
  const details = Object.fromEntries(
    [
      "http_status",
      "request_id",
      "operation_id",
      "retryable",
      "dispatched",
      "next_command",
      "base_version_id",
      "current_version_id",
      "document_id",
      "thread_id",
      "task_id",
      "issues",
      "issues_omitted",
      "room_id",
      "message_id",
      "existing_message_id",
      "interaction_id",
      "candidates",
      "draft_id",
      "partial_receipts",
      "backend",
      "site_domain",
      "origin",
      "reason",
      "media_type",
      "ready_backends",
      "unknown_skills",
      "available_skills",
      "next",
      "tip_posted",
      "local_search",
      "retry_after_seconds",
      "blocked",
      "findings",
      "stripped",
      "group",
      "commands",
      "approval_status",
      "action",
    ]
      .filter((name) => Object.hasOwn(error.details, name))
      .map((name) => [name, error.details[name]]),
  );
  if (code === "target_ambiguous" && Array.isArray(error.details.candidates)) {
    // Candidates are object IDs, such as Document IDs or base64 attachment
    // IDs. A bounded token without ":" or whitespace keeps addresses and
    // forged lines out.
    const candidates = error.details.candidates.filter(
      (id): id is string =>
        typeof id === "string" && /^[A-Za-z0-9_=+/.-]{1,2048}$/u.test(id),
    );
    if (candidates.length) details.candidates = candidates;
    else delete details.candidates;
  }
  if (
    Object.hasOwn(details, "retryable") &&
    typeof details.retryable !== "boolean"
  ) {
    delete details.retryable;
  }
  if (
    Object.hasOwn(details, "dispatched") &&
    typeof details.dispatched !== "boolean"
  ) {
    delete details.dispatched;
  }
  if (Object.hasOwn(details, "next_command")) {
    const cleanNext = sanitizeSuggestedCommand(details.next_command);
    if (cleanNext !== undefined) {
      details.next_command = cleanNext;
    } else {
      delete details.next_command;
    }
  }
  if (context.usage?.length) details.usage = context.usage;
  const recovery = classifyErrorRecovery(
    error,
    typeof details.next_command === "string" ? details.next_command : undefined,
    context.command,
    context.input,
  );
  return {
    code: error.code,
    message,
    ...(context.command ? { command: context.command } : {}),
    ...(context.target ? { target: context.target } : {}),
    ...(Object.keys(details).length ? { details } : {}),
    next_action: recovery.next_action,
    ...(recovery.suggested_command
      ? { suggested_command: recovery.suggested_command }
      : {}),
    retryable: recovery.retryable,
  };
}
export function renderCommandError(
  error: Omit<CommandError, "next_action" | "retryable"> &
    Partial<Pick<CommandError, "next_action" | "retryable">>,
): string {
  return [
    `teamhub: ${singleLine(error.code)}: ${error.message}`,
    error.command ? `Command: teamhub ${error.command}` : "",
    typeof error.details?.backend === "string"
      ? `Backend: ${singleLine(error.details.backend)}`
      : "",
    typeof error.details?.reason === "string"
      ? `Reason: ${singleLine(error.details.reason)}`
      : "",
    error.code === "page_unreadable" &&
    typeof error.details?.http_status === "number"
      ? `HTTP status: ${error.details.http_status}`
      : "",
    typeof error.details?.media_type === "string"
      ? `Media type: ${singleLine(error.details.media_type)}`
      : "",
    error.target
      ? ["thread", "inbox"].includes(error.target.type)
        ? `Target: --${error.target.type} ${singleLine(error.target.id)}`
        : `Context: ${error.target.type}:${singleLine(error.target.id)}`
      : "",
    typeof error.details?.base_version_id === "string"
      ? `Base version: ${singleLine(error.details.base_version_id)}`
      : "",
    typeof error.details?.current_version_id === "string"
      ? `Current version: ${singleLine(error.details.current_version_id)}`
      : "",
    typeof error.details?.operation_id === "string"
      ? `Operation ID: ${singleLine(error.details.operation_id)}`
      : "",
    typeof error.details?.request_id === "string"
      ? `Request ID: ${singleLine(error.details.request_id)}`
      : "",
    typeof error.details?.retry_after_seconds === "number"
      ? `Retry after: ${error.details.retry_after_seconds}s`
      : "",
    typeof error.details?.message_id === "string"
      ? `Authorization card: ${singleLine(error.details.message_id)}`
      : "",
    typeof error.details?.existing_message_id === "string"
      ? `Existing message: ${singleLine(error.details.existing_message_id)}`
      : "",
    typeof error.details?.draft_id === "string"
      ? `Draft: ${singleLine(error.details.draft_id)}`
      : undefined,
    Array.isArray(error.details?.ready_backends) &&
    error.details.ready_backends.length
      ? `Ready backends: ${error.details.ready_backends.map((item) => singleLine(displayText(item))).join(", ")}`
      : "",
    Array.isArray(error.details?.next) && error.details.next.length
      ? `Next: ${error.details.next.map((item) => singleLine(displayText(item))).join(", ")}`
      : "",
    error.details?.tip_posted === true ? "Tip posted: yes" : "",
    Array.isArray(error.details?.unknown_skills)
      ? `Unknown or unavailable Skills: ${error.details.unknown_skills.map((item) => singleLine(displayText(item))).join(", ")}`
      : "",
    Array.isArray(error.details?.available_skills)
      ? `Available Skills: ${error.details.available_skills.map((item) => singleLine(displayText(item))).join(", ") || "(none)"}`
      : "",
    ...(Array.isArray(error.details?.partial_receipts)
      ? error.details.partial_receipts
      : []
    ).map(
      (item: Record<string, unknown>) =>
        `Completed step: ${singleLine(JSON.stringify(item))}`,
    ),
    Array.isArray(error.details?.candidates) &&
    error.details.candidates.some((item) => typeof item === "string")
      ? `Candidates: ${error.details.candidates
          .filter((item) => typeof item === "string")
          .map(singleLine)
          .join(", ")}`
      : "",
    ...(Array.isArray(error.details?.candidates)
      ? error.details.candidates.filter((item) => typeof item === "object")
      : []
    ).map(
      (item: Record<string, unknown>) =>
        `Account: ${singleLine(displayText(item.connection_id ?? ""))}  ${singleLine(accountIdentityText(item.app_key, item.identity_label))}`,
    ),
    ...(Array.isArray(error.details?.issues) ? error.details.issues : []).map(
      (issue: Record<string, unknown>) =>
        `Issue: ${["path", "code", "message"]
          .map((name) => singleLine(displayText(issue?.[name] ?? "")))
          .filter(Boolean)
          .join(": ")}`,
    ),
    typeof error.details?.issues_omitted === "number"
      ? `And ${error.details.issues_omitted} more issues.`
      : "",
    Array.isArray(error.details?.commands)
      ? `Commands in ${singleLine(displayText(error.details.group ?? ""))}: ${error.details.commands.map((item) => singleLine(displayText(item))).join(", ")}.`
      : "",
    ...(Array.isArray(error.details?.usage) ? error.details.usage : []).map(
      (line) => `Usage: ${singleLine(displayText(line))}`,
    ),
    typeof error.details?.next_command === "string"
      ? `Next: ${singleLine(error.details.next_command)}`
      : error.code === "version_conflict" &&
          typeof error.suggested_command === "string"
        ? `Next: ${singleLine(error.suggested_command)}`
        : "",
  ]
    .filter(Boolean)
    .join("\n");
}
export function errorExitCode(failure: CliError): number {
  const status = failure.details.http_status;
  // A code from a newer TeamHub that this build does not know.
  return Object.hasOwn(exitCodes, failure.code)
    ? exitCodes[failure.code]
    : status === 409
      ? 3
      : status === 401 || status === 403
        ? 4
        : status === 404 || status === 410
          ? 5
          : status === 400 || status === 413 || status === 422
            ? 2
            : 1;
}
