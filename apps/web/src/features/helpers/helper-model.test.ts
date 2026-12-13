// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import type {
  TeamHubMessage,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

import {
  buildInitialHandoffSelection,
  buildReuseExperienceDraft,
  computeArchiveImpact,
  computePurposeChangeImpact,
  extractMessageCitations,
  filterAuthorizedHandoffTargets,
  findSimilarHelpers,
  formatDistinctHelperOption,
  groupDirectRoomsByPurpose,
  readHelperSidebarGrouping,
  recommendHelperPurpose,
  suggestHelperName,
  summarizeHelperGoals,
  UNCLASSIFIED_HELPER_GROUP_ID,
  writeHelperSidebarGrouping,
  type HelperProfileSummary,
} from "./helper-model";
import {
  clearHelperSidebarPreferences,
  hasHelperSidebarPreferences,
} from "./profile";

function makeHelper(
  overrides: Partial<HelperProfileSummary> = {},
): HelperProfileSummary {
  return {
    actorId: "actor-1",
    roomId: "room-1",
    name: "Trip Planner",
    description: "Organize family trip checklist and logistics",
    purpose: "goal",
    expectation: "Itinerary and budget confirmed",
    archived: false,
    isAnotherMe: false,
    canEdit: true,
    canArchive: true,
    canWriteMaterials: true,
    configurationRevision: 1,
    ...overrides,
  };
}

function makeRoom(
  id: string,
  actorId: string,
  name: string,
): TeamHubRoomListItem {
  return {
    id,
    tenant_id: "t-1",
    kind: "direct",
    name,
    created_by: {
      id: "human-1",
      tenant_id: "t-1",
      kind: "human",
      display_name: "Owner",
    },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    latest_room_seq: 1,
    read_through_room_seq: 1,
    unread_message_count: 0,
    unread_mention_count: 0,
    direct_peer: {
      id: actorId,
      tenant_id: "t-1",
      kind: "agent",
      display_name: name,
    },
    direct_peer_active: true,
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
    title: "Draft moving checklist",
    description: "Room by room packing list",
    referenced_actors: [],
    priority: "medium",
    state: "in_progress",
    revision: 1,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  } as TeamHubWorkItem;
}

function makeRoutine(overrides: Partial<TeamHubRoutine> = {}): TeamHubRoutine {
  return {
    id: "rt-1",
    tenant_id: "t-1",
    room_id: "room-1",
    name: "Weekly menu check",
    instruction: "Prepare next week's menu",
    enabled: true,
    revision: 1,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  } as TeamHubRoutine;
}

