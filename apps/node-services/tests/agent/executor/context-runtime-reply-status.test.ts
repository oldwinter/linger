import { expect, it, vi } from "vitest";
import { createTeamHubContextRuntimeState } from "../../../src/agent/executor/context-runtime-state.js";
import type { TeamHubRuntimeStateClient } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { createTeamHubRuntimeStateClientFake } from "../test-support/teamhub-runtime-state-client.js";

it("only accepts confirmed delivery in every requested Inbox after a refusal", async () => {
  const getRunReplyStatus = vi.fn<
    TeamHubRuntimeStateClient["getRunReplyStatus"]
  >(async () => ({ replied: true, replied_inbox_ids: ["room:room-1"] }));
  const client = createTeamHubRuntimeStateClientFake({
    getRunReplyStatus,
    getContext: async (contextKey) => ({
      context_key: contextKey,
      ref: { kind: "meta", agent_id: "agent-1", room_id: "room-1" },
      tenant_id: "tenant-1",
      agent_actor_id: "actor-1",
      target_residency: "active",
      state_revision: "1",
      next_input_sequence: "0",
    }),
    getWorkState: async () => ({
      has_pending_work: false,
      has_queued_runs: false,
    }),
    getSession: async () => ({ available: false }),
  });
  const state = await createTeamHubContextRuntimeState({
    client,
    ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
    configurationRevision: "1",
    providerKind: "codex",
  });
  try {
    await expect(
      state.hasLocalRunReplied("local-run-1", undefined, [
        "room:room-1",
        "thread:thread-1",
      ]),
    ).resolves.toBe(false);
    await expect(
      state.hasLocalRunReplied("local-run-1", undefined, ["room:room-1"]),
    ).resolves.toBe(true);
    // Older servers only confirm that a reply landed somewhere. That is
    // insufficient when the caller needs proof for a specific Inbox.
    getRunReplyStatus.mockResolvedValueOnce({ replied: true });
    await expect(
      state.hasLocalRunReplied("local-run-1", undefined, ["thread:thread-1"]),
    ).resolves.toBe(false);
  } finally {
    await state.close();
  }
});
