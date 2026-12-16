import { describe, expect, it } from "vitest";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-client";

import {
  buildDryRunSignature,
  collectSelectedOperations,
  createInitialCrewDraft,
  crewDraftReducer,
  isOperationSelectable,
  operationHelperStatus,
  resolveEffectiveOperation,
  resolveGroupMembers,
  resolveProactiveCrewBanner,
  type CrewHelperSummary,
  type CrewOverview,
  type CrewProposedOperation,
  type CrewRevisionSummary,
  type CrewSuggestion,
} from "./crew-model";
import { classifyCrewError } from "./crew-transport";

const FUTURE_ISO = "2099-01-01T00:00:00Z";
const PAST_ISO = "2020-01-01T00:00:00Z";

function makeHelper(
  overrides: Partial<CrewHelperSummary> = {},
): CrewHelperSummary {
  return {
    actor_id: "actor-mina",
    description: "Weekly writing helper",
    display_name: "Mina",
    eligible_for_crew: true,
    group_ids: [],
    scenario_ids: [],
    status: "active",
    ...overrides,
  };
}

function makeOperation(
  overrides: Partial<CrewProposedOperation> = {},
): CrewProposedOperation {
  return {
    after_summary: "Coordinate weekly issue and wrap-up",
    before_summary: "Waits for manually forwarded notes",
    evidence_ids: ["ev-1"],
    impact_scope: "Applies only to Weekly Newsletter tasks",
    kind: "set_scenario_role",
    operation_id: "op-role-mina",
    payload: {
      group_key: "newsletter_desk",
      handoff_mode: "ask_user_first",
      responsibility: "Coordinate and wrap up weekly issues",
      role_kind: "coordinator",
      scenario_key: "weekly_newsletter",
      scenario_name: "Weekly Newsletter",
      template_kind: "expert_panel",
    },
    selectable: true,
    target_actor_id: "actor-mina",
    target_kind: "helper",
    target_label: "Mina",
    template_lens: "expert_panel",
    ...overrides,
  };
}

function makeSuggestion(
  overrides: Partial<CrewSuggestion> = {},
): CrewSuggestion {
  return {
    base_crew_version: 2,
    bottlenecks: [],
    created_at: "2026-12-13T08:00:00Z",
    evidence_items: [],
    expires_at: FUTURE_ISO,
    facts: [
      {
        basis: "observed_fact",
        evidence_ids: ["ev-1"],
        statement: "3 of 4 weekly issues had manual handoffs from Kai to Mina.",
      },
    ],
    headline: "Let Mina wrap up the next newsletter issue.",
    id: "csug-1",
    matter_key: "scenario:weekly_newsletter:manual_handoff",
    operations: [
      makeOperation({
        after_summary: "Place in Newsletter Desk group",
        before_summary: "Find two helpers separately",
        kind: "upsert_group",
        operation_id: "op-group",
        payload: {
          group_key: "newsletter_desk",
          group_name: "Newsletter Desk",
          member_actor_ids: ["actor-mina", "actor-kai"],
          purpose_slot: "scenario_entry",
          template_kind: "expert_panel",
        },
        target_actor_id: undefined,
        target_kind: "group",
        target_label: "Newsletter Desk",
      }),
      makeOperation(),
    ],
    origin: "proactive",
    out_of_scope_followups: [],
    recommended_template: "expert_panel",
    stale: false,
    status: "proposed",
    summary: "Both helpers are already active and keep their own chats.",
    template_lens: "expert_panel",
    unchanged_guarantees: [
      { code: "history_preserved" },
      { code: "memory_isolated" },
      { code: "no_group_chat_created" },
    ],
    verdict: "propose",
    ...overrides,
  };
}

function makeRevision(
  overrides: Partial<CrewRevisionSummary> = {},
): CrewRevisionSummary {
  return {
    applied_at: "2026-12-10T08:00:00Z",
    applied_crew_version: 3,
    applied_operation_ids: ["op-group", "op-role-mina"],
    base_crew_version: 2,
    id: "crev-1",
    review: {
      after: {
        comparable_task_count: 3,
        manual_handoff_count: 1,
        reassignment_count: 0,
        repeat_reminder_count: 0,
        window_days: 14,
      },
      before: {
        comparable_task_count: 4,
        manual_handoff_count: 3,
        reassignment_count: 1,
        repeat_reminder_count: 0,
        window_days: 28,
      },
      feedback: [],
      minimum_comparable_tasks: 2,
      readiness: "ready",
      revision_id: "crev-1",
    },
    summary: "Grouped Mina and Kai under Newsletter Desk",
    template_kind: "expert_panel",
    undoable: true,
    ...overrides,
  };
}

