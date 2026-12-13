import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ActionCenterDrawer } from "./action-center-drawer";

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Owner",
      id: "actor-owner",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id,
    kind: "room",
    latest_room_seq: 1,
    name: `Room ${id}`,
    read_through_room_seq: 1,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-04T09:00:00Z",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("ActionCenterDrawer due tracking items (#924)", () => {
  it("renders active and snoozed due_tracking_items with source links and tracking_item snooze/unsnooze actions (#924)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const ownerActorId = runtime.seed.identity.actors[0]!.id;
    const snoozeCalls: Array<{ itemId: string; itemKind: string }> = [];
    const unsnoozeCalls: Array<{ itemId: string; itemKind: string }> = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 1, waiting: 0 },
        decisions: [],
        due_tracking_items: [
          {
            content: "Send signed contract to vendor",
            created_at: "2026-12-04T08:00:00Z",
            due_at: "2026-12-04T10:00:00Z",
            due_text: "Today 10:00",
            id: "ti-active-1",
            kind: "todo" as const,
            overdue: true,
            snoozed: false,
            source_ref: "teamhub://rooms/room-ops/messages/msg-contract",
            updated_at: "2026-12-04T09:00:00Z",
          },
          {
            content: "Confirm Q4 budget with finance",
            created_at: "2026-12-04T08:00:00Z",
            due_at: "2026-12-05T10:00:00Z",
            due_text: "Tomorrow 10:00",
            id: "ti-snoozed-1",
            kind: "question" as const,
            overdue: false,
            snoozed: true,
            snoozed_until: "2026-12-06T09:00:00Z",
            source_ref: "Meetings/2026/12/04/Finance",
            updated_at: "2026-12-04T09:00:00Z",
          },
        ],
        generated_at: "2026-12-04T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/inbox/needs-you/snooze",
        ({ body }) => {
          const input = body as {
            item_id: string;
            item_kind: string;
            snoozed_until: string;
          };
          snoozeCalls.push({
            itemId: input.item_id,
            itemKind: input.item_kind,
          });
          return {
            item_id: input.item_id,
            item_kind: input.item_kind,
            snoozed_until: input.snoozed_until,
          };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/inbox/needs-you/unsnooze",
        ({ body }) => {
          const input = body as { item_id: string; item_kind: string };
          unsnoozeCalls.push({
            itemId: input.item_id,
            itemKind: input.item_kind,
          });
          return {
            item_id: input.item_id,
            item_kind: input.item_kind,
          };
        },
      );

    const opsRoom = makeRoom("room-ops", { name: "Release Ops" });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ActionCenterDrawer
              currentActorId={ownerActorId}
              failedRoomIds={[]}
              onClose={vi.fn()}
              rooms={[opsRoom]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const activeRow = await screen.findByTestId(
      "live-center-tracking-ti-active-1",
    );
    expect(
      within(activeRow).getByText("Send signed contract to vendor"),
    ).toBeVisible();
    expect(within(activeRow).getByText("Overdue")).toBeVisible();
    expect(within(activeRow).getByText("To-do")).toBeVisible();
    expect(
      within(activeRow).getByRole("link", {
        name: "Open source for Send signed contract to vendor",
      }),
    ).toHaveAttribute(
      "href",
      `/t/${tenantId}/rooms/room-ops/chat?message=msg-contract`,
    );

    fireEvent.click(within(activeRow).getByRole("button", { name: "Snooze" }));
    fireEvent.click(
      within(activeRow).getByRole("button", { name: "Snooze until 1 hour" }),
    );
    await waitFor(() =>
      expect(snoozeCalls).toEqual([
        { itemId: "ti-active-1", itemKind: "tracking_item" },
      ]),
    );

    const snoozedRow = await screen.findByTestId(
      "live-center-tracking-ti-snoozed-1",
    );
    expect(
      within(snoozedRow).getByText("Confirm Q4 budget with finance"),
    ).toBeVisible();
    expect(
      within(snoozedRow).getByRole("link", {
        name: "Open source for Confirm Q4 budget with finance",
      }),
    ).toHaveAttribute("href", `/t/${tenantId}/library?tab=meetings`);

    fireEvent.click(
      within(snoozedRow).getByRole("button", { name: "Unsnooze" }),
    );
    await waitFor(() =>
      expect(unsnoozeCalls).toEqual([
        { itemId: "ti-snoozed-1", itemKind: "tracking_item" },
      ]),
    );
  });
});
