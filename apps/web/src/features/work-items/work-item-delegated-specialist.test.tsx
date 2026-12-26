import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { delegatedSpecialistAgent } from "./work-item-delegated-specialist";
import { WorkItemDetailDrawer } from "./work-item-detail-drawer";
import { WorkItemListView } from "./work-item-list-view";
import { WorkItemsPage } from "./work-items-page";

const coordinatorActor: TeamHubWorkItem["created_by"] = {
  display_name: "Command Center",
  id: "actor-coordinator",
  kind: "agent",
  tenant_id: "tenant-northstar",
};

const specialistActor: TeamHubWorkItem["created_by"] = {
  display_name: "LingerX Security Auditor",
  id: "actor-security-auditor",
  kind: "agent",
  tenant_id: "tenant-northstar",
};

const humanActor: TeamHubWorkItem["created_by"] = {
  display_name: "Alex",
  id: "actor-alex",
  kind: "human",
  tenant_id: "tenant-northstar",
};

function makeWorkItem(
  overrides: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assignees: [
      {
        actor: specialistActor,
        assigned_at: "2026-12-01T16:30:00Z",
        assigned_by: coordinatorActor,
      },
    ],
    created_at: "2026-12-01T16:30:00Z",
    created_by: coordinatorActor,
    description: "Run full security review.",
    explicit_access_grants: [],
    id: "wi-delegated-1",
    kind: "task",
    number: 42,
    origin_room_id: "room-all",
    priority: "high",
    referenced_actors: [],
    state: "in_progress",
    task_execution: {
      control_revision: 0,
      control_settled_revision: 0,
      desired_control: "run",
      execution_revision: 1,
      execution_updated_at: "2026-12-01T16:31:00Z",
      generation: 1,
      pending_control: false,
      status: "running",
    },
    tenant_id: "tenant-northstar",
    title: "Audit cross-agent routine boundaries",
    updated_at: "2026-12-01T16:31:00Z",
    updated_by: coordinatorActor,
    version: 1,
    ...overrides,
  };
}

function renderDashboard(runtime: TestTeamHubRuntime, entry: string) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[entry]}>
          <Suspense fallback={null}>
            <Routes>
              <Route
                element={<WorkItemsPage />}
                path="/t/:tenantId/dashboard"
              />
              <Route
                element={<WorkItemsPage />}
                path="/t/:tenantId/dashboard/:workItemId"
              />
            </Routes>
          </Suspense>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("delegatedSpecialistAgent and WorkItemSpecialistBadge", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("identifies executing specialist only for cross-agent delegated tasks", () => {
    expect(delegatedSpecialistAgent(makeWorkItem())).toEqual(specialistActor);

    // Self-delegated task: coordinator executes its own task.
    expect(
      delegatedSpecialistAgent(
        makeWorkItem({
          assignees: [
            {
              actor: coordinatorActor,
              assigned_at: "2026-12-01T16:30:00Z",
              assigned_by: coordinatorActor,
            },
          ],
        }),
      ),
    ).toBeUndefined();

    // Human-created issue or task does not render a specialist delegation chip.
    expect(
      delegatedSpecialistAgent(makeWorkItem({ created_by: humanActor })),
    ).toBeUndefined();
    expect(
      delegatedSpecialistAgent(makeWorkItem({ kind: "issue" })),
    ).toBeUndefined();
  });

  it("renders specialist badge on board cards, list rows, and detail drawer header in EN and zh-CN", async () => {
    const delegated = makeWorkItem();
    const selfTask = makeWorkItem({
      assignees: [
        {
          actor: coordinatorActor,
          assigned_at: "2026-12-01T16:30:00Z",
          assigned_by: coordinatorActor,
        },
      ],
      id: "wi-self-2",
      number: 43,
      title: "Coordinator own sweep",
    });

    const runtime = createTestTeamHubRuntime();
    runtime.seed.workItems = [delegated, selfTask];

    renderDashboard(
      runtime,
      "/t/tenant-northstar/dashboard/wi-delegated-1?view=board",
    );

    const delegatedCard = await waitFor(() => {
      const card = document.querySelector<HTMLAnchorElement>(
        'a[data-work-item-id="wi-delegated-1"]',
      );
      if (!card) throw new Error("Delegated card not found");
      return card;
    });
    expect(
      within(delegatedCard).getByText(
        "Executing Agent: LingerX Security Auditor",
      ),
    ).toBeVisible();

    const selfCard = document.querySelector<HTMLAnchorElement>(
      'a[data-work-item-id="wi-self-2"]',
    )!;
    expect(selfCard).not.toBeNull();
    expect(
      within(selfCard).queryByText(/Executing Agent:/),
    ).not.toBeInTheDocument();

    const drawer = screen.getByRole("complementary", {
      name: "Work Item details",
    });
    const drawerHeader = drawer.querySelector("header")!;
    expect(
      within(drawerHeader).getByText(
        "Executing Agent: LingerX Security Auditor",
      ),
    ).toBeVisible();
    expect(
      within(drawerHeader).getByTitle(
        "Delegated by Command Center to LingerX Security Auditor",
      ),
    ).toBeVisible();
  });

  it("renders zh-CN specialist badge on list rows and detail drawer header", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const delegated = makeWorkItem();

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemListView
              focusedCardRef={vi.fn()}
              items={[delegated]}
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
            <WorkItemDetailDrawer
              item={delegated}
              onClose={vi.fn()}
              originRoomLabel="All Hands"
              rooms={[]}
              statusBadge={<span>In progress</span>}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const expectedLabel = zhCN.workItems.executingAgent.replace(
      "{name}",
      "LingerX Security Auditor",
    );
    const expectedTitle = zhCN.workItems.delegatedSpecialistTitle
      .replace("{coordinator}", "Command Center")
      .replace("{specialist}", "LingerX Security Auditor");

    const badges = screen.getAllByText(expectedLabel);
    expect(badges).toHaveLength(2);
    expect(screen.getAllByTitle(expectedTitle)).toHaveLength(2);
  });
});
