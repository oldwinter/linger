import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import { ActionCenterDrawer } from "./action-center-drawer";

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-11-26T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name: id,
    read_through_room_seq: 4,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-11-26T10:00:00Z",
    ...overrides,
  };
}

describe("ActionCenterFailureDistribution", () => {
  it("renders a 7-day failure code distribution strip above failed rooms", () => {
    const failedRoomA = makeRoom("room-fail-a", { name: "Deploy Ops" });
    const failedRoomB = makeRoom("room-fail-b", { name: "Release Check" });
    const failedRoomsByRoomId = new Map([
      [
        failedRoomA.id,
        {
          agent_actor_id: "agent-1",
          agent_display_name: "Builder",
          attempt_count: 1,
          event_ordinal: 1,
          failed_at: "2026-12-12T08:00:00Z",
          failure: {
            code: "rate_limited" as const,
            detail: "Rate limit hit",
          },
          room_id: failedRoomA.id,
          run_id: "run-fail-1",
          status_id: "rs-1",
        },
      ],
      [
        failedRoomB.id,
        {
          agent_actor_id: "agent-2",
          agent_display_name: "Reviewer",
          attempt_count: 2,
          event_ordinal: 2,
          failed_at: "2026-12-12T08:05:00Z",
          failure: {
            code: "network_error" as const,
            detail: "Upstream reset",
          },
          room_id: failedRoomB.id,
          run_id: "run-fail-2",
          status_id: "rs-2",
        },
      ],
    ]);

    render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={[failedRoomA.id, failedRoomB.id]}
          failedRoomsByRoomId={failedRoomsByRoomId}
          onClose={vi.fn()}
          rooms={[failedRoomA, failedRoomB]}
          runningRoomIds={[]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    const strip = screen.getByTestId("action-center-failure-distribution");
    expect(strip).toHaveTextContent("7-day failure distribution");
    expect(strip).toHaveTextContent("2 failures");
    expect(
      screen.getByTestId("action-center-failure-code-rate_limited"),
    ).toHaveTextContent("Rate Limited");
    expect(
      screen.getByTestId("action-center-failure-code-network_error"),
    ).toHaveTextContent("Network Error");
  });
});
