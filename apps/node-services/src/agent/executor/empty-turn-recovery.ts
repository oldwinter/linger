import { isRecord } from "@linger/service-kit";
import type { RunKind } from "../../model-tasks.js";
import type { ExecutionContextRef } from "./context-ref.js";
import type { AgentLogger } from "../observability/agent-log.js";
import type { AgentInput, RunEvent } from "./provider.js";
import type { ReplyDelivery } from "./reply-delivery.js";
import { isTaskCallbackInput } from "./run-kind.js";
import type { Message } from "./types.js";

/**
 * Tool-free continuation prompt for `alter_ego` and `document` contexts whose
 * final assistant text is the direct output of the Run.
 */
export const EMPTY_TURN_RECOVERY_TEXT_PROMPT =
  '[Empty turn recovery] Your previous turn finished with empty output after running tools. Do not call any tools, read files, or run commands. Using only the context and tool results already gathered in this session, write your concise final answer directly now, or emit {"action":"NO_REPLY"} if nothing further is owed.';

/**
 * Bounded continuation prompt for `meta` Room contexts whose visible replies
 * are delivered through `teamhub message send` (forbidding re-running
 * investigation or workspace tools).
 */
export const EMPTY_TURN_RECOVERY_META_PROMPT =
  '[Empty turn recovery] Your previous turn finished with empty output without sending a reply after running tools. Do not run any investigation, search, read, or workspace tools. Using only the context already gathered in this session, send your concise final reply to the Room now with `teamhub message send`, or emit {"action":"NO_REPLY"} if nothing is owed.';

const NON_TOOL_ACTIVITY_KINDS = new Set([
  "message",
  "recovery",
  "response",
  "interaction",
]);

/**
 * Reports whether a provider RunEvent reflects a non-reply tool or workspace
 * step whose results are already in the session context.
 */
export function isToolActivityEvent(event: RunEvent): boolean {
  if (event.type === "tool.called") return true;
  if (event.type === "activity.started") {
    return !NON_TOOL_ACTIVITY_KINDS.has(event.kind);
  }
  return false;
}

/**
 * Detects an explicit structured silence completion (`{"action":"NO_REPLY"}`,
 * `{"no_reply":true}`, or exact protocol sentinel `NO_REPLY`). Never matches
 * natural-language prose.
 */
export function isStructuredNoReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed === "NO_REPLY") return true;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        if (parsed.action === "NO_REPLY") return true;
        if (parsed.no_reply === true) return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Reports whether this Run owes a visible response rather than being an
 * intentionally silent background turn (proactive review, routine, follow-up,
 * or unmentioned room chatter).
 */
export function turnOwesReply(input: {
  readonly contextKind: ExecutionContextRef["kind"] | undefined;
  readonly runKind: RunKind;
  readonly replyDelivery: Pick<ReplyDelivery, "awaitingHuman">;
  readonly observedMessages: readonly Message[];
}): boolean {
  if (input.contextKind === "alter_ego" || input.contextKind === "document") {
    return true;
  }
  if (input.contextKind === "meta") {
    if (input.replyDelivery.awaitingHuman) return true;
    if (
      input.runKind === "task_callback" ||
      input.observedMessages.some(isTaskCallbackInput)
    ) {
      return true;
    }
    return false;
  }
  return false;
}

export interface EmptyTurnRecoveryCandidate {
  readonly contextKind: ExecutionContextRef["kind"] | undefined;
  readonly runKind: RunKind;
  readonly finalResponse: string;
  readonly observedToolCalls: number;
  readonly alreadyAttempted: boolean;
  readonly aborted: boolean;
  readonly replyDelivery: Pick<
    ReplyDelivery,
    | "awaitingHuman"
    | "replyUndelivered"
    | "messageWriteDeclined"
    | "requiresReplyConfirmation"
    | "counts"
  >;
  readonly observedMessages: readonly Message[];
  readonly stopHook: {
    readonly replyConfirmed: boolean;
    readonly blocked: boolean;
  };
}

/**
 * Synchronous pre-check determining whether a finished turn is eligible for
 * one bounded zero-tool continuation recovery before consulting TeamHub.
 */
export function isEmptyTurnRecoveryCandidate(
  input: EmptyTurnRecoveryCandidate,
): boolean {
  if (input.alreadyAttempted || input.aborted) return false;
  if (input.finalResponse.trim().length > 0) return false;
  if (input.observedToolCalls <= 0) return false;
  if (
    !turnOwesReply({
      contextKind: input.contextKind,
      runKind: input.runKind,
      replyDelivery: input.replyDelivery,
      observedMessages: input.observedMessages,
    })
  ) {
    return false;
  }
  if (input.contextKind === "meta") {
    if (input.stopHook.replyConfirmed || input.stopHook.blocked) return false;
    if (input.replyDelivery.messageWriteDeclined) return false;
    if (input.replyDelivery.requiresReplyConfirmation) return false;
    if (input.replyDelivery.replyUndelivered) return false;
    if (input.replyDelivery.counts().deliveredMessageWrites > 0) return false;
  }
  return true;
}

/** Selects the short bounded continuation prompt for this Context kind. */
export function emptyTurnRecoveryPrompt(
  contextKind: ExecutionContextRef["kind"] | undefined,
): string {
  return contextKind === "meta"
    ? EMPTY_TURN_RECOVERY_META_PROMPT
    : EMPTY_TURN_RECOVERY_TEXT_PROMPT;
}

export interface EmptyTurnState {
  observedToolCalls: number;
  attempted: boolean;
  intentionalSilence: boolean;
}

export function createEmptyTurnState(): EmptyTurnState {
  return { observedToolCalls: 0, attempted: false, intentionalSilence: false };
}

