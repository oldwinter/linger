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
import {
  MAX_SUGGESTED_COMMAND_LENGTH,
  isSafeSuggestedDisplayName,
  sanitizeSuggestedCommand,
} from "./suggested-command-sanitizer.js";

export { sanitizeSuggestedCommand };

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
const MEETING_TEMPLATE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const MEETING_SERIES_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+=-]{0,255}$/u;
const MEETING_SPEAKER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const SAFE_WIKI_CONTACT_RE = /^[A-Za-z0-9._:/][A-Za-z0-9._:/-]{0,255}$/u;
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
      rawName && isSafeSuggestedDisplayName(rawName)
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
  if (command === "meetings preferences set") {
    return sanitizeSuggestedCommand("teamhub meetings preferences get --json");
  }
  if (
    command === "meetings templates create" ||
    command === "meetings templates update" ||
    command === "meetings series-defaults set"
  ) {
    return sanitizeSuggestedCommand("teamhub meetings templates list --json");
  }
  if (command === "meetings templates delete") {
    const templateId =
      typeof input?.template_id === "string" ? input.template_id : undefined;
    if (!templateId || !MEETING_TEMPLATE_ID_RE.test(templateId)) {
      return sanitizeSuggestedCommand("teamhub meetings templates list --json");
    }
    return sanitizeSuggestedCommand(
      `teamhub meetings templates delete ${templateId} --dry-run --json`,
    );
  }
  if (command === "meetings templates favorite") {
    const templateId =
      typeof input?.template_id === "string" ? input.template_id : undefined;
    const flag =
      input?.is_favorite === true
        ? "--favorite"
        : input?.is_favorite === false
          ? "--no-favorite"
          : undefined;
    if (!templateId || !MEETING_TEMPLATE_ID_RE.test(templateId) || !flag) {
      return sanitizeSuggestedCommand("teamhub meetings templates list --json");
    }
    return sanitizeSuggestedCommand(
      `teamhub meetings templates favorite ${templateId} ${flag} --dry-run --json`,
    );
  }
  if (command === "meetings series-defaults delete") {
    const seriesId =
      typeof input?.calendar_series_id === "string"
        ? input.calendar_series_id
        : undefined;
    if (
      !seriesId ||
      seriesId.includes("..") ||
      !MEETING_SERIES_ID_RE.test(seriesId)
    ) {
      return sanitizeSuggestedCommand("teamhub meetings templates list --json");
    }
    const candidate = `teamhub meetings series-defaults delete ${seriesId} --dry-run --json`;
    return candidate.length <= MAX_SUGGESTED_COMMAND_LENGTH
      ? sanitizeSuggestedCommand(candidate)
      : sanitizeSuggestedCommand("teamhub meetings templates list --json");
  }
  if (command === "docs trash move") {
    const ids = Array.isArray(input?.document_ids)
      ? input.document_ids.filter(
          (id): id is string =>
            typeof id === "string" && GALLERY_OPAQUE_ID_RE.test(id),
        )
      : [];
    if (ids.length === 0) {
      return sanitizeSuggestedCommand("teamhub docs trash list --json");
    }
    const candidate =
      ids.length === 1
        ? `teamhub docs trash move ${ids[0]} --dry-run --json`
        : `teamhub docs trash move --document-ids ${ids.join(",")} --dry-run --json`;
    return candidate.length <= MAX_SUGGESTED_COMMAND_LENGTH
      ? sanitizeSuggestedCommand(candidate)
      : sanitizeSuggestedCommand("teamhub docs trash list --json");
  }
  if (command === "docs trash restore") {
    const docId =
      typeof input?.document_id === "string" ? input.document_id : undefined;
    if (!docId || !GALLERY_OPAQUE_ID_RE.test(docId)) {
      return sanitizeSuggestedCommand("teamhub docs trash list --json");
    }
    return sanitizeSuggestedCommand(
      `teamhub docs trash restore ${docId} --dry-run --json`,
    );
  }
  if (command === "docs trash purge") {
    if (input?.all === true || input?.purge_all === true) {
      return sanitizeSuggestedCommand(
        "teamhub docs trash purge --all --dry-run --json",
      );
    }
    const ids = Array.isArray(input?.document_ids)
      ? input.document_ids.filter(
          (id): id is string =>
            typeof id === "string" && GALLERY_OPAQUE_ID_RE.test(id),
        )
      : [];
    if (ids.length === 0) {
      return sanitizeSuggestedCommand("teamhub docs trash list --json");
    }
    const candidate = `teamhub docs trash purge --document-ids ${ids.join(",")} --dry-run --json`;
    return candidate.length <= MAX_SUGGESTED_COMMAND_LENGTH
      ? sanitizeSuggestedCommand(candidate)
      : sanitizeSuggestedCommand("teamhub docs trash list --json");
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
      "current_state_version",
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
    typeof error.details?.current_state_version === "string"
      ? `Current state version: ${singleLine(error.details.current_state_version)}`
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
