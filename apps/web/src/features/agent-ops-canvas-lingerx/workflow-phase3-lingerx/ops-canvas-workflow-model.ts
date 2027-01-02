import type { Message } from "@/i18n/messages";

import type {
  OpsCanvasHandoffRunReceipt,
  OpsCanvasHandoffSendBackRecord,
  OpsCanvasWorkflowDiffChange,
  OpsCanvasWorkflowDiffReason,
  OpsCanvasWorkflowDiffResponse,
  OpsCanvasWorkflowValidationIssue,
} from "../ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";

export type Phase3Translator = (
  message: Message,
  values?: Record<string, number | string>,
) => string;

export const OPS_CANVAS_WORKFLOW_MAX_BYTES = 262_144;
export const OPS_CANVAS_SEND_BACK_LIMIT_MIN = 1;
export const OPS_CANVAS_SEND_BACK_LIMIT_MAX = 5;
export const OPS_CANVAS_SEND_BACK_LIMIT_DEFAULT = 3;
export const OPS_CANVAS_SEND_BACK_FEEDBACK_MIN = 1;
export const OPS_CANVAS_SEND_BACK_FEEDBACK_MAX = 2_000;
export const OPS_CANVAS_SEND_BACK_REASON_MAX = 240;

export const OPS_CANVAS_HIGH_RISK_DIFF_REASON_CODES = [
  "review_gate_removed",
  "tool_added",
  "permission_added",
  "privilege_scope_expanded",
  "send_back_limit_raised",
  "max_hops_raised",
  "unreviewed_handoff_added",
  "external_egress_added",
] as const;

export type OpsCanvasHighRiskDiffReasonCode =
  (typeof OPS_CANVAS_HIGH_RISK_DIFF_REASON_CODES)[number];

let phase3OpSeq = 0;

/** Computes exact UTF-8 byte length of a string (matches Go server 256 KiB cap). */
export function utf8ByteLength(text: string): number {
  if (!text) return 0;
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f) bytes += 1;
    else if (cp <= 0x7ff) bytes += 2;
    else if (cp <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

export function isWorkflowYamlWithinLimit(yaml: string): boolean {
  return utf8ByteLength(yaml) <= OPS_CANVAS_WORKFLOW_MAX_BYTES;
}

/** Clamps a send-back circuit-breaker limit strictly into integer `[1, 5]`, defaulting to `3`. */
export function clampSendBackLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return OPS_CANVAS_SEND_BACK_LIMIT_DEFAULT;
  }
  const rounded = Math.round(value);
  if (rounded < OPS_CANVAS_SEND_BACK_LIMIT_MIN) {
    return OPS_CANVAS_SEND_BACK_LIMIT_MIN;
  }
  if (rounded > OPS_CANVAS_SEND_BACK_LIMIT_MAX) {
    return OPS_CANVAS_SEND_BACK_LIMIT_MAX;
  }
  return rounded;
}

/** True when a run has tripped the send-back circuit breaker and escalated to the owner. */
export function isEscalatedHandoffRun(
  run: OpsCanvasHandoffRunReceipt | null | undefined,
): boolean {
  if (!run || typeof run !== "object") return false;
  return (
    run.status === "needs_you_escalated" || Boolean(run.circuitBreakerTripped)
  );
}

/** True when a run is paused at a node-level `you_review` gate (and not yet tripped). */
export function isAwaitingReviewRun(
  run: OpsCanvasHandoffRunReceipt | null | undefined,
): boolean {
  if (!run || typeof run !== "object") return false;
  return run.status === "awaiting_review" && !run.circuitBreakerTripped;
}

/**
 * Unified 3-state actionable check covering:
 * - Wave A2a `awaiting_approval`
 * - Phase 3 `awaiting_review` (`you_review` pause gate)
 * - Phase 3 `needs_you_escalated` (tripped send-back circuit breaker)
 */
