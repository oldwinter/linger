import { describe, expect, it } from "vitest";

import type {
  LiveStudioSnapshotResponse,
  StudioAgentState,
} from "@/features/live-studio/types";
import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";

import {
  buildTowerViewModel,
  containsDeveloperJargon,
  sanitizeEverydayActivity,
  TOWER_ENGINE_VISUALS,
} from "./tower-data-adapter";

const ALL_NINE_RUNTIMES: readonly TeamHubLocalRuntimeType[] = [
  "antigravity",
  "claude",
  "codex",
  "cursor",
  "dsh",
  "gemini",
  "hermes",
  "opencode",
  "pi",
];

const ALL_SEVEN_STATES: readonly StudioAgentState[] = [
  "needs_you",
  "working",
  "error",
  "waiting_quota",
  "look_around",
  "done",
  "idle",
];

describe("agent-tower data adapter (tower-data-adapter.ts)", () => {
  it("maps all 9 official Harness Runtimes and Another Me with distinct palettes and badges", () => {
    const snapshot: LiveStudioSnapshotResponse = {
      agents: [
        {
          actor_id: "actor-am",
          avatar_key: "figure:polar_bear:BA4734",
          compacting: false,
          display_name: "Another Me",
          error_streak: 0,
          role: "Personal Chief of Staff",
          state: "working",
          updated_at: "2026-12-26T00:00:00Z",
        },
        ...ALL_NINE_RUNTIMES.map((rt, idx) => ({
          actor_id: `actor-${rt}`,
          avatar_key: "figure:band_04:698470",
          compacting: false,
          display_name: `Agent ${rt}`,
          error_streak: 0,
          role: "Specialist",
          state: ALL_SEVEN_STATES[idx % ALL_SEVEN_STATES.length]!,
          updated_at: "2026-12-26T00:00:00Z",
        })),
      ],
      generated_at: "2026-12-26T00:00:00Z",
      handoff_edges: [],
      studio_lighting: "night_quota_wait",
      quota_reset_at: "2026-12-26T01:30:00Z",
    };

    const tenantAgents = ALL_NINE_RUNTIMES.map((rt) => ({
      actor: {
        created_at: "2026-12-26T00:00:00Z",
        display_name: `Agent ${rt}`,
        handle: `@${rt}`,
        id: `actor-${rt}`,
        kind: "agent" as const,
        tenant_id: "tenant-1",
      },
      agent_management_id: `mgmt-${rt}`,
      agent_type: "general" as const,
      configuration_revision: 1,
      created_at: "2026-12-26T00:00:00Z",
      created_by: {
        display_name: "Alex",
        id: "actor-user",
        kind: "human" as const,
      },
      description: `Runs on ${rt}`,
      runtime: {
        placement: {
          computer_id: "comp-1",
          kind: "local_computer",
          runtime_type: rt,
        },
      },
      skill_bindings: [],
      updated_at: "2026-12-26T00:00:00Z",
      visibility_scope: "sponsor" as const,
    }));

    const vm = buildTowerViewModel({
      snapshot,
      tenantAgents: tenantAgents as unknown as Parameters<
        typeof buildTowerViewModel
      >[0]["tenantAgents"],
      anotherMe: {
        agent_actor_id: "actor-am",
        room_id: "room-am",
      },
    });

    expect(vm.isNightQuotaWait).toBe(true);
    expect(vm.quotaResetAt).toBe("2026-12-26T01:30:00Z");
    expect(vm.agents).toHaveLength(10);

    const anotherMe = vm.agents.find((a) => a.actorId === "actor-am");
    expect(anotherMe?.isAnotherMe).toBe(true);
    expect(anotherMe?.species).toBe("another_me");
    expect(anotherMe?.directRoomId).toBe("room-am");

    for (const rt of ALL_NINE_RUNTIMES) {
      const record = vm.agents.find((a) => a.actorId === `actor-${rt}`);
      expect(record?.runtimeType).toBe(rt);
      expect(record?.engineVisual).toEqual(TOWER_ENGINE_VISUALS[rt]);
    }
  });

  it("filters developer jargon (including underscore compounds and Chinese terms) out of Everyday Mode", () => {
    const jargonSamples = [
      "Rebasing git worktree for repo sync",
      "Checking git_worktree status",
      "Resolving work_item_42 queue",
      "Local daemon PID 4812 restarted",
      "oMLX KV Cache at 82% over SSE stream",
      "Compacting harness work_item context",
      "Cloning project repository",
      "Running at 58.4 tok/s on GPU",
      "WebGL2 60 fps telemetry API CLI",
      "\u5b88\u62a4\u8fdb\u7a0b\u5df2\u91cd\u542f",
      "\u6b63\u5728\u68c0\u67e5\u5de5\u4f5c\u6811\u4e0e\u4ee3\u7801\u4ed3\u5e93",
      "\u4e0a\u4e0b\u6587\u538b\u7f29\u4e0e\u663e\u5361\u9065\u6d4b\u7b97\u529b\u69fd\u4f4d",
    ];
    for (const sample of jargonSamples) {
      expect(containsDeveloperJargon(sample)).toBe(true);
      expect(sanitizeEverydayActivity(sample)).toBeNull();
    }

    const friendly = "Drafting your morning priorities and travel checklist";
    expect(containsDeveloperJargon(friendly)).toBe(false);
    expect(sanitizeEverydayActivity(friendly)).toBe(friendly);

    // Ensure letter-bounded pattern avoids false positives on everyday words
    expect(
      containsDeveloperJargon("Rapidly organizing your capital trip"),
    ).toBe(false);
  });

  it("builds separate B1 Everyday and Engineering summaries and handles empty state", () => {
    const vm = buildTowerViewModel({
      snapshot: {
        agents: [],
        generated_at: "2026-12-26T00:00:00Z",
        handoff_edges: [],
        studio_lighting: "day",
      },
      localComputers: [
        {
          computer_id: "comp-m3",
          display_name: "Studio Mac",
          status: "online",
        },
      ] as Parameters<typeof buildTowerViewModel>[0]["localComputers"],
      systemTelemetry: {
        online: true,
        telemetry: {
          hardware: {
            chip_name: "Apple M3",
            gpu: { util_pct: 42 },
            memory: {
              total_bytes: 24 * 1024 ** 3,
              used_bytes: 12 * 1024 ** 3,
            },
          },
          inference: {
            active_slots: 2,
            decode_tok_s: 58.4,
            kv_cache_used_pct: 31,
            loaded_models: [{ id: "qwen3-8b", name: "Qwen3 8B" }],
          },
        },
      } as unknown as Parameters<
        typeof buildTowerViewModel
      >[0]["systemTelemetry"],
      routines: [
        { enabled: true, id: "r1", name: "Morning Digest" },
        { enabled: false, id: "r2", name: "Paused" },
      ] as unknown as Parameters<typeof buildTowerViewModel>[0]["routines"],
    });

    expect(vm.isEmpty).toBe(true);
    expect(vm.basementEveryday).toEqual({
      activeAutomationCount: 1,
      computerName: "Studio Mac",
      loadedModelCount: 1,
      online: true,
    });
    expect(vm.basementEngineering).toEqual({
      activeAutomationCount: 1,
      activeSlots: 2,
      chipName: "Apple M3",
      computerId: "comp-m3",
      computerName: "Studio Mac",
      decodeTokS: 58.4,
      gpuUtilizationPct: 42,
      kvCacheUsedPct: 31,
      loadedModels: ["Qwen3 8B"],
      memoryTotalGb: 24,
      memoryUsedGb: 12,
      online: true,
    });
  });
});
