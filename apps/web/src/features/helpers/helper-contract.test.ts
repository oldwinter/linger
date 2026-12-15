import { afterEach, describe, expect, it } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import type {
  TeamHubRoomListItem,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { latestHelperAgent } from "./helper-overview";
import {
  extractNeverRedlinesFromInstructions,
  extractPermanentRulesFromInstructions,
} from "./helper-brief";
import {
  archiveHelper,
  composeHelperInstructions,
  deleteHelperKnowledgeSource,
  formatHelperHandoffCandidateLabel,
  fromWireHelperPurpose,
  localizeHelperHandoffCandidateTitle,
  planHelperIntake,
  resolveHelperProfileFromAgent,
  resolveUpdatedHelperInstructions,
  restoreHelper,
  toWireHelperPurpose,
  updateHelperProfile,
} from "./helper-contract";

function makeAgent(
  overrides: Partial<TeamHubTenantAgent> = {},
): TeamHubTenantAgent {
  return {
    actor: {
      id: "actor-1",
      tenant_id: "t-1",
      kind: "agent",
      display_name: "Trip Planner",
      created_at: "2026-12-01T00:00:00Z",
    },
    agent_type: "general",
    configuration_revision: 4,
    created_by: {
      id: "human-1",
      tenant_id: "t-1",
      kind: "human",
      display_name: "Owner",
    },
    description: "Plan weekend trip",
    helper_purpose: "one_time_goal",
    helper_rule: "Itinerary confirmed",
    instructions: "Plan trip",
    status: "active",
    visibility_scope: "sponsor",
    ...overrides,
  } as TeamHubTenantAgent;
}

describe("helper-contract wire integration", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("takes the entire newer direct snapshot while the overview refreshes, preferring the overview on ties", () => {
    const overview = makeAgent();
    const direct = makeAgent({
      configuration_revision: 5,
      instructions: "Updated instructions",
    });
    expect(latestHelperAgent(overview, direct)).toBe(direct);
    expect(latestHelperAgent(direct, overview)).toBe(direct);
    expect(latestHelperAgent(overview, makeAgent())).toBe(overview);
    expect(latestHelperAgent(undefined, direct)).toBe(direct);
    expect(latestHelperAgent(overview, undefined)).toBe(overview);
  });

  it("maps UI HelperPurpose cleanly to and from canonical TeamHub OpenAPI values", () => {
    expect(toWireHelperPurpose("goal")).toBe("one_time_goal");
    expect(toWireHelperPurpose("ongoing")).toBe("ongoing_help");
    expect(toWireHelperPurpose("reference")).toBe("on_demand_qa");

    expect(fromWireHelperPurpose("one_time_goal")).toBe("goal");
    expect(fromWireHelperPurpose("ongoing_help")).toBe("ongoing");
    expect(fromWireHelperPurpose("on_demand_qa")).toBe("reference");
    expect(fromWireHelperPurpose(undefined)).toBeUndefined();
  });

  it("resolves structured helper metadata and archived status from TenantAgent and Direct Room", () => {
    const active = resolveHelperProfileFromAgent({
      agent: makeAgent({ direct_room_id: "room-1" }),
      currentActorId: "human-1",
    });
    expect(active).toMatchObject({
      actorId: "actor-1",
      archived: false,
      canArchive: true,
      canEdit: true,
      canWriteMaterials: true,
      expectation: "Itinerary confirmed",
      purpose: "goal",
      roomId: "room-1",
    });

    const archivedFromRoom = resolveHelperProfileFromAgent({
      agent: makeAgent({ status: "archived" }),
      currentActorId: "human-1",
      directRoom: {
        direct_peer_archived: true,
        id: "room-1",
      } as TeamHubRoomListItem,
    });
    expect(archivedFromRoom.archived).toBe(true);
    expect(archivedFromRoom.canEdit).toBe(false);
    expect(archivedFromRoom.canWriteMaterials).toBe(false);
    expect(archivedFromRoom.canArchive).toBe(true);
  });

  it("calls transactional archive and restore endpoints with optimistic revision and idempotency keys", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createAppQueryClient();
    const archiveCalls: Array<{ body: unknown; key: string | null }> = [];
    const restoreCalls: Array<{ body: unknown; key: string | null }> = [];

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/archive",
      ({ body, request }) => {
        archiveCalls.push({
          body,
          key: request.headers.get("Idempotency-Key"),
        });
        return {
          agent: makeAgent({ configuration_revision: 5, status: "archived" }),
          canceled_run_ids: [],
          kept_open_work_item_ids: ["wi-1"],
          kept_pending_decision_ids: [],
          paused_routine_ids: ["rt-1"],
          unassigned_work_item_ids: [],
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/restore",
      ({ body, request }) => {
        restoreCalls.push({
          body,
          key: request.headers.get("Idempotency-Key"),
        });
        return {
          agent: makeAgent({ configuration_revision: 6, status: "active" }),
          open_work_item_count: 1,
          paused_routine_count: 1,
          pending_decision_count: 0,
        };
      },
    );

    const archived = await archiveHelper(runtime.client, queryClient, {
      agentId: "actor-1",
      expectedConfigurationRevision: 4,
      roomId: "room-1",
      tenantId: "t-1",
    });
    expect(archived.paused_routine_ids).toEqual(["rt-1"]);
    expect(archiveCalls[0]?.key).toBeTruthy();
    expect(archiveCalls[0]?.body).toEqual({
      active_run_policy: "block",
      expected_configuration_revision: 4,
      open_work_policy: "keep_open",
      pending_decision_policy: "keep_open",
    });

    const restored = await restoreHelper(runtime.client, queryClient, {
      agentId: "actor-1",
      expectedConfigurationRevision: 5,
      roomId: "room-1",
      tenantId: "t-1",
    });
    expect(restored.paused_routine_count).toBe(1);
    expect(restoreCalls[0]?.key).toBeTruthy();
    expect(restoreCalls[0]?.body).toEqual({
      expected_configuration_revision: 5,
    });
  });

  it("calls intake-plan and deletes a knowledge source cleanly", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createAppQueryClient();
    const deletedIds: string[] = [];

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/helpers/intake-plan",
      () => ({
        consent_required: true,
        conversation_extracts: [],
        default_runtime_available: true,
        purpose_options: [],
        selected_purpose: "ongoing_help",
        similar_helpers: [],
      }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources/{sourceId}",
      ({ params }) => {
        deletedIds.push(params.sourceId ?? "");
        return undefined;
      },
    );

    const plan = await planHelperIntake(runtime.client, {
      intentText: "Remind me every Sunday to prep meals",
      preferredPurpose: "ongoing",
      tenantId: "t-1",
    });
    expect(plan.selected_purpose).toBe("ongoing_help");
    expect(plan.consent_required).toBe(true);

    await deleteHelperKnowledgeSource(runtime.client, queryClient, {
      agentId: "actor-1",
      sourceId: "ks-99",
      tenantId: "t-1",
    });
    expect(deletedIds).toEqual(["ks-99"]);
  });

  it("preserves custom instructions, confirmed reusable experience, Never redlines, and Permanent Rules on updateHelperProfile (#1508)", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = createAppQueryClient();
    const patchedBodies: Record<string, unknown>[] = [];
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body }) => {
        patchedBodies.push(body as Record<string, unknown>);
        return makeAgent();
      },
    );

    // 1. Renaming a helper with custom user-authored instructions keeps prose + Never + Permanent Rules verbatim.
    const customInstructions = [
      "You are my senior architecture reviewer.",
      "Always explain tradeoffs concisely.",
      "",
      "## Never",
      "- Never push directly to main",
      "",
      "## Permanent Rules",
      "- Keep PR diffs focused",
    ].join("\n");
    await updateHelperProfile(runtime.client, queryClient, {
      agentId: "actor-1",
      description: "Architecture reviewer",
      existingInstructions: customInstructions,
      expectation: "Clear review comments",
      expectedConfigurationRevision: 4,
      name: "Senior Reviewer v2",
      neverRules: ["Never push directly to main"],
      purpose: "goal",
      tenantId: "t-1",
    });
    const rawCustom = patchedBodies[0]?.instructions;
    const savedCustom = typeof rawCustom === "string" ? rawCustom : "";
    expect(savedCustom).toContain("You are my senior architecture reviewer.");
    expect(savedCustom).toContain("Always explain tradeoffs concisely.");
    expect(savedCustom).toContain("- Never push directly to main");
    expect(savedCustom).toContain(
      "## Permanent Rules\n- Keep PR diffs focused",
    );
    expect(savedCustom).not.toContain(
      "Focus on completing the user's goal cleanly and clearly.",
    );

    // 2. Switching purpose on a helper with Confirmed reusable experience updates only the managed header.
    const generatedWithExperience = composeHelperInstructions({
      confirmedExperiences: [
        "Always cite file paths",
        "Summarize blockers first",
      ],
      description: "Weekly release notes",
      expectation: "Notes published",
      neverRules: ["Never fabricate data"],
      permanentRules: ["Use short paragraphs"],
      purpose: "goal",
    });
    const switched = resolveUpdatedHelperInstructions({
      description: "Weekly release check-ins",
      existingInstructions: generatedWithExperience,
      expectation: "Every Friday",
      neverRules: ["Never fabricate data"],
      purpose: "ongoing",
    });
    expect(switched).toContain("Provide ongoing follow-up help.");
    expect(switched).toContain("Preferred cadence: Every Friday");
    expect(switched).toContain("Scope: Weekly release check-ins");
    expect(switched).toContain("Confirmed reusable experience:");
    expect(switched).toContain("- Always cite file paths");
    expect(switched).toContain("- Summarize blockers first");
    expect(switched).toContain("## Never\n- Never fabricate data");
    expect(switched).toContain("## Permanent Rules\n- Use short paragraphs");
  });

  it("localizes generated helper instructions and handoff candidate labels for zh-CN while keeping en and bilingual rule parsing intact (#1509)", async () => {
    await setLanguage("zh-CN");

    const goalZh = composeHelperInstructions({
      confirmedExperiences: ["Slice 03"],
      description: "Dogfood Slice 03",
      expectation: "Slice 03 done",
      neverRules: ["Never fabricate data"],
      permanentRules: ["Keep summaries concise"],
      purpose: "goal",
    });
    expect(goalZh).toContain(zhCN.helpers.instructionPurposeGoal);
    expect(goalZh).toContain(
      zhCN.helpers.instructionCompletionCriteria.replace(
        "{value}",
        "Slice 03 done",
      ),
    );
    expect(goalZh).toContain(
      zhCN.helpers.instructionScope.replace("{value}", "Dogfood Slice 03"),
    );
    expect(goalZh).toContain(
      zhCN.helpers.instructionConfirmedExperienceHeading,
    );
    expect(goalZh).not.toContain("Focus on completing");
    expect(goalZh).not.toContain("Completion criteria:");
    expect(goalZh).not.toContain("Scope:");
    expect(goalZh).not.toContain("Confirmed reusable experience:");

    const ongoingZh = composeHelperInstructions({
      description: "Weekly check-in",
      expectation: "Every Sunday",
      purpose: "ongoing",
    });
    expect(ongoingZh).toContain(zhCN.helpers.instructionPurposeOngoing);
    expect(ongoingZh).toContain(
      zhCN.helpers.instructionPreferredCadence.replace(
        "{value}",
        "Every Sunday",
      ),
    );
    expect(ongoingZh).not.toContain("Preferred cadence:");

    const refZh = composeHelperInstructions({
      description: "Knowledge base",
      expectation: "Saved docs",
      purpose: "reference",
    });
    expect(refZh).toContain(zhCN.helpers.instructionPurposeReference);
    expect(refZh).toContain(
      zhCN.helpers.instructionPrioritySources.replace("{value}", "Saved docs"),
    );
    expect(refZh).not.toContain("Priority reference sources:");

    // Updating a zh-CN generated helper replaces only the managed header and preserves experience + Never + Permanent Rules.
    const updatedZh = resolveUpdatedHelperInstructions({
      description: "Updated scope",
      existingInstructions: goalZh,
      expectation: "Every Friday",
      neverRules: ["Never fabricate data"],
      purpose: "ongoing",
    });
    expect(updatedZh).toContain(zhCN.helpers.instructionPurposeOngoing);
    expect(updatedZh).toContain(
      zhCN.helpers.instructionPreferredCadence.replace(
        "{value}",
        "Every Friday",
      ),
    );
    expect(updatedZh).toContain(
      zhCN.helpers.instructionScope.replace("{value}", "Updated scope"),
    );
    expect(updatedZh).toContain(
      zhCN.helpers.instructionConfirmedExperienceHeading,
    );
    expect(updatedZh).toContain("- Slice 03");
    expect(extractNeverRedlinesFromInstructions(updatedZh)).toEqual([
      "Never fabricate data",
    ]);
    expect(extractPermanentRulesFromInstructions(updatedZh)).toEqual([
      "Keep summaries concise",
    ]);

    // Also supports Chinese headings for Never and Permanent Rules extraction.
    const zhHeadings = [
      "## \u7edd\u4e0d",
      "- Rule A",
      "",
      "## \u6c38\u4e45\u89c4\u5219",
      "- Rule B",
    ].join("\n");
    expect(extractNeverRedlinesFromInstructions(zhHeadings)).toEqual([
      "Rule A",
    ]);
    expect(extractPermanentRulesFromInstructions(zhHeadings)).toEqual([
      "Rule B",
    ]);

    // Localizes built-in backend handoff titles in zh-CN while preserving custom user titles verbatim.
    expect(
      formatHelperHandoffCandidateLabel({
        content: "Slice 03 verified",
        source_kind: "helper_rule",
        title: "Helper guideline",
      }),
    ).toBe(`${zhCN.helpers.handoffSourceHelperRule}\uff1aSlice 03 verified`);
    expect(
      formatHelperHandoffCandidateLabel({
        content: "Memory recap",
        source_kind: "memory_summary",
        title: "Working memory summary",
      }),
    ).toBe(`${zhCN.helpers.handoffSourceMemorySummary}\uff1aMemory recap`);
    expect(
      formatHelperHandoffCandidateLabel({
        content: "All checks green",
        source_kind: "deliverable",
        title: "Goal completion summary",
      }),
    ).toBe(`${zhCN.helpers.handoffSourceGoalSummary}\uff1aAll checks green`);
    expect(
      localizeHelperHandoffCandidateTitle({
        source_kind: "knowledge_note",
        title: "Custom Runbook",
      }),
    ).toBe("Custom Runbook");
    expect(
      localizeHelperHandoffCandidateTitle({
        source_kind: "deliverable",
        title: "Q3 Budget Report",
      }),
    ).toBe("Q3 Budget Report");

    // Switching back to English restores English templates and labels, and still recognizes zh-CN headers on edit.
    await setLanguage("en");
    const migratedToEn = resolveUpdatedHelperInstructions({
      description: "English scope",
      existingInstructions: goalZh,
      expectation: "English done",
      purpose: "goal",
    });
    expect(migratedToEn).toContain(
      "Focus on completing the user's goal cleanly and clearly.",
    );
    expect(migratedToEn).toContain("Completion criteria: English done");
    expect(migratedToEn).toContain("Scope: English scope");
    expect(migratedToEn).not.toContain(zhCN.helpers.instructionPurposeGoal);
    expect(
      formatHelperHandoffCandidateLabel({
        content: "Slice 03 verified",
        source_kind: "helper_rule",
        title: "Helper guideline",
      }),
    ).toBe("Helper guideline: Slice 03 verified");
  });
});
