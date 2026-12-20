import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import {
  channelCardDecisionTag,
  parseInteractiveCardPayload,
  type ChannelPersistedCardRef,
  type ParsedInteractiveCardAction,
} from "../../card-ref.js";
import { graphemeSafeCut } from "./markdown.js";
import {
  SLACK_MAX_BLOCK_ACTION_ID_BYTES,
  SLACK_MAX_BUTTON_LABEL_CHARS,
  SLACK_MAX_BUTTONS_PER_GROUP,
} from "./protocol.js";

export type ParsedSlackCardAction = ParsedInteractiveCardAction;
export type SlackPersistedCardRef = ChannelPersistedCardRef<string>;

function label(value: string): string {
  const clean = value.trim() || "Option";
  if (clean.length <= SLACK_MAX_BUTTON_LABEL_CHARS) return clean;
  return `${clean.slice(0, graphemeSafeCut(clean, SLACK_MAX_BUTTON_LABEL_CHARS - 1))}…`;
}

function actionId(value: string): string {
  if (Buffer.byteLength(value, "utf8") > SLACK_MAX_BLOCK_ACTION_ID_BYTES)
    throw new Error("Slack action_id exceeded its byte limit");
  return value;
}

function button(
  text: string,
  value: string,
  style?: "primary" | "danger",
): Record<string, unknown> {
  return {
    type: "button",
    text: { type: "plain_text", text: label(text), emoji: true },
    action_id: actionId(value),
    value,
    ...(style ? { style } : {}),
  };
}

export function slackCardDecisionTag(decisionId: string): string {
  return channelCardDecisionTag(decisionId);
}

export function buildSlackCardBlocks(
  state: PendingCardState,
  selected = new Set<number>(),
  selectionRevision = 0,
): readonly Record<string, unknown>[] {
  const tag = slackCardDecisionTag(state.decisionId);
  const blocks: Record<string, unknown>[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          state.kind === "approval"
            ? state.title
            : state.questions[state.currentIndex]?.prompt || state.title,
      },
    },
  ];
  if (state.kind === "approval") {
    blocks.push({
      type: "actions",
      elements: [
        button("Approve", `ap:${tag}:${String(state.version)}:1`, "primary"),
        button("Deny", `ap:${tag}:${String(state.version)}:0`, "danger"),
      ],
    });
    return blocks;
  }
  const question = state.questions[state.currentIndex];
  if (!question) return blocks;
  const values =
    question.input === "checkbox"
      ? question.options.map((option, index) =>
          button(
            `${selected.has(index) ? "✓ " : ""}${String(index + 1)}. ${option.label}`,
            `qt:${tag}:${String(state.version)}:${String(state.currentIndex)}:${String(index)}:${String(selectionRevision)}`,
          ),
        )
      : question.options.map((option, index) =>
          button(
            `${String(index + 1)}. ${option.label}`,
            `qr:${tag}:${String(state.version)}:${String(state.currentIndex)}:${String(index)}`,
          ),
        );
  for (
    let index = 0;
    index < values.length;
    index += SLACK_MAX_BUTTONS_PER_GROUP
  )
    blocks.push({
      type: "actions",
      elements: values.slice(index, index + SLACK_MAX_BUTTONS_PER_GROUP),
    });
  if (question.input === "checkbox")
    blocks.push({
      type: "actions",
      elements: [
        button(
          selected.size
            ? `Submit (${String(selected.size)} selected)`
            : "Submit",
          `qs:${tag}:${String(state.version)}:${String(state.currentIndex)}:${String(selectionRevision)}`,
          "primary",
        ),
      ],
    });
  return blocks;
}

export function parseSlackCardAction(
  raw: string | undefined,
): ParsedSlackCardAction | undefined {
  return parseInteractiveCardPayload(raw, SLACK_MAX_BLOCK_ACTION_ID_BYTES);
}
