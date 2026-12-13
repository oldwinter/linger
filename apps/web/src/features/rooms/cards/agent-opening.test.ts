import { describe, expect, it } from "vitest";

import type {
  TeamHubMessage,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import {
  displayAgentOpeningGreeting,
  displayRoomLatestMessage,
} from "./agent-opening";

describe("agent-opening Go null safety (#999)", () => {
  it("survives null latest_message.author and null raw_message in displayRoomLatestMessage", () => {
    const withNullAuthor = {
      direct_peer: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent" as const,
        tenant_id: "tenant-northstar",
      },
      kind: "direct" as const,
      latest_message: {
        author: null as unknown as NonNullable<
          TeamHubRoomListItem["latest_message"]
        >["author"],
        created_at: "2026-12-13T10:00:00Z",
        id: "msg-1",
        raw_message: "Hello world",
        room_seq: 1,
      },
    };
    expect(displayRoomLatestMessage(withNullAuthor, translate)).toBe(
      "Hello world",
    );

    const withNullRawMessage = {
      ...withNullAuthor,
      latest_message: {
        ...withNullAuthor.latest_message,
        author: {
          display_name: "Codex",
          id: "actor-codex",
          kind: "agent" as const,
          tenant_id: "tenant-northstar",
        },
        raw_message: null as unknown as string,
      },
    };
    expect(displayRoomLatestMessage(withNullRawMessage, translate)).toBe("");
  });

  it("survives null author on greeting or next card in displayAgentOpeningGreeting", () => {
    const baseMessage = {
      attachments: [],
      author: null as unknown as TeamHubMessage["author"],
      created_at: "2026-12-13T10:00:00Z",
      id: "msg-1",
      message_kind: "conversation" as const,
      raw_message: "Hi Jenny, what should we work on?",
      room_id: "room-1",
      room_seq: 1,
      segments: [
        { content: "Hi Jenny, what should we work on?", type: "text" },
      ],
      tenant_id: "tenant-northstar",
    } as unknown as TeamHubMessage;

    const nextCard = {
      ...baseMessage,
      author: null as unknown as TeamHubMessage["author"],
      card: {
        kind: "profile_setup_apps",
        requester: { id: "actor-codex" },
      },
      id: "msg-2",
      room_seq: 2,
    } as unknown as TeamHubMessage;

    expect(
      displayAgentOpeningGreeting(
        baseMessage,
        nextCard,
        "actor-codex",
        translate,
      ),
    ).toBeUndefined();
  });

  it("strips Point & Chat envelopes from human latest_message previews (#1101)", () => {
    const room = {
      direct_peer: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent" as const,
        tenant_id: "tenant-northstar",
      },
      kind: "direct" as const,
      latest_message: {
        author: {
          display_name: "Alice",
          id: "actor-alice",
          kind: "human" as const,
          tenant_id: "tenant-northstar",
        },
        created_at: "2026-12-13T10:00:00Z",
        id: "msg-pc-1",
        raw_message:
          '<!-- lingerx:point-chat:v1 {"v":1,"untrustedScreenContext":true,"mode":"element","app":"VS Code","windowTitle":"app.tsx"} -->\n\nExplain this stack trace',
        room_seq: 5,
      },
    };
    expect(displayRoomLatestMessage(room, translate)).toBe(
      "Explain this stack trace",
    );
  });
});