export function isActionableReviewOrApprovalRun(
  run: OpsCanvasHandoffRunReceipt | null | undefined,
): boolean {
  if (!run || typeof run !== "object") return false;
  return (
    run.status === "awaiting_approval" ||
    run.status === "awaiting_review" ||
    run.status === "needs_you_escalated" ||
    Boolean(run.circuitBreakerTripped)
  );
}

/** Single-pass UTF-16 surrogate-pair-safe Unicode codepoint counter. */
export function countUnicodeCodePoints(raw: unknown): number {
  if (typeof raw !== "string") return 0;
  let count = 0;
  for (const _ch of raw) {
    count += 1;
  }
  return count;
}

export interface SendBackFeedbackValidationResult {
  readonly ok: boolean;
  readonly trimmed: string;
  readonly codePoints: number;
  readonly error?: "empty" | "too_long";
}

/** Validates revision send-back feedback against Phase 3's `1..2000` Unicode codepoint bounds. */
export function validateSendBackFeedback(
  raw: unknown,
): SendBackFeedbackValidationResult {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const codePoints = countUnicodeCodePoints(trimmed);
  if (codePoints < OPS_CANVAS_SEND_BACK_FEEDBACK_MIN) {
    return { codePoints, error: "empty", ok: false, trimmed };
  }
  if (codePoints > OPS_CANVAS_SEND_BACK_FEEDBACK_MAX) {
    return { codePoints, error: "too_long", ok: false, trimmed };
  }
  return { codePoints, ok: true, trimmed };
}

/** Generates an OpenAPI-compliant idempotency key for send-back requests. */
export function generateSendBackOperationId(): string {
  phase3OpSeq += 1;
  const ts = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 0xfffff)
    .toString(36)
    .padStart(4, "0");
  return `hwsb_${ts}_${phase3OpSeq}_${rand}`;
}

/** Generates an OpenAPI-compliant idempotency key for workflow import requests. */
export function generateWorkflowImportOperationId(): string {
  phase3OpSeq += 1;
  const ts = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 0xfffff)
    .toString(36)
    .padStart(4, "0");
  return `wfimp_${ts}_${phase3OpSeq}_${rand}`;
}

/** Safely normalizes `sendBackHistory` (guards against Go `null` slices and malformed rows). */
export function safeSendBackHistory(
  raw: unknown,
): OpsCanvasHandoffSendBackRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: OpsCanvasHandoffSendBackRecord[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Partial<OpsCanvasHandoffSendBackRecord>;
    if (typeof rec.feedback !== "string" || !rec.feedback.trim()) continue;
    out.push({
      attempt:
        typeof rec.attempt === "number" && Number.isFinite(rec.attempt)
          ? Math.max(1, Math.min(5, Math.round(rec.attempt)))
          : out.length + 1,
      feedback: rec.feedback,
      ...(typeof rec.reason === "string" && rec.reason.trim()
        ? { reason: rec.reason }
        : {}),
      ...(typeof rec.sendBackOperationId === "string" &&
      rec.sendBackOperationId.trim()
        ? { sendBackOperationId: rec.sendBackOperationId }
        : {}),
      sentAt: typeof rec.sentAt === "string" ? rec.sentAt : "",
    });
  }
  return out;
}

/** Safely normalizes workflow validation issues (guards against Go `null` slices). */
export function safeWorkflowValidationIssues(
  raw: unknown,
): OpsCanvasWorkflowValidationIssue[] {
  if (!Array.isArray(raw)) return [];
  const out: OpsCanvasWorkflowValidationIssue[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const issue = entry as Partial<OpsCanvasWorkflowValidationIssue>;
    if (typeof issue.code !== "string" && typeof issue.message !== "string") {
      continue;
    }
    out.push({
      code: typeof issue.code === "string" ? issue.code : "invalid_workflow",
      field: typeof issue.field === "string" ? issue.field : "yaml",
      message: typeof issue.message === "string" ? issue.message : "",
    });
  }
  return out;
}

