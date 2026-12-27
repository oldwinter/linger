import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { liveStudioSnapshotQueryKey } from "./queries";
import { StudioApprovalDrawer } from "./studio-approval-drawer";
import type { LiveStudioAgentEntry } from "./types";

const TENANT_ID = "tenant-northstar";

function createNeedsYouAgent(): LiveStudioAgentEntry {
  return {
    activity_label: "Needs approval",
    actor_id: "actor-studio-lock",
    avatar_key: "figure:band_04:698470",
    compacting: false,
    decision_id: "dec-studio-1",
    display_name: "StudioLockAgent",
    error_streak: 0,
    role: "Builder",
    room_id: "room-studio-1",
    state: "needs_you",
  };
}

function renderDrawer(
  runtime = createTestTeamHubRuntime(),
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  const onClose = vi.fn();
  const onDecisionResolved = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <StudioApprovalDrawer
            agent={createNeedsYouAgent()}
            onClose={onClose}
            onDecisionResolved={onDecisionResolved}
            tenantId={TENANT_ID}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { onClose, onDecisionResolved, queryClient, runtime };
}

describe("StudioApprovalDrawer", () => {
  it("blocks rapid double-click Approve via synchronous ref lock and guards null snapshot.agents (#1216)", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveDecision!: () => void;
    const postDecision = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDecision = () => resolve({ ok: true });
        }),
    );

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        decisions: [
          {
            card: {
              id: "dec-studio-1",
              kind: "room_creation",
              requester: {
                display_name: "StudioLockAgent",
                id: "actor-studio-lock",
                kind: "agent",
              },
              room_creation: {
                brief: "Approve single room creation",
                name: "Studio Room",
              },
              status: "pending",
              title: "Create Studio Room",
              version: 1,
            },
            decision_id: "dec-studio-1",
            message_id: "msg-studio-1",
            room_id: "room-studio-1",
            room_name: "Studio Ops",
          },
        ],
        waiting_work_items: [],
      }))
      .on("POST", "/v0/decisions/{decisionId}", postDecision);

    const { onClose, onDecisionResolved, queryClient } = renderDrawer(runtime);
    const drawer = await screen.findByTestId("live-studio-approval-drawer");
    const approveButton = await within(drawer).findByRole("button", {
      name: "Approve",
    });

    // Simulate Go null agents in cached snapshot to verify Array.isArray guard at L223.
    queryClient.setQueryData(liveStudioSnapshotQueryKey(TENANT_ID), {
      agents: null,
      generated_at: "2026-12-14T07:00:00Z",
      handoff_edges: [],
      studio_lighting: "day",
    });

    // Rapid synchronous double-click before React re-renders disabled state.
    fireEvent.click(approveButton);
    fireEvent.click(approveButton);
    await waitFor(() => expect(postDecision).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolveDecision();
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onDecisionResolved).toHaveBeenCalledWith("StudioLockAgent");
    expect(postDecision).toHaveBeenCalledTimes(1);
    expect(
      queryClient.getQueryData<{ agents: unknown }>(
        liveStudioSnapshotQueryKey(TENANT_ID),
      )?.agents,
    ).toEqual([]);
  });

  it("releases the synchronous lock on failure so the user can retry Approve (#1216)", async () => {
    const runtime = createTestTeamHubRuntime();
    let attempts = 0;
    const postDecision = vi.fn(() => {
      attempts += 1;
      if (attempts === 1) {
        return teamHubErrorResponse(500, "DECISION_FAILED", "Temporary error");
      }
      return { ok: true };
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        decisions: [
          {
            card: {
              id: "dec-studio-1",
              kind: "room_creation",
              requester: {
                display_name: "StudioLockAgent",
                id: "actor-studio-lock",
                kind: "agent",
              },
              room_creation: {
                brief: "Retry approval check",
                name: "Studio Room",
              },
              status: "pending",
              title: "Create Studio Room",
              version: 1,
            },
            decision_id: "dec-studio-1",
            message_id: "msg-studio-1",
            room_id: "room-studio-1",
            room_name: "Studio Ops",
          },
        ],
        waiting_work_items: [],
      }))
      .on("POST", "/v0/decisions/{decisionId}", postDecision);

    const { onClose } = renderDrawer(runtime);
    const drawer = await screen.findByTestId("live-studio-approval-drawer");
    const approveButton = await within(drawer).findByRole("button", {
      name: "Approve",
    });

    fireEvent.click(approveButton);
    expect(await within(drawer).findByRole("alert")).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(approveButton);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(postDecision).toHaveBeenCalledTimes(2);
  });

  it("ignores Escape while IME composition is active and closes on regular Escape (#1402)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      decisions: [],
      waiting_work_items: [],
    }));
    const { onClose } = renderDrawer(runtime);
    await screen.findByTestId("live-studio-approval-drawer");

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        isComposing: true,
        key: "Escape",
      }),
    );
    expect(onClose).not.toHaveBeenCalled();

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Escape",
      }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("filters null entries in cached snapshot.agents when resolving a decision (#1402)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        decisions: [
          {
            card: {
              id: "dec-studio-1",
              kind: "room_creation",
              requester: {
                display_name: "StudioLockAgent",
                id: "actor-studio-lock",
                kind: "agent",
              },
              room_creation: {
                brief: "Approve room creation",
                name: "Studio Room",
              },
              status: "pending",
              title: "Create Studio Room",
              version: 1,
            },
            decision_id: "dec-studio-1",
            message_id: "msg-studio-1",
            room_id: "room-studio-1",
            room_name: "Studio Ops",
          },
        ],
        waiting_work_items: [],
      }))
      .on("POST", "/v0/decisions/{decisionId}", () => ({ ok: true }));

    const { onClose, queryClient } = renderDrawer(runtime);
    const drawer = await screen.findByTestId("live-studio-approval-drawer");
    const approveButton = await within(drawer).findByRole("button", {
      name: "Approve",
    });

    queryClient.setQueryData(liveStudioSnapshotQueryKey(TENANT_ID), {
      agents: [null, createNeedsYouAgent()],
      generated_at: "2026-12-14T07:00:00Z",
      handoff_edges: [],
      studio_lighting: "day",
    });

    fireEvent.click(approveButton);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    const updated = queryClient.getQueryData<{
      agents: LiveStudioAgentEntry[];
    }>(liveStudioSnapshotQueryKey(TENANT_ID));
    expect(updated?.agents).toHaveLength(1);
    expect(updated?.agents[0]?.state).toBe("working");
  });
});

