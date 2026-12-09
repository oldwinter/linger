import { describe, expect, it } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import {
  PAIRED_AGENT_ANSWERS_MAX_GAP_MS,
  pairedAgentAnswers,
} from "./paired-agent-answers";

function answer(
  id: string,
  authorId: string,
  parentId: string | undefined,
  createdAt: string,
  kind: "agent" | "human" = "agent",
  messageKind: TeamHubMessage["message_kind"] = "conversation",
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: authorId,
      id: authorId,
      kind,
      tenant_id: "tenant-1",
    },
    created_at: createdAt,
    id,
    message_kind: messageKind,
    raw_message: id,
    room_id: "room-1",
    segments: [{ type: "text", content: id }],
    tenant_id: "tenant-1",
    ...(parentId ? { reply_to_message_id: parentId } : {}),
  };
}

describe("pairedAgentAnswers", () => {
  it("pairs different agents who answer the same message within the bounded time window (#567)", () => {
    expect(PAIRED_AGENT_ANSWERS_MAX_GAP_MS).toBe(15 * 60 * 1000);
    expect(
      pairedAgentAnswers([
        answer(
          "ask",
          "human-1",
          undefined,
          "2026-11-16T08:00:00.000Z",
          "human",
        ),
        answer("codex", "agent-codex", "ask", "2026-11-16T08:01:00.000Z"),
        answer("lev", "agent-lev", "ask", "2026-11-16T08:15:00.000Z"),
      ]),
    ).toEqual([{ end: 2, parentId: "ask", start: 1 }]);
  });

  it("does not pair agent answers separated by more than 15 minutes (#567)", () => {
    expect(
      pairedAgentAnswers([
        answer(
          "ask",
          "human-1",
          undefined,
          "2026-11-16T08:00:00.000Z",
          "human",
        ),
        answer("codex", "agent-codex", "ask", "2026-11-16T08:01:00.000Z"),
        answer("lev", "agent-lev", "ask", "2026-11-16T08:40:00.000Z"),
      ]),
    ).toEqual([]);
  });

  it("breaks a pair when an unread boundary falls between two answers (#567)", () => {
    const messages = [
      answer("ask", "human-1", undefined, "2026-11-16T08:00:00.000Z", "human"),
      answer("codex", "agent-codex", "ask", "2026-11-16T08:01:00.000Z"),
      answer("lev", "agent-lev", "ask", "2026-11-16T08:02:00.000Z"),
    ];
    expect(pairedAgentAnswers(messages, { breakBeforeIndex: 2 })).toEqual([]);
    // Unread divider landing before the first answer keeps the pair intact.
    expect(pairedAgentAnswers(messages, { breakBeforeIndex: 1 })).toEqual([
      { end: 2, parentId: "ask", start: 1 },
    ]);
  });

  it("leaves agents apart when they answer different messages, one speaks twice, or a notice intervenes", () => {
    expect(
      pairedAgentAnswers([
        answer("codex", "agent-codex", "ask", "2026-11-16T08:00:00.000Z"),
        answer("lev", "agent-lev", "other", "2026-11-16T08:00:02.000Z"),
        answer("codex-again", "agent-codex", "ask", "2026-11-16T08:00:03.000Z"),
        answer("codex-more", "agent-codex", "ask", "2026-11-16T08:00:04.000Z"),
        answer(
          "notice",
          "agent-lev",
          "ask",
          "2026-11-16T08:00:05.000Z",
          "agent",
          "room_notice",
        ),
      ]),
    ).toEqual([]);
  });
});