/** Safely normalizes workflow diff reasons (guards against Go `null` slices). */
export function safeWorkflowDiffReasons(
  raw: unknown,
): OpsCanvasWorkflowDiffReason[] {
  if (!Array.isArray(raw)) return [];
  const out: OpsCanvasWorkflowDiffReason[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const reason = entry as Partial<OpsCanvasWorkflowDiffReason>;
    if (typeof reason.code !== "string" || !reason.code.trim()) continue;
    out.push({
      code: reason.code.trim(),
      ...(typeof reason.field === "string" ? { field: reason.field } : {}),
      ...(typeof reason.handoffKey === "string"
        ? { handoffKey: reason.handoffKey }
        : {}),
      message: typeof reason.message === "string" ? reason.message : "",
      severity: reason.severity === "low" ? "low" : "elevated",
      ...(typeof reason.stepId === "string" ? { stepId: reason.stepId } : {}),
    });
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Normalizes a numeric diff/import count safely so missing fields never leak raw placeholders. */
export function safeWorkflowCount(value: unknown): number {
  return isFiniteNonNegativeNumber(value) ? Math.round(value) : 0;
}

/** Safely normalizes workflow diff changes (guards against Go `null` slices and fails closed on riskImpact). */
export function safeWorkflowDiffChanges(
  raw: unknown,
): OpsCanvasWorkflowDiffChange[] {
  if (!Array.isArray(raw)) return [];
  const out: OpsCanvasWorkflowDiffChange[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const change = entry as Partial<OpsCanvasWorkflowDiffChange>;
    if (typeof change.kind !== "string" || !change.kind.trim()) continue;
    out.push({
      ...(typeof change.afterValue === "string"
        ? { afterValue: change.afterValue }
        : {}),
      ...(typeof change.beforeValue === "string"
        ? { beforeValue: change.beforeValue }
        : {}),
      ...(typeof change.field === "string" ? { field: change.field } : {}),
      ...(typeof change.handoffKey === "string"
        ? { handoffKey: change.handoffKey }
        : {}),
      kind: change.kind.trim(),
      message: typeof change.message === "string" ? change.message : "",
      // Fail-closed: only an explicit "low" stays low; unknown/higher/missing values escalate.
      riskImpact: change.riskImpact === "low" ? "low" : "elevated",
      ...(typeof change.stepId === "string" ? { stepId: change.stepId } : {}),
    });
  }
  return out;
}

export interface DescribedDiffReason {
  readonly title: string;
  readonly description: string;
  readonly isElevated: boolean;
}

/**
 * Maps all 8 Phase 3 high-risk diff reason codes (covering all 11 hard-escalation
 * conditions in docs/ops-canvas-phase3-contract.md) into plain everyday language.
 */
export function describeWorkflowDiffReason(
  reason: OpsCanvasWorkflowDiffReason,
  t: Phase3Translator,
): DescribedDiffReason {
  const isElevated = reason.severity !== "low";
  switch (reason.code) {
    case "review_gate_removed":
      return {
        description: t(p3.diffReasonReviewGateRemovedDesc),
        isElevated: true,
        title: t(p3.diffReasonReviewGateRemovedTitle),
      };
    case "tool_added":
      return {
        description: t(p3.diffReasonToolAddedDesc),
        isElevated: true,
        title: t(p3.diffReasonToolAddedTitle),
      };
    case "permission_added":
      return {
        description: t(p3.diffReasonPermissionAddedDesc),
        isElevated: true,
        title: t(p3.diffReasonPermissionAddedTitle),
      };
    case "privilege_scope_expanded":
      return {
        description: t(p3.diffReasonPrivilegeScopeExpandedDesc),
        isElevated: true,
        title: t(p3.diffReasonPrivilegeScopeExpandedTitle),
      };
    case "send_back_limit_raised":
      return {
        description: t(p3.diffReasonSendBackLimitRaisedDesc),
        isElevated: true,
        title: t(p3.diffReasonSendBackLimitRaisedTitle),
      };
    case "max_hops_raised":
      return {
        description: t(p3.diffReasonMaxHopsRaisedDesc),
        isElevated: true,
        title: t(p3.diffReasonMaxHopsRaisedTitle),
      };
    case "unreviewed_handoff_added":
      return {
        description: t(p3.diffReasonUnreviewedHandoffAddedDesc),
        isElevated: true,
        title: t(p3.diffReasonUnreviewedHandoffAddedTitle),
      };
    case "external_egress_added":
      return {
        description: t(p3.diffReasonExternalEgressAddedDesc),
        isElevated: true,
        title: t(p3.diffReasonExternalEgressAddedTitle),
      };
    default:
      return {
        description: t(p3.diffReasonGenericDesc),
        isElevated,
        title: t(p3.diffReasonGenericTitle),
      };
  }
}

/** Maps a raw schema field path (e.g. `steps[0].prompt`) to a localized human category label. */
export function formatWorkflowFieldLabel(
  rawField: string | null | undefined,
  t: Phase3Translator,
): string {
  const normalized =
    typeof rawField === "string" ? rawField.trim().toLowerCase() : "";
  if (!normalized || normalized === "yaml" || normalized === "document") {
    return t(p3.fieldCategoryYaml);
  }
  if (normalized.includes("you_review") || normalized.includes("youreview")) {
    return t(p3.fieldCategoryReviewGate);
  }
  if (
    normalized.includes("send_back_limit") ||
    normalized.includes("sendbacklimit")
  ) {
    return t(p3.fieldCategorySendBackLimit);
  }
  if (normalized.includes("max_hops") || normalized.includes("maxhops")) {
    return t(p3.fieldCategoryMaxHops);
  }
  if (normalized.includes("permission")) {
    return t(p3.fieldCategoryPermissions);
  }
  if (normalized.includes("tool")) {
    return t(p3.fieldCategoryTools);
  }
  if (normalized.includes("prompt")) {
    return t(p3.fieldCategoryPrompt);
  }
  if (
    normalized.includes("assignee") ||
    normalized.includes("agent_role") ||
    normalized.includes("binding")
  ) {
    return t(p3.fieldCategoryAssignee);
  }
  if (normalized.startsWith("handoff") || normalized.includes("handoff")) {
    return t(p3.fieldCategoryHandoffs);
  }
  if (normalized.startsWith("step") || normalized.includes("step")) {
    return t(p3.fieldCategorySteps);
  }
  if (
    normalized === "name" ||
    normalized === "description" ||
    normalized === "id" ||
    normalized === "schema_version"
  ) {
    return t(p3.fieldCategoryMetadata);
  }
  return t(p3.fieldCategoryYaml);
}

/** Maps a workflow diff change record into localized plain language without leaking raw backend prose. */
export function describeWorkflowDiffChange(
  change: OpsCanvasWorkflowDiffChange,
  t: Phase3Translator,
): string {
  const hasField = Boolean(change.field && change.field.trim());
  const fieldLabel = hasField ? formatWorkflowFieldLabel(change.field, t) : "";
  switch (change.kind) {
    case "metadata_modified":
      return t(p3.diffChangeMetadataModified);
    case "step_added":
      return t(p3.diffChangeStepAdded);
    case "step_removed":
      return t(p3.diffChangeStepRemoved);
    case "step_modified":
      return hasField
        ? t(p3.diffChangeStepFieldModified, { field: fieldLabel })
        : t(p3.diffChangeStepModified);
    case "handoff_added":
      return t(p3.diffChangeHandoffAdded);
    case "handoff_removed":
      return t(p3.diffChangeHandoffRemoved);
    case "handoff_modified":
      return hasField
        ? t(p3.diffChangeHandoffFieldModified, { field: fieldLabel })
        : t(p3.diffChangeHandoffModified);
    default:
      return t(p3.diffChangeGeneric);
  }
}

const WORKFLOW_TRIGGER_MESSAGES: ReadonlyMap<string, Message> = new Map<
  string,
  Message
>([
  ["on_approval", p3.diffTriggerOnApproval],
  ["on_complete", p3.diffTriggerOnComplete],
]);

const WORKFLOW_ENUM_TOKEN_MESSAGES: ReadonlyMap<string, Message> = new Map<
  string,
  Message
>([
  // Handoff triggers
  ["on_approval", p3.diffTriggerOnApproval],
  ["on_complete", p3.diffTriggerOnComplete],
  // Hand-in deliverable kinds
  ["document", p3.diffHandInDocument],
  ["note", p3.diffHandInNote],
  ["outcome", p3.diffHandInOutcome],
  // Allowed everyday tools (workflow_types.go allowedWorkflowTools)
  ["browser_action", p3.diffToolBrowserAction],
  ["connector_write", p3.diffToolConnectorWrite],
  ["create_calendar_event", p3.diffToolCreateCalendarEvent],
  ["create_checklist", p3.diffToolCreateChecklist],
  ["draft_document", p3.diffToolDraftDocument],
  ["draft_note", p3.diffToolDraftNote],
  ["edit_document", p3.diffToolEditDocument],
  ["external_webhook", p3.diffToolExternalWebhook],
  ["post_channel", p3.diffToolPostChannel],
  ["read_documents", p3.diffToolReadDocuments],
  ["read_notes", p3.diffToolReadNotes],
  ["schedule_reminder", p3.diffToolScheduleReminder],
  ["search_wiki", p3.diffToolSearchWiki],
  ["search_workspace", p3.diffToolSearchWorkspace],
  ["send_email", p3.diffToolSendEmail],
  ["send_message", p3.diffToolSendMessage],
  ["share_document", p3.diffToolShareDocument],
  ["summarize", p3.diffToolSummarize],
  // Allowed everyday permissions (workflow_types.go allowedWorkflowPermissions)
  ["edit_shared_document", p3.diffPermEditSharedDocument],
  ["invoke_connector", p3.diffPermInvokeConnector],
  ["manage_calendar", p3.diffPermManageCalendar],
  ["post_room_message", p3.diffPermPostRoomMessage],
  ["publish_external", p3.diffPermPublishExternal],
  ["read_room", p3.diffPermReadRoom],
  ["read_wiki", p3.diffPermReadWiki],
  ["send_external_message", p3.diffPermSendExternalMessage],
  ["write_draft", p3.diffPermWriteDraft],
]);

const FREE_TEXT_DIFF_FIELDS = new Set([
  "agent_role",
  "assignee_hint",
  "description",
  "name",
  "outcomes",
  "prompt",
  "when_outcome",
]);

const HANDOFF_SCOPE_PATTERN = /^([^\s:]+)->([^\s:]+):([A-Za-z0-9_]+)$/;

/**
 * Formats a workflow diff scope badge (`stepId` or `from->to:trigger` handoffKey),
 * replacing known trigger suffixes (such as `:on_complete` / `:on_approval`) with
 * localized labels while preserving step identifiers and unknown suffixes untouched.
 */
export function formatWorkflowDiffScope(
  rawScope: string | null | undefined,
  t: Phase3Translator,
): string {
  if (typeof rawScope !== "string") return "";
  const trimmed = rawScope.trim();
  if (!trimmed) return "";
  const match = HANDOFF_SCOPE_PATTERN.exec(trimmed);
  if (!match) return trimmed;
  const [, fromStep, toStep, trigger] = match;
  const triggerMsg = trigger
    ? WORKFLOW_TRIGGER_MESSAGES.get(trigger)
    : undefined;
  if (!triggerMsg) return trimmed;
  return `${fromStep} → ${toStep} · ${t(triggerMsg)}`;
}

/**
 * Formats diff values strictly scoped by `field`:
 * - Free-text fields always render verbatim.
 * - Boolean literals (`true`/`false`) localize ONLY for `you_review`.
 * - Handoff keys (`from->to:trigger`) localize known trigger suffixes when field is empty or handoff-scoped.
 * - Known backend enum tokens localize ONLY for explicit enum fields (`tools`, `permissions`, `hand_in`, `trigger`).
 * - Step names (empty `field` on `step_added`/`step_removed`), numbers, and unknown strings render verbatim.
 */
export function formatWorkflowDiffValue(
  rawValue: string | null | undefined,
  t: Phase3Translator,
  field?: string | null,
): string {
  if (typeof rawValue !== "string") return "";
  const trimmed = rawValue.trim();
  if (!trimmed) return "";

  const normalizedField =
    typeof field === "string" ? field.trim().toLowerCase() : "";

  if (normalizedField && FREE_TEXT_DIFF_FIELDS.has(normalizedField)) {
    return trimmed;
  }

  if (normalizedField === "you_review") {
    if (trimmed === "true") return t(p3.diffValueEnabled);
    if (trimmed === "false") return t(p3.diffValueDisabled);
    return trimmed;
  }

  if (
    (!normalizedField ||
      normalizedField === "handoff" ||
      normalizedField === "handoff_key") &&
    HANDOFF_SCOPE_PATTERN.test(trimmed)
  ) {
    return formatWorkflowDiffScope(trimmed, t);
  }

  if (normalizedField === "hand_in" || normalizedField === "trigger") {
    const singleMsg = WORKFLOW_ENUM_TOKEN_MESSAGES.get(trimmed);
    return singleMsg ? t(singleMsg) : trimmed;
  }

  if (normalizedField === "tools" || normalizedField === "permissions") {
    if (!trimmed.includes(",")) {
      const singleMsg = WORKFLOW_ENUM_TOKEN_MESSAGES.get(trimmed);
      return singleMsg ? t(singleMsg) : trimmed;
    }
    const parts = trimmed
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) return trimmed;
    return parts
      .map((part) => {
        const msg = WORKFLOW_ENUM_TOKEN_MESSAGES.get(part);
        return msg ? t(msg) : part;
      })
      .join(", ");
  }

  return trimmed;
}

/** Localizes a bindable canvas node kind so dropdown labels never leak raw English `(room)`/`(agent)`/`(task)`. */
export function formatBindingSourceKind(
  kind: string | null | undefined,
  t: Phase3Translator,
): string {
  switch (kind) {
    case "room":
      return t(p3.bindingKindRoom);
    case "agent":
      return t(p3.bindingKindAgent);
    case "task":
      return t(p3.bindingKindTask);
    case "side_chat":
      return t(p3.bindingKindSideChat);
    default:
      return t(p3.bindingKindItem);
  }
}

/** Translates structured workflow validation codes into plain everyday guidance without raw backend prose. */
export function describeWorkflowValidationIssue(
  issue: OpsCanvasWorkflowValidationIssue,
  t: Phase3Translator,
): string {
  switch (issue.code) {
    case "forbidden_vocabulary":
      return t(p3.valIssueForbiddenVocabulary);
    case "review_gate_bypass_forbidden":
      return t(p3.valIssueReviewGateBypass);
    case "workflow_cycle":
      return t(p3.valIssueWorkflowCycle);
    case "max_hops_exceeded":
      return t(p3.valIssueMaxHopsExceeded);
    case "payload_too_large":
    case "OPS_CANVAS_PAYLOAD_TOO_LARGE":
      return t(p3.valIssuePayloadTooLarge);
    case "empty_document":
      return t(p3.valIssueEmptyDocument);
    case "yaml_syntax_error":
    case "invalid_utf8":
    case "illegal_control_character":
    case "root_not_mapping":
    case "schema_decode_error":
      return t(p3.valIssueYamlSyntax);
    case "multiple_documents":
      return t(p3.valIssueMultipleDocuments);
    case "duplicate_key":
      return t(p3.valIssueDuplicateKey);
    case "unknown_field":
      return t(p3.valIssueUnknownField);
    case "out_of_range":
      return t(p3.valIssueOutOfRange);
    case "yaml_anchor_forbidden":
    case "yaml_alias_forbidden":
    case "yaml_merge_forbidden":
    case "yaml_node_limit_exceeded":
    case "yaml_depth_exceeded":
      return t(p3.valIssueYamlUnsafeFeature);
    case "invalid_type":
    case "non_string_key":
      return t(p3.valIssueInvalidType);
    default:
      return t(p3.valIssueGeneric);
  }
}

/**
 * Validates that a workflow diff payload has the minimum required structure.
 * Malformed or empty responses (such as `200 {}`, missing `riskLevel`, non-array
 * `changes`/`reasons`, missing `summary`, or non-object list items) fail closed.
 * Explicit JSON `null` for `changes`/`reasons` is tolerated only for Go nil slices
 * when `riskLevel` and `summary` are valid.
 */
export function isValidWorkflowDiffResponse(
  diff: unknown,
): diff is OpsCanvasWorkflowDiffResponse {
  if (!isPlainRecord(diff)) return false;
  if (typeof diff.riskLevel !== "string" || !diff.riskLevel.trim()) {
    return false;
  }
  const { changes, reasons, summary } = diff;
  if (changes !== null && !Array.isArray(changes)) return false;
  if (reasons !== null && !Array.isArray(reasons)) return false;
  if (
    Array.isArray(changes) &&
    changes.some((entry) => !isPlainRecord(entry))
  ) {
    return false;
  }
  if (
    Array.isArray(reasons) &&
    reasons.some((entry) => !isPlainRecord(entry))
  ) {
    return false;
  }
  if (!isPlainRecord(summary)) return false;
  if (!isFiniteNonNegativeNumber(summary.elevatedReasonCount)) return false;
  return true;
}

/**
 * Fail-closed risk classifier for workflow template diffs:
 * Returns `false` (low risk) ONLY when the diff is structurally valid AND
 * strictly satisfies `riskLevel === "low"`, `summary.elevatedReasonCount === 0`,
 * zero `reasons`, and every `changes` entry has `riskImpact === "low"`.
 */
export function isElevatedWorkflowDiff(
  diff: OpsCanvasWorkflowDiffResponse | null | undefined,
): boolean {
  if (!isValidWorkflowDiffResponse(diff)) return true;
  if (diff.riskLevel !== "low") return true;
  if (diff.summary.elevatedReasonCount !== 0) return true;
  const rawReasons = Array.isArray(diff.reasons) ? diff.reasons : [];
  if (rawReasons.length > 0) return true;
  const rawChanges = Array.isArray(diff.changes) ? diff.changes : [];
  if (
    rawChanges.some(
      (entry) => !isPlainRecord(entry) || entry.riskImpact !== "low",
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Hard fail-closed UI gate for applying a workflow template:
 * - Unconditionally blocks `null`, `undefined`, or malformed/empty diffs (even if confirmed).
 * - Requires explicit human confirmation (`elevatedConfirmed === true`) for any elevated/unknown risk diff.
 */
export function canApplyWorkflowDiff(
  diff: OpsCanvasWorkflowDiffResponse | null | undefined,
  elevatedConfirmed: boolean,
): boolean {
  if (!isValidWorkflowDiffResponse(diff)) return false;
  if (isElevatedWorkflowDiff(diff)) {
    return elevatedConfirmed === true;
  }
  return true;
}

/** Formats byte lengths cleanly in B / KiB for template size indicators. */
export function formatWorkflowByteSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes >= 0 ? Math.round(bytes) : 0;
  if (safe < 1024) return `${safe} B`;
  const kib = safe / 1024;
  return `${kib >= 100 ? kib.toFixed(0) : kib.toFixed(1)} KiB`;
}
