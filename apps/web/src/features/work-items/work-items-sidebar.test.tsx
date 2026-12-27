import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WorkItemsPage } from "./work-items-page";

function makeItem(
  actor: TeamHubWorkItem["created_by"],
  override: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assignees: [],
    created_at: "2026-08-01T00:00:00Z",
    created_by: actor,
    description: "",
    explicit_access_grants: [],
    id: "wi-1",
    kind: "issue",
    number: 1,
    origin_room_id: "room-all",
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-northstar",
    title: "Draft quarterly roadmap",
    updated_at: "2026-08-01T00:00:00Z",
    updated_by: actor,
    version: 1,
    ...override,
  };
}

const nativeShowModal = HTMLDialogElement.prototype.showModal;
const nativeCloseDialog = HTMLDialogElement.prototype.close;

function LocationProbe() {
  const location = useLocation();
  return (
    <span data-testid="location">
      {location.pathname}
      {location.search}
    </span>
  );
}

function stubMobileViewport() {
  HTMLDialogElement.prototype.showModal = vi.fn(function (
    this: HTMLDialogElement,
  ) {
    this.open = true;
  });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.open = false;
  });
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      addEventListener: () => undefined,
      addListener: () => undefined,
      dispatchEvent: () => false,
      matches: query.includes("width < 48rem"),
      media: query,
      onchange: null,
      removeEventListener: () => undefined,
      removeListener: () => undefined,
    })),
  );
}

