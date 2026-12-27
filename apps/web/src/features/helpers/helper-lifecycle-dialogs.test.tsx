import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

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

  it("distinguishes long shared-prefix Chinese/emoji targets in handoff and blocks ambiguous identical targets while still allowing completion with no items checked", async () => {
    const runtime = createTestTeamHubRuntime();
    const longPrefix =
      "\u8d1f\u8d23\u8bb0\u5f55\u5bb6\u5ead\u65e5\u5e38\u7528\u54c1\u548c\u5927\u4ef6\u91c7\u8d2d\u6e05\u5355\uff0c\u4ee5\u53ca\u6240\u6709\u5bb6\u5ead\u6210\u5458\u751f\u6d3b\u6d88\u8d39\u8bb0\u5f55\uff0c\u8d1f\u8d23\u533a\u57df\u4e3a";
    let handoffCalls = 0;
    let completeCalls = 0;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/goals/{workItemId}/complete",
      () => {
        completeCalls += 1;
        return {
          agent: { actor: { id: "actor-src", display_name: "Source Helper" } },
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

    const { unmount } = render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperCompleteGoalDialog
            candidates={[
              {
                id: "c-1",
                title: "\u8d2d\u7269\u6e05\u5355\u89c4\u5f8b",
                content:
                  "\u6bcf\u5468\u4e94\u6838\u5bf9\u6d88\u8017\u54c1\u5e93\u5b58",
              },
            ]}
            helpers={[
              makeHelper({ actorId: "actor-src", name: "Source Helper" }),
              makeHelper({
                actorId: "actor_home_1111",
                name: "\u5bb6\u5ead\u52a9\u624b",
                purpose: "reference",
                description: `${longPrefix}\u53a8\u623f🍳`,
              }),
              makeHelper({
                actorId: "actor_home_2222",
                name: "\u5bb6\u5ead\u52a9\u624b",
                purpose: "reference",
                description: `${longPrefix}\u5ba2\u5385🛋️`,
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
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]!.textContent).toContain("\u53a8\u623f🍳");
    expect(options[1]!.textContent).toContain("\u5ba2\u5385🛋️");
    expect(options[0]!.textContent).not.toContain("1111");
    expect(options[1]!.textContent).not.toContain("2222");
    unmount();

    // Truly indistinguishable targets: block handoff write, hide internal ID, allow 0-item completion
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperCompleteGoalDialog
            candidates={[
              {
                id: "c-1",
                title: "\u8d2d\u7269\u6e05\u5355\u89c4\u5f8b",
                content:
                  "\u6bcf\u5468\u4e94\u6838\u5bf9\u6d88\u8017\u54c1\u5e93\u5b58",
              },
            ]}
            helpers={[
              makeHelper({ actorId: "actor-src", name: "Source Helper" }),
              makeHelper({
                actorId: "actor_twin_8811",
                roomId: "room-twin-a",
                name: "\u5bb6\u5ead\u52a9\u624b",
                purpose: "reference",
                description: `${longPrefix}\u53a8\u623f`,
              }),
              makeHelper({
                actorId: "actor_twin_8822",
                roomId: "room-twin-b",
                name: "\u5bb6\u5ead\u52a9\u624b",
                purpose: "reference",
                description: `${longPrefix}\u53a8\u623f`,
              }),
            ]}
            onClose={onClose}
            roomId="room-1"
            sourceHelperActorId="actor-src"
            sourceHelperName="Source Helper"
            tenantId="t-1"
            workItem={makeWorkItem()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const checkbox = screen.getByRole("checkbox");
    fireEvent.click(checkbox);
    fireEvent.click(
      screen.getByRole("combobox", { name: "Save selected items to" }),
    );
    const twinOptions = await screen.findAllByRole("option");
    expect(twinOptions[0]!.textContent).not.toContain("8811");
    expect(twinOptions[1]!.textContent).not.toContain("8822");
    fireEvent.click(twinOptions[0]!);

    expect(
      screen.getByTestId("handoff-ambiguous-target-warning"),
    ).toBeVisible();
    const confirmBtn = screen.getByRole("button", {
      name: "Confirm completion",
    });
    expect(confirmBtn).toBeDisabled();
    expect(handoffCalls).toBe(0);

    // Unchecking the item still allows completing the goal with no handoff
    fireEvent.click(checkbox);
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(completeCalls).toBe(1);
    expect(handoffCalls).toBe(0);
  });

  it("renders full-width wrapping two-line select options and pinned trigger tails for long same-name helpers", async () => {
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperCompleteGoalDialog
            candidates={[
              {
                id: "c-long-1",
                title: "Escalation checklist",
                content: "Escalate P0 incidents within 5 minutes",
              },
            ]}
            helpers={[
              makeHelper({ actorId: "actor-src", name: "Incident Goal" }),
              makeHelper({
                actorId: "actor_ops_alpha_1111",
                name: "N1 Live Ops Helper",
                purpose: "reference",
                expectation: undefined,
                description: "Use private rubric SecretRubric Alpha",
              }),
              makeHelper({
                actorId: "actor_ops_beta_2222",
                name: "N1 Live Ops Helper",
                purpose: "reference",
                expectation: undefined,
                description: "Use private rubric SecretRubric Beta",
              }),
            ]}
            onClose={vi.fn()}
            roomId="room-src"
            sourceHelperActorId="actor-src"
            sourceHelperName="Incident Goal"
            tenantId="t-1"
            workItem={makeWorkItem()}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("checkbox"));
    const combobox = screen.getByRole("combobox", {
      name: "Save selected items to",
    });
    expect(combobox.className).toContain("w-full");
    fireEvent.click(combobox);

    const listbox = await screen.findByRole("listbox");
    expect(listbox.className).toContain("runtime-model-select-popup");

    const alphaOption = await screen.findByRole("option", { name: /Alpha/ });
    const betaOption = await screen.findByRole("option", { name: /Beta/ });
    expect(alphaOption.textContent).not.toContain("1111");
    expect(betaOption.textContent).not.toContain("2222");

    fireEvent.click(betaOption);
    expect(combobox.textContent).toContain("N1 Live Ops Helper");
    expect(combobox.textContent).toContain("Beta");
    expect(
      screen.getByTestId("handoff-selected-target-summary").textContent,
    ).toContain("Use private rubric SecretRubric Beta");
  });

  it("blocks handoff on whitespace/Unicode-equivalent twins with consistent inspect links, while allowing a distinct third peer or zero-item completion", async () => {
    const runtime = createTestTeamHubRuntime();
    const handoffTargets: string[] = [];
    const digest = "d".repeat(64);
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/goals/{workItemId}/complete",
      () => ({
        agent: { actor: { id: "actor-src", display_name: "Goal Helper" } },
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
          source_agent_actor_id: "actor-src",
          source_agent_name: "Goal Helper",
          target_agent_actor_id: parsed.target_agent_actor_id,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/handoffs",
      ({ body }) => {
        const parsed = body as { target_agent_actor_id: string };
        handoffTargets.push(parsed.target_agent_actor_id);
        return {
          handoff: {
            confirmed_payload_sha256: digest,
            created_at: "2026-12-01T00:00:00Z",
            created_knowledge_source_ids: ["ks-distinct"],
            id: "hof-distinct",
            items: [],
            mode: "to_existing_helper",
            source_agent_actor_id: "actor-src",
            source_agent_name: "Goal Helper",
            target_agent_actor_id: parsed.target_agent_actor_id,
            target_agent_name: "Caf\u00e9 Guide",
            tenant_id: "t-1",
          },
          target_agent: {
            actor: {
              id: parsed.target_agent_actor_id,
              display_name: "Caf\u00e9 Guide",
            },
          },
        };
      },
    );

    const onClose = vi.fn();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <HelperCompleteGoalDialog
              candidates={[
                {
                  id: "c-ws-1",
                  title: "Roast schedule",
                  content: "Order beans every Friday morning",
                },
              ]}
              helpers={[
                makeHelper({ actorId: "actor-src", name: "Goal Helper" }),
                makeHelper({
                  actorId: "actor_cafe_nfc",
                  roomId: "room-cafe-1",
                  name: "Caf\u00e9 Guide",
                  purpose: "reference",
                  expectation: undefined,
                  description: "Kitchen Guide",
                }),
                makeHelper({
                  actorId: "actor_cafe_nfd",
                  roomId: "room-cafe-2",
                  name: "Cafe\u0301  Guide",
                  purpose: "reference",
                  expectation: undefined,
                  description: "Kitchen  Guide",
                }),
                makeHelper({
                  actorId: "actor_cafe_distinct",
                  roomId: "room-cafe-3",
                  name: "Caf\u00e9 Guide",
                  purpose: "reference",
                  expectation: undefined,
                  description: "Patio Espresso Bar",
                }),
              ]}
              onClose={onClose}
              roomId="room-src"
              sourceHelperActorId="actor-src"
              sourceHelperName="Goal Helper"
              tenantId="t-1"
              workItem={makeWorkItem()}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const checkbox = screen.getByRole("checkbox");
    fireEvent.click(checkbox);
    const combobox = screen.getByRole("combobox", {
      name: "Save selected items to",
    });
    fireEvent.click(combobox);
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(3);

    // Selecting either whitespace/NFC-equivalent twin blocks submit AND exposes BOTH inspect links
    fireEvent.click(options[1]!);
    const warning = screen.getByTestId("handoff-ambiguous-target-warning");
    expect(warning).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Inspect helper 1" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Inspect helper 2" }),
    ).toBeVisible();
    const confirmBtn = screen.getByRole("button", {
      name: "Confirm completion",
    });
    expect(confirmBtn).toBeDisabled();

    // Unchecking the item re-enables zero-item goal completion
    fireEvent.click(checkbox);
    expect(confirmBtn).not.toBeDisabled();

    // Re-checking and choosing the distinct 3rd peer enables exact ID-based handoff
    fireEvent.click(checkbox);
    expect(confirmBtn).toBeDisabled();
    fireEvent.click(
      screen.getByRole("combobox", { name: "Save selected items to" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: /Patio/ }));
    expect(confirmBtn).not.toBeDisabled();
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(handoffTargets).toEqual(["actor_cafe_distinct"]);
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

  it("blocks same-tick double submits in HelperNewGoalDialog and unlocks after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let rejectFirst!: (reason: unknown) => void;
    let createCalls = 0;
    runtime.server.on("POST", "/v0/tenants/{tenantId}/work-items", () => {
      createCalls += 1;
      if (createCalls === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return makeWorkItem({ id: "wi-retry", title: "Ship release checklist" });
    });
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
      target: { value: "Ship release checklist" },
    });
    const submitBtn = screen.getByRole("button", { name: "Add goal" });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    await waitFor(() => expect(createCalls).toBe(1));

    rejectFirst(
      teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "Transient backend lag"),
    );
    expect(await screen.findByRole("alert")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Add goal" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(createCalls).toBe(2);
    expect(onCreated).toHaveBeenCalledOnce();
  });

  it("blocks same-tick double clicks in HelperCompleteGoalDialog and unlocks after failure", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveFirst!: (value: unknown) => void;
    let completeCalls = 0;
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/goals/{workItemId}/complete",
      () => {
        completeCalls += 1;
        if (completeCalls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return {
          agent: { actor: { id: "actor-1", display_name: "Move Helper" } },
          suggested_handoff_targets: [],
          work_item: makeWorkItem({
            resolution: "completed",
            state: "resolved",
          }),
        };
      },
    );
    const onClose = vi.fn();

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperCompleteGoalDialog
            candidates={[]}
            helpers={[makeHelper()]}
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

    const confirmBtn = screen.getByRole("button", {
      name: "Confirm completion",
    });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(completeCalls).toBe(1));

    resolveFirst(
      teamHubErrorResponse(
        503,
        "SERVICE_UNAVAILABLE",
        "Goal completion failed",
      ),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Goal completion failed",
    );

    const retryBtn = screen.getByRole("button", {
      name: "Confirm completion",
    });
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(completeCalls).toBe(2);
  });
});
