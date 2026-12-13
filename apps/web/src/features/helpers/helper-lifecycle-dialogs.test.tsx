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

  it("keeps all handoff candidates unchecked by default and completes without handoff when none are checked", async () => {
    const runtime = createTestTeamHubRuntime();
    const completions: unknown[] = [];
    let handoffCalls = 0;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/goals/{workItemId}/complete",
      ({ body }) => {
        completions.push(body);
        return {
          agent: { actor: { id: "actor-1", display_name: "Move Helper" } },
          suggested_handoff_targets: [],
          work_item: makeWorkItem({
            state: "resolved",
            resolution: "completed",
          }),
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/handoffs",
      () => {
        handoffCalls += 1;
        return {};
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
    expect(completions).toEqual([{ expected_version: 3 }]);
    expect(handoffCalls).toBe(0);
  });

  it("hands off only checked experience entries via preview-confirmed handoff to an authorized active target helper", async () => {
    const runtime = createTestTeamHubRuntime();
    const digest = "b".repeat(64);
    const handoffCommits: Array<{
      confirmed_items: Array<{ content: string; title: string }>;
      confirmed_payload_sha256: string;
      mode: string;
      target_agent_actor_id?: string;
    }> = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/goals/{workItemId}/complete",
      () => ({
        agent: { actor: { id: "actor-1", display_name: "Move Helper" } },
        suggested_handoff_targets: [],
        work_item: makeWorkItem({ state: "resolved", resolution: "completed" }),
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/handoffs/preview",
      ({ body }) => {
        const parsed = body as {
          selected_items?: Array<{ content: string; title: string }>;
          target_agent_actor_id?: string;
        };
        return {
          candidate_items: [],
          confirmed_items: parsed.selected_items ?? [],
          isolation_notice: {
            alters_source_helper: false,
            copies_chat_history: false,
            copies_credentials: false,
            copies_routines: false,
          },
          mode: "to_existing_helper",
          payload_sha256: digest,
          source_agent_actor_id: "actor-1",
          source_agent_name: "Move Helper",
          target_agent_actor_id: parsed.target_agent_actor_id,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/handoffs",
      ({ body }) => {
        handoffCommits.push(body as (typeof handoffCommits)[number]);
        return {
          handoff: {
            confirmed_payload_sha256: digest,
            created_at: "2026-12-01T00:00:00Z",
            created_knowledge_source_ids: ["ks-1"],
            id: "hof-2",
            items: [],
            mode: "to_existing_helper",
            source_agent_actor_id: "actor-1",
            source_agent_name: "Move Helper",
            target_agent_actor_id: "actor-ref",
            target_agent_name: "Home Notes",
            tenant_id: "t-1",
          },
          target_agent: {
            actor: { id: "actor-ref", display_name: "Home Notes" },
          },
        };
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

    // Checking an item without explicitly choosing a recipient keeps submit disabled.
    const confirmButton = screen.getByRole("button", {
      name: "Confirm completion",
    });
    expect(confirmButton).toBeDisabled();

    // Explicitly pick the authorized target helper before submitting.
    fireEvent.click(
      screen.getByRole("combobox", { name: "Save selected items to" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Home Notes" }));
    expect(confirmButton).not.toBeDisabled();

    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(handoffCommits).toHaveLength(1);
    expect(handoffCommits[0]?.mode).toBe("to_existing_helper");
    expect(handoffCommits[0]?.target_agent_actor_id).toBe("actor-ref");
    expect(handoffCommits[0]?.confirmed_payload_sha256).toBe(digest);
    expect(handoffCommits[0]?.confirmed_items).toEqual([
      expect.objectContaining({
        content: "Label two sides of every box",
        title: "Box labeling rule",
      }),
    ]);
  });

  it("distinguishes same-name target helpers in the handoff recipient picker", async () => {
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperCompleteGoalDialog
            candidates={[
              {
                id: "c-1",
                title: "Release checklist",
                content: "Verify tags before upload",
              },
            ]}
            helpers={[
              makeHelper({ actorId: "actor-src", name: "Source Helper" }),
              makeHelper({
                actorId: "actor-dup-1",
                name: "Ops Assistant",
                purpose: "ongoing",
                expectation: "Weekly triage",
              }),
              makeHelper({
                actorId: "actor-dup-2",
                name: "Ops Assistant",
                purpose: "reference",
                expectation: "Runbook answers",
              }),
            ]}
            onClose={vi.fn()}
            roomId="room-1"
            sourceHelperActorId="actor-src"
            sourceHelperName="Source Helper"
            tenantId="t-1"
            workItem={makeWorkItem()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(
      screen.getByRole("combobox", { name: "Save selected items to" }),
    );
    expect(
      await screen.findByRole("option", {
        name: "Ops Assistant (Ongoing help)",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("option", { name: "Ops Assistant (Ask anytime)" }),
    ).toBeVisible();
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
