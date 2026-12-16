import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, useState } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { tenantWorkItemTargetQueryKey } from "@/features/work-items/work-item-queries";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  DirectRoomWorkItemInspector,
  workItemStatusBadgeClassName,
  workItemStatusTone,
} from "./direct-room-work-item-inspector";
import {
  createTestTeamHubRuntime,
  testQueryClient,
} from "./room-chat.fixtures";

function makeIssue(overrides: Partial<TeamHubWorkItem> = {}): TeamHubWorkItem {
  const actor = {
    display_name: "Jenny",
    id: "actor-jenny",
    kind: "human" as const,
    tenant_id: "tenant-northstar",
  };
  return {
    assigned_externally: false,
    assignees: [],
    created_at: "2026-12-09T09:00:00Z",
    created_by: actor,
    description: "Investigate WebSocket reconnect jitter under packet loss.",
    explicit_access_grants: [],
    id: "workitem-issue-a11y",
    kind: "issue",
    number: 18,
    origin_room_id: "room-all",
    origin_room_name: "Architecture Review",
    priority: "high",
    referenced_actors: [],
    state: "waiting",
    tenant_id: "tenant-northstar",
    title: "Investigate WebSocket reconnect jitter",
    updated_at: "2026-12-09T09:30:00Z",
    updated_by: actor,
    version: 1,
    ...overrides,
  };
}

