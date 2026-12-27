import type { KeyboardEvent } from "react";

import { isImeComposition } from "@/lib/ime";

import type { TemporaryMessage } from "./ephemeral-chat-client";

export const NEAR_BOTTOM_THRESHOLD_PX = 24;
export const COMPOSER_MAX_HEIGHT_PX = 180;

export interface TemporaryTurn extends TemporaryMessage {
  readonly id: number;
}

export interface ChatSessionState {
  readonly draft: string;
  readonly error: "failed" | "limit" | undefined;
  readonly messages: TemporaryTurn[];
  readonly pending: string | null;
  readonly stoppedNotice: boolean;
}

export type ChatSessionAction =
  | { type: "clearErrorAndStopped" }
  | { draft: string; type: "setDraft" }
  | { error: "failed" | "limit"; type: "setError" }
  | { nextMessages: TemporaryTurn[]; type: "startStream" }
  | { partial: string; type: "updatePending" }
  | {
      assistantTurn: TemporaryTurn;
      nextMessages: TemporaryTurn[];
      type: "finishStream";
    }
  | {
      assistantTurn: TemporaryTurn | null;
      draft: string;
      nextMessages: TemporaryTurn[];
      type: "stopStream";
    }
  | {
      draft: string;
      priorMessages: TemporaryTurn[];
      type: "failStream";
    };

export const initialChatSessionState: ChatSessionState = {
  draft: "",
  error: undefined,
  messages: [],
  pending: null,
  stoppedNotice: false,
};

export function chatSessionReducer(
  state: ChatSessionState,
  action: ChatSessionAction,
): ChatSessionState {
  switch (action.type) {
    case "setDraft":
      return {
        ...state,
        draft: action.draft,
        error: undefined,
        stoppedNotice: false,
      };
    case "setError":
      return {
        ...state,
        error: action.error,
        stoppedNotice: false,
      };
    case "clearErrorAndStopped":
      return {
        ...state,
        error: undefined,
        stoppedNotice: false,
      };
    case "startStream":
      return {
        ...state,
        draft: "",
        error: undefined,
        messages: action.nextMessages,
        pending: "",
        stoppedNotice: false,
      };
    case "updatePending":
      return {
        ...state,
        pending: action.partial,
      };
    case "finishStream":
      return {
        ...state,
        error: undefined,
        messages: [...action.nextMessages, action.assistantTurn],
        pending: null,
        stoppedNotice: false,
      };
    case "stopStream":
      return {
        ...state,
        draft: action.draft,
        error: undefined,
        messages: action.assistantTurn
          ? [...action.nextMessages, action.assistantTurn]
          : action.nextMessages,
        pending: null,
        stoppedNotice: true,
      };
    case "failStream":
      return {
        ...state,
        draft: action.draft,
        error: "failed",
        messages: action.priorMessages,
        pending: null,
        stoppedNotice: false,
      };
  }
}

export function toWireMessages(
  turns: readonly TemporaryTurn[],
): TemporaryMessage[] {
  return turns.map(({ content, role }) => ({ content, role }));
}

export function isTranscriptNearBottom(
  element: Pick<HTMLElement, "clientHeight" | "scrollHeight" | "scrollTop">,
  thresholdPx = NEAR_BOTTOM_THRESHOLD_PX,
): boolean {
  return (
    element.scrollHeight - element.scrollTop - element.clientHeight <=
    thresholdPx
  );
}

export function syncComposerTextareaHeight(
  textarea: HTMLTextAreaElement | null,
): void {
  if (!textarea) {
    return;
  }
  if (!textarea.value) {
    textarea.style.height = "";
    textarea.style.overflowY = "hidden";
    return;
  }
  textarea.style.height = "auto";
  const measuredHeight = textarea.scrollHeight;
  if (measuredHeight <= 0) {
    textarea.style.height = "";
    textarea.style.overflowY = "hidden";
    return;
  }
  const clampedHeight = Math.min(measuredHeight, COMPOSER_MAX_HEIGHT_PX);
  textarea.style.height = `${clampedHeight}px`;
  textarea.style.overflowY =
    measuredHeight > COMPOSER_MAX_HEIGHT_PX ? "auto" : "hidden";
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
}

export function isComposerImeKeyDown(
  event: KeyboardEvent<HTMLTextAreaElement>,
): boolean {
  const syntheticIsComposing =
    "isComposing" in event &&
    Boolean((event as unknown as { isComposing?: boolean }).isComposing);
  return (
    isImeComposition(event) || syntheticIsComposing || event.keyCode === 229
  );
}