function makeOverview(overrides: Partial<CrewOverview> = {}): CrewOverview {
  return {
    active_suggestion: makeSuggestion(),
    another_me_room_id: "room-am",
    availability: { status: "ready" },
    crew_state_version: 2,
    groups: [],
    helpers: [
      makeHelper({ actor_id: "actor-mina", display_name: "Mina" }),
      makeHelper({ actor_id: "actor-kai", display_name: "Kai" }),
    ],
    preferences: {
      declined_matter_keys: [],
      preferred_templates: ["expert_panel"],
      proactive_enabled: true,
      updated_at: "2026-12-13T08:00:00Z",
    },
    recent_revisions: [],
    recent_suggestions: [],
    scenarios: [],
    templates: [],
    ...overrides,
  };
}

describe("crew-model (contract e5369fe19)", () => {
  it("excludes archived and ineligible helpers unless swapped to an active helper", () => {
    const helpers = new Map<string, CrewHelperSummary>([
      [
        "actor-active",
        makeHelper({ actor_id: "actor-active", display_name: "Mina" }),
      ],
      [
        "actor-archived",
        makeHelper({
          actor_id: "actor-archived",
          display_name: "OldHelper",
          eligible_for_crew: false,
          status: "archived",
        }),
      ],
    ]);
    const opActive = makeOperation({
      operation_id: "op-active",
      target_actor_id: "actor-active",
    });
    const opArchived = makeOperation({
      operation_id: "op-archived",
      target_actor_id: "actor-archived",
      target_label: "OldHelper",
    });
    const suggestion = makeSuggestion({ operations: [opActive, opArchived] });
    const draft = createInitialCrewDraft({
      crewStateVersion: 2,
      helpersById: helpers,
      scopeKey: "acct-1:t-1",
      suggestion,
    });

    expect([...draft.selectedIds]).toEqual(["op-active"]);
    expect(isOperationSelectable(opArchived, helpers)).toBe(false);

    // Swapping the archived target to an active eligible helper unlocks it.
    const swapped = isOperationSelectable(opArchived, helpers, {
      targetActorId: "actor-active",
      targetDisplayName: "Mina",
    });
    expect(swapped).toBe(true);
  });

  it("produces accurate CrewOperationOverride payloads for member, group name, and handoff mode edits", () => {
    const suggestion = makeSuggestion();
    const helpersById = new Map<string, CrewHelperSummary>([
      [
        "actor-mina",
        makeHelper({ actor_id: "actor-mina", display_name: "Mina" }),
      ],
      ["actor-kai", makeHelper({ actor_id: "actor-kai", display_name: "Kai" })],
    ]);
    let draft = createInitialCrewDraft({
      crewStateVersion: 2,
      helpersById,
      scopeKey: "acct-1:t-1",
      suggestion,
    });

    draft = crewDraftReducer(draft, {
      operationId: "op-group",
      override: { groupName: "Friday Desk" },
      type: "set_override",
    });
    draft = crewDraftReducer(draft, {
      operationId: "op-role-mina",
      override: {
        handoffMode: "direct_report",
        targetActorId: "actor-kai",
        targetDisplayName: "Kai",
      },
      type: "set_override",
    });

    const effectiveGroup = resolveEffectiveOperation(
      suggestion.operations[0]!,
      draft.overridesByOperationId["op-group"],
    );
    expect(effectiveGroup.groupName).toBe("Friday Desk");
    expect(effectiveGroup.targetLabel).toBe("Friday Desk");
    expect(effectiveGroup.customized).toBe(true);

    const effectiveRole = resolveEffectiveOperation(
      suggestion.operations[1]!,
      draft.overridesByOperationId["op-role-mina"],
    );
    expect(effectiveRole.targetLabel).toBe("Kai");
    expect(effectiveRole.handoffMode).toBe("direct_report");

    const bundle = collectSelectedOperations({
      helpersById,
      operations: suggestion.operations,
      overridesByOperationId: draft.overridesByOperationId,
      selectedIds: draft.selectedIds,
    });
    expect(bundle.selectedOperationIds).toEqual(["op-group", "op-role-mina"]);
    expect(bundle.overrides).toEqual([
      { group_name: "Friday Desk", operation_id: "op-group" },
      {
        handoff_mode: "direct_report",
        operation_id: "op-role-mina",
        target_actor_id: "actor-kai",
      },
    ]);
  });

  it("fails closed when a referenced helper is absent, blank-named, or roster is unloaded, without leaking internal actor IDs", () => {
    const familyCal = makeHelper({
      actor_id: "actor-family-cal",
      display_name: "Family Calendar",
    });
    const blankNameHelper = makeHelper({
      actor_id: "actor-blank",
      display_name: "   ",
    });
    const loadedRoster = new Map<string, CrewHelperSummary>([
      [familyCal.actor_id, familyCal],
      [blankNameHelper.actor_id, blankNameHelper],
    ]);

    const groupWithAbsent = makeOperation({
      kind: "upsert_group",
      operation_id: "op-group-absent",
      payload: {
        group_key: "family_group",
        group_name: "Family Group",
        member_actor_ids: ["actor-family-cal", "actor_absent"],
      },
      target_actor_id: undefined,
      target_kind: "group",
      target_label: "Family Group",
    });

    // Absent member in upsert_group is blocked and never leaks raw actor_absent into displayName.
    expect(operationHelperStatus(groupWithAbsent, loadedRoster)).toBe(
      "unavailable",
    );
    expect(isOperationSelectable(groupWithAbsent, loadedRoster)).toBe(false);
    expect(resolveGroupMembers(groupWithAbsent, loadedRoster)).toEqual([
      {
        actorId: "actor-family-cal",
        displayName: "Family Calendar",
        status: "eligible",
      },
      {
        actorId: "actor_absent",
        status: "unavailable",
      },
    ]);

    // Blank display_name yields undefined displayName (never leaks actor-blank).
    const groupWithBlank = makeOperation({
      kind: "upsert_group",
      operation_id: "op-group-blank",
      payload: {
        group_key: "blank_group",
        group_name: "Blank Group",
        member_actor_ids: ["actor-blank"],
      },
      target_actor_id: undefined,
      target_kind: "group",
      target_label: "Blank Group",
    });
    expect(
      resolveGroupMembers(groupWithBlank, loadedRoster)[0]?.displayName,
    ).toBeUndefined();

    // Unloaded roster (helpersById === undefined) fails closed for any helper-referencing op.
    expect(operationHelperStatus(groupWithAbsent, undefined)).toBe(
      "unavailable",
    );
    expect(isOperationSelectable(groupWithAbsent, undefined)).toBe(false);

    // Absent entry_agent_actor_id and handoff_to_actor_id fail closed until explicitly swapped.
    const roleWithAbsentHandoff = makeOperation({
      operation_id: "op-role-handoff",
      payload: {
        entry_agent_actor_id: "actor_entry_gone",
        handoff_mode: "ask_user_first",
        handoff_to_actor_id: "actor_handoff_gone",
        role_kind: "specialist",
        scenario_key: "weekly_newsletter",
      },
      target_actor_id: "actor-family-cal",
      target_label: "Family Calendar",
    });
    expect(operationHelperStatus(roleWithAbsentHandoff, loadedRoster)).toBe(
      "unavailable",
    );
    expect(isOperationSelectable(roleWithAbsentHandoff, loadedRoster)).toBe(
      false,
    );
    expect(
      isOperationSelectable(roleWithAbsentHandoff, loadedRoster, {
        entryAgentActorId: "actor-family-cal",
        handoffToActorId: "actor-family-cal",
      }),
    ).toBe(true);
  });

  it("changes dry-run signature whenever selection, overrides, or prompt change", () => {
    const s1 = buildDryRunSignature(new Set(["a", "b"]), {}, "Write issue");
    const s2 = buildDryRunSignature(new Set(["a"]), {}, "Write issue");
    const s3 = buildDryRunSignature(
      new Set(["a", "b"]),
      { a: { targetActorId: "actor-2" } },
      "Write issue",
    );
    const s4 = buildDryRunSignature(new Set(["a", "b"]), {}, "Weekend trip");
    expect(new Set([s1, s2, s3, s4]).size).toBe(4);
  });

  it("defaults missing preferences to enabled and skips incomplete reviews", () => {
    const overview = makeOverview();
    Reflect.deleteProperty(overview, "preferences");
    const base = {
      activeRoomId: "room-am",
      anotherMeRoomId: "room-am",
      isChannel: false,
      isDirectRoom: true,
      isSideChat: false,
      overview,
      quietActive: false,
    };
    expect(resolveProactiveCrewBanner(base)).toEqual({
      kind: "suggestion",
      suggestion: overview.active_suggestion,
    });
    const revision = makeRevision();
    Reflect.deleteProperty(revision, "review");
    expect(
      resolveProactiveCrewBanner({
        ...base,
        overview: {
          ...overview,
          active_suggestion: undefined,
          recent_revisions: [revision],
        },
      }),
    ).toBeNull();
  });

  it("restricts proactive banner strictly to owner Another Me direct room and honors preferences/staleness", () => {
    const overview = makeOverview();
    const base = {
      activeRoomId: "room-am",
      anotherMeRoomId: "room-am",
      isChannel: false,
      isDirectRoom: true,
      isSideChat: false,
      overview,
      quietActive: false,
    };

    expect(resolveProactiveCrewBanner(base)?.kind).toBe("suggestion");
    expect(
      resolveProactiveCrewBanner({ ...base, activeRoomId: "room-other" }),
    ).toBeNull();
    expect(
      resolveProactiveCrewBanner({ ...base, isDirectRoom: false }),
    ).toBeNull();
    expect(
      resolveProactiveCrewBanner({ ...base, isSideChat: true }),
    ).toBeNull();
    expect(resolveProactiveCrewBanner({ ...base, isChannel: true })).toBeNull();
    expect(
      resolveProactiveCrewBanner({ ...base, quietActive: true }),
    ).toBeNull();
    expect(
      resolveProactiveCrewBanner({
        ...base,
        overview: makeOverview({
          preferences: {
            ...overview.preferences,
            proactive_enabled: false,
          },
        }),
      }),
    ).toBeNull();
    expect(
      resolveProactiveCrewBanner({
        ...base,
        overview: makeOverview({
          preferences: {
            ...overview.preferences,
            snoozed_until: FUTURE_ISO,
          },
        }),
      }),
    ).toBeNull();
    expect(
      resolveProactiveCrewBanner({
        ...base,
        overview: makeOverview({
          active_suggestion: makeSuggestion({ stale: true }),
        }),
      }),
    ).toBeNull();
    expect(
      resolveProactiveCrewBanner({
        ...base,
        overview: makeOverview({
          active_suggestion: makeSuggestion({ expires_at: PAST_ISO }),
        }),
      }),
    ).toBeNull();

    // Surfaces pending review when no active suggestion is open.
    const reviewBanner = resolveProactiveCrewBanner({
      ...base,
      overview: makeOverview({
        active_suggestion: undefined,
        recent_revisions: [makeRevision()],
      }),
    });
    expect(reviewBanner?.kind).toBe("review");
  });

  it("classifies every machine-readable error code in crew-contract.md §4", () => {
    const err = (status: number, code: string, message: string) =>
      new TeamHubError({ code, message, status });
    const cases: readonly [unknown, string][] = [
      [new TeamHubTransportError(), "network"],
      [err(409, "CREW_VERSION_CONFLICT", "v"), "stale_revision"],
      [err(409, "CREW_SUGGESTION_EXPIRED", "e"), "expired"],
      [err(409, "CREW_SUGGESTION_STALE", "s"), "stale_suggestion"],
      [err(409, "CREW_HELPER_ARCHIVED", "a"), "helper_archived"],
      [err(409, "CREW_HELPER_UNAVAILABLE", "u"), "helper_unavailable"],
      [err(409, "CREW_UNDO_CONFLICT", "u"), "undo_conflict"],
      [err(409, "CREW_REVISION_ALREADY_UNDONE", "u"), "already_undone"],
      [err(409, "IDEMPOTENCY_KEY_REUSED", "i"), "conflict"],
      [err(502, "CREW_DIAGNOSIS_INVALID_OUTPUT", "b"), "diagnosis_invalid"],
      [err(503, "CREW_MODEL_UNCONFIGURED", "m"), "model_unconfigured"],
      [err(503, "CREW_COMPUTER_OFFLINE", "o"), "computer_offline"],
      [err(503, "CREW_RUNTIME_UNAVAILABLE", "r"), "runtime_unavailable"],
      [err(403, "FORBIDDEN", "f"), "unauthorized"],
    ];

    for (const [error, expectedKind] of cases) {
      expect(classifyCrewError(error).kind).toBe(expectedKind);
    }
  });
});
