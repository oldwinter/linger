import type {
  AirlockDecisionReceipt,
  PendingAirlockDecision,
} from "@/features/privacy-router/api";

export interface AirlockAutoResumeResult {
  readonly resumed: boolean;
  readonly originRoomId?: string;
}

export interface AirlockManualContinueNotice {
  readonly decisionId: string;
  readonly originRoomId?: string;
  readonly reason: string;
}

export type AirlockAutoResumeGateResult =
  | {
      readonly allowed: true;
      readonly roomId: string;
      readonly runId: string;
    }
  | {
      readonly allowed: false;
      readonly reason: string;
      readonly originRoomId?: string;
    };

/**
 * Validates that a Room identifier is safe to compare or interpolate into a
 * same-tenant Room chat path (no traversal, slashes, query, or control chars).
 */
export function isSafeRoomNavigationId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 128 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..")
  ) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (
      code < 0x20 ||
      code === 0x7f ||
      code === 0x2f || // /
      code === 0x5c || // \
      code === 0x3f || // ?
      code === 0x23 // #
    ) {
      return false;
    }
  }
  return true;
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Strictly scopes pending Privacy Airlock decisions to the currently viewed
 * Room. Decisions belonging to other Rooms — and legacy decisions lacking a
 * verified Room ID — are excluded so they never leak into unrelated Rooms or
 * multi-member group chats.
 */
export function filterAirlockDecisionsForRoom(
  decisions: readonly PendingAirlockDecision[] | null | undefined,
  currentRoomId: string,
): readonly PendingAirlockDecision[] {
  const targetRoomId = trimmedString(currentRoomId);
  if (!targetRoomId || !Array.isArray(decisions) || decisions.length === 0) {
    return [];
  }
  return decisions.filter((decision) => {
    if (!decision || typeof decision !== "object") return false;
    const decisionRoomId = trimmedString(decision.room_id);
    if (!decisionRoomId) return false;
    return decisionRoomId === targetRoomId;
  });
}

/**
 * Reports whether an inline Room banner may advertise automatic continuation
 * for this decision. Requires verified non-empty Room, Run, and Session origin
 * matching the currently active Room.
 */
export function canOfferDecisionAutoResume(
  decision: PendingAirlockDecision,
  currentRoomId?: string,
): boolean {
  if (decision.in_flight) return false;
  const targetRoomId = trimmedString(currentRoomId);
  if (!targetRoomId) return false;
  if (decision.origin_verified !== true) return false;
  const decisionRoomId = trimmedString(decision.room_id);
  const decisionRunId = trimmedString(decision.run_id);
  const decisionSessionId = trimmedString(decision.session_id);
  return (
    decisionRoomId.length > 0 &&
    decisionRoomId === targetRoomId &&
    decisionRunId.length > 0 &&
    decisionSessionId.length > 0
  );
}

/**
 * Resolves a verified, path-safe origin Room ID from a receipt or pending
 * decision so the UI can optionally offer a same-tenant shortcut when manual
 * continuation is required.
 */
export function resolveVerifiedOriginRoomId(
  decision: PendingAirlockDecision,
  receipt?: AirlockDecisionReceipt,
): string | undefined {
  if (receipt?.origin_verified && isSafeRoomNavigationId(receipt.room_id)) {
    return receipt.room_id.trim();
  }
  if (decision.origin_verified && isSafeRoomNavigationId(decision.room_id)) {
    return decision.room_id.trim();
  }
  return undefined;
}

/**
 * Enforces all four fail-closed invariants before allowing `redeliverRoomRun`
 * after a Privacy Airlock approval:
 *  1. Explicit `receipt.auto_resume_allowed === true` (never on bare 204/legacy).
 *  2. Verified `receipt.room_id` equals both the initiated Room and current Room
 *     (immediately aborts if the user switched Rooms while approval was pending).
 *  3. Verified `receipt.run_id` matches the exact resumable Run in this Room
 *     (never scans unrelated historical stopped Runs).
 *  4. `receipt.session_id` matches the pending decision's `session_id`.
 */
export function evaluateAirlockAutoResumeGate(input: {
  readonly decision: PendingAirlockDecision;
  readonly receipt: AirlockDecisionReceipt;
  readonly initiatedRoomId: string;
  readonly currentRoomId: string;
  readonly resumableRunIds: ReadonlySet<string>;
}): AirlockAutoResumeGateResult {
  const { decision, receipt, resumableRunIds } = input;
  const initiatedRoomId = trimmedString(input.initiatedRoomId);
  const currentRoomId = trimmedString(input.currentRoomId);
  const originRoomId = resolveVerifiedOriginRoomId(decision, receipt);

  if (
    receipt.choice !== "pseudonymize_and_send" ||
    receipt.in_flight ||
    !receipt.auto_resume_allowed ||
    !receipt.origin_verified
  ) {
    return {
      allowed: false,
      reason: receipt.auto_resume_reason,
      originRoomId,
    };
  }

  if (receipt.decision_id !== decision.decision_id) {
    return {
      allowed: false,
      reason: "decision_mismatch",
      originRoomId,
    };
  }

  const receiptRoomId = trimmedString(receipt.room_id);
  const decisionRoomId = trimmedString(decision.room_id);
  if (
    !initiatedRoomId ||
    !currentRoomId ||
    initiatedRoomId !== currentRoomId ||
    !receiptRoomId ||
    receiptRoomId !== initiatedRoomId ||
    (decisionRoomId && decisionRoomId !== receiptRoomId)
  ) {
    return {
      allowed: false,
      reason: "room_mismatch_or_switched",
      originRoomId,
    };
  }

  const receiptRunId = trimmedString(receipt.run_id);
  const decisionRunId = trimmedString(decision.run_id);
  if (
    !receiptRunId ||
    (decisionRunId && decisionRunId !== receiptRunId) ||
    !resumableRunIds.has(receiptRunId)
  ) {
    return {
      allowed: false,
      reason: "run_not_matched",
      originRoomId,
    };
  }

  const receiptSessionId = trimmedString(receipt.session_id);
  const decisionSessionId = trimmedString(decision.session_id);
  if (
    !receiptSessionId ||
    (decisionSessionId && decisionSessionId !== receiptSessionId)
  ) {
    return {
      allowed: false,
      reason: "session_mismatch",
      originRoomId,
    };
  }

  return {
    allowed: true,
    roomId: receiptRoomId,
    runId: receiptRunId,
  };
}
