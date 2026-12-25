import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { roomRoutinesQueryOptions } from "@/features/rooms/room-queries";
import type {
  TeamHubDocument,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { HelperArchivedDialog } from "./helper-archived-dialog";
import {
  helperArchivePreviewQueryOptions,
  helperOverviewQueryOptions,
} from "./helper-contract";
import {
  computeArchiveImpact,
  type HelperProfileSummary,
} from "./helper-model";
import { HelperWorkspaceBar } from "./helper-workspace-bar";

function LocationEcho() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function makeHelper(
  overrides: Partial<HelperProfileSummary> = {},
): HelperProfileSummary {
  return {
    actorId: "actor-1",
    roomId: "room-1",
    name: "Move Helper",
    description: "Apartment move",
    purpose: "goal",
    archived: false,
    isAnotherMe: false,
    canEdit: true,
    canArchive: true,
    canWriteMaterials: true,
    configurationRevision: 1,
    ...overrides,
  };
}

function makeWorkItem(
  overrides: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    id: "wi-1",
    tenant_id: "t-1",
    number: 1,
    kind: "issue",
    title: "Pack kitchen",
    description: "",
    referenced_actors: [],
    priority: "medium",
    state: "open",
    version: 1,
    created_by: {
      id: "human-1",
      tenant_id: "t-1",
      kind: "human",
      display_name: "Owner",
    },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  } as TeamHubWorkItem;
}

