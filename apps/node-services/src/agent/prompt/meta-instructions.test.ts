import { describe, expect, it } from "vitest";

import { renderCompactMetaInstructions } from "./compact-meta-instructions.js";
import {
  renderMetaInstructions,
  type MetaInstructionsInput,
} from "./meta-instructions.js";
import { renderMinimalMetaInstructions } from "./minimal-meta-instructions.js";

function baseInput(
  overrides: Partial<MetaInstructionsInput>,
): MetaInstructionsInput {
  return {
    agentName: "Alpha Bot",
    agentActorId: "actor_agent_1",
    agentType: "general",
    representedHuman: {
      actorId: "actor_human_1",
      displayName: "Alice",
    },
    roomId: "room_sc_1",
    roomKind: "collaboration",
    sideChatOfRoomId: "room_group_1",
    connectedApps: false,
    connectedAppKeys: [],
    connectableAppKeys: [],
    ...overrides,
  };
}

describe("Meta instructions Side Chat roomKind wording", () => {
  it("describes a Group Room Side Chat with collaboration Room permissions", () => {
    const input = baseInput({
      roomKind: "collaboration",
      sideChatOfRoomId: "room_group_1",
    });

    const full = renderMetaInstructions(input);
    expect(full.dynamic).toContain(
      "parallel Group Thread (Side Chat) of collaboration Room room_group_1",
    );
    expect(full.dynamic).not.toContain("direct-chat permissions");

    const compact = renderCompactMetaInstructions(input);
    expect(compact.dynamic).toContain(
      "parallel Group Thread (Side Chat) of collaboration Room room_group_1",
    );
    expect(compact.dynamic).not.toContain("of direct chat");

    const minimal = renderMinimalMetaInstructions(input);
    expect(minimal.dynamic).toContain(
      "parallel Group Thread (Side Chat) of collaboration Room room_group_1",
    );
    expect(minimal.dynamic).not.toContain("of direct chat");
  });

  it("preserves Direct Room Side Chat wording when roomKind is direct", () => {
    const input = baseInput({
      roomKind: "direct",
      sideChatOfRoomId: "room_direct_1",
    });

    const full = renderMetaInstructions(input);
    expect(full.dynamic).toContain(
      "parallel Side Chat of direct chat room_direct_1",
    );
    expect(full.dynamic).toContain("full direct-chat permissions");

    const compact = renderCompactMetaInstructions(input);
    expect(compact.dynamic).toContain(
      "parallel Side Chat of direct chat room_direct_1",
    );

    const minimal = renderMinimalMetaInstructions(input);
    expect(minimal.dynamic).toContain(
      "parallel Side Chat of direct chat room_direct_1",
    );
  });
});
