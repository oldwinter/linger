import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { dashboardDisplayColumnFor } from "./work-item-transitions";
import {
  WORK_ITEM_VIEW_MODE_STORAGE_KEY,
  writeStoredWorkItemViewMode,
} from "./work-item-view-mode";
import { defaultMobileBoardColumn, WorkItemsPage } from "./work-items-page";

const download = vi.hoisted(() => ({ triggerArtifactDownload: vi.fn() }));

vi.mock(
  "@/features/rooms/files/artifact-preview-loader",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/rooms/files/artifact-preview-loader")
    >()),
    triggerArtifactDownload: download.triggerArtifactDownload,
  }),
);

function LocationProbe() {
  const location = useLocation();
  return (
    <span data-testid="location">
      {location.pathname}
      {location.search}
    </span>
  );
}

function renderDashboard(
  runtime: TestTeamHubRuntime,
  initialEntry = "/t/tenant-northstar/dashboard",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>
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
            <LocationProbe />
          </Suspense>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function makeExecution(
  status: NonNullable<TeamHubWorkItem["task_execution"]>["status"],
): NonNullable<TeamHubWorkItem["task_execution"]> {
  return {
    control_revision: 1,
    control_settled_revision: 1,
    desired_control: "run",
    execution_revision: 1,
    execution_updated_at: "2026-08-01T00:00:00Z",
    generation: 1,
    pending_control: false,
    status,
  };
}

function makeItem(
  actor: TeamHubWorkItem["created_by"],
  override: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assignees: [],
    created_at: "2026-08-01T00:00:00Z",
    created_by: actor,
    description: "Details",
    explicit_access_grants: [],
    id: "wi-1",
    kind: "issue",
    number: 1,
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-northstar",
    title: "Work item",
    updated_at: "2026-08-01T00:00:00Z",
    updated_by: actor,
    version: 1,
    ...override,
  };
}

function makeCompletedBatch(
  actor: TeamHubWorkItem["created_by"],
  count: number,
): TeamHubWorkItem[] {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    const minute = String(index % 60).padStart(2, "0");
    const hour = String(Math.floor(index / 60)).padStart(2, "0");
    return makeItem(actor, {
      id: `wi-done-${number}`,
      kind: "task",
      number: 100 + number,
      resolution: "completed",
      state: "resolved",
      title: `Completed delivery ${number}`,
      updated_at: `2026-08-01T${hour}:${minute}:00Z`,
    });
  });
}

