import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WorkItemDetailDrawer } from "./work-item-detail-drawer";
import { WorkItemAssigneesSection } from "./work-item-detail-sections";
import {
  workItemPriorityBadgeClassName,
  workItemPriorityLabel,
  workItemStateLabel,
} from "./work-item-labels";
import { WorkItemListView } from "./work-item-list-view";
import { normalizeWorkItem } from "./work-item-queries";
import { WorkItemStoryPage } from "./work-item-story-page";
import { WorkItemSubscriptionsSection } from "./work-item-subscriptions";
import {
  dashboardColumnFor,
  drawerStatusOptions,
} from "./work-item-transitions";
import { isUnmetPromise, leadUnmetPromises } from "./work-item-unmet-promise";

const ownerActor = {
  display_name: "Jenny",
  id: "actor-jenny",
  kind: "human" as const,
  tenant_id: "tenant-northstar",
};

function makeWorkItem(
  overrides: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assignees: [],
    created_at: "2026-11-14T08:00:00.000Z",
    created_by: ownerActor,
    description: "",
    explicit_access_grants: [],
    id: "wi-chaos-1",
    kind: "task",
    number: 42,
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-northstar",
    title: "Malformed work item",
    updated_at: "2026-11-15T08:00:00.000Z",
    updated_by: ownerActor,
    version: 1,
    ...overrides,
  };
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

afterEach(() => {
  cleanup();
});

