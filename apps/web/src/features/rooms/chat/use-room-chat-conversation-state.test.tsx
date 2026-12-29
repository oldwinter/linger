// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type {
  TeamHubRoomMember,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import { useRoomComposerOptions } from "./use-room-chat-conversation-state";

describe("useRoomComposerOptions", () => {
  it("ignores agents whose skill_bindings is null or omitted (#631)", () => {
    const owner = {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-1",
    };
    const members: TeamHubRoomMember[] = [
      {
        actor: {
          display_name: "Nil Skills Agent",
          id: "agent-nil",
          kind: "agent",
          tenant_id: "tenant-1",
        },
        added_by: owner,
        joined_at: "2026-12-08T00:00:00Z",
        role: "member",
        room_id: "room-1",
        updated_at: "2026-12-08T00:00:00Z",
      },
      {
        actor: {
          display_name: "Valid Skills Agent",
          id: "agent-valid",
          kind: "agent",
          tenant_id: "tenant-1",
        },
        added_by: owner,
        joined_at: "2026-12-08T00:00:00Z",
        role: "member",
        room_id: "room-1",
        updated_at: "2026-12-08T00:00:00Z",
      },
    ];
    const agents = [
      {
        actor: members[0]!.actor,
        skill_bindings: null,
      },
      {
        actor: members[1]!.actor,
        skill_bindings: [
          null,
          {
            description: "Run checks",
            manifest_version: "1.0.0",
            name: "verify",
            skill_id: "skill-verify",
          },
          {
            description: "Platform default",
            is_default: true,
            manifest_version: "2.0.0",
            name: "digest",
            skill_id: "skill-digest",
          },
        ],
      },
    ] as unknown as TeamHubTenantAgent[];

    const { result } = renderHook(() =>
      useRoomComposerOptions([], agents, members, [], [], "tenant-1"),
    );

    expect(result.current.skillOptions).toEqual([
      {
        agent: members[1]!.actor,
        description: "Platform default",
        manifestVersion: "2.0.0",
        name: "digest",
        skillId: "skill-digest",
        source: "builtin",
        structured: true,
      },
      {
        agent: members[1]!.actor,
        description: "Run checks",
        manifestVersion: "1.0.0",
        name: "verify",
        skillId: "skill-verify",
        source: "custom",
        structured: true,
      },
    ]);
  });
});