export function observeToolActivity(
  event: RunEvent,
  state?: EmptyTurnState,
): void {
  if (state && isToolActivityEvent(event)) {
    state.observedToolCalls += 1;
  }
}

export function emptyTurnStartSpec(
  toolFreeContinuation: boolean,
): { readonly toolFreeContinuation: true } | Record<string, never> {
  return toolFreeContinuation ? { toolFreeContinuation: true } : {};
}

export function selectStopHook<T>(
  toolFreeContinuation: boolean,
  hook: T | undefined,
): T | undefined {
  return toolFreeContinuation ? undefined : hook;
}

export function requiresMetaReplyDeliveryCheck(
  contextRef: ExecutionContextRef | undefined,
  intentionalSilence: boolean,
): boolean {
  return !intentionalSilence && contextRef?.kind === "meta";
}

export interface EmptyTurnRecoveryOutcome {
  readonly finalResponse: string;
  readonly completedAt: number;
}

export interface EmptyTurnRecoveryAttempt {
  readonly runId: string;
  readonly contextRef: ExecutionContextRef | undefined;
  readonly runKind: RunKind;
  readonly finalResponse: string;
  readonly completedAt: number;
  readonly state: EmptyTurnState;
  readonly signal: AbortSignal;
  readonly replyDelivery: Pick<
    ReplyDelivery,
    | "awaitingHuman"
    | "replyUndelivered"
    | "messageWriteDeclined"
    | "requiresReplyConfirmation"
    | "counts"
  >;
  readonly observedMessages: readonly Message[];
  readonly stopHook: { replyConfirmed: boolean; readonly blocked: boolean };
  readonly settleStatusEvents: () => Promise<void>;
  readonly hasRepliedInTeamHub: () => PromiseLike<boolean> | boolean;
  readonly runRecoveryTurn: (input: AgentInput) => Promise<string>;
  readonly logger: Pick<AgentLogger, "log">;
}

/**
 * Orchestrates at most one bounded, tool-free continuation turn when a Run
 * that owes a reply finishes with empty assistant output after running tools.
 */
export async function attemptEmptyTurnRecovery(
  attempt: EmptyTurnRecoveryAttempt,
): Promise<EmptyTurnRecoveryOutcome> {
  const unchanged: EmptyTurnRecoveryOutcome = {
    finalResponse: attempt.finalResponse,
    completedAt: attempt.completedAt,
  };
  const contextKind = attempt.contextRef?.kind;
  if (
    attempt.state.attempted ||
    attempt.signal.aborted ||
    attempt.finalResponse.trim().length > 0 ||
    !turnOwesReply({
      contextKind,
      runKind: attempt.runKind,
      replyDelivery: attempt.replyDelivery,
      observedMessages: attempt.observedMessages,
    })
  ) {
    return unchanged;
  }
  await attempt.settleStatusEvents();
  const observedToolCalls = attempt.state.observedToolCalls;
  if (
    !isEmptyTurnRecoveryCandidate({
      contextKind,
      runKind: attempt.runKind,
      finalResponse: attempt.finalResponse,
      observedToolCalls,
      alreadyAttempted: attempt.state.attempted,
      aborted: attempt.signal.aborted,
      replyDelivery: attempt.replyDelivery,
      observedMessages: attempt.observedMessages,
      stopHook: attempt.stopHook,
    })
  ) {
    return unchanged;
  }
  if (contextKind === "meta") {
    try {
      if (await attempt.hasRepliedInTeamHub()) {
        attempt.stopHook.replyConfirmed = true;
        return unchanged;
      }
    } catch (error) {
      attempt.logger.log("warn", "local_run.empty_turn_reply_check_failed", {
        runId: attempt.runId,
        error,
      });
    }
  }
  attempt.state.attempted = true;
  attempt.logger.log("info", "local_run.empty_turn_recovery_started", {
    runId: attempt.runId,
    contextKind: contextKind ?? "unknown",
    observedToolCalls,
    toolFreeContinuation: true,
  });
  let recoveredResponse: string;
  try {
    recoveredResponse = await attempt.runRecoveryTurn({
      type: "text",
      text: emptyTurnRecoveryPrompt(contextKind),
    });
  } catch (error) {
    attempt.logger.log("warn", "local_run.empty_turn_recovery_failed", {
      runId: attempt.runId,
      contextKind: contextKind ?? "unknown",
      observedToolCalls,
      error,
    });
    throw error;
  }
  const completedAt = performance.now();
  await attempt.settleStatusEvents();
  attempt.signal.throwIfAborted();
  if (
    contextKind === "meta" &&
    (attempt.replyDelivery.messageWriteDeclined ||
      attempt.replyDelivery.requiresReplyConfirmation)
  ) {
    return {
      finalResponse: isStructuredNoReply(recoveredResponse)
        ? ""
        : recoveredResponse,
      completedAt,
    };
  }
  if (isStructuredNoReply(recoveredResponse)) {
    attempt.state.intentionalSilence = true;
    attempt.logger.log("info", "local_run.empty_turn_recovery_silent", {
      runId: attempt.runId,
    });
    return { finalResponse: "", completedAt };
  }
  if (
    recoveredResponse.trim().length > 0 ||
    attempt.replyDelivery.counts().deliveredMessageWrites > 0
  ) {
    attempt.logger.log("info", "local_run.empty_turn_recovery_succeeded", {
      runId: attempt.runId,
      finalResponseLength: recoveredResponse.length,
      deliveredMessageWrites:
        attempt.replyDelivery.counts().deliveredMessageWrites,
    });
    return { finalResponse: recoveredResponse, completedAt };
  }
  attempt.logger.log("warn", "local_run.empty_turn_recovery_exhausted", {
    runId: attempt.runId,
  });
  return { finalResponse: recoveredResponse, completedAt };
}