describe("Dashboard left view and filter sidebar", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    HTMLDialogElement.prototype.showModal = nativeShowModal;
    HTMLDialogElement.prototype.close = nativeCloseDialog;
    vi.unstubAllGlobals();
  });

  it("renders persistent views, focus, status, and Room filters and supports collapsing", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const items: TeamHubWorkItem[] = [
      makeItem(human, {
        assignees: [
          {
            actor: human,
            assigned_at: "2026-08-01T00:00:00Z",
            assigned_by: human,
          },
        ],
        id: "wi-urgent",
        origin_room_id: "room-gtm-launch",
        priority: "urgent",
        state: "in_progress",
        title: "Ship launch checklist",
      }),
      makeItem(human, {
        id: "wi-waiting",
        origin_room_id: "room-all",
        priority: "low",
        state: "waiting",
        title: "Await design signoff",
      }),
    ];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items,
      next_cursor: null,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/dashboard"]}>
            <Suspense fallback={null}>
              <Routes>
                <Route
                  element={<WorkItemsPage />}
                  path="/t/:tenantId/dashboard"
                />
              </Routes>
            </Suspense>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("Ship launch checklist");
    const sidebar = screen.getByRole("complementary", {
      name: "Tasks sidebar",
    });
    expect(sidebar).toBeVisible();
    expect(
      screen.getByRole("separator", { name: "Resize Tasks sidebar" }),
    ).toBeVisible();
    const focusSection = within(sidebar).getByRole("region", {
      name: "Focus",
    });
    expect(
      await within(focusSection).findByRole("button", {
        name: /Mine.*1/,
      }),
    ).toBeVisible();

    // Filter by status from the sidebar.
    const statusSection = within(sidebar).getByRole("region", {
      name: "Status",
    });
    fireEvent.click(
      within(statusSection).getByRole("button", { name: /Waiting/ }),
    );
    expect(screen.getByText("Await design signoff")).toBeVisible();
    expect(screen.queryByText("Ship launch checklist")).toBeNull();

    // Reset filters from the sidebar header.
    fireEvent.click(within(sidebar).getByRole("button", { name: "Reset" }));
    expect(screen.getByText("Ship launch checklist")).toBeVisible();

    // Collapse and restore the sidebar.
    const scopeTablist = screen.getByRole("tablist", {
      name: "Work Item scope",
    });
    expect(scopeTablist).toHaveClass("md:hidden");
    for (const heading of within(sidebar).getAllByRole("heading", {
      level: 2,
    })) {
      expect(heading).not.toHaveClass("uppercase");
    }

    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Hide Tasks sidebar" }),
    );
    expect(
      screen.queryByRole("complementary", { name: "Tasks sidebar" }),
    ).toBeNull();
    expect(scopeTablist).not.toHaveClass("md:hidden");

    // Scope tabs support WAI-ARIA roving tabIndex and Arrow/Home/End navigation.
    const activeTab = within(scopeTablist).getByRole("tab", {
      name: /^Active/,
    });
    const completedTab = within(scopeTablist).getByRole("tab", {
      name: /^Completed/,
    });
    const allTab = within(scopeTablist).getByRole("tab", { name: /^All/ });
    expect(activeTab).toHaveAttribute("tabindex", "0");
    expect(completedTab).toHaveAttribute("tabindex", "-1");
    expect(allTab).toHaveAttribute("tabindex", "-1");

    activeTab.focus();
    fireEvent.keyDown(activeTab, { key: "ArrowRight" });
    expect(completedTab).toHaveFocus();
    expect(completedTab).toHaveAttribute("aria-selected", "true");
    expect(completedTab).toHaveAttribute("tabindex", "0");

    fireEvent.keyDown(completedTab, { key: "End" });
    expect(allTab).toHaveFocus();
    expect(allTab).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(allTab, { key: "Home" });
    expect(activeTab).toHaveFocus();
    expect(activeTab).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(activeTab, { key: "ArrowLeft" });
    expect(allTab).toHaveFocus();
    expect(allTab).toHaveAttribute("aria-selected", "true");

    fireEvent.click(screen.getByRole("button", { name: "Show Tasks sidebar" }));
    expect(
      screen.getByRole("complementary", { name: "Tasks sidebar" }),
    ).toBeVisible();
    expect(scopeTablist).toHaveClass("md:hidden");
  });

  it("clears status filter atomically when clicking Views (Active / All) and survives null assignee.actor (#740)", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const items: TeamHubWorkItem[] = [
      makeItem(human, {
        id: "wi-open",
        state: "open",
        title: "Open task",
        assignees: [
          {
            actor: null as unknown as TeamHubWorkItem["created_by"],
            assigned_at: "2026-08-01T00:00:00Z",
            assigned_by: human,
          },
        ],
      }),
      makeItem(human, {
        id: "wi-progress",
        state: "in_progress",
        title: "In progress task",
      }),
      makeItem(human, {
        id: "wi-done",
        state: "resolved",
        title: "Resolved task",
      }),
    ];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items,
      next_cursor: null,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/dashboard"]}>
            <Suspense fallback={null}>
              <Routes>
                <Route
                  element={<WorkItemsPage />}
                  path="/t/:tenantId/dashboard"
                />
              </Routes>
            </Suspense>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("Open task");
    const sidebar = screen.getByRole("complementary", {
      name: "Tasks sidebar",
    });
    const statusSection = within(sidebar).getByRole("region", {
      name: "Status",
    });
    const viewsSection = within(sidebar).getByRole("region", {
      name: "Views",
    });

    const todoButton = within(statusSection).getByRole("button", {
      name: /Todo/,
    });
    const activeButton = within(viewsSection).getByRole("button", {
      name: /Active/,
    });
    const allButton = within(viewsSection).getByRole("button", {
      name: /All/,
    });

    // Narrow to "To do" (?state=open).
    fireEvent.click(todoButton);
    expect(todoButton).toHaveAttribute("aria-pressed", "true");
    expect(activeButton).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText("In progress task")).toBeNull();

    // Clicking "Active" must atomically clear state=open and select Active.
    fireEvent.click(activeButton);
    expect(activeButton).toHaveAttribute("aria-pressed", "true");
    expect(todoButton).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("In progress task")).toBeVisible();

    // Narrow to "To do" again, then click "All" -> clears state and shows resolved too.
    fireEvent.click(todoButton);
    expect(todoButton).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(allButton);
    expect(allButton).toHaveAttribute("aria-pressed", "true");
    expect(todoButton).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("Resolved task")).toBeVisible();
  });

  it("opens a mobile Views drawer even with zero items and switches scope and filters cleanly", async () => {
    stubMobileViewport();
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: [],
      next_cursor: null,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/dashboard"]}>
            <Suspense fallback={null}>
              <Routes>
                <Route
                  element={
                    <>
                      <WorkItemsPage />
                      <LocationProbe />
                    </>
                  }
                  path="/t/:tenantId/dashboard"
                />
              </Routes>
            </Suspense>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("No Work Items yet")).toBeVisible();

    // Header keeps a single New issue CTA on mobile (the second one lives inside the empty card).
    const header = screen.getByRole("banner");
    expect(
      within(header).getAllByRole("button", { name: "New issue" }),
    ).toHaveLength(1);

    const viewsTrigger = within(header).getByRole("button", { name: "Views" });
    expect(viewsTrigger).toHaveClass("md:hidden");
    expect(viewsTrigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("mobile-views-active-dot")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Tasks sidebar" })).toBeNull();

    // Open mobile drawer and switch to Completed scope even when items.length === 0.
    fireEvent.click(viewsTrigger);
    const drawer = screen.getByRole("dialog", { name: "Tasks sidebar" });
    expect(drawer).toBeVisible();
    expect(viewsTrigger).toHaveAttribute("aria-expanded", "true");

    const viewsSection = within(drawer).getByRole("region", { name: "Views" });
    fireEvent.click(
      within(viewsSection).getByRole("button", { name: /Completed/ }),
    );
    expect(screen.queryByRole("dialog", { name: "Tasks sidebar" })).toBeNull();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/dashboard?tab=completed",
    );
    expect(screen.getByTestId("mobile-views-active-dot")).toBeVisible();

    // Reopen drawer and select a Focus filter ("Waiting for approval").
    fireEvent.click(viewsTrigger);
    const reopenedDrawer = screen.getByRole("dialog", {
      name: "Tasks sidebar",
    });
    const focusSection = within(reopenedDrawer).getByRole("region", {
      name: "Focus",
    });
    fireEvent.click(
      within(focusSection).getByRole("button", {
        name: /Waiting for approval/,
      }),
    );
    expect(screen.queryByRole("dialog", { name: "Tasks sidebar" })).toBeNull();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "execution=waiting_for_approval",
    );
  });

  it("opens the mobile Views drawer even if desktop sidebar was collapsed and applies status filters", async () => {
    stubMobileViewport();
    window.localStorage.setItem(
      "linger:secondary-sidebar-collapsed:tenant-northstar:dashboard",
      "1",
    );
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: [
        makeItem(human, {
          id: "wi-waiting-mobile",
          state: "waiting",
          title: "Mobile waiting item",
        }),
        makeItem(human, {
          id: "wi-open-mobile",
          state: "open",
          title: "Mobile open item",
        }),
      ],
      next_cursor: null,
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/dashboard"]}>
            <Suspense fallback={null}>
              <Routes>
                <Route
                  element={<WorkItemsPage />}
                  path="/t/:tenantId/dashboard"
                />
              </Routes>
            </Suspense>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Mobile waiting item")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "New issue" })).toHaveLength(
      1,
    );

    const viewsTrigger = screen.getByRole("button", { name: "Views" });
    fireEvent.click(viewsTrigger);
    const drawer = screen.getByRole("dialog", { name: "Tasks sidebar" });
    const statusSection = within(drawer).getByRole("region", {
      name: "Status",
    });
    fireEvent.click(
      within(statusSection).getByRole("button", { name: /Waiting/ }),
    );

    expect(screen.queryByRole("dialog", { name: "Tasks sidebar" })).toBeNull();
    expect(screen.getByText("Mobile waiting item")).toBeVisible();
    expect(screen.queryByText("Mobile open item")).toBeNull();
    expect(screen.getByTestId("mobile-views-active-dot")).toBeVisible();
  });

  it("hides engineering-only controls (TaskTerminalButton, export menu, execution filter, agent focus rows, and redundant Row 3 strip) in Everyday Mode", async () => {
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const item = makeItem(human, {
      id: "wi-everyday-1",
      kind: "task",
      state: "in_progress",
      task_execution: {
        control_revision: 1,
        control_settled_revision: 1,
        desired_control: "run",
        execution_revision: 1,
        execution_updated_at: "2026-08-01T00:00:00Z",
        generation: 1,
        pending_control: false,
        status: "running",
      },
      title: "Everyday clean task",
    });
    runtime.seed.workItems = [item];

    const modeValue = {
      ComposerTools: () => null,
      Invitation: () => null,
      busy: false,
      choose: vi.fn(),
      completed: vi.fn(),
      createRoom: vi.fn(),
      direct: true,
      explore: vi.fn(),
      inChat: false,
      invitation: undefined,
      invite: vi.fn(),
      markExplored: vi.fn(),
      openActions: vi.fn(),
      openSearch: vi.fn(),
      openSettings: vi.fn(),
      pending: 0,
      preview: false,
      reason: undefined,
      request: undefined,
      returnToChat: vi.fn(),
      rooms: [],
      setRequest: vi.fn(),
      showExplore: false,
      simple: true,
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext value={modeValue}>
            <MemoryRouter
              initialEntries={["/t/tenant-northstar/dashboard/wi-everyday-1"]}
            >
              <Suspense fallback={null}>
                <Routes>
                  <Route
                    element={<WorkItemsPage />}
                    path="/t/:tenantId/dashboard/:workItemId"
                  />
                </Routes>
              </Suspense>
            </MemoryRouter>
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const detail = await screen.findByRole("complementary", {
      name: "Work Item details",
    });
    expect(
      within(detail).getByRole("heading", { name: "Everyday clean task" }),
    ).toBeVisible();
    // Herdr task terminal button is hidden in Everyday Mode.
    expect(
      within(detail).queryByRole("button", { name: /Open task terminal/i }),
    ).toBeNull();
    // Redundant Row 3 status overview strip is omitted when the left sidebar is open.
    expect(screen.queryByTestId("dashboard-status-overview")).toBeNull();
    // Execution filter and export menu are hidden in Everyday Mode.
    expect(screen.queryByRole("combobox", { name: "Execution" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Export & share/i }),
    ).toBeNull();
    // Engineering sidebar execution focus rows are hidden in Everyday Mode.
    const sidebar = screen.getByRole("complementary", {
      name: "Tasks sidebar",
    });
    expect(
      within(sidebar).queryByRole("button", { name: /Agent running/i }),
    ).toBeNull();
    expect(
      within(sidebar).queryByRole("button", { name: /Agent failed/i }),
    ).toBeNull();
    expect(
      within(sidebar).getByRole("button", { name: /Mine/i }),
    ).toBeVisible();
  });
});
