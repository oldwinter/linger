import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import {
  channelCardDecisionTag,
  parseInteractiveCardPayload,
  type ParsedInteractiveCardAction,
} from "../../card-ref.js";

export const FEISHU_CARD_MAX_VALUE_BYTES = 256;
export const FEISHU_CARD_MAX_BUTTONS = 20;

export interface FeishuCardActionValue {
  readonly action: string;
  readonly decision_id: string;
  readonly version: number;
  readonly step?: number;
  readonly option?: number;
  readonly revision?: number;
}

export interface FeishuInteractiveCard {
  readonly schema: "2.0";
  readonly config: { readonly wide_screen_mode: boolean };
  readonly header: {
    readonly title: { readonly tag: "plain_text"; readonly content: string };
    readonly template: "blue" | "orange";
  };
  readonly elements: readonly Record<string, unknown>[];
}

export function feishuCardDecisionTag(decisionId: string): string {
  return channelCardDecisionTag(decisionId);
}

function label(value: string, max = 48): string {
  const trimmed = value.trim() || "Option";
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function compactValue(parts: readonly string[]): string {
  const value = parts.join(":");
  if (
    new TextEncoder().encode(value).byteLength > FEISHU_CARD_MAX_VALUE_BYTES
  ) {
    throw new Error("Feishu card action value exceeded 256 bytes");
  }
  return value;
}

function actionButton(
  text: string,
  value: string,
  type: string,
): Record<string, unknown> {
  return {
    tag: "button",
    text: { tag: "plain_text", content: label(text) },
    type,
    value: { action: value },
  };
}

/** Builds a Feishu v2 interactive card using compact, non-sensitive action values. */
export function buildFeishuInteractiveCard(
  state: PendingCardState,
  selectedOptionIndices: ReadonlySet<number> = new Set<number>(),
  selectionRevision = 0,
): FeishuInteractiveCard {
  const tag = feishuCardDecisionTag(state.decisionId);
  const title = state.kind === "approval" ? "Approval required" : "Question";
  const prompt =
    state.kind === "approval"
      ? state.title
      : (state.questions[state.currentIndex]?.prompt ?? state.title);
  const elements: Record<string, unknown>[] = [
    { tag: "markdown", content: prompt },
  ];
  if (state.kind === "approval") {
    elements.push({
      tag: "action",
      actions: [
        actionButton(
          "Approve",
          compactValue(["ap", tag, String(state.version), "1"]),
          "primary",
        ),
        actionButton(
          "Deny",
          compactValue(["ap", tag, String(state.version), "0"]),
          "danger",
        ),
      ],
    });
  } else {
    const question = state.questions[state.currentIndex];
    if (
      question &&
      question.options.length > 0 &&
      question.options.length <= FEISHU_CARD_MAX_BUTTONS
    ) {
      const actions = question.options.map((option, index) => {
        const selected = selectedOptionIndices.has(index);
        const action = question.input === "radio" ? "qr" : "qt";
        const value = compactValue([
          action,
          tag,
          String(state.version),
          String(state.currentIndex),
          String(index),
          ...(question.input === "checkbox" ? [String(selectionRevision)] : []),
        ]);
        return actionButton(
          `${selected ? "✓ " : ""}${index + 1}. ${option.label}`,
          value,
          selected ? "primary" : "default",
        );
      });
      if (question.input === "checkbox") {
        actions.push(
          actionButton(
            selectedOptionIndices.size > 0
              ? `Submit (${selectedOptionIndices.size})`
              : "Submit",
            compactValue([
              "qs",
              tag,
              String(state.version),
              String(state.currentIndex),
              String(selectionRevision),
            ]),
            "primary",
          ),
        );
      }
      elements.push({ tag: "action", actions });
    }
  }
  return {
    schema: "2.0",
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: title },
      template: state.kind === "approval" ? "orange" : "blue",
    },
    elements,
  };
}

/** Parses only values produced by this provider and rejects malformed actions. */
export function parseFeishuCardAction(
  value: unknown,
): ParsedInteractiveCardAction | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return parseInteractiveCardPayload(value, FEISHU_CARD_MAX_VALUE_BYTES);
}

export function cardActionValueFromEvent(
  event: Record<string, unknown>,
): string | undefined {
  const action = event.action;
  if (!action || typeof action !== "object" || Array.isArray(action))
    return undefined;
  const value = (action as Record<string, unknown>).value;
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const nested = (value as Record<string, unknown>).action;
    return typeof nested === "string" ? nested : undefined;
  }
  return undefined;
}
