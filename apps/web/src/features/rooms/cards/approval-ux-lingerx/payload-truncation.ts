import type { DecisionMessageCard } from "../room-message-card-contract";

export type PayloadTruncationReason =
  | "collapsed_cli_details"
  | "collapsed_command"
  | "collapsed_details"
  | "collapsed_diff"
  | "collapsed_fields"
  | "collapsed_outbound_body"
  | "none"
  | "truncated_command"
  | "truncated_diff"
  | "truncated_outbound_body";

export interface PayloadTruncationInput {
  readonly card: DecisionMessageCard;
  /** True when rendered via DecisionCard where CardRow hides details behind a single summary row. */
  readonly guardedSurface?: boolean;
  /** True when the card's payload details are expanded or already reviewed in place. */
  readonly isExpanded: boolean;
  /** True when Simple Mode hides inline command/diff previews behind View details. */
  readonly simplifyApprovalCards?: boolean;
}

export interface PayloadTruncationResult {
  readonly isTruncatedOrCollapsed: boolean;
  readonly reason: PayloadTruncationReason;
}

const SINGLE_LINE_COMMAND_VISIBLE_CHARS = 64;
const SINGLE_LINE_SUBJECT_VISIBLE_CHARS = 72;
const SINGLE_LINE_RECIPIENTS_VISIBLE_CHARS = 60;
const EMAIL_PREVIEW_VISIBLE_LINES = 3;
const EMAIL_PREVIEW_VISIBLE_CHARS = 180;
const FIELD_PREVIEW_VISIBLE_LINES = 2;
const FIELD_PREVIEW_VISIBLE_CHARS = 100;
const DIFF_EXCERPT_CHANGED_LINES = 3;
const DIFF_VISIBLE_LINE_CHARS = 80;

/**
 * Pure single-pass check for trailing or inline truncation ellipsis markers.
 * Uses linear string scans with zero backtracking regular expressions.
 */
export function hasEllipsisTruncation(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.endsWith("...") || trimmed.endsWith("\u2026")) return true;
  if (trimmed.includes(" [...]") || trimmed.includes(" (...)")) return true;
  return false;
}

/** Counts newline-separated lines in a single O(n) pass. */
export function countTextLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      lines += 1;
    }
  }
  return lines;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isEmailApp(app: string): boolean {
  return app === "gmail" || app === "outlook" || app === "feishu_mail";
}

function extractInlineSingleLineCommand(
  input: string | undefined,
): { readonly command: string; readonly hasExtraKeys: boolean } | null {
  const trimmed = (input ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const keys = Object.keys(record);
        const commandValue = record.command;
        if (typeof commandValue === "string") {
          const cmd = commandValue.trim();
          if (cmd && !cmd.includes("\n") && !cmd.startsWith("***")) {
            return {
              command: cmd,
              hasExtraKeys: keys.length > 1,
            };
          }
        }
      }
    } catch {
      return null;
    }
    return null;
  }
  if (!trimmed.includes("\n") && !trimmed.startsWith("***")) {
    return { command: trimmed, hasExtraKeys: false };
  }
  return null;
}

function inspectDiffTruncation(patch: string): boolean {
  let changedLines = 0;
  let lineStart = 0;
  for (let index = 0; index <= patch.length; index += 1) {
    const isEnd = index === patch.length || patch.charCodeAt(index) === 10;
    if (!isEnd) continue;
    const line = patch.slice(lineStart, index);
    lineStart = index + 1;
    const isAddOrRemove =
      (line.startsWith("+") && !line.startsWith("+++")) ||
      (line.startsWith("-") && !line.startsWith("---"));
    if (isAddOrRemove) {
      changedLines += 1;
      if (
        changedLines > DIFF_EXCERPT_CHANGED_LINES ||
        line.length > DIFF_VISIBLE_LINE_CHARS
      ) {
        return true;
      }
    }
  }
  return false;
}