describe("HelperWorkspaceBar and HelperArchivedDialog", () => {
  it("renders nothing for legacy unclassified active agents", () => {
    const { container } = render(
      <HelperWorkspaceBar
        helper={makeHelper({ purpose: undefined, archived: false })}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("shows multi-goal parallel progress, pending decisions, and disables completing running goals", () => {
    const onCompleteGoal = vi.fn();
    const onAddGoal = vi.fn();
    const onReuseExperience = vi.fn();
    const runningItem = makeWorkItem({
      id: "wi-run",
      title: "Compare movers",
      task_execution: {
        status: "running",
      } as TeamHubWorkItem["task_execution"],
    });
    const idleItem = makeWorkItem({
      id: "wi-idle",
      title: "Transfer electricity",
    });
    const doneItem = makeWorkItem({
      id: "wi-done",
      title: "Reserve elevator",
      state: "resolved",
      resolution: "completed",
    });

    render(
      <HelperWorkspaceBar
        activeRunsCount={2}
        helper={makeHelper({ purpose: "goal" })}
        onAddGoal={onAddGoal}
        onCompleteGoal={onCompleteGoal}
        onReuseExperience={onReuseExperience}
        pendingDecisionsCount={1}
        workItems={[runningItem, idleItem, doneItem]}
      />,
    );

    expect(screen.getByText("2 active goals")).toBeVisible();
    expect(screen.getByText("2 running in parallel")).toBeVisible();
    expect(screen.getByText("1 waiting for your choice")).toBeVisible();
    expect(screen.getByText("1 completed")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /2 active goals/ }));

    expect(screen.getByText("Compare movers")).toBeVisible();
    expect(screen.getByText("Transfer electricity")).toBeVisible();
    expect(screen.getByText("Reserve elevator")).toBeVisible();

    const completeRunning = screen.getByRole("button", {
      name: "Mark goal done: Compare movers",
    });
    const completeIdle = screen.getByRole("button", {
      name: "Mark goal done: Transfer electricity",
    });
    expect(completeRunning).toBeDisabled();
    expect(completeIdle).toBeEnabled();

    fireEvent.click(completeIdle);
    expect(onCompleteGoal).toHaveBeenCalledWith(idleItem);

    fireEvent.click(screen.getByRole("button", { name: "New goal" }));
    expect(onAddGoal).toHaveBeenCalledOnce();

    fireEvent.click(
      screen.getByRole("button", { name: "New goal from experience" }),
    );
    expect(onReuseExperience).toHaveBeenCalledOnce();
  });

  it("keeps ongoing reminders off until explicitly configured", () => {
    const onConfigureReminders = vi.fn();
    const { rerender } = render(
      <HelperWorkspaceBar
        helper={makeHelper({
          purpose: "ongoing",
          expectation: "Sunday evenings",
        })}
        onConfigureReminders={onConfigureReminders}
        routines={[{ id: "r-1", enabled: false } as TeamHubRoutine]}
      />,
    );

    expect(
      screen.getByText("Reminders are off · confirm when ready"),
    ).toBeVisible();
    expect(screen.getByText("Sunday evenings")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Set up reminder" }));
    expect(onConfigureReminders).toHaveBeenCalledOnce();

    rerender(
      <HelperWorkspaceBar
        helper={makeHelper({ purpose: "ongoing" })}
        onConfigureReminders={onConfigureReminders}
        routines={[{ id: "r-1", enabled: true } as TeamHubRoutine]}
      />,
    );
    expect(screen.getByText("1 active reminder")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Pause reminder" }),
    ).toBeVisible();
  });

  it("shows saved reference materials from Room documents and Agent memory", () => {
    const onAddMaterial = vi.fn();
    render(
      <HelperWorkspaceBar
        documents={[
          { id: "doc-1", title: "Lease Terms.pdf" } as TeamHubDocument,
        ]}
        helper={makeHelper({ purpose: "reference" })}
        memoryMarkdown={"### Water Valve\nBehind kitchen sink\nSource: Owner"}
        onAddMaterial={onAddMaterial}
      />,
    );

    expect(screen.getByText("2 saved materials")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /2 saved materials/ }));
    expect(screen.getByText("Lease Terms.pdf")).toBeVisible();
    expect(screen.getByText("Water Valve")).toBeVisible();
    expect(screen.getByText("Behind kitchen sink")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Add material" }));
    expect(onAddMaterial).toHaveBeenCalledOnce();
  });

  it("filters archived helpers and supports open, restore, and reuse actions", () => {
    const onClose = vi.fn();
    const onRequestRestore = vi.fn();
    const onRequestReuse = vi.fn();

    render(
      <MemoryRouter initialEntries={["/t/t-1/rooms"]}>
        <Routes>
          <Route
            path="/t/:tenantId/rooms"
            element={
              <HelperArchivedDialog
                items={[
                  {
                    actorId: "actor-a",
                    roomId: "room-a",
                    name: "Spring Cleaning",
                    description: "Annual deep clean",
                    purpose: "goal",
                    canRestore: true,
                  },
                  {
                    actorId: "actor-b",
                    roomId: "room-b",
                    name: "Tax Prep",
                    description: "Receipts and filing",
                    purpose: "reference",
                    canRestore: true,
                  },
                ]}
                onClose={onClose}
                onRequestRestore={onRequestRestore}
                onRequestReuse={onRequestReuse}
                tenantId="t-1"
              />
            }
          />
          <Route
            path="/t/:tenantId/rooms/:roomId/chat"
            element={<LocationEcho />}
          />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "Tax" },
    });
    expect(screen.queryByText("Spring Cleaning")).toBeNull();
    expect(screen.getByText("Tax Prep")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Restore helper Tax Prep" }),
    );
    expect(onRequestRestore).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ actorId: "actor-b", roomId: "room-b" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "View Tax Prep" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/t-1/rooms/room-b/chat",
    );
  });

  it("ignores null entries in room routines, helper overview, archive preview, and workspace bar (#1589)", async () => {
    const validRoutine = {
      id: "r-valid",
      room_id: "room-1",
      name: "Daily check-in",
      enabled: true,
      revision: 1,
    } as TeamHubRoutine;

    render(
      <HelperWorkspaceBar
        helper={makeHelper({ purpose: "ongoing" })}
        routines={[null as unknown as TeamHubRoutine, validRoutine]}
      />,
    );
    expect(screen.getByText("1 active reminder")).toBeVisible();

    const impact = computeArchiveImpact({
      helperName: "Move Helper",
      purpose: "ongoing",
      routines: [null as unknown as TeamHubRoutine, validRoutine],
      workItems: [null as unknown as TeamHubWorkItem],
    });
    expect(impact.enabledRoutines).toEqual([validRoutine]);
    expect(impact.unfinishedGoals).toEqual([]);

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/routines", () => ({
        items: [null as never, validRoutine],
        page: { has_more: false },
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
        () => ({
          knowledge_sources: [null as never],
          routines: [null as never, validRoutine],
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/archive-preview",
        () => ({
          active_runs: [null as never],
          configuration_revision: 1,
          open_work_items: [null as never],
          pending_decisions: [null as never],
          routines_to_pause: [null as never, validRoutine],
        }),
      );

    const roomRoutines = await roomRoutinesQueryOptions(
      runtime.client,
      "tenant-northstar",
      "room-1",
    ).queryFn!({} as never);
    expect(roomRoutines.items).toEqual([validRoutine]);

    const overview = await helperOverviewQueryOptions(
      runtime.client,
      "tenant-northstar",
      "agent-1",
    ).queryFn();
    expect(overview.routines).toEqual([validRoutine]);
    expect(overview.knowledge_sources).toEqual([]);

    const archivePreview = await helperArchivePreviewQueryOptions(
      runtime.client,
      "tenant-northstar",
      "agent-1",
    ).queryFn();
    expect(archivePreview.routines_to_pause).toEqual([validRoutine]);
    expect(archivePreview.active_runs).toEqual([]);
  });
});
