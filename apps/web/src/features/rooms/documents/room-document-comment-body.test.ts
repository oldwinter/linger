import { describe, expect, it } from "vitest";

import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

import {
  commentBodyFromComposition,
  commentCompositionFromBody,
} from "./room-document-comment-body";

describe("room-document-comment-body", () => {
  it("preserves disambiguated mention tokens for same-name Agents across computers", () => {
    const localCodex: TeamHubActorRef = {
      display_name: "Codex",
      id: "actor-codex-mini",
      kind: "agent",
      tenant_id: "tenant-1",
    };
    const remoteCodex: TeamHubActorRef = {
      display_name: "Codex",
      id: "actor-codex-mbp",
      kind: "agent",
      tenant_id: "tenant-1",
    };

    const blocks = commentBodyFromComposition({
      body: "@Codex (Mac-Mini) and @Codex (MacBook-Pro) please review",
      files: [],
      mentions: [localCodex, remoteCodex],
      mentionTokens: {
        [localCodex.id]: "@Codex (Mac-Mini)",
        [remoteCodex.id]: "@Codex (MacBook-Pro)",
      },
    });

    expect(blocks).toEqual([
      {
        content: [
          {
            props: {
              actorId: localCodex.id,
              label: "@Codex (Mac-Mini)",
            },
            type: "mention",
          },
          { styles: {}, text: " and ", type: "text" },
          {
            props: {
              actorId: remoteCodex.id,
              label: "@Codex (MacBook-Pro)",
            },
            type: "mention",
          },
          { styles: {}, text: " please review", type: "text" },
        ],
        props: {},
        type: "paragraph",
      },
    ]);

    const restored = commentCompositionFromBody(blocks, [
      localCodex,
      remoteCodex,
    ]);
    expect(restored).toEqual({
      body: "@Codex (Mac-Mini) and @Codex (MacBook-Pro) please review",
      files: [],
      mentions: [localCodex, remoteCodex],
      mentionTokens: {
        [localCodex.id]: "@Codex (Mac-Mini)",
        [remoteCodex.id]: "@Codex (MacBook-Pro)",
      },
    });
  });
});
