import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import {
  channelCardDecisionTag,
  parseInteractiveCardPayload,
  type ChannelPersistedCardRef,
  type ParsedInteractiveCardAction,
} from "../../card-ref.js";

export type ParsedDingTalkCardAction = ParsedInteractiveCardAction;
export type DingTalkPersistedCardRef = ChannelPersistedCardRef<string>;

export function dingTalkCardDecisionTag(decisionId: string): string {
  return channelCardDecisionTag(decisionId);
}

function action(
  kind: string,
  tag: string,
  version: number,
  ...rest: (string | number)[]
): string {
  return [kind, tag, String(version), ...rest.map(String)].join(":");
}

export function buildDingTalkSampleMarkdownCard(
  state: PendingCardState,
  selected = new Set<number>(),
  selectionRevision = 0,
): Record<string, unknown> {
  const tag = dingTalkCardDecisionTag(state.decisionId);
  const title =
    state.kind === "approval"
      ? state.title
      : state.questions[state.currentIndex]?.prompt || state.title;
  const lines = [`### ${title}`];
  if (state.kind === "approval") {
    lines.push(
      "",
      "\u56de\u590d `1` \u6279\u51c6\uff0c\u56de\u590d `2` \u62d2\u7edd\uff0c\u6216\u53d1\u9001 👍 / 👎。",
      "",
      "1. \u6279\u51c6",
      "2. \u62d2\u7edd",
    );
  } else {
    const question = state.questions[state.currentIndex];
    if (question) {
      lines.push("");
      question.options.forEach((option, index) =>
        lines.push(
          `${index + 1}. ${selected.has(index) ? "✅ " : ""}${option.label}`,
        ),
      );
      if (question.input === "checkbox")
        lines.push(
          "",
          "\u56de\u590d\u9009\u9879\u7f16\u53f7\u540e\u53d1\u9001 `\u63d0\u4ea4`。",
          `<!-- ${action("qs", tag, state.version, state.currentIndex, selectionRevision)} -->`,
        );
    }
  }
  return {
    msgtype: "sampleMarkdown",
    sampleMarkdown: { title: "LingerX", text: lines.join("\n") },
  };
}

export function buildDingTalkInteractiveCard(
  state: PendingCardState,
  selected = new Set<number>(),
  selectionRevision = 0,
): Record<string, unknown> {
  const tag = dingTalkCardDecisionTag(state.decisionId);
  const title =
    state.kind === "approval"
      ? state.title
      : state.questions[state.currentIndex]?.prompt || state.title;
  const buttons =
    state.kind === "approval"
      ? [
          {
            title: "\u6279\u51c6",
            action: action("ap", tag, state.version, 1),
          },
          {
            title: "\u62d2\u7edd",
            action: action("ap", tag, state.version, 0),
          },
        ]
      : [
          ...(state.questions[state.currentIndex]?.options ?? []).map(
            (option, index) => ({
              title: `${selected.has(index) ? "✅ " : ""}${index + 1}. ${option.label}`,
              action: action(
                state.questions[state.currentIndex]?.input === "checkbox"
                  ? "qt"
                  : "qr",
                tag,
                state.version,
                state.currentIndex,
                index,
                ...(state.questions[state.currentIndex]?.input === "checkbox"
                  ? [selectionRevision]
                  : []),
              ),
            }),
          ),
          ...(state.questions[state.currentIndex]?.input === "checkbox"
            ? [
                {
                  title: "\u63d0\u4ea4",
                  action: action(
                    "qs",
                    tag,
                    state.version,
                    state.currentIndex,
                    selectionRevision,
                  ),
                },
              ]
            : []),
        ];
  return {
    cardTemplateId: "",
    cardData: { title, buttons, decisionId: state.decisionId },
  };
}

export function parseDingTalkCardAction(
  raw: string | undefined,
): ParsedDingTalkCardAction | undefined {
  return parseInteractiveCardPayload(raw, 512);
}

export function extractDingTalkActionData(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["action", "actionId", "action_id", "value"]) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim())
      return candidate.trim();
  }
  return undefined;
}