describe("Dashboard sparse-column redesign and waiting semantics", () => {
  beforeEach(() => {
    download.triggerArtifactDownload.mockReset();
    globalThis.localStorage?.clear();
  });

  afterEach(() => {
    globalThis.localStorage?.clear();
    resetLanguageForTest();
  });

  it("handles the 90% common state (0/0/2/45) cleanly in both Grouped Focus List and Adaptive Auto-Rail Board", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    runtime.seed.workItems = [
      makeItem(human, {
        id: "wi-run-1",
        kind: "task",
        number: 201,
        state: "in_progress",
        task_execution: makeExecution("running"),
        title: "Investigate sparse board layout",
        updated_at: "2026-08-02T10:00:00Z",
      }),
      makeItem(human, {
        id: "wi-run-2",
        kind: "task",
        number: 202,
        state: "in_progress",
        task_execution: makeExecution("failed"),
        title: "Sync weekly archive",
        updated_at: "2026-08-02T09:00:00Z",
      }),
      ...makeCompletedBatch(human, 45),
    ];

    renderDashboard(runtime);

    expect(
      await screen.findByText("Investigate sparse board layout"),
    ).toBeVisible();

    // Default List view hides 0-count Waiting and Todo groups from the table body.
    const table = screen.getByRole("table", { name: "Work Items list" });
    expect(
      table.querySelector('[data-status-group="in-progress"]'),
    ).not.toBeNull();
    expect(table.querySelector('[data-status-group="waiting"]')).toBeNull();
    expect(table.querySelector('[data-status-group="todo"]')).toBeNull();

    // Status overview strip surfaces all active counts including zeros + quick-create.
    const overview = screen.getByTestId("dashboard-status-overview");
    expect(
      overview.querySelector('[data-status-chip="in-progress"]'),
    ).toHaveTextContent("In progress2");
    expect(
      overview.querySelector('[data-status-chip="waiting"]'),
    ).toHaveTextContent("Waiting0");
    expect(
      overview.querySelector('[data-status-chip="todo"]'),
    ).toHaveTextContent("Todo0");

    // Quick-create (+) on status strip opens WorkItemCreateDialog.
    fireEvent.click(
      within(overview).getByRole("button", { name: "New issue in Todo" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "New issue" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    // Recently completed preview shows latest 5 of 45 and can collapse or jump to Completed.
    const recent = screen.getByTestId("recently-completed-preview");
    expect(within(recent).getByText("Latest 5 of 45")).toBeVisible();
    expect(within(recent).getByText("Completed delivery 45")).toBeVisible();
    expect(within(recent).queryByText("Completed delivery 40")).toBeNull();

    // Switch to Board view: empty Todo & Waiting auto-collapse into 48px rails,
    // while the single wide In progress column switches to multi-column card grid.
    fireEvent.click(screen.getByRole("button", { name: "Board" }));
    const grid = document.querySelector<HTMLElement>(".work-items-board-grid");
    expect(grid?.style.getPropertyValue("--board-cols")).toBe(
      "48px minmax(300px, 1fr) 48px",
    );

    const todoRail = screen.getByRole("region", { name: "Todo" });
    const waitingRail = screen.getByRole("region", { name: "Waiting" });
    const inProgressColumn = screen.getByRole("region", {
      name: "In progress",
    });
    expect(todoRail).toHaveAttribute("data-collapsed-rail", "true");
    expect(waitingRail).toHaveAttribute("data-collapsed-rail", "true");
    expect(inProgressColumn).not.toHaveAttribute("data-collapsed-rail");
    expect(
      inProgressColumn.querySelector(".work-item-column-cards"),
    ).toHaveAttribute("data-wide", "true");

    // Kanban cards render ExecutionBadge (running & failed).
    expect(within(inProgressColumn).getByText("Agent running")).toBeVisible();
    expect(within(inProgressColumn).getByText("Agent failed")).toBeVisible();

    // Narrow-screen mobile tabs default to populated In progress (never empty Todo).
    const mobileTabs = screen.getByRole("tablist", { name: "Board columns" });
    expect(
      within(mobileTabs).getByRole("tab", { name: /In progress.*\(2\)/ }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      within(mobileTabs).getByRole("tab", { name: /Todo.*\(0\)/ }),
    ).toHaveAttribute("aria-selected", "false");
  });

  it("handles the calm state (0/0/0/45) with zero-dead-end Completed ledger in List and wide Done grid in All Board", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    runtime.seed.workItems = makeCompletedBatch(human, 45);

    renderDashboard(runtime);

    // Calm banner + Completed ledger appear directly under Active in List view.
    const calmBanner = await screen.findByTestId("dashboard-calm-banner");
    expect(calmBanner).toHaveTextContent("All clear — no active work items");
    expect(
      within(calmBanner).getByRole("button", { name: "New issue" }),
    ).toBeVisible();
    expect(
      within(calmBanner).getByRole("button", {
        name: "Archive completed (45)",
      }),
    ).toBeVisible();

    const table = screen.getByRole("table", { name: "Work Items list" });
    expect(within(table).getByText("Completed delivery 45")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Show more (20)" }),
    ).toBeVisible();

    // Switching to Board in Active calm state avoids 3 empty rails and offers View completed + New issue.
    fireEvent.click(screen.getByRole("button", { name: "Board" }));
    expect(screen.getByText("No active items")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "View completed (45)" }),
    ).toBeVisible();

    // All tab in Board collapses all 4 empty columns and expands Done into a multi-column card grid.
    fireEvent.click(screen.getByRole("tab", { name: /^All/ }));
    const grid = document.querySelector<HTMLElement>(".work-items-board-grid");
    expect(grid?.style.getPropertyValue("--board-cols")).toBe(
      "48px 48px 48px minmax(300px, 1fr) 48px",
    );
    const doneColumn = screen.getByRole("region", { name: "Done" });
    expect(doneColumn.querySelector(".work-item-column-cards")).toHaveAttribute(
      "data-wide",
      "true",
    );
  });

  it("unifies waiting_for_approval into Waiting across List, Board, CSV, and Markdown in waiting burst (0/2/3/45)", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const approvalTask = makeItem(human, {
      id: "wi-approval",
      kind: "task",
      number: 301,
      priority: "urgent",
      state: "in_progress",
      task_execution: makeExecution("waiting_for_approval"),
      title: "Publish release changelog",
      updated_at: "2026-08-03T12:00:00Z",
    });
    const externalWaiting = makeItem(human, {
      id: "wi-ext-wait",
      kind: "issue",
      number: 302,
      priority: "high",
      state: "waiting",
      title: "Wait for CI checks",
      updated_at: "2026-08-03T11:00:00Z",
      wait_reason: "Pending PR #476 CI",
    });
    const runningTasks = [1, 2, 3].map((i) =>
      makeItem(human, {
        id: `wi-prog-${i}`,
        kind: "task",
        number: 310 + i,
        state: "in_progress",
        task_execution: makeExecution(i === 3 ? "canceled" : "running"),
        title: `Active task ${i}`,
        updated_at: `2026-08-03T10:0${i}:00Z`,
      }),
    );

    expect(dashboardDisplayColumnFor(approvalTask)).toBe("waiting");
    expect(dashboardDisplayColumnFor(externalWaiting)).toBe("waiting");
    expect(dashboardDisplayColumnFor(runningTasks[0]!)).toBe("in-progress");

    runtime.seed.workItems = [
      approvalTask,
      externalWaiting,
      ...runningTasks,
      ...makeCompletedBatch(human, 45),
    ];

    renderDashboard(runtime);

    // Waiting group is pinned first in List view and contains both approvalTask and externalWaiting.
    const table = await screen.findByRole("table", { name: "Work Items list" });
    const groupOrder = Array.from(
      table.querySelectorAll<HTMLElement>("tbody[data-status-group]"),
    ).map((body) => body.dataset.statusGroup);
    expect(groupOrder).toEqual(["waiting", "in-progress"]);

    const waitingBody = table.querySelector<HTMLElement>(
      'tbody[data-status-group="waiting"]',
    )!;
    expect(
      within(waitingBody).getByText("Publish release changelog"),
    ).toBeVisible();
    expect(within(waitingBody).getByText("Waiting for approval")).toBeVisible();
    expect(within(waitingBody).getByText("Wait for CI checks")).toBeVisible();
    expect(within(waitingBody).getByText("Pending PR #476 CI")).toBeVisible();

    // CSV & Markdown export place waiting_for_approval under Waiting cleanly.
    const writeText = vi.fn<(text: string) => Promise<void>>(
      async () => undefined,
    );
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
    fireEvent.click(screen.getByRole("button", { name: "Export & share" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Copy board as Markdown" }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    const markdown = writeText.mock.calls[0]?.[0] ?? "";
    expect(markdown).toContain("## Waiting\n- [Publish release changelog]");
    expect(markdown).toContain("Waiting for approval");

    fireEvent.click(screen.getByRole("button", { name: "Export & share" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Export CSV" }));
    expect(download.triggerArtifactDownload).toHaveBeenCalledOnce();
    const [blob] = download.triggerArtifactDownload.mock.calls[0] as [
      Blob,
      string,
    ];
    const csv = await blob.text();
    expect(csv).toContain("Publish release changelog,Waiting,Urgent");

    // Board view: Todo collapses to 48px rail while In progress & Waiting share remaining width.
    fireEvent.click(screen.getByRole("button", { name: "Board" }));
    const grid = document.querySelector<HTMLElement>(".work-items-board-grid");
    expect(grid?.style.getPropertyValue("--board-cols")).toBe(
      "48px minmax(300px, 1fr) minmax(300px, 1fr)",
    );
    const waitingColumn = screen.getByRole("region", { name: "Waiting" });
    expect(
      within(waitingColumn).getByText("Publish release changelog"),
    ).toBeVisible();
    expect(
      within(waitingColumn).getByText("Waiting for approval"),
    ).toBeVisible();
    expect(within(waitingColumn).getByText("Wait for CI checks")).toBeVisible();

    const inProgressColumn = screen.getByRole("region", {
      name: "In progress",
    });
    expect(within(inProgressColumn).getByText("Agent canceled")).toBeVisible();
    expect(
      within(inProgressColumn).queryByText("Publish release changelog"),
    ).toBeNull();
  });

  it("handles the full PM state (4/2/3/45) with all 3 active groups/columns populated", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const todoItems = [1, 2, 3, 4].map((i) =>
      makeItem(human, { id: `wi-todo-${i}`, number: i, title: `Todo ${i}` }),
    );
    const waitingItems = [1, 2].map((i) =>
      makeItem(human, {
        id: `wi-wait-${i}`,
        number: 10 + i,
        state: "waiting",
        title: `Waiting ${i}`,
      }),
    );
    const progressItems = [1, 2, 3].map((i) =>
      makeItem(human, {
        id: `wi-ip-${i}`,
        number: 20 + i,
        state: "in_progress",
        title: `Progress ${i}`,
      }),
    );
    runtime.seed.workItems = [
      ...todoItems,
      ...waitingItems,
      ...progressItems,
      ...makeCompletedBatch(human, 45),
    ];

    renderDashboard(runtime);
    const table = await screen.findByRole("table", { name: "Work Items list" });
    const groupOrder = Array.from(
      table.querySelectorAll<HTMLElement>("tbody[data-status-group]"),
    ).map((body) => body.dataset.statusGroup);
    expect(groupOrder).toEqual(["waiting", "in-progress", "todo"]);

    fireEvent.click(screen.getByRole("button", { name: "Board" }));
    const grid = document.querySelector<HTMLElement>(".work-items-board-grid");
    expect(grid?.style.getPropertyValue("--board-cols")).toBe(
      "minmax(300px, 1fr) minmax(300px, 1fr) minmax(300px, 1fr)",
    );
    expect(
      screen
        .getByRole("region", { name: "In progress" })
        .querySelector(".work-item-column-cards"),
    ).not.toHaveAttribute("data-wide");
  });

  it("supports pinning collapsed rails, Todo quick-create, manual drop onto collapsed rail, and blocks managed tasks on todo/waiting rails", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const manualIssue = makeItem(human, {
      id: "wi-manual",
      kind: "issue",
      number: 50,
      state: "in_progress",
      title: "Manual in-progress issue",
      version: 1,
    });
    const managedStoppedTask = makeItem(human, {
      id: "wi-managed-failed",
      kind: "task",
      number: 51,
      state: "in_progress",
      task_execution: makeExecution("failed"),
      title: "Failed managed task",
      version: 1,
    });
    runtime.seed.workItems = [manualIssue, managedStoppedTask];

    const transitions: unknown[] = [];
    runtime.server.on(
      "POST",
      "/v0/work-items/{workItemId}/transitions",
      ({ body, params }) => {
        transitions.push({ body, id: params.workItemId });
        const payload = body as { state: TeamHubWorkItem["state"] };
        const updated = {
          ...manualIssue,
          state: payload.state,
          version: manualIssue.version + 1,
        };
        runtime.seed.workItems = [updated, managedStoppedTask];
        return updated;
      },
    );

    renderDashboard(runtime, "/t/tenant-northstar/dashboard?view=board");
    await screen.findByText("Manual in-progress issue");

    // Pin Todo rail open, verify collapse back to rail, and open quick-create dialog from rail.
    const todoRail = screen.getByRole("region", { name: "Todo" });
    expect(todoRail).toHaveAttribute("data-collapsed-rail", "true");
    fireEvent.click(
      within(todoRail).getByRole("button", { name: "New issue in Todo" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "New issue" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    fireEvent.click(
      within(todoRail).getByRole("button", {
        name: "Expand Todo column (0)",
      }),
    );
    expect(screen.getByRole("region", { name: "Todo" })).not.toHaveAttribute(
      "data-collapsed-rail",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Collapse Todo column" }),
    );
    expect(screen.getByRole("region", { name: "Todo" })).toHaveAttribute(
      "data-collapsed-rail",
      "true",
    );

    // Dragging a non-running managed task leaves Todo & Waiting rails quiet while showing quick resolve bar.
    const managedCard = document.querySelector<HTMLAnchorElement>(
      'a[data-work-item-id="wi-managed-failed"]',
    )!;
    expect(managedCard).not.toBeNull();
    const managedDT = {
      dropEffect: "none",
      effectAllowed: "none",
      getData: vi.fn(() => "wi-managed-failed"),
      setData: vi.fn(),
    };
    fireEvent.dragStart(managedCard, { dataTransfer: managedDT });
    const waitingRail = screen.getByRole("region", { name: "Waiting" });
    expect(waitingRail).not.toHaveAttribute("data-drop-eligible");
    fireEvent.dragOver(waitingRail, { dataTransfer: managedDT });
    expect(waitingRail).not.toHaveAttribute("data-drop-target");
    expect(screen.getByText("Drop here to mark Done")).toBeVisible();
    fireEvent.dragEnd(managedCard);

    // Dragging a manual issue highlights collapsed Waiting rail and drops cleanly.
    const manualCard = document.querySelector<HTMLAnchorElement>(
      'a[data-work-item-id="wi-manual"]',
    )!;
    expect(manualCard).not.toBeNull();
    const manualDT = {
      dropEffect: "none",
      effectAllowed: "none",
      getData: vi.fn(() => "wi-manual"),
      setData: vi.fn(),
    };
    fireEvent.dragStart(manualCard, { dataTransfer: manualDT });
    expect(waitingRail).toHaveAttribute("data-drop-eligible", "true");
    fireEvent.dragOver(waitingRail, { dataTransfer: manualDT });
    expect(waitingRail).toHaveAttribute("data-drop-target", "true");
    fireEvent.drop(waitingRail, { dataTransfer: manualDT });
    fireEvent.dragEnd(manualCard);

    await waitFor(() =>
      expect(transitions).toEqual([
        { body: { expected_version: 1, state: "waiting" }, id: "wi-manual" },
      ]),
    );
  });

  it("persists view preference in localStorage and honors URL ?view= precedence", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    runtime.seed.workItems = [
      makeItem(human, { id: "wi-pref", title: "Preference check" }),
    ];

    const firstRender = renderDashboard(runtime);
    await screen.findByText("Preference check");
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "Board" }));
    expect(
      globalThis.localStorage.getItem(WORK_ITEM_VIEW_MODE_STORAGE_KEY),
    ).toBe("board");
    firstRender.unmount();

    // Remounting without ?view= restores Board from localStorage.
    const secondRender = renderDashboard(
      runtime,
      "/t/tenant-northstar/dashboard",
    );
    await screen.findByText("Preference check");
    expect(screen.getByRole("button", { name: "Board" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    secondRender.unmount();

    // Explicit ?view=list overrides localStorage ("board") and survives filter edits.
    writeStoredWorkItemViewMode("board");
    renderDashboard(runtime, "/t/tenant-northstar/dashboard?view=list");
    await screen.findByText("Preference check");
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Filter by title" }),
      { target: { value: "Preference" } },
    );
    expect(screen.getByTestId("location")).toHaveTextContent("view=list");
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("supports ?state= URL backwards compatibility, drawer-compact List mode, defaultMobileBoardColumn, and zh-CN disambiguation", async () => {
    expect(
      defaultMobileBoardColumn([
        { column: { id: "todo", label: {} as never }, totalCount: 0 },
        { column: { id: "in-progress", label: {} as never }, totalCount: 2 },
        { column: { id: "waiting", label: {} as never }, totalCount: 0 },
      ]),
    ).toBe("in-progress");
    expect(
      defaultMobileBoardColumn([
        { column: { id: "todo", label: {} as never }, totalCount: 0 },
        { column: { id: "in-progress", label: {} as never }, totalCount: 3 },
        { column: { id: "waiting", label: {} as never }, totalCount: 2 },
      ]),
    ).toBe("waiting");
    expect(
      defaultMobileBoardColumn([
        { column: { id: "todo", label: {} as never }, totalCount: 2 },
        { column: { id: "in-progress", label: {} as never }, totalCount: 0 },
        { column: { id: "waiting", label: {} as never }, totalCount: 0 },
      ]),
    ).toBe("todo");

    expect(zhCN.workItemsView.scopeActive).toBe("\u6d3b\u8dc3");
    expect(zhCN.workItems.columnInProgress).toBe("\u8fdb\u884c\u4e2d");

    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    runtime.seed.workItems = [
      makeItem(human, {
        id: "wi-state-wait",
        state: "waiting",
        title: "Waiting via URL",
      }),
      makeItem(human, {
        id: "wi-state-open",
        state: "open",
        title: "Open issue",
      }),
    ];

    const first = renderDashboard(
      runtime,
      "/t/tenant-northstar/dashboard?state=waiting",
    );
    expect(await screen.findByText("Waiting via URL")).toBeVisible();
    expect(screen.queryByText("Open issue")).toBeNull();
    const clearStatusChip = screen.getByRole("button", {
      name: "Clear status filter",
    });
    expect(clearStatusChip).toBeVisible();
    fireEvent.click(clearStatusChip);
    expect(await screen.findByText("Open issue")).toBeVisible();
    first.unmount();

    // Drawer open switches List table to compactForDrawer mode (no forced 960px min-width).
    const drawerRender = renderDashboard(
      runtime,
      "/t/tenant-northstar/dashboard/wi-state-wait",
    );
    const table = await screen.findByRole("table", { name: "Work Items list" });
    expect(table).not.toHaveClass("lg:min-w-[960px]");
    expect(
      within(table).getByRole("columnheader", { name: "Origin Room" }),
    ).toHaveClass("hidden", "2xl:table-cell");
    expect(
      within(table).getByRole("columnheader", { name: "Agent execution" }),
    ).toHaveClass("hidden", "2xl:table-cell");
    expect(within(table).queryByText("What happened")).toBeNull();

    // Verify zh-CN renders disambiguated Active tab label cleanly.
    await setLanguage("zh-CN");
    expect(
      screen.getByRole("tab", {
        name: new RegExp(`^${zhCN.workItemsView.scopeActive}`),
      }),
    ).toBeVisible();
    drawerRender.unmount();
    resetLanguageForTest();

    // Collapsing a populated Closed column reclaims horizontal width as a 48px rail.
    const closedItem = makeItem(human, {
      id: "wi-closed-reclaim",
      resolution: "not_planned",
      state: "resolved",
      title: "Retired experiment",
    });
    runtime.seed.workItems = [
      makeItem(human, {
        id: "wi-done-reclaim",
        resolution: "completed",
        state: "resolved",
        title: "Shipped release",
      }),
      closedItem,
    ];
    renderDashboard(
      runtime,
      "/t/tenant-northstar/dashboard?tab=completed&view=board",
    );
    await screen.findByText("Retired experiment");
    const completedGrid = document.querySelector<HTMLElement>(
      ".work-items-board-grid",
    );
    expect(completedGrid?.style.getPropertyValue("--board-cols")).toBe(
      "minmax(300px, 1fr) minmax(300px, 1fr)",
    );
    fireEvent.click(screen.getByRole("button", { name: "Collapse closed" }));
    expect(completedGrid?.style.getPropertyValue("--board-cols")).toBe(
      "minmax(300px, 1fr) 48px",
    );
    expect(screen.getByRole("region", { name: "Closed" })).toHaveAttribute(
      "data-collapsed-rail",
      "true",
    );
  });

  it("renders hierarchy and deliverables in detail drawer and handles WORK_ITEM_HAS_OPEN_WORK on edit save and board drag-to-done", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const item = makeItem(human, {
      child_work_items: [
        {
          id: "wi-sub-guard",
          number: 82,
          state: "in_progress",
          title: "Finish child check",
        },
      ],
      deliverables: [
        {
          kind: "pr",
          label: "PR #924",
          ref: "https://github.com/oldwinter/linger/pull/924",
        },
      ],
      id: "wi-guard-main",
      number: 81,
      parent_work_item: {
        id: "wi-epic-80",
        number: 80,
        state: "in_progress",
        title: "UX Wave 51",
      },
      state: "in_progress",
      title: "Guarded dashboard item",
      version: 1,
    });
    runtime.seed.workItems = [item];

    const transitions: unknown[] = [];
    runtime.server.on(
      "POST",
      "/v0/work-items/{workItemId}/transitions",
      ({ body }) => {
        const payload = body as {
          force?: boolean;
          force_reason?: string;
          resolution?: TeamHubWorkItem["resolution"];
          state: TeamHubWorkItem["state"];
        };
        transitions.push(payload);
        if (payload.state === "resolved" && !payload.force) {
          return new Response(
            JSON.stringify({
              error: {
                code: "WORK_ITEM_HAS_OPEN_WORK",
                details: [
                  {
                    code: "open_child_work_item",
                    field: "children",
                    reason:
                      "#82 Finish child check [in_progress] (wi-sub-guard)",
                  },
                ],
                message: "work item has open work blocking close",
                request_id: "req-drawer-guard",
              },
            }),
            {
              headers: { "Content-Type": "application/json" },
              status: 409,
            },
          );
        }
        const updated: TeamHubWorkItem = {
          ...item,
          resolution: payload.resolution ?? "completed",
          state: payload.state,
          version: item.version + 1,
        };
        runtime.seed.workItems = [updated];
        return updated;
      },
    );

    // 1. Detail drawer: verify hierarchy, deliverables, and Edit form Close Guard -> Force Close.
    const drawerRender = renderDashboard(
      runtime,
      "/t/tenant-northstar/dashboard/wi-guard-main",
    );
    const detail = await screen.findByRole("complementary", {
      name: "Work Item details",
    });
    const hierarchy = within(detail).getByTestId(
      "agent-task-hierarchy-section",
    );
    expect(within(hierarchy).getByText("UX Wave 51")).toBeVisible();
    expect(within(hierarchy).getByText("Finish child check")).toBeVisible();
    expect(
      within(
        within(detail).getByTestId("agent-task-deliverables-section"),
      ).getByText("PR #924"),
    ).toBeVisible();

    fireEvent.click(
      within(detail).getByRole("button", { name: "Edit Work Item" }),
    );
    fireEvent.click(within(detail).getByLabelText("Status"));
    fireEvent.click(await screen.findByRole("option", { name: "Done" }));
    fireEvent.click(within(detail).getByRole("button", { name: "Save" }));

    const drawerBanner = await screen.findByTestId("close-guard-banner");
    expect(drawerBanner).toHaveTextContent("#82 Finish child check");
    fireEvent.click(
      within(drawerBanner).getByRole("button", {
        name: "Force close with reason",
      }),
    );
    fireEvent.change(
      within(drawerBanner).getByLabelText("Force close reason"),
      {
        target: { value: "Force closed from drawer" },
      },
    );
    fireEvent.click(
      within(drawerBanner).getByRole("button", { name: "Confirm force close" }),
    );
    await waitFor(() =>
      expect(transitions).toContainEqual(
        expect.objectContaining({
          force: true,
          force_reason: "Force closed from drawer",
          resolution: "completed",
          state: "resolved",
        }),
      ),
    );
    drawerRender.unmount();

    // 2. Board drag-and-drop onto Done triggers Close Guard banner and Force Close.
    runtime.seed.workItems = [{ ...item, state: "in_progress", version: 3 }];
    transitions.length = 0;
    renderDashboard(
      runtime,
      "/t/tenant-northstar/dashboard?tab=all&view=board",
    );
    const card = await waitFor(() => {
      const next = document.querySelector<HTMLAnchorElement>(
        'a[data-work-item-id="wi-guard-main"]',
      );
      if (!next) throw new Error("Guarded dashboard card not found");
      return next;
    });
    const dt = {
      dropEffect: "none",
      effectAllowed: "none",
      getData: vi.fn(() => "wi-guard-main"),
      setData: vi.fn(),
    };
    const doneColumn = screen.getByRole("region", { name: "Done" });
    fireEvent.dragStart(card, { dataTransfer: dt });
    fireEvent.dragOver(doneColumn, { dataTransfer: dt });
    fireEvent.drop(doneColumn, { dataTransfer: dt });
    fireEvent.dragEnd(card);

    const boardBanner = await screen.findByTestId("close-guard-banner");
    expect(boardBanner).toHaveTextContent("#82 Finish child check");
    fireEvent.click(
      within(boardBanner).getByRole("button", {
        name: "Force close with reason",
      }),
    );
    fireEvent.change(within(boardBanner).getByLabelText("Force close reason"), {
      target: { value: "Force closed from board drag" },
    });
    fireEvent.click(
      within(boardBanner).getByRole("button", { name: "Confirm force close" }),
    );
    await waitFor(() =>
      expect(transitions).toContainEqual(
        expect.objectContaining({
          force: true,
          force_reason: "Force closed from board drag",
          resolution: "completed",
          state: "resolved",
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("close-guard-banner")).toBeNull(),
    );
  });
});
