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
  describeDistinctHelperOptions,
  extractMessageCitations,
  filterAuthorizedHandoffTargets,
  findSimilarHelpers,
  formatDistinctHelperOption,
  groupDirectRoomsByPurpose,
  hasSameNamePeer,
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
    it("extracts deduplicated inline document citations without duplicating standalone document cards, file segments, or attachments", () => {
      const message = {
        id: "m-1",
        segments: [
          { type: "document", document_id: "doc-1", content: "@Care Notes" },
          {
            type: "document",
            document_id: "doc-1",
            content: "@Care Notes",
            presentation: "inline",
          },
          {
            type: "document",
            document_id: "doc-card",
            content: "Plan.md",
            presentation: "card",
          },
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
            id: "att-txt",
            document_id: "doc-retry",
            document_version_id: "ver-retry",
            filename: "retry.txt",
            media_type: "text/plain",
            available: true,
          },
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
      ]);
    });

    it("distinguishes same-name helpers by purpose and diverging context", () => {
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

    it("preserves differing Chinese/emoji tails on long shared prefixes and never exposes internal actor IDs when identical", () => {
      const longPrefix =
        "\u8d1f\u8d23\u8bb0\u5f55\u5bb6\u5ead\u65e5\u5e38\u7528\u54c1\u548c\u5927\u4ef6\u91c7\u8d2d\u6e05\u5355\uff0c\u4ee5\u53ca\u6240\u6709\u5bb6\u5ead\u6210\u5458\u751f\u6d3b\u6d88\u8d39\u8bb0\u5f55\uff0c\u8d1f\u8d23\u533a\u57df\u4e3a";
      const kitchen = makeHelper({
        actorId: "actor_kitchen_1111",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: `${longPrefix}\u53a8\u623f`,
      });
      const living = makeHelper({
        actorId: "actor_living_2222",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: `${longPrefix}\u5ba2\u5385`,
      });
      const labelFor = (p: "goal" | "ongoing" | "reference") =>
        p === "goal"
          ? "\u529e\u4e00\u4ef6\u4e8b"
          : p === "ongoing"
            ? "\u957f\u671f\u5e2e\u5fd9"
            : "\u968f\u65f6\u95ee";

      expect(hasSameNamePeer(kitchen, [kitchen, living])).toBe(true);
      const described = describeDistinctHelperOptions(
        [kitchen, living],
        labelFor,
      );
      expect(described[0]!.ambiguous).toBe(false);
      expect(described[1]!.ambiguous).toBe(false);
      const kitchenLabel = formatDistinctHelperOption(
        kitchen,
        [kitchen, living],
        labelFor,
      );
      const livingLabel = formatDistinctHelperOption(
        living,
        [kitchen, living],
        labelFor,
      );
      expect(kitchenLabel).not.toBe(livingLabel);
      expect(kitchenLabel).toContain("\u53a8\u623f");
      expect(livingLabel).toContain("\u5ba2\u5385");
      expect(kitchenLabel).not.toContain("1111");
      expect(livingLabel).not.toContain("2222");

      // Also works when both helpers share identical expectation and only descriptions differ
      const sharedExpA = makeHelper({
        actorId: "actor_exp_1",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: "\u968f\u65f6\u56de\u7b54\u6d88\u8d39\u8bb0\u5f55",
        description: `${longPrefix}\u53a8\u623f`,
      });
      const sharedExpB = makeHelper({
        actorId: "actor_exp_2",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: "\u968f\u65f6\u56de\u7b54\u6d88\u8d39\u8bb0\u5f55",
        description: `${longPrefix}\u5ba2\u5385`,
      });
      expect(
        formatDistinctHelperOption(
          sharedExpA,
          [sharedExpA, sharedExpB],
          labelFor,
        ),
      ).toContain("\u53a8\u623f");
      expect(
        formatDistinctHelperOption(
          sharedExpB,
          [sharedExpA, sharedExpB],
          labelFor,
        ),
      ).toContain("\u5ba2\u5385");

      // Emoji / ZWJ graphemes must stay well-formed and distinguishable
      const emojiPrefix =
        "\u8d1f\u8d23\u8bb0\u5f55\u5bb6\u5ead\u65e5\u5e38\u7528\u54c1\u548c\u5927\u4ef6\u91c7\u8d2d\u6e05\u5355\uff0c\u4ee5\u53ca\u6240\u6709\u5bb6\u5ead\u6210\u5458\u751f\u6d3b\u6d88\u8d39\u8bb0\u5f55\uff0c\u5206\u533a";
      const emojiA = makeHelper({
        actorId: "actor_emoji_a111",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: `${emojiPrefix}🍳👨‍👩‍👧‍👦\u53a8\u623f`,
      });
      const emojiB = makeHelper({
        actorId: "actor_emoji_b222",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: `${emojiPrefix}🛋️👨‍👩‍👧‍👦\u5ba2\u5385`,
      });
      const emojiLabelA = formatDistinctHelperOption(
        emojiA,
        [emojiA, emojiB],
        labelFor,
      );
      const emojiLabelB = formatDistinctHelperOption(
        emojiB,
        [emojiA, emojiB],
        labelFor,
      );
      expect(emojiLabelA).not.toBe(emojiLabelB);
      expect(() => encodeURIComponent(emojiLabelA)).not.toThrow();
      expect(() => encodeURIComponent(emojiLabelB)).not.toThrow();
      expect(emojiLabelA).toContain("🍳");
      expect(emojiLabelB).toContain("🛋️");

      // Truly identical helpers must NEVER leak internal IDs (#xxxx) and must flag ambiguous=true
      const twinA = makeHelper({
        actorId: "actor_twin_9981",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: `${longPrefix}\u53a8\u623f`,
      });
      const twinB = makeHelper({
        actorId: "actor_twin_9982",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: `${longPrefix}\u53a8\u623f`,
      });
      const twinOptions = describeDistinctHelperOptions(
        [twinA, twinB],
        labelFor,
      );
      expect(twinOptions[0]!.ambiguous).toBe(true);
      expect(twinOptions[1]!.ambiguous).toBe(true);
      const twinLabelA = twinOptions[0]!.label;
      const twinLabelB = twinOptions[1]!.label;
      expect(twinLabelA).not.toMatch(/#?9981/);
      expect(twinLabelB).not.toMatch(/#?9982/);
      expect(twinLabelA).not.toContain("actor_");
      expect(twinLabelB).not.toContain("actor_");
    });

    it("treats collapsed whitespace, newlines, and Unicode NFC/NFD equivalents as visually identical across name grouping and ambiguity", () => {
      const labelFor = (p: "goal" | "ongoing" | "reference") =>
        p === "goal" ? "Goal" : p === "ongoing" ? "Ongoing" : "Reference";

      // 1) Repeated spaces in description: "Kitchen Guide" vs "Kitchen  Guide"
      const spA = makeHelper({
        actorId: "actor_sp_1",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: "Kitchen Guide",
      });
      const spB = makeHelper({
        actorId: "actor_sp_2",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: "Kitchen  Guide",
      });
      const spOptions = describeDistinctHelperOptions([spA, spB], labelFor);
      expect(spOptions.map((item) => item.ambiguous)).toEqual([true, true]);
      // Original persisted description must remain intact on option.helper
      expect(spOptions[1]!.helper.description).toBe("Kitchen  Guide");

      // 2) Space vs newline in description
      const nlA = makeHelper({
        actorId: "actor_nl_1",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: "\u6bcf\u5468\u4e94 \u6838\u5bf9",
      });
      const nlB = makeHelper({
        actorId: "actor_nl_2",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: "\u6bcf\u5468\u4e94\n\u6838\u5bf9",
      });
      const nlOptions = describeDistinctHelperOptions([nlA, nlB], labelFor);
      expect(nlOptions.map((item) => item.ambiguous)).toEqual([true, true]);

      // 3) Unicode NFC ("Caf\u00e9") vs NFD ("Cafe\u0301") in description and name
      const nfcDesc = makeHelper({
        actorId: "actor_nfc_1",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: "Caf\u00e9",
      });
      const nfdDesc = makeHelper({
        actorId: "actor_nfd_2",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: undefined,
        description: "Cafe\u0301",
      });
      const normOptions = describeDistinctHelperOptions(
        [nfcDesc, nfdDesc],
        labelFor,
      );
      expect(normOptions.map((item) => item.ambiguous)).toEqual([true, true]);

      const nfcName = makeHelper({
        actorId: "actor_name_1",
        name: "Caf\u00e9 Guide",
        purpose: "reference",
        expectation: undefined,
        description: "Daily  menu",
      });
      const nfdName = makeHelper({
        actorId: "actor_name_2",
        name: "Cafe\u0301  Guide",
        purpose: "reference",
        expectation: undefined,
        description: "Daily\nmenu",
      });
      expect(hasSameNamePeer(nfcName, [nfcName, nfdName])).toBe(true);
      expect(hasSameNamePeer(nfdName, [nfcName, nfdName])).toBe(true);
      const nameNormOptions = describeDistinctHelperOptions(
        [nfcName, nfdName],
        labelFor,
      );
      expect(nameNormOptions.map((item) => item.sameNameCollision)).toEqual([
        true,
        true,
      ]);
      expect(nameNormOptions.map((item) => item.ambiguous)).toEqual([
        true,
        true,
      ]);
    });

    it("distinguishes three same-name same-purpose helpers when two share an expectation but differ in description, and blocks only indistinguishable twins", () => {
      const labelFor = (p: "goal" | "ongoing" | "reference") =>
        p === "goal" ? "Goal" : p === "ongoing" ? "Ongoing" : "Reference";

      // Three same-name same-purpose helpers: two share expectation, descriptions differ
      const trioA = makeHelper({
        actorId: "actor_trio_1",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: "\u6bcf\u5468\u4e94\u6c47\u603b",
        description: "\u8d1f\u8d23\u53a8\u623f\u91c7\u8d2d",
      });
      const trioB = makeHelper({
        actorId: "actor_trio_2",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: "\u6bcf\u5468\u4e94\u6c47\u603b",
        description: "\u8d1f\u8d23\u5ba2\u5385\u91c7\u8d2d",
      });
      const trioC = makeHelper({
        actorId: "actor_trio_3",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: "\u6bcf\u5468\u4e00\u6c47\u603b",
        description: "\u8d1f\u8d23\u4e66\u623f\u91c7\u8d2d",
      });
      const trioOptions = describeDistinctHelperOptions(
        [trioA, trioB, trioC],
        labelFor,
      );
      expect(trioOptions.map((item) => item.ambiguous)).toEqual([
        false,
        false,
        false,
      ]);
      expect(trioOptions[0]!.label).toContain("\u53a8\u623f");
      expect(trioOptions[1]!.label).toContain("\u5ba2\u5385");
      expect(trioOptions[0]!.label).not.toBe(trioOptions[1]!.label);
      expect(trioOptions[0]!.label).not.toBe(trioOptions[2]!.label);
      expect(trioOptions[1]!.label).not.toBe(trioOptions[2]!.label);

      // Cross-field collision: H1(exp=X, desc=Y), H2(exp=X, desc=Z), H3(exp=Y, desc=W)
      const crossA = makeHelper({
        actorId: "actor_cross_1",
        name: "Ops",
        purpose: "reference",
        expectation: "Shared rule",
        description: "Kitchen",
      });
      const crossB = makeHelper({
        actorId: "actor_cross_2",
        name: "Ops",
        purpose: "reference",
        expectation: "Shared rule",
        description: "Garage",
      });
      const crossC = makeHelper({
        actorId: "actor_cross_3",
        name: "Ops",
        purpose: "reference",
        expectation: "Kitchen",
        description: "Garden",
      });
      const crossOptions = describeDistinctHelperOptions(
        [crossA, crossB, crossC],
        labelFor,
      );
      expect(crossOptions.map((item) => item.ambiguous)).toEqual([
        false,
        false,
        false,
      ]);

      // Three same-name same-purpose helpers: two visually identical, third distinct
      const partialA = makeHelper({
        actorId: "actor_part_1",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: "\u6bcf\u5468\u4e94 \u6838\u5bf9",
        description: "Kitchen Guide",
      });
      const partialB = makeHelper({
        actorId: "actor_part_2",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: "\u6bcf\u5468\u4e94\n\u6838\u5bf9",
        description: "Kitchen  Guide",
      });
      const partialC = makeHelper({
        actorId: "actor_part_3",
        name: "\u5bb6\u5ead\u52a9\u624b",
        purpose: "reference",
        expectation: "\u6bcf\u5468\u4e00\u6838\u5bf9",
        description: "Living Room Guide",
      });
      const partialOptions = describeDistinctHelperOptions(
        [partialA, partialB, partialC],
        labelFor,
      );
      expect(partialOptions.map((item) => item.ambiguous)).toEqual([
        true,
        true,
        false,
      ]);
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