describe("helper-model", () => {
  describe("recommendHelperPurpose and suggestHelperName", () => {
    it("recommends ongoing for recurring English and Chinese intents", () => {
      expect(
        recommendHelperPurpose("Remind me every Sunday to plan dinners"),
      ).toMatchObject({ purpose: "ongoing", matched: true });
      // "\u6bcf\u5468\u5e2e\u6211\u60f3\u597d\u4e00\u5bb6\u4eba\u7684\u665a\u9910" = weekly dinner plan
      expect(
        recommendHelperPurpose(
          "\u6bcf\u5468\u5e2e\u6211\u60f3\u597d\u4e00\u5bb6\u4eba\u7684\u665a\u9910",
        ),
      ).toMatchObject({ purpose: "ongoing", matched: true });
    });

    it("recommends reference for lookup and notes intents", () => {
      expect(
        recommendHelperPurpose(
          "Answer questions from my plant care handbook when I ask",
        ),
      ).toMatchObject({ purpose: "reference", matched: true });
      // "\u6211\u95ee\u5230\u517b\u82b1\u65f6\uff0c\u5e2e\u6211\u67e5\u517b\u62a4\u7b14\u8bb0"
      expect(
        recommendHelperPurpose(
          "\u6211\u95ee\u5230\u517b\u82b1\u65f6\uff0c\u5e2e\u6211\u67e5\u517b\u62a4\u7b14\u8bb0",
        ),
      ).toMatchObject({ purpose: "reference", matched: true });
    });

    it("defaults to goal for finite tasks and strips polite prefixes for suggestedName", () => {
      const rec = recommendHelperPurpose(
        "Please help me organize apartment move before month end",
      );
      expect(rec.purpose).toBe("goal");
      expect(rec.matched).toBe(true);
      expect(rec.suggestedName).toBe("organize apartment mov");
      expect(suggestHelperName("   ")).toBe("");
    });
  });

  describe("findSimilarHelpers", () => {
    it("matches active non-Another-Me helpers and excludes archived helpers", () => {
      const helpers = [
        makeHelper({
          actorId: "a-active",
          name: "Moving Checklist",
          description: "Apartment packing and handover checklist",
        }),
        makeHelper({
          actorId: "a-archived",
          name: "Moving Archive",
          description: "Apartment packing list",
          archived: true,
        }),
        makeHelper({
          actorId: "a-another-me",
          name: "Another Me",
          description: "Apartment packing",
          isAnotherMe: true,
        }),
      ];

      const matches = findSimilarHelpers(
        "Help with apartment packing before moving",
        helpers,
      );
      expect(matches.map((item) => item.helper.actorId)).toEqual(["a-active"]);
    });
  });

  describe("groupDirectRoomsByPurpose", () => {
    it("orders goal, ongoing, reference, then unclassified legacy helpers", () => {
      const rooms = [
        makeRoom("r-legacy", "a-legacy", "Legacy Agent"),
        makeRoom("r-ref", "a-ref", "Plant Notes"),
        makeRoom("r-goal", "a-goal", "Home Move"),
        makeRoom("r-ongoing", "a-ongoing", "Weekly Menu"),
      ];
      const map = new Map([
        ["a-goal", "goal" as const],
        ["a-ongoing", "ongoing" as const],
        ["a-ref", "reference" as const],
        ["a-legacy", undefined],
      ]);

      const groups = groupDirectRoomsByPurpose({
        purposeByActorId: map,
        rooms,
      });
      expect(groups?.map((group) => group.id)).toEqual([
        "goal",
        "ongoing",
        "reference",
        UNCLASSIFIED_HELPER_GROUP_ID,
      ]);
      expect(groups?.[0]?.rooms.map((room) => room.id)).toEqual(["r-goal"]);
    });
  });

  describe("summarizeHelperGoals", () => {
    it("tracks parallel active work, pending decisions, and completed goals", () => {
      const summary = summarizeHelperGoals({
        activeRunsCount: 2,
        pendingDecisionCardsCount: 1,
        workItems: [
          makeWorkItem({
            id: "w-1",
            state: "in_progress",
            task_execution: {
              status: "running",
            } as TeamHubWorkItem["task_execution"],
          }),
          makeWorkItem({
            id: "w-2",
            state: "waiting",
            task_execution: {
              status: "waiting_for_approval",
            } as TeamHubWorkItem["task_execution"],
          }),
          makeWorkItem({ id: "w-3", state: "resolved" }),
        ],
      });
      expect(summary.activeGoals).toHaveLength(2);
      expect(summary.completedGoals).toHaveLength(1);
      expect(summary.runningCount).toBe(2);
      expect(summary.pendingDecisionCount).toBe(1);
      expect(summary.parallelActiveCount).toBe(2);
    });
  });

  describe("computeArchiveImpact", () => {
    it("blocks direct archive when work is running so active tasks are never silently interrupted", () => {
      const impact = computeArchiveImpact({
        activeRunsCount: 1,
        helperName: "Home Move",
        purpose: "goal",
        routines: [makeRoutine({ enabled: true })],
        workItems: [
          makeWorkItem({
            id: "w-run",
            state: "in_progress",
            task_execution: {
              status: "running",
            } as TeamHubWorkItem["task_execution"],
          }),
        ],
      });
      expect(impact.hasRunningWork).toBe(true);
      expect(impact.canArchiveDirectly).toBe(false);
      expect(impact.enabledRoutines).toHaveLength(1);
      expect(impact.preservesSearchableHistory).toBe(true);
      expect(impact.affectsOtherHelpers).toBe(false);
    });

    it("allows archiving idle helpers while reporting unfinished goals and enabled reminders", () => {
      const impact = computeArchiveImpact({
        activeRunsCount: 0,
        helperName: "Weekly Menu",
        pendingDecisionsCount: 1,
        purpose: "ongoing",
        routines: [
          makeRoutine({ id: "rt-on", enabled: true }),
          makeRoutine({ id: "rt-off", enabled: false }),
        ],
        workItems: [makeWorkItem({ id: "w-open", state: "open" })],
      });
      expect(impact.hasRunningWork).toBe(false);
      expect(impact.canArchiveDirectly).toBe(true);
      expect(impact.unfinishedGoals).toHaveLength(1);
      expect(impact.pendingDecisionsCount).toBe(1);
      expect(impact.enabledRoutines.map((item) => item.id)).toEqual(["rt-on"]);
    });
  });

  describe("computePurposeChangeImpact", () => {
    it("flags paused routines when leaving ongoing purpose and blocks when working", () => {
      expect(
        computePurposeChangeImpact({
          currentPurpose: "ongoing",
          enabledRoutinesCount: 2,
          isWorking: false,
          nextPurpose: "reference",
        }),
      ).toMatchObject({
        blockedByRunningWork: false,
        willPauseRoutines: true,
        preservesHistory: true,
        affectsOtherHelpers: false,
      });

      expect(
        computePurposeChangeImpact({
          currentPurpose: "goal",
          enabledRoutinesCount: 0,
          isWorking: true,
          nextPurpose: "ongoing",
        }).blockedByRunningWork,
      ).toBe(true);
    });
  });

  describe("handoff and reuse safety invariants", () => {
    it("defaults every handoff candidate to unchecked", () => {
      const selection = buildInitialHandoffSelection([
        { id: "c1", title: "Preference", content: "Keep mornings open" },
        { id: "c2", title: "Checklist", content: "Pack chargers separately" },
      ]);
      expect(selection.every((item) => item.selected === false)).toBe(true);
    });

    it("filters handoff targets strictly to active writable helpers", () => {
      const helpers = [
        makeHelper({ actorId: "source", canWriteMaterials: true }),
        makeHelper({ actorId: "ok-target", canWriteMaterials: true }),
        makeHelper({
          actorId: "archived-target",
          archived: true,
          canWriteMaterials: true,
        }),
        makeHelper({ actorId: "readonly-target", canWriteMaterials: false }),
        makeHelper({ actorId: "another-me", isAnotherMe: true }),
      ];
      expect(
        filterAuthorizedHandoffTargets(helpers, "source").map(
          (item) => item.actorId,
        ),
      ).toEqual(["ok-target"]);
    });

    it("carries only confirmed experience entries into reuse draft and strips chat, permissions, and schedules", () => {
      const draft = buildReuseExperienceDraft({
        completionCriteria: "Finalize new itinerary",
        goalPrompt: "Plan autumn weekend trip",
        selectedExperiences: ["  Keep one anchor stop per day  ", ""],
        sourceHelperActorId: "actor-old",
        sourceHelperName: "Spring Trip",
      });
      expect(draft.confirmedExperiences).toEqual([
        "Keep one anchor stop per day",
      ]);
      expect(draft.carriesChatHistory).toBe(false);
      expect(draft.carriesPermissions).toBe(false);
      expect(draft.carriesOldSchedules).toBe(false);
    });
  });

  describe("extractMessageCitations and sidebar grouping preference", () => {
    it("extracts deduplicated document and file citations from message segments", () => {
      const message = {
        id: "m-1",
        segments: [
          { type: "document", document_id: "doc-1", content: "@Care Notes" },
          { type: "document", document_id: "doc-1", content: "@Care Notes" },
          {
            type: "file",
            document_id: "doc-2",
            document_version_id: "ver-1",
            content: "checklist.md",
            filename: "checklist.md",
          },
          {
            type: "file",
            document_id: "doc-img",
            document_version_id: "ver-img",
            content: "photo.png",
            filename: "photo.png",
            media_type: "image/png",
          },
        ],
        attachments: [
          {
            id: "att-img",
            document_id: "doc-img",
            document_version_id: "ver-img",
            filename: "photo.png",
            media_type: "image/png",
            available: true,
          },
        ],
      } as unknown as TeamHubMessage;

      expect(extractMessageCitations(message)).toEqual([
        {
          id: "doc:doc-1",
          kind: "document",
          documentId: "doc-1",
          title: "Care Notes",
        },
        {
          id: "file:doc-2:ver-1",
          kind: "file",
          documentId: "doc-2",
          title: "checklist.md",
        },
      ]);
    });

    it("distinguishes same-name helpers by purpose, context, and short id fallback", () => {
      const a = makeHelper({
        actorId: "actor_1001",
        name: "Planner",
        purpose: "goal",
        expectation: "Q4 launch",
      });
      const b = makeHelper({
        actorId: "actor_2002",
        name: "Planner",
        purpose: "goal",
        expectation: "Holiday trip",
      });
      const c = makeHelper({
        actorId: "actor_3003",
        name: "Planner",
        purpose: "reference",
      });
      const unique = makeHelper({ actorId: "actor_4004", name: "Unique Name" });
      const peers = [a, b, c, unique];
      const labelFor = (p: "goal" | "ongoing" | "reference") =>
        p === "goal" ? "Goal" : p === "ongoing" ? "Ongoing" : "Reference";

      expect(formatDistinctHelperOption(unique, peers, labelFor)).toBe(
        "Unique Name",
      );
      expect(formatDistinctHelperOption(a, peers, labelFor)).toBe(
        "Planner (Goal · Q4 launch)",
      );
      expect(formatDistinctHelperOption(b, peers, labelFor)).toBe(
        "Planner (Goal · Holiday trip)",
      );
      expect(formatDistinctHelperOption(c, peers, labelFor)).toBe(
        "Planner (Reference)",
      );
    });

    it("persists and clears UI-only sidebar grouping preference", () => {
      clearHelperSidebarPreferences();
      expect(hasHelperSidebarPreferences()).toBe(false);
      expect(readHelperSidebarGrouping("acc-1", "t-1")).toBe("default");
      writeHelperSidebarGrouping("acc-1", "t-1", "purpose");
      expect(hasHelperSidebarPreferences()).toBe(true);
      expect(readHelperSidebarGrouping("acc-1", "t-1")).toBe("purpose");
      clearHelperSidebarPreferences();
      expect(hasHelperSidebarPreferences()).toBe(false);
      expect(readHelperSidebarGrouping("acc-1", "t-1")).toBe("default");
    });
  });
});
