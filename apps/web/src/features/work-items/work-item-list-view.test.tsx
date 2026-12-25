import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WorkItemDetailDrawer } from "./work-item-detail-drawer";
import { WorkItemListView } from "./work-item-list-view";

const originalMatchMedia = window.matchMedia;

function mockMatchMedia(predicate: (query: string) => boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: predicate(query),
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

afterEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: originalMatchMedia,
  });
});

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

  it("renders stacked compact cards on < sm mobile viewports and opens peek on tap", () => {
    mockMatchMedia((query) => query.includes("639.98px"));
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const onPeek = vi.fn();
    const item: TeamHubWorkItem = {
      assignees: [
        {
          actor: human,
          assigned_at: "2026-12-01T16:30:00Z",
          assigned_by: human,
        },
      ],
      created_at: "2026-12-01T16:30:00Z",
      created_by: human,
      description: "Verify stacked mobile cards",
      explicit_access_grants: [],
      id: "wi-mobile-card-1",
      kind: "issue",
      number: 42,
      origin_room_id: "room-all",
      priority: "high",
      referenced_actors: [],
      state: "open",
      tenant_id: "tenant-northstar",
      title: "Mobile stacked card title with zero narrow vertical wrap",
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
              onPeek={onPeek}
              originRoomLabel={() => "All Hands"}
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
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const mobileList = screen.getByTestId("work-items-mobile-cards");
    expect(mobileList).toHaveClass("sm:hidden");
    expect(screen.queryByRole("table", { name: "Work Items list" })).toBeNull();

    const titleLink = within(mobileList).getByRole("link", {
      name: "Mobile stacked card title with zero narrow vertical wrap",
    });
    expect(titleLink).toHaveClass("[overflow-wrap:anywhere]");
    expect(within(mobileList).getByText("#42")).toBeInTheDocument();
    expect(within(mobileList).getByText("High")).toBeInTheDocument();

    fireEvent.click(titleLink);
    expect(onPeek).toHaveBeenCalledWith(item, titleLink);
  });
});

describe("WorkItemDetailDrawer < lg overlay ergonomics", () => {
  it("renders a full-viewport overlay, traps Tab/Shift+Tab, closes on Escape, and restores opener focus via microtask", async () => {
    mockMatchMedia((query) => query.includes("1023.98px"));
    const runtime = createTestTeamHubRuntime();
    const human = runtime.seed.identity.actors[0]!;
    const item: TeamHubWorkItem = {
      assignees: [],
      created_at: "2026-12-01T16:30:00Z",
      created_by: human,
      description: "Full viewport drawer body",
      explicit_access_grants: [],
      id: "wi-overlay-1",
      kind: "task",
      number: 99,
      origin_room_id: "room-all",
      priority: "medium",
      referenced_actors: [],
      state: "in_progress",
      tenant_id: "tenant-northstar",
      title: "Mobile overlay focus trap test",
      updated_at: "2026-12-01T16:30:00Z",
      updated_by: human,
      version: 1,
    };

    const trigger = document.createElement("button");
    trigger.textContent = "Open item";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const onClose = vi.fn();
    const { unmount } = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemDetailDrawer
              item={item}
              onClose={onClose}
              originRoomLabel="All Hands"
              rooms={[]}
              statusBadge={<span>In progress</span>}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const drawer = screen.getByRole("dialog", { name: "Work Item details" });
    expect(drawer).toHaveAttribute("aria-modal", "true");
    expect(drawer).toHaveClass(
      "fixed",
      "inset-0",
      "z-40",
      "lg:static",
      "lg:inset-auto",
      "lg:z-auto",
    );
    expect(drawer.contains(document.activeElement)).toBe(true);

    // Tab wraps from last focusable back to first focusable inside drawer.
    const focusables = Array.from(
      drawer.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    expect(focusables.length).toBeGreaterThan(1);
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;

    last.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    // Shift+Tab from the root drawer container (tabIndex={-1}) must wrap to last without escaping.
    drawer.focus();
    expect(document.activeElement).toBe(drawer);
    const rootShiftTab = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Tab",
      shiftKey: true,
    });
    window.dispatchEvent(rootShiftTab);
    expect(rootShiftTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    unmount();
    await Promise.resolve();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
