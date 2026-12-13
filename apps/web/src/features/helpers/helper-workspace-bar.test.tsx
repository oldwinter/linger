import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type {
  TeamHubDocument,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

import { HelperArchivedDialog } from "./helper-archived-dialog";
import type { HelperProfileSummary } from "./helper-model";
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

    const completeButtons = screen.getAllByRole("button", {
      name: "Complete goal",
    });
    expect(completeButtons[0]).toBeDisabled();
    expect(completeButtons[1]).toBeEnabled();

    fireEvent.click(completeButtons[1]!);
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

    fireEvent.click(screen.getByRole("button", { name: "Restore helper" }));
    expect(onRequestRestore).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/t-1/rooms/room-b/chat",
    );
  });
});
