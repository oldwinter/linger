import { describe, expect, it } from "vitest";

import { createTeamHubContextRuntimeState } from "../../../src/agent/executor/context-runtime-state.js";
import {
  TeamHubRuntimeStateError,
  type RuntimeContext,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { createTeamHubRuntimeStateClientFake } from "../test-support/teamhub-runtime-state-client.js";

function compatContext(): RuntimeContext {
  return {
    agent_actor_id: "actor-compat-reviewer",
    context_key: '["meta","agent-compat-reviewer","room","room-compat"]',
    next_input_sequence: "0",
    ref: {
      agent_id: "agent-compat-reviewer",
      kind: "meta",
      room_id: "room-compat",
    },
    state_revision: "1",
    target_residency: "active",
    tenant_id: "tenant-compat",
  };
}

describe("TeamHub Context Runtime state failure payload compatibility", () => {
  it("strips only the 3 additive identity/override fields first and preserves detail, quota_resets_at, and profile_id", async () => {
    const finishCalls: unknown[] = [];
    const client = createTeamHubRuntimeStateClientFake({
      getContext: async () => compatContext(),
      getSession: async () => ({ available: false }),
      getWorkState: async () => ({
        has_pending_work: false,
        has_queued_runs: false,
      }),
      finishRun: async (input) => {
        finishCalls.push(structuredClone(input.terminal));
        if (finishCalls.length === 1) {
          throw new TeamHubRuntimeStateError(
            400,
            'json: unknown field "account_email"',
          );
        }
        return {
          run: {
            attempt_count: 1,
            context_key: input.context_key,
            initial_input_ids: ["input-compat-1"],
            run_id: input.run_id,
            status: "failed",
            steer_input_ids: [],
          },
        };
      },
    });
    const state = await createTeamHubContextRuntimeState({
      client,
      configurationRevision: "1",
      providerKind: "antigravity",
      ref: {
        agentId: "agent-compat-reviewer",
        kind: "meta",
        roomId: "room-compat",
      },
    });
    try {
      await state.finishLocalRun("run-older-teamhub", {
        type: "failed",
        error: "quota exceeded",
        failure: {
          code: "rate_limited",
          runtime_type: "antigravity",
          runtime_version: "1.5.16",
          detail: "Antigravity quota resets at 2026-12-20T01:10:23Z",
          quota_resets_at: "2026-12-20T01:10:23Z",
          profile_id: "profile-work-1",
          account_email: "oldwinter9@gmail.com",
          executable_override: "~/.lingerx/tools/agy-locked",
          executable_override_source: "env",
        },
      });
      expect(finishCalls).toHaveLength(2);
      expect(finishCalls[0]).toMatchObject({
        type: "failed",
        failure: {
          code: "rate_limited",
          detail: "Antigravity quota resets at 2026-12-20T01:10:23Z",
          quota_resets_at: "2026-12-20T01:10:23Z",
          profile_id: "profile-work-1",
          account_email: "oldwinter9@gmail.com",
          executable_override: "~/.lingerx/tools/agy-locked",
          executable_override_source: "env",
        },
      });
      expect(finishCalls[1]).toEqual({
        type: "failed",
        error: "quota exceeded",
        failure: {
          code: "rate_limited",
          runtime_type: "antigravity",
          runtime_version: "1.5.16",
          detail: "Antigravity quota resets at 2026-12-20T01:10:23Z",
          quota_resets_at: "2026-12-20T01:10:23Z",
          profile_id: "profile-work-1",
        },
      });
    } finally {
      await state.close();
    }
  });

  it("falls back to stripping detail, quota_resets_at, and profile_id only when the second attempt also returns 400", async () => {
    const finishCalls: unknown[] = [];
    const client = createTeamHubRuntimeStateClientFake({
      getContext: async () => compatContext(),
      getSession: async () => ({ available: false }),
      getWorkState: async () => ({
        has_pending_work: false,
        has_queued_runs: false,
      }),
      finishRun: async (input) => {
        finishCalls.push(structuredClone(input.terminal));
        if (finishCalls.length <= 2) {
          throw new TeamHubRuntimeStateError(400, "json: unknown field");
        }
        return {
          run: {
            attempt_count: 1,
            context_key: input.context_key,
            initial_input_ids: ["input-compat-2"],
            run_id: input.run_id,
            status: "failed",
            steer_input_ids: [],
          },
        };
      },
    });
    const state = await createTeamHubContextRuntimeState({
      client,
      configurationRevision: "1",
      providerKind: "antigravity",
      ref: {
        agentId: "agent-compat-reviewer",
        kind: "meta",
        roomId: "room-compat",
      },
    });
    try {
      await state.finishLocalRun("run-legacy-teamhub", {
        type: "failed",
        error: "quota exceeded",
        failure: {
          code: "rate_limited",
          runtime_type: "antigravity",
          runtime_version: "1.5.16",
          detail: "Antigravity quota resets at 2026-12-20T01:10:23Z",
          quota_resets_at: "2026-12-20T01:10:23Z",
          profile_id: "profile-work-1",
          account_email: "oldwinter9@gmail.com",
          executable_override: "~/.lingerx/tools/agy-locked",
          executable_override_source: "env",
        },
      });
      expect(finishCalls).toHaveLength(3);
      expect(finishCalls[1]).toEqual({
        type: "failed",
        error: "quota exceeded",
        failure: {
          code: "rate_limited",
          runtime_type: "antigravity",
          runtime_version: "1.5.16",
          detail: "Antigravity quota resets at 2026-12-20T01:10:23Z",
          quota_resets_at: "2026-12-20T01:10:23Z",
          profile_id: "profile-work-1",
        },
      });
      expect(finishCalls[2]).toEqual({
        type: "failed",
        error: "quota exceeded",
        failure: {
          code: "rate_limited",
          runtime_type: "antigravity",
          runtime_version: "1.5.16",
        },
      });
    } finally {
      await state.close();
    }
  });

  it("downgrades waiting_background_timeout to timeout while preserving detail on HTTP 400 from an older TeamHub", async () => {
    const finishCalls: unknown[] = [];
    const client = createTeamHubRuntimeStateClientFake({
      getContext: async () => compatContext(),
      getSession: async () => ({ available: false }),
      getWorkState: async () => ({
        has_pending_work: false,
        has_queued_runs: false,
      }),
      finishRun: async (input) => {
        finishCalls.push(structuredClone(input.terminal));
        if (finishCalls.length === 1) {
          throw new TeamHubRuntimeStateError(
            400,
            'invalid failure code "waiting_background_timeout"',
          );
        }
        return {
          run: {
            attempt_count: 1,
            context_key: input.context_key,
            initial_input_ids: ["input-compat-2"],
            run_id: input.run_id,
            status: "failed",
            steer_input_ids: [],
          },
        };
      },
    });
    const state = await createTeamHubContextRuntimeState({
      client,
      configurationRevision: "1",
      providerKind: "antigravity",
      ref: {
        agentId: "agent-compat-reviewer",
        kind: "meta",
        roomId: "room-compat",
      },
    });
    try {
      await state.finishLocalRun("run-waiting-bg-legacy", {
        type: "failed",
        error: "waiting_background timed out",
        failure: {
          code: "waiting_background_timeout",
          runtime_type: "antigravity",
          detail:
            "Background command timed out after 15m with no progress; activities=activity-1 (git show)",
        },
      });
      expect(finishCalls).toHaveLength(2);
      expect(finishCalls[0]).toMatchObject({
        type: "failed",
        failure: {
          code: "waiting_background_timeout",
          runtime_type: "antigravity",
        },
      });
      expect(finishCalls[1]).toEqual({
        type: "failed",
        error: "waiting_background timed out",
        failure: {
          code: "timeout",
          runtime_type: "antigravity",
          detail:
            "Background command timed out after 15m with no progress; activities=activity-1 (git show)",
        },
      });
    } finally {
      await state.close();
    }
  });
});