function detectRuntimePermissionTruncation(
  card: DecisionMessageCard,
  guardedSurface: boolean,
  simplifyApprovalCards: boolean,
): PayloadTruncationResult {
  const permission = card.runtime_permission;
  if (!permission) {
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }

  // GUI app/window permissions show app name, bundle ID, and pending screenshot directly.
  if (permission.computer_app) {
    if (
      typeof permission.script?.body === "string" &&
      permission.script.body.trim()
    ) {
      return { isTruncatedOrCollapsed: true, reason: "collapsed_command" };
    }
    if (typeof permission.patch === "string" && permission.patch.trim()) {
      return { isTruncatedOrCollapsed: true, reason: "collapsed_diff" };
    }
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }

  if (
    typeof permission.script?.body === "string" &&
    permission.script.body.trim()
  ) {
    return { isTruncatedOrCollapsed: true, reason: "collapsed_command" };
  }

  if (typeof permission.patch === "string" && permission.patch.trim()) {
    if (
      guardedSurface ||
      simplifyApprovalCards ||
      inspectDiffTruncation(permission.patch)
    ) {
      return {
        isTruncatedOrCollapsed: true,
        reason:
          guardedSurface || simplifyApprovalCards
            ? "collapsed_diff"
            : "truncated_diff",
      };
    }
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }

  if (typeof permission.page?.url === "string" && permission.page.url.trim()) {
    return { isTruncatedOrCollapsed: true, reason: "collapsed_details" };
  }

  const rawInput =
    typeof permission.input === "string" ? permission.input.trim() : "";
  if (!rawInput || rawInput === "{}") {
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }

  const inlineCommand = extractInlineSingleLineCommand(rawInput);
  if (guardedSurface || simplifyApprovalCards) {
    // DecisionCard and Simple Mode hide the raw command/input until expanded.
    return { isTruncatedOrCollapsed: true, reason: "collapsed_command" };
  }

  if (!inlineCommand) {
    return { isTruncatedOrCollapsed: true, reason: "collapsed_command" };
  }

  if (
    inlineCommand.hasExtraKeys ||
    inlineCommand.command.length > SINGLE_LINE_COMMAND_VISIBLE_CHARS ||
    hasEllipsisTruncation(inlineCommand.command)
  ) {
    return { isTruncatedOrCollapsed: true, reason: "truncated_command" };
  }

  return { isTruncatedOrCollapsed: false, reason: "none" };
}

function detectCliActionTruncation(
  card: DecisionMessageCard,
  simplifyApprovalCards: boolean,
): PayloadTruncationResult {
  const cliAction = card.cli_action_confirmation;
  if (!cliAction) {
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }
  const hasCollapsedCommand =
    typeof cliAction.command_preview === "string" &&
    cliAction.command_preview.trim().length > 0;
  const hasCollapsedDiff =
    simplifyApprovalCards &&
    Array.isArray(cliAction.frozen_diff) &&
    cliAction.frozen_diff.length > 0;
  if (hasCollapsedCommand || hasCollapsedDiff) {
    return { isTruncatedOrCollapsed: true, reason: "collapsed_cli_details" };
  }
  return { isTruncatedOrCollapsed: false, reason: "none" };
}

function detectConnectorWriteTruncation(
  card: DecisionMessageCard,
  guardedSurface: boolean,
): PayloadTruncationResult {
  const write = card.connector_write;
  if (!write) {
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }

  if (write.kind === "message" && isRecord(write.message)) {
    const msg = write.message;
    const body = typeof msg.body === "string" ? msg.body.trim() : "";
    const toList = Array.isArray(msg.to)
      ? msg.to.filter((entry): entry is string => typeof entry === "string")
      : [];
    const hasAttachments =
      Array.isArray(msg.attachments) && msg.attachments.length > 0;
    if (isEmailApp(write.app)) {
      const hasHiddenRecipientsOrAttachments =
        (Array.isArray(msg.cc) && msg.cc.length > 0) ||
        (Array.isArray(msg.bcc) && msg.bcc.length > 0) ||
        hasAttachments;
      const recipientsJoined = toList.join(", ");
      const subject = typeof msg.subject === "string" ? msg.subject.trim() : "";
      const nonPlainBodyHidden = msg.format !== "text" && body.length > 0;
      const plainBodyTruncated =
        msg.format === "text" &&
        body.length > 0 &&
        (countTextLines(body) > EMAIL_PREVIEW_VISIBLE_LINES ||
          body.length > EMAIL_PREVIEW_VISIBLE_CHARS ||
          hasEllipsisTruncation(body));
      const headerTruncated =
        toList.length > 2 ||
        recipientsJoined.length > SINGLE_LINE_RECIPIENTS_VISIBLE_CHARS ||
        subject.length > SINGLE_LINE_SUBJECT_VISIBLE_CHARS;

      if (
        hasHiddenRecipientsOrAttachments ||
        nonPlainBodyHidden ||
        plainBodyTruncated ||
        headerTruncated
      ) {
        return {
          isTruncatedOrCollapsed: true,
          reason: plainBodyTruncated
            ? "truncated_outbound_body"
            : "collapsed_outbound_body",
        };
      }
      return { isTruncatedOrCollapsed: false, reason: "none" };
    }

    // Non-email outbound messages (Slack, GitHub, etc.) fold their full body until expanded.
    if (body.length > 0 || hasAttachments) {
      return {
        isTruncatedOrCollapsed: true,
        reason: "collapsed_outbound_body",
      };
    }
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }

  const fields = Array.isArray(write.fields)
    ? write.fields.filter((field): field is NonNullable<typeof field> =>
        isRecord(field),
      )
    : [];
  if (fields.length > 0) {
    if (guardedSurface || fields.length > 1) {
      return { isTruncatedOrCollapsed: true, reason: "collapsed_fields" };
    }
    const firstValue =
      typeof fields[0]?.value === "string" ? fields[0].value : "";
    if (
      countTextLines(firstValue) > FIELD_PREVIEW_VISIBLE_LINES ||
      firstValue.length > FIELD_PREVIEW_VISIBLE_CHARS ||
      hasEllipsisTruncation(firstValue)
    ) {
      return { isTruncatedOrCollapsed: true, reason: "collapsed_fields" };
    }
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }

  const rawInput = typeof write.input === "string" ? write.input.trim() : "";
  if (rawInput && rawInput !== "{}") {
    return { isTruncatedOrCollapsed: true, reason: "collapsed_details" };
  }

  return { isTruncatedOrCollapsed: false, reason: "none" };
}