describe("work-items chaos resilience (#592)", () => {
  it("handles null assignees and missing created_by in isUnmetPromise and leadUnmetPromises", () => {
    const now = new Date(2026, 10, 16, 9, 0);
    const nullAssignees = makeWorkItem({
      assignees: null as never,
      id: "wi-null-assignees",
    });
    const missingCreator = makeWorkItem({
      created_by: null as never,
      id: "wi-null-creator",
    });

    expect(isUnmetPromise(nullAssignees, ownerActor.id, now)).toBe(false);
    expect(isUnmetPromise(missingCreator, ownerActor.id, now)).toBe(false);
    expect(
      leadUnmetPromises(
        [nullAssignees, missingCreator],
        ownerActor.id,
        now,
      ).map((entry) => entry.id),
    ).toEqual(["wi-null-assignees", "wi-null-creator"]);
  });

  it("normalizes null assignees and description at query boundary", () => {
    const normalized = normalizeWorkItem(
      makeWorkItem({
        assignees: null as never,
        description: null as never,
      }),
    );
    expect(normalized.assignees).toEqual([]);
    expect(normalized.description).toBe("");
  });

  it("falls back safely for unknown state, resolution, priority, and prototype keys", () => {
    expect(workItemStateLabel({ state: "blocked_external" as never })).toBe(
      "blocked_external",
    );
    expect(workItemStateLabel({ state: "toString" as never })).toBe("toString");
    expect(
      workItemStateLabel({
        resolution: "superseded" as never,
        state: "resolved",
      }),
    ).toBe("Resolved · superseded");
    expect(workItemPriorityLabel("critical" as never)).toBe("critical");
    expect(workItemPriorityLabel("constructor" as never)).toBe("constructor");
    expect(workItemPriorityBadgeClassName("critical" as never)).toContain(
      "text-app-muted",
    );
  });

  it("keeps unknown non-resolved states in an active dashboard bucket and drawer options", () => {
    const futureItem = makeWorkItem({
      state: "blocked_external" as never,
    });
    expect(dashboardColumnFor(futureItem)).toBe("todo");
    const options = drawerStatusOptions(futureItem, translate);
    expect(options[0]).toMatchObject({
      label: "blocked_external",
      value: "blocked_external",
    });
  });

  it("renders WorkItemSubscriptionsSection safely with unknown source_type and null items", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/work-items/{workItemId}/subscriptions",
      () => ({
        items: [
          {
            created_at: "2026-12-01T00:00:00Z",
            created_by_actor_id: ownerActor.id,
            display_label: "discord:thread-9",
            id: "tsub_unknown_1",
            normalized_source_key: "discord:thread-9",
            owner_actor_id: ownerActor.id,
            source_type: "discord" as never,
            status: "active" as const,
            task_id: "wi-chaos-1",
            tenant_id: "tenant-northstar",
          },
        ],
      }),
    );

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WorkItemSubscriptionsSection
            kind="task"
            tenantId="tenant-northstar"
            workItemId="wi-chaos-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("discord")).toBeVisible();
    expect(screen.getByText("discord:thread-9")).toBeVisible();
  });

  it("renders list view, assignees section, and detail drawer when assignees/description are null and enums are unknown", () => {
    const runtime = createTestTeamHubRuntime();
    const malformed = makeWorkItem({
      assignees: null as never,
      description: null as never,
      priority: "critical" as never,
      resolution: "superseded" as never,
      state: "blocked_external" as never,
    });

    render(
      <MemoryRouter>
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WorkItemListView
              focusedCardRef={vi.fn()}
              items={[malformed]}
              onDuplicate={vi.fn()}
              onPeek={vi.fn()}
              originRoomLabel={() => "General"}
              rooms={[]}
              search=""
              selection={{
                allSelected: false,
                deselectAll: vi.fn(),
                isSelected: () => false,
                pending: false,
                selectAll: vi.fn(),
                toggle: vi.fn(),
              }}
              tenantId="tenant-northstar"
            />
            <WorkItemAssigneesSection
              currentActorId={ownerActor.id}
              item={malformed}
              tenantId="tenant-northstar"
            />
            <WorkItemDetailDrawer
              currentActorId={ownerActor.id}
              item={malformed}
              onClose={vi.fn()}
              originRoomLabel="General"
              rooms={[]}
              statusBadge={<span>blocked_external</span>}
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(screen.getAllByText("Malformed work item").length).toBeGreaterThan(
      0,
    );
    expect(screen.getAllByText("critical").length).toBeGreaterThan(0);
    expect(screen.getByText("superseded")).toBeVisible();
  });

  it("renders WorkItemStoryPage cleanly when assignees, description, and timeline items are null", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () =>
        makeWorkItem({
          assignees: null as never,
          description: null as never,
          id: "wi-story-null",
          tenant_id: runtime.seed.tenant.id,
          title: "Story without fields",
        }),
      )
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: null as never,
      }));

    render(
      <MemoryRouter
        initialEntries={[
          `/t/${runtime.seed.tenant.id}/work-items/wi-story-null`,
        ]}
      >
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <Routes>
              <Route
                element={<WorkItemStoryPage />}
                path="/t/:tenantId/work-items/:workItemId"
              />
            </Routes>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Story without fields")).toBeVisible();
  });

  it("renders WorkItemDetailDrawer when created_by is null and deduplicates same-tick archive double-clicks (#1466)", async () => {
    const runtime = createTestTeamHubRuntime();
    let archiveCalls = 0;
    const archiveGate: { resolve?: () => void } = {};
    const malformed = makeWorkItem({
      created_by: null as never,
      id: "wi-null-creator",
      tenant_id: runtime.seed.tenant.id,
      title: "Orphan creator work item",
      version: 4,
    });

    runtime.server.on(
      "POST",
      "/v0/work-items/{workItemId}/archive",
      async () => {
        archiveCalls += 1;
        await new Promise<void>((resolve) => {
          archiveGate.resolve = resolve;
        });
        return {
          ...malformed,
          archived_at: "2026-12-15T10:00:00Z",
          version: 5,
        };
      },
    );

    render(
      <MemoryRouter>
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WorkItemDetailDrawer
              currentActorId={ownerActor.id}
              item={malformed}
              onClose={vi.fn()}
              originRoomLabel="General"
              rooms={[]}
              statusBadge={<span>Open</span>}
              tenantId={runtime.seed.tenant.id}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText("Orphan creator work item")).toBeVisible();
    const archiveButton = screen.getByRole("button", { name: "Archive" });
    fireEvent.click(archiveButton);
    fireEvent.click(archiveButton);

    await waitFor(() => expect(archiveCalls).toBe(1));
    archiveGate.resolve?.();
  });
});
