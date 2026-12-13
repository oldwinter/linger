import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  HelperArchiveDialog,
  HelperCompleteGoalDialog,
  HelperNewGoalDialog,
  HelperRestoreDialog,
} from "./helper-lifecycle-dialogs";
import type { HelperProfileSummary } from "./helper-model";

function makeWorkItem(
  overrides: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    id: "wi-1",
    tenant_id: "t-1",
    number: 1,
    kind: "issue",
    title: "Plan apartment move",
    description: "Every box labeled and utilities scheduled",
    referenced_actors: [],
    priority: "medium",
    state: "open",
    version: 3,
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

describe("helper lifecycle dialogs", () => {
  it("creates a new goal work item for a helper", async () => {
    const runtime = createTestTeamHubRuntime();
    const createdBodies: unknown[] = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/work-items",
      ({ body }) => {
        createdBodies.push(body);
        return makeWorkItem({ id: "wi-2", title: "Book moving truck" });
      },
    );
    const onClose = vi.fn();
    const onCreated = vi.fn();

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperNewGoalDialog
            assigneeActorId="actor-1"
            helperName="Move Helper"
            onClose={onClose}
            onCreated={onCreated}
            roomId="room-1"
            tenantId="t-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText("Goal"), {
      target: { value: "Book moving truck" },
    });
    fireEvent.change(screen.getByLabelText("What counts as done?"), {
      target: { value: "Confirmation number saved" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add goal" }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(onCreated).toHaveBeenCalledOnce();
    expect(createdBodies[0]).toMatchObject({
      assignee_actor_ids: ["actor-1"],
      description: "Confirmation number saved",
      origin_room_id: "room-1",
      title: "Book moving truck",
    });
  });

  it("keeps all handoff candidates unchecked by default and completes without writing memory when none are checked", async () => {
    const runtime = createTestTeamHubRuntime();
    const transitions: unknown[] = [];
    let memoryWrites = 0;
    runtime.server.on(
      "POST",
      "/v0/work-items/{workItemId}/transitions",
      ({ body }) => {
        transitions.push(body);
        return makeWorkItem({ state: "resolved", resolution: "completed" });
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      () => {
        memoryWrites += 1;
        return { memory: "", revision: 2 };
      },
    );
    const onClose = vi.fn();

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperCompleteGoalDialog
            candidates={[
              {
                id: "c-1",
                title: "Box labeling rule",
                content: "Label two sides of every box",
              },
              {
                id: "c-2",
                title: "Elevator booking",
                content: "Reserve service elevator 7 days ahead",
              },
            ]}
            helpers={[
              makeHelper({ actorId: "actor-1", name: "Move Helper" }),
              makeHelper({
                actorId: "actor-ref",
                name: "Home Notes",
                purpose: "reference",
              }),
            ]}
            onClose={onClose}
            roomId="room-1"
            sourceHelperActorId="actor-1"
            sourceHelperName="Move Helper"
            tenantId="t-1"
            workItem={makeWorkItem()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    for (const box of checkboxes) {
      expect(box).not.toBeChecked();
    }

    fireEvent.click(screen.getByRole("button", { name: "Confirm completion" }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(transitions).toEqual([
      { expected_version: 3, resolution: "completed", state: "resolved" },
    ]);
    expect(memoryWrites).toBe(0);
  });

  it("hands off only checked experience entries to an authorized active target helper", async () => {
    const runtime = createTestTeamHubRuntime();
    const putMemoryBodies: Array<{ agentId: string; memory: string }> = [];
    runtime.server.on("POST", "/v0/work-items/{workItemId}/transitions", () =>
      makeWorkItem({ state: "resolved", resolution: "completed" }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      () => ({ memory: "Existing note", revision: 4, summary: "Summary" }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      ({ body, params }) => {
        const parsed = body as { memory: string };
        putMemoryBodies.push({
          agentId: params.agentId ?? "",
          memory: parsed.memory,
        });
        return { memory: parsed.memory, revision: 5 };
      },
    );
    const onClose = vi.fn();

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperCompleteGoalDialog
            candidates={[
              {
                id: "c-1",
                title: "Box labeling rule",
                content: "Label two sides of every box",
              },
              {
                id: "c-2",
                title: "Private gate code",
                content: "Should not be copied",
              },
            ]}
            helpers={[
              makeHelper({ actorId: "actor-1", name: "Move Helper" }),
              makeHelper({
                actorId: "actor-archived",
                name: "Archived Notes",
                archived: true,
                purpose: "reference",
              }),
              makeHelper({
                actorId: "actor-readonly",
                name: "Shared Readonly",
                canWriteMaterials: false,
                purpose: "reference",
              }),
              makeHelper({
                actorId: "actor-ref",
                name: "Home Notes",
                purpose: "reference",
              }),
            ]}
            onClose={onClose}
            roomId="room-1"
            sourceHelperActorId="actor-1"
            sourceHelperName="Move Helper"
            tenantId="t-1"
            workItem={makeWorkItem()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const checkboxes = screen.getAllByRole("checkbox");
    fireEvent.click(checkboxes[0]!);
    expect(checkboxes[0]).toBeChecked();
    expect(checkboxes[1]).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Confirm completion" }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(putMemoryBodies).toHaveLength(1);
    expect(putMemoryBodies[0]?.agentId).toBe("actor-ref");
    expect(putMemoryBodies[0]?.memory).toContain(
      "Label two sides of every box",
    );
    expect(putMemoryBodies[0]?.memory).not.toContain("Should not be copied");
  });

  it("blocks silent archive while work is actively running", () => {
    const onClose = vi.fn();
    const onConfirmArchive = vi.fn();

    render(
      <HelperArchiveDialog
        activeRunsCount={1}
        helperName="Move Helper"
        onClose={onClose}
        onConfirmArchive={onConfirmArchive}
        routines={[]}
        workItems={[makeWorkItem()]}
      />,
    );

    expect(
      screen.getByText(
        "Move Helper is still working right now. Wait for active work to finish before archiving so nothing is silently interrupted.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: /Archive/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onConfirmArchive).not.toHaveBeenCalled();
  });

  it("surfaces unfinished goals, pending decisions, and active routines before archiving", () => {
    const onConfirmArchive = vi.fn();

    render(
      <HelperArchiveDialog
        activeRunsCount={0}
        helperName="Weekly Menu"
        onClose={vi.fn()}
        onConfirmArchive={onConfirmArchive}
        pendingDecisionsCount={1}
        purpose="ongoing"
        routines={[
          { id: "rt-1", enabled: true, revision: 1 } as TeamHubRoutine,
        ]}
        workItems={[makeWorkItem(), makeWorkItem({ id: "wi-2" })]}
      />,
    );

    expect(
      screen.getByText(
        "2 unfinished goals will be kept as-is and can resume if you restore later.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText("1 pending choice will pause until restored."),
    ).toBeVisible();
    expect(
      screen.getByText(
        "1 active reminder will pause. Restoring later will not auto-enable it.",
      ),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Pause reminders and archive" }),
    );
    expect(onConfirmArchive).toHaveBeenCalledOnce();
  });

  it("confirms helper restore with explicit no-backfill and reminders-off notice", () => {
    const onConfirmRestore = vi.fn();
    render(
      <HelperRestoreDialog
        helperName="Weekly Menu"
        onClose={vi.fn()}
        onConfirmRestore={onConfirmRestore}
      />,
    );

    expect(
      screen.getByText(
        "Missed runs will not backfill, and reminders stay off until you confirm them again.",
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm restore" }));
    expect(onConfirmRestore).toHaveBeenCalledOnce();
  });
});