describe("StudioApprovalDrawer delayed decisions", () => {
  const key = liveStudioSnapshotQueryKey(TENANT_ID);
  const agent = { ...createNeedsYouAgent(), work_item_id: "work-1" };

  async function submit(action: "approve" | "deny") {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const resolved = vi.fn();
    let release!: () => void;
    const post = vi.fn(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: true });
        }),
    );
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        decisions: [
          {
            decision_id: agent.decision_id,
            room_id: agent.room_id,
            message_id: "msg-1",
            card: {
              id: agent.decision_id,
              title: "Read project notes",
              kind: "runtime_permission",
              runtime_permission: {
                kind: "code",
                tool: "read",
                input: "notes.md",
              },
              status: "pending",
              version: 3,
            },
          },
        ],
        waiting_work_items: [],
      }))
      .on("POST", "/v0/decisions/{decisionId}", post);
    queryClient.setQueryData(key, {
      agents: [agent],
      generated_at: "2026-12-14T07:00:00Z",
      handoff_edges: [],
      studio_lighting: "day",
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <StudioApprovalDrawer
              agent={agent}
              tenantId={TENANT_ID}
              onClose={vi.fn()}
              onDecisionResolved={resolved}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const name = action === "approve" ? "Approve" : "Decline";
    fireEvent.click(await screen.findByRole("button", { name }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { decisionId: agent.decision_id },
          body: { decision: action, expected_version: 3 },
        }),
      ),
    );
    return {
      queryClient,
      async finish() {
        await act(async () => release());
        await waitFor(() => expect(resolved).toHaveBeenCalledOnce());
        expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      },
    };
  }

  it.each([
    ["a replacement decision", { decision_id: "dec-2" }],
    ["a new room", { room_id: "room-2" }],
    ["a different work item", { work_item_id: "work-2" }],
    ["an unrelated wait", { decision_id: undefined }],
    ["a completed job", { state: "done", decision_id: undefined }],
    ["a terminal state still carrying the old ID", { state: "done" }],
    ["a different agent on the same decision", { actor_id: "actor-2" }],
  ] as const)(
    "preserves %s when a poll overtakes the approval",
    async (_, change) => {
      const { queryClient, finish } = await submit("approve");
      const time = "2026-12-14T07:00:15Z";
      const latest = {
        agents: [{ ...agent, ...change, updated_at: time }],
        generated_at: time,
        handoff_edges: [],
        studio_lighting: "day",
      };
      queryClient.setQueryData(key, latest);
      const count = queryClient.getQueryState(key)?.dataUpdateCount;
      await finish();
      expect(queryClient.getQueryData(key)).toEqual(latest);
      expect(queryClient.getQueryState(key)?.dataUpdateCount).toBe(count);
    },
  );

  it.each([
    ["approve", "working"],
    ["deny", "idle"],
  ] as const)(
    "applies %s to the same pending decision before the next poll",
    async (action, state) => {
      const { queryClient, finish } = await submit(action);
      await finish();
      expect(queryClient.getQueryData(key)).toMatchObject({
        agents: [
          {
            ...agent,
            state,
            decision_id: undefined,
            updated_at: expect.any(String),
          },
        ],
      });
    },
  );
});
