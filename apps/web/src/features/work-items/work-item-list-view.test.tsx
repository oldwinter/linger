import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WorkItemListView } from "./work-item-list-view";

describe("WorkItemListView responsive layout", () => {
  it("avoids forcing desktop table width on mobile and hides secondary columns cleanly", () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const item: TeamHubWorkItem = {
      assignees: [],
      created_at: "2026-12-01T16:30:00Z",
      created_by: human,
      description: "Verify narrow mobile layout",
      explicit_access_grants: [],
      id: "wi-mobile-1",
      kind: "issue",
      number: 12,
      origin_room_id: "room-all",
      priority: "high",
      referenced_actors: [],
      state: "open",
      tenant_id: "tenant-northstar",
      title: "Mobile list view pill alignment",
      updated_at: "2026-12-01T16:30:00Z",
      updated_by: human,
      version: 1,
    };

    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemListView
              focusedCardRef={vi.fn()}
              items={[item]}
              onDuplicate={vi.fn()}
              onPeek={vi.fn()}
              originRoomLabel={() => "All Hands"}
              rooms={[]}
              search=""
              selection={{
                allSelected: false,
                archive: vi.fn().mockResolvedValue(undefined),
                clear: vi.fn(),
                count: 0,
                deselectAll: vi.fn(),
                isSelected: () => false,
                outcome: null,
                pending: false,
                selectAll: vi.fn(),
                toggle: vi.fn(),
              }}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const table = screen.getByRole("table", { name: "Work Items list" });
    expect(table).not.toHaveClass("min-w-[960px]");
    expect(table).toHaveClass("w-full", "lg:min-w-[960px]");

    const titleHeader = within(table).getByRole("columnheader", {
      name: "Title",
    });
    expect(titleHeader).toHaveClass("min-w-0");
    expect(titleHeader).not.toHaveClass("min-w-[14rem]");

    const titleLink = within(table).getByRole("link", {
      name: "Mobile list view pill alignment",
    });
    expect(titleLink).toHaveClass(
      "rounded-sm",
      "focus-visible:outline-none",
      "focus-visible:ring-2",
      "focus-visible:ring-ring",
    );

    const statusHeader = within(table).getByRole("columnheader", {
      name: "Status",
    });
    expect(statusHeader).not.toHaveClass("hidden");

    const priorityHeader = within(table).getByRole("columnheader", {
      name: "Priority",
    });
    expect(priorityHeader).toHaveClass("hidden", "min-[380px]:table-cell");

    const actionsHeader = within(table).getByRole("columnheader", {
      name: "Actions",
    });
    expect(actionsHeader).not.toHaveClass("hidden");

    for (const secondaryColumn of ["ID", "Assignees"]) {
      expect(
        within(table).getByRole("columnheader", { name: secondaryColumn }),
      ).toHaveClass("hidden", "md:table-cell");
    }
    for (const tertiaryColumn of [
      "Origin Room",
      "Agent execution",
      "Updated",
    ]) {
      expect(
        within(table).getByRole("columnheader", { name: tertiaryColumn }),
      ).toHaveClass("hidden", "lg:table-cell");
    }
  });
});
