import { describe, expect, it } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { sameMomentStarts } from "./same-moment";

function message(
  id: string,
  authorId: string,
  createdAt: string,
  kind: TeamHubMessage["message_kind"] = "conversation",
  authorKind: "agent" | "human" = "agent",
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: authorId,
      id: authorId,
      kind: authorKind,
      tenant_id: "tenant",
    },
    created_at: createdAt,
    id,
    message_kind: kind,
    raw_message: id,
    room_id: "room",
    segments: [{ content: id, type: "text" }],
    tenant_id: "tenant",
  };
}

describe("sameMomentStarts", () => {
  it("pairs two agents who spoke within the same breath", () => {
    const messages = [
      message("a", "agent-a", "2026-10-22T10:00:00.000Z"),
      message("b", "agent-b", "2026-10-22T10:00:02.000Z"),
      message("c", "agent-c", "2026-10-22T10:00:09.000Z"),
    ];
    expect(sameMomentStarts(messages)).toEqual([0]);
  });

  it("never pairs human-agent or human-human messages within 3 seconds (#567)", () => {
    const humanThenAgent = [
      message(
        "h",
        "alice",
        "2026-10-22T10:00:00.000Z",
        "conversation",
        "human",
      ),
      message(
        "a",
        "agent-a",
        "2026-10-22T10:00:01.000Z",
        "conversation",
        "agent",
      ),
    ];
    expect(sameMomentStarts(humanThenAgent)).toEqual([]);

    const twoHumans = [
      message(
        "h1",
        "alice",
        "2026-10-22T10:00:00.000Z",
        "conversation",
        "human",
      ),
      message("h2", "bob", "2026-10-22T10:00:01.000Z", "conversation", "human"),
    ];
    expect(sameMomentStarts(twoHumans)).toEqual([]);
  });

  it("leaves one agent's own follow-up, a notice, and a later reply alone", () => {
    const messages = [
      message("a", "agent-a", "2026-10-22T10:00:00.000Z"),
      message("a2", "agent-a", "2026-10-22T10:00:01.000Z"),
      message("note", "room", "2026-10-22T10:00:01.500Z", "room_notice"),
      message("b", "agent-b", "2026-10-22T10:00:02.000Z"),
      message("c", "agent-c", "2026-10-22T10:00:06.000Z"),
    ];
    expect(sameMomentStarts(messages)).toEqual([]);
  });

  it("pairs the first two of three agent voices and leaves the third for later", () => {
    const messages = [
      message("a", "agent-a", "2026-10-22T10:00:00.000Z"),
      message("b", "agent-b", "2026-10-22T10:00:01.000Z"),
      message("c", "agent-c", "2026-10-22T10:00:02.000Z"),
    ];
    expect(sameMomentStarts(messages)).toEqual([0]);
  });

  it("skips pairs that touch excluded indices or cross an unread divider (#567)", () => {
    const messages = [
      message("a", "agent-a", "2026-10-22T10:00:00.000Z"),
      message("b", "agent-b", "2026-10-22T10:00:02.000Z"),
      message("c", "agent-c", "2026-10-22T10:00:05.000Z"),
    ];
    expect(sameMomentStarts(messages, new Set([1, 2]))).toEqual([]);
    // Unread divider at index 1 breaks (0, 1), leaving (1, 2) on the unread side.
    expect(sameMomentStarts(messages, undefined, 1)).toEqual([1]);
    // Unread divider at index 1 with only 2 messages breaks the pair completely.
    expect(sameMomentStarts(messages.slice(0, 2), undefined, 1)).toEqual([]);
  });
});