function detectAgentChangeTruncation(
  card: DecisionMessageCard,
): PayloadTruncationResult {
  const change = card.agent_change;
  if (!change) {
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }
  const changes = Array.isArray(change.changes) ? change.changes : [];
  if (changes.length === 0) {
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }
  const hasSubstantiveChange = changes.some(
    (item) =>
      isRecord(item) &&
      (item.field === "prompt" ||
        (typeof item.after === "string" && item.after.trim().length > 0) ||
        (typeof item.before === "string" && item.before.trim().length > 0)),
  );
  if (hasSubstantiveChange) {
    return { isTruncatedOrCollapsed: true, reason: "collapsed_details" };
  }
  return { isTruncatedOrCollapsed: false, reason: "none" };
}

function detectRoomCreationTruncation(
  card: DecisionMessageCard,
  guardedSurface: boolean,
): PayloadTruncationResult {
  // Non-guarded RoomCreationDecision renders members & initial message directly inline.
  if (!guardedSurface) {
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }
  const creation = card.room_creation;
  if (!creation) {
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }
  const segments = Array.isArray(creation.initial_message_segments)
    ? creation.initial_message_segments
    : [];
  const hasMessage = segments.some(
    (segment) =>
      isRecord(segment) &&
      segment.type === "text" &&
      typeof segment.content === "string" &&
      segment.content.trim().length > 0,
  );
  const memberCount = Array.isArray(creation.member_ids)
    ? creation.member_ids.length
    : 0;
  if (hasMessage || memberCount > 2) {
    return { isTruncatedOrCollapsed: true, reason: "collapsed_details" };
  }
  return { isTruncatedOrCollapsed: false, reason: "none" };
}

/**
 * Pure single-pass detector that determines whether an approval card hides or
 * truncates safety-critical executable content before the user expands it.
 */
export function detectApprovalPayloadTruncation({
  card,
  guardedSurface = false,
  isExpanded,
  simplifyApprovalCards = false,
}: PayloadTruncationInput): PayloadTruncationResult {
  if (isExpanded) {
    return { isTruncatedOrCollapsed: false, reason: "none" };
  }

  switch (card.kind) {
    case "runtime_permission":
      return detectRuntimePermissionTruncation(
        card,
        guardedSurface,
        simplifyApprovalCards,
      );
    case "cli_action_confirmation":
      return detectCliActionTruncation(card, simplifyApprovalCards);
    case "connector_write":
      return detectConnectorWriteTruncation(card, guardedSurface);
    case "agent_change":
      return detectAgentChangeTruncation(card);
    case "room_creation":
      return detectRoomCreationTruncation(card, guardedSurface);
    default:
      return { isTruncatedOrCollapsed: false, reason: "none" };
  }
}
