import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { LiveCenterAutomationsSection } from "./live-center-automations";

it("keeps automation actions distinct when a room already ends in an ordinal", async () => {
  const runtime = createTestTeamHubRuntime();
  const rooms = ["Launch", "Launch (1/2)"].map((name, index) => ({
    ...runtime.seed.rooms[0]!,
    id: `room-${index}`,
    kind: "room" as const,
    name,
  }));
  const items = [0, 0, 1].map((roomIndex, index) => ({
    cadence: { hour: 12, kind: "daily", minute: 0, timezone: "UTC" },
    created_at: "2026-12-24T02:50:00Z",
    created_by_actor_id: runtime.seed.identity.actors[0]!.id,
    enabled: false,
    id: `daily-${index}`,
    instruction: "Check for changes",
    name: "Daily check",
    revision: 1,
    room_id: rooms[roomIndex]!.id,
    updated_at: "2026-12-24T02:50:00Z",
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/routines", () => ({
    items,
    page: { has_more: false },
  }));
  const jump = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <LiveCenterAutomationsSection
          agentActorId={null}
          compact
          nowMs={0}
          onJumpToRoom={jump}
          query=""
          rooms={rooms}
          tenantId={runtime.seed.tenant.id}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  const rows = await screen.findAllByRole("listitem");
  expect(rows).toHaveLength(3);
  for (const action of ["Resume", "Open in room"]) {
    const buttons = rows.map((row) =>
      within(row).getByRole("button", { name: new RegExp(`^${action} `) }),
    );
    expect(
      new Set(buttons.map((button) => button.getAttribute("aria-label"))).size,
    ).toBe(3);
  }
  fireEvent.click(
    screen.getByRole("button", {
      name: "Open in room Daily check · Launch (1/2)",
    }),
  );
  expect(jump).toHaveBeenCalledWith("room-1");
});
