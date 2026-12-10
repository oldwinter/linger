import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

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

describe("Dashboard left view and filter sidebar", () => {
  beforeEach(() => {
    window.localStorage.clear();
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
      name: "Dashboard sidebar",
    });
    expect(sidebar).toBeVisible();
    expect(
      screen.getByRole("separator", { name: "Resize Dashboard sidebar" }),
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
      within(sidebar).getByRole("button", { name: "Hide Dashboard sidebar" }),
    );
    expect(
      screen.queryByRole("complementary", { name: "Dashboard sidebar" }),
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

    fireEvent.click(
      screen.getByRole("button", { name: "Show Dashboard sidebar" }),
    );
    expect(
      screen.getByRole("complementary", { name: "Dashboard sidebar" }),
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
      name: "Dashboard sidebar",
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
});
