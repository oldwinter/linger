import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type { TenantRunningTask } from "../use-room-activity";
import { LiveCenterPanel } from "./live-center-panel";

function renderLiveCenterWithInProgressState({
  runningRoomIds,
  runningTasks,
  workItems,
}: {
  runningRoomIds: readonly string[];
  runningTasks: readonly TenantRunningTask[];
  workItems: readonly TeamHubWorkItem[];
}) {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const owner = runtime.seed.identity.actors[0]!;
  const codexActor = {
    display_name: "Codex",
    id: "actor-codex",
    kind: "agent" as const,
    tenant_id: tenantId,
  };
  const rooms: TeamHubRoomListItem[] = [
    {
      created_at: "2026-12-01T00:00:00Z",
      created_by: owner,
      direct_peer: codexActor,
      id: "room-codex",
      kind: "direct",
      latest_room_seq: 5,
      name: "Codex",
      read_through_room_seq: 5,
      tenant_id: tenantId,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: "2026-12-12T10:00:00Z",
    },
    {
      created_at: "2026-12-01T00:00:00Z",
      created_by: owner,
      id: "room-product-v0",
      kind: "room",
      latest_room_seq: 5,
      name: "product-v0",
      read_through_room_seq: 5,
      tenant_id: tenantId,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: "2026-12-12T10:00:00Z",
    },
  ];

  const scopedWorkItems = workItems.map((item) => ({
    ...item,
    assignees: [
      {
        actor: codexActor,
        assigned_at: "2026-12-12T09:00:00Z",
        assigned_by: owner,
      },
    ],
    created_by: owner,
    tenant_id: tenantId,
    updated_by: codexActor,
  }));

  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: scopedWorkItems,
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: { needs_you: 0, snoozed: 0, waiting: 0 },
      decisions: [],
      generated_at: "2026-12-12T12:00:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    }))
    .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [{ actor: codexActor }],
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: [],
      page: { has_more: false },
    }));

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <LiveCenterPanel
            currentActorId={owner.id}
            failedRoomIds={[]}
            mode="sidebar"
            rooms={rooms}
            runningRoomIds={runningRoomIds}
            runningTasks={runningTasks}
            tenantId={tenantId}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function makeWorkItem(
  id: string,
  number: number,
  state: TeamHubWorkItem["state"],
  title: string,
): TeamHubWorkItem {
  const placeholderActor = {
    display_name: "Codex",
    id: "actor-codex",
    kind: "agent" as const,
    tenant_id: "tenant-placeholder",
  };
  return {
    assignees: [],
    created_at: "2026-12-12T09:00:00Z",
    created_by: placeholderActor,
    description: "",
    explicit_access_grants: [],
    external_links: [],
    id,
    kind: "task",
    number,
    origin_room_id: "room-codex",
    origin_room_name: "Codex",
    priority: "medium",
    referenced_actors: [],
    state,
    tenant_id: "tenant-placeholder",
    title,
    updated_at: "2026-12-12T11:30:00Z",
    updated_by: placeholderActor,
    version: 1,
  };
}

describe("LiveCenterInProgressGroup parity (#1182)", () => {
  it("keeps header, tab, filter, inline heading, and rendered cards at 2 when a running task links to a waiting Work Item plus 1 active room run", async () => {
    renderLiveCenterWithInProgressState({
      runningRoomIds: ["room-product-v0"],
      runningTasks: [
        {
          assignee_agent_id: "actor-codex",
          assignee_name: "Codex",
          origin_room_id: "room-codex",
          started_at: "2026-12-12T11:50:00Z",
          status: "running",
          task_id: "rt-linked",
          title: "Linked running task on wi-live-1",
          work_item_id: "wi-live-1",
        },
      ],
      workItems: [
        makeWorkItem("wi-live-1", 61, "waiting", "Waiting work item"),
      ],
    });

    // Wait for tenant work items query to settle.
    expect(await screen.findByText("Waiting work item")).toBeVisible();

    // Header subtitle reports live execution count without repeating the In progress group;
    // All tab keeps its distinct multi-group count (3), Live tab shows 2, and both section headers stay visible.
    expect(screen.getByText("2 running now")).toBeVisible();
    expect(screen.getByTestId("live-center-tab-all")).toHaveTextContent("All3");
    expect(screen.getByTestId("live-center-tab-live")).toHaveTextContent(
      "Live2",
    );

    const inProgressGroup = screen.getByTestId("live-center-group-in-progress");
    expect(
      within(inProgressGroup).getByRole("button", { name: /In progress/ }),
    ).toHaveTextContent("In progress2");
    expect(within(inProgressGroup).getAllByRole("listitem")).toHaveLength(2);
    expect(
      within(inProgressGroup).getByTestId("live-center-running-task-rt-linked"),
    ).toBeVisible();
    expect(
      within(inProgressGroup).getByTestId(
        "live-center-active-room-room-product-v0",
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    const popover = screen.getByTestId("live-center-filter-popover");
    expect(
      within(popover).getByRole("button", { name: /In progress/ }),
    ).toHaveTextContent("In progress2");
  });

  it("deduplicates a running task linked to an in_progress Work Item and omits redundant single-group echoes", async () => {
    renderLiveCenterWithInProgressState({
      runningRoomIds: ["room-codex"],
      runningTasks: [
        {
          assignee_agent_id: "actor-codex",
          assignee_name: "Codex",
          origin_room_id: "room-codex",
          started_at: "2026-12-12T11:50:00Z",
          status: "running",
          task_id: "rt-overlap",
          title: "Verify staging migration",
          work_item_id: "wi-live-1",
        },
      ],
      workItems: [
        makeWorkItem(
          "wi-live-1",
          62,
          "in_progress",
          "Verify staging migration",
        ),
      ],
    });

    // Wait for the async tenant work-items query to settle (not the synchronous running task title).
    expect(
      await screen.findByTestId("live-center-work-item-wi-live-1"),
    ).toBeVisible();

    // Subtitle reports active execution count; All tab omits duplicate count when equal to Live;
    // sole In progress group omits the redundant visual section header while retaining its region landmark.
    expect(screen.getByText("1 running now")).toBeVisible();
    expect(screen.getByTestId("live-center-tab-all")).toHaveTextContent(
      /^All$/,
    );
    expect(screen.getByTestId("live-center-tab-live")).toHaveTextContent(
      "Live1",
    );

    const inProgressGroup = screen.getByTestId("live-center-group-in-progress");
    expect(
      within(inProgressGroup).queryByRole("button", { name: /In progress/ }),
    ).toBeNull();
    expect(within(inProgressGroup).getAllByRole("listitem")).toHaveLength(1);
    expect(
      within(inProgressGroup).getByTestId("live-center-work-item-wi-live-1"),
    ).toBeVisible();
    expect(
      within(inProgressGroup).queryByTestId(
        "live-center-running-task-rt-overlap",
      ),
    ).toBeNull();

    // Switching to the Live tab also omits the redundant In progress section header.
    fireEvent.click(screen.getByTestId("live-center-tab-live"));
    expect(
      within(screen.getByTestId("live-center-group-in-progress")).queryByRole(
        "button",
        { name: /In progress/ },
      ),
    ).toBeNull();

    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    const popover = screen.getByTestId("live-center-filter-popover");
    expect(
      within(popover).getByRole("button", { name: /In progress/ }),
    ).toHaveTextContent("In progress1");
  });
});