describe("DirectRoomWorkItemInspector", () => {
  it("maps every Work Item status to a Town neutral .town-badge class instead of pastel rainbow fills", () => {
    expect(workItemStatusTone("running")).toBe("info");
    expect(workItemStatusTone("in_progress")).toBe("info");
    expect(workItemStatusTone("waiting_for_approval")).toBe("warning");
    expect(workItemStatusTone("waiting")).toBe("warning");
    expect(workItemStatusTone("completed")).toBe("success");
    expect(workItemStatusTone("failed")).toBe("danger");
    expect(workItemStatusTone("canceled")).toBe("neutral");
    expect(workItemStatusTone("open")).toBe("neutral");

    for (const status of [
      "running",
      "waiting_for_approval",
      "in_progress",
      "waiting",
      "completed",
      "failed",
      "canceled",
      "open",
    ] as const) {
      const cls = workItemStatusBadgeClassName(status);
      expect(cls).toBe(`town-badge town-badge-${workItemStatusTone(status)}`);
      expect(cls).not.toContain("dark:");
    }
  });

  it("exposes dialog a11y, uses Town overlay & StatusPill tokens, traps Tab focus, and restores focus on close", async () => {
    const runtime = createTestTeamHubRuntime();
    const issue = makeIssue();
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => issue)
      .on("GET", "/v0/work-items/{workItemId}/comments", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }));

    const queryClient = testQueryClient();

    function Harness() {
      const [item, setItem] = useState<TeamHubWorkItem | null>(null);
      return (
        <StrictMode>
          <TeamHubRuntimeProvider runtime={runtime}>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter>
                <button onClick={() => setItem(issue)} type="button">
                  Inspect issue
                </button>
                <DirectRoomWorkItemInspector
                  currentActorId="actor-jenny"
                  item={item}
                  onClose={() => setItem(null)}
                  roomId="room-dm-codex"
                  tenantId="tenant-northstar"
                />
              </MemoryRouter>
            </QueryClientProvider>
          </TeamHubRuntimeProvider>
        </StrictMode>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Inspect issue" });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", {
      name: "Investigate WebSocket reconnect jitter",
    });
    expect(dialog).toHaveAttribute("aria-modal", "true");

    expect(trigger.closest("[inert]")).not.toBeNull();
    expect(dialog.closest("[inert]")).toBeNull();
    const overlay = screen.getByTestId("direct-room-work-item-drawer-overlay");
    const backdropButton = within(overlay).getByRole("button", {
      name: "Close",
    });
    expect(overlay).toHaveClass("bg-black/15");
    expect(backdropButton).toHaveClass(
      "bg-(--app-overlay)",
      "backdrop-blur-sm",
    );

    // Wait for the lazy WorkItemDetailDrawer to mount inside the dialog.
    const aside = await within(dialog).findByRole(
      "complementary",
      { name: "Work Item details" },
      { timeout: 10_000 },
    );
    expect(aside).toBeVisible();

    // Status pill renders Town neutral .town-badge styling.
    const statusPill = within(dialog).getByText("Waiting");
    expect(statusPill).toHaveClass("town-badge", "town-badge-warning");

    // Tab and Shift+Tab wrap strictly between the first and last focusable controls inside the dialog.
    const focusables = [
      ...dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), input:not([disabled]):not([type="hidden"]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
      ),
    ];
    expect(focusables.length).toBeGreaterThanOrEqual(2);
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;

    first.focus();
    expect(first).toHaveFocus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();

    fireEvent.keyDown(window, { key: "Tab" });
    expect(first).toHaveFocus();

    // Closing restores focus back to the trigger button.
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Close detail" }),
    );
    expect(
      screen.queryByRole("dialog", {
        name: "Investigate WebSocket reconnect jitter",
      }),
    ).toBeNull();
    expect(trigger.closest("[inert]")).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("uses live versions for archive and unarchive and follows edits until unmount", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = testQueryClient();
    const snapshot = makeIssue();
    let current = snapshot;
    const writes: unknown[] = [];
    const conflicts = vi.fn();
    function changeArchive(body: unknown, archived: boolean) {
      writes.push(body);
      if (
        (body as { expected_version: number }).expected_version !==
        current.version
      ) {
        conflicts();
        return teamHubErrorResponse(409, "WORK_ITEM_CONFLICT");
      }
      current = {
        ...current,
        archived_at: archived ? "2026-12-10T12:00:00Z" : undefined,
        version: current.version + 1,
      };
      return current;
    }

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => current)
      .on("GET", "/v0/work-items/{workItemId}/comments", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("POST", "/v0/work-items/{workItemId}/archive", ({ body }) =>
        changeArchive(body, true),
      )
      .on("POST", "/v0/work-items/{workItemId}/unarchive", ({ body }) =>
        changeArchive(body, false),
      );

    const { container, unmount } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <DirectRoomWorkItemInspector
              currentActorId="actor-jenny"
              item={snapshot}
              onClose={vi.fn()}
              roomId="room-dm-codex"
              tenantId={snapshot.tenant_id}
            />
          </MemoryRouter>
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );
    const dialog = screen.getByRole("dialog", { name: snapshot.title });
    const drawer = within(dialog);
    fireEvent.click(await drawer.findByRole("button", { name: "Archive" }));
    const unarchive = await drawer.findByRole("button", { name: "Unarchive" });
    await waitFor(() => expect(unarchive).toBeEnabled());
    fireEvent.click(unarchive);
    expect(await drawer.findByText("Unarchived.")).toBeVisible();
    expect(drawer.getByRole("button", { name: "Archive" })).toBeEnabled();
    expect(writes).toEqual([{ expected_version: 1 }, { expected_version: 2 }]);
    expect(conflicts).not.toHaveBeenCalled();

    current = {
      ...current,
      title: "Updated issue",
      state: "in_progress",
      version: 4,
    };
    act(() => {
      queryClient.setQueryData(
        tenantWorkItemTargetQueryKey(current.tenant_id, current.id),
        current,
      );
    });
    await waitFor(() => expect(dialog).toHaveAccessibleName(current.title));
    expect(drawer.getByRole("heading", { name: current.title })).toBeVisible();
    expect(drawer.getByText("In progress")).toHaveClass("town-badge");
    expect(container).toHaveAttribute("inert");
    unmount();
    expect(container).not.toHaveAttribute("inert");
  });
});
