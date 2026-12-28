import { describe, expect, it } from "vitest";

import type {
  TeamHubWorkItem,
  TeamHubWorkItemTimelineEntry,
} from "@/features/teamhub/teamhub-types";

import {
  classifyTimelineEntries,
  deriveWorkItemLifecycle,
  deriveWorkItemWaitingBasis,
  truncateWorkItemTextSafe,
} from "./work-item-clarity-model";

const sampleActor = {
  display_name: "Alex Chen",
  id: "actor-alex",
  kind: "human" as const,
  tenant_id: "tenant-northstar",
};

function makeExecution(
  status: NonNullable<TeamHubWorkItem["task_execution"]>["status"],
  overrides: Partial<NonNullable<TeamHubWorkItem["task_execution"]>> = {},
): NonNullable<TeamHubWorkItem["task_execution"]> {
  return {
    control_revision: 1,
    control_settled_revision: 1,
    desired_control: "run",
    execution_revision: 1,
    execution_updated_at: "2026-12-20T10:00:00Z",
    generation: 1,
    pending_control: false,
    status,
    ...overrides,
  };
}

function makeWorkItem(
  overrides: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assigned_externally: false,
    assignees: [],
    created_at: "2026-12-18T08:00:00Z",
    created_by: sampleActor,
    description: "",
    explicit_access_grants: [],
    id: "wi-model-1",
    kind: "issue",
    number: 48,
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-northstar",
    title: "Release cutover",
    updated_at: "2026-12-19T08:00:00Z",
    updated_by: sampleActor,
    version: 2,
    ...overrides,
  };
}

interface AdversarialWorkItemTextCase {
  readonly expected: string;
  readonly input: string;
}

function buildAdversarialWorkItemTextCase(
  token: string,
  leadingNoiseRepeats: number,
): AdversarialWorkItemTextCase {
  // Keep leading noise under the 4096-unit scan cap so the loop traverses
  // thousands of skipped code points before truncating at 120 code points.
  const input =
    " \t\n\u0001\u0002".repeat(leadingNoiseRepeats) +
    `(([${token}\u0001\u0002\t\n `.repeat(625) +
    `waiting_for_external_check_${token}_`.repeat(250);
  expect(input.length).toBeGreaterThan(10_000);
  return {
    expected: `${Array.from({ length: 24 }, () => `(([${token}`).join(" ")}\u2026`,
    input,
  };
}

function assertAdversarialWorkItemTextResult(
  result: string,
  testCase: AdversarialWorkItemTextCase,
): void {
  expect(result.endsWith("\u2026")).toBe(true);
  expect(Array.from(result).length).toBeLessThanOrEqual(121);
  expect(result).toBe(testCase.expected);
  expect(() => encodeURIComponent(result)).not.toThrow();
}

function measureWarmedMedianMs<TInput, TResult>(
  inputs: readonly TInput[],
  run: (input: TInput) => TResult,
  assertResult: (result: TResult, input: TInput) => void,
): number {
  const durations: number[] = [];
  for (const input of inputs) {
    const start = performance.now();
    const result = run(input);
    const elapsedMs = performance.now() - start;
    assertResult(result, input);
    durations.push(elapsedMs);
  }
  durations.sort((a, b) => a - b);
  return (
    durations[Math.floor(durations.length / 2)] ?? Number.POSITIVE_INFINITY
  );
}

describe("work-item-clarity-model", () => {
  describe("truncateWorkItemTextSafe", () => {
    it("cleans control characters and collapses whitespace cleanly", () => {
      expect(truncateWorkItemTextSafe("  hello\t\n\u0007  world  ", 40)).toBe(
        "hello world",
      );
      expect(truncateWorkItemTextSafe("   \n\t\u0000  ", 40)).toBe("");
      expect(truncateWorkItemTextSafe(null, 40)).toBe("");
      expect(truncateWorkItemTextSafe(undefined, 40)).toBe("");
      expect(truncateWorkItemTextSafe("hello", 0)).toBe("");
    });

    it("handles 10,000-char adversarial input in O(n) linear time", () => {
      // Warm up V8 JIT with a distinct input so cold compilation does not flake
      // on 4-vCPU runners while per-input memoization cannot mask regressions.
      const warmup = buildAdversarialWorkItemTextCase("w", 500);
      assertAdversarialWorkItemTextResult(
        truncateWorkItemTextSafe(warmup.input, 120),
        warmup,
      );

      const measuredCases = [
        buildAdversarialWorkItemTextCase("a", 501),
        buildAdversarialWorkItemTextCase("b", 502),
        buildAdversarialWorkItemTextCase("c", 503),
      ];
      const medianMs = measureWarmedMedianMs(
        measuredCases,
        (testCase) => truncateWorkItemTextSafe(testCase.input, 120),
        assertAdversarialWorkItemTextResult,
      );

      // Median of 3 distinct validated runs filters a single GC/scheduler spike
      // while keeping a strict 50 ms ceiling against O(n^2) or ReDoS regressions.
      expect(medianMs).toBeLessThan(50);
    });

    it("never splits non-BMP emoji surrogate pairs and strips lone surrogates", () => {
      const emojiText =
        "\u{1F680}\u{1F4CC}\u{2705}\u{1F6E1}\u{FE0F} Deploy check \u{1F680}\u{1F4CC}";
      for (const limit of [1, 2, 3, 4, 5, 6, 10]) {
        const out = truncateWorkItemTextSafe(emojiText, limit);
        expect(() => encodeURIComponent(out)).not.toThrow();
        expect(out.endsWith("\u2026")).toBe(true);
      }

      // Lone high surrogate followed by normal text must never leak a dangling unit.
      const malformed = `Check \uD83D status \uDC00 ok`;
      const cleaned = truncateWorkItemTextSafe(malformed, 40);
      expect(() => encodeURIComponent(cleaned)).not.toThrow();
      expect(cleaned).toBe("Check status ok");
    });
  });

  describe("deriveWorkItemLifecycle", () => {
    it("maps issue states and recommends sensible next transitions", () => {
      const openModel = deriveWorkItemLifecycle(
        makeWorkItem({ state: "open" }),
      );
      expect(openModel.currentStage).toBe("todo");
      expect(openModel.lockReason).toBeNull();
      expect(openModel.recommendedNext?.id).toBe("in-progress");
      expect(
        openModel.stages.map((s) => [
          s.id,
          s.current,
          s.transition?.state ?? null,
        ]),
      ).toEqual([
        ["todo", true, null],
        ["in-progress", false, "in_progress"],
        ["waiting", false, "waiting"],
        ["done", false, "resolved"],
      ]);

      const waitingModel = deriveWorkItemLifecycle(
        makeWorkItem({ state: "waiting" }),
      );
      expect(waitingModel.currentStage).toBe("waiting");
      expect(waitingModel.recommendedNext?.id).toBe("in-progress");
      expect(waitingModel.stages[0]?.completed).toBe(true);
      expect(waitingModel.stages[1]?.completed).toBe(true);

      const resolvedModel = deriveWorkItemLifecycle(
        makeWorkItem({ resolution: "not_planned", state: "resolved" }),
      );
      expect(resolvedModel.currentStage).toBe("done");
      expect(resolvedModel.isClosedNonCompleted).toBe(true);
      expect(resolvedModel.closedResolution).toBe("not_planned");
      expect(resolvedModel.recommendedNext?.id).toBe("todo");
    });

    it("locks running managed tasks and archived items", () => {
      const runningTask = deriveWorkItemLifecycle(
        makeWorkItem({
          kind: "task",
          state: "in_progress",
          task_execution: makeExecution("running"),
        }),
      );
      expect(runningTask.lockReason).toBe("managed_task_running");
      expect(runningTask.recommendedNext).toBeNull();
      expect(runningTask.stages.every((s) => s.transition === null)).toBe(true);

      const approvalTask = deriveWorkItemLifecycle(
        makeWorkItem({
          kind: "task",
          state: "in_progress",
          task_execution: makeExecution("waiting_for_approval"),
        }),
      );
      expect(approvalTask.currentStage).toBe("waiting");
      expect(approvalTask.lockReason).toBe("managed_task_running");
      expect(approvalTask.recommendedNext).toBeNull();

      const idleTask = deriveWorkItemLifecycle(
        makeWorkItem({
          kind: "task",
          state: "in_progress",
          task_execution: makeExecution("idle"),
        }),
      );
      expect(idleTask.lockReason).toBeNull();
      expect(idleTask.recommendedNext?.id).toBe("done");

      const archivedItem = deriveWorkItemLifecycle(
        makeWorkItem({ archived_at: "2026-12-20T09:00:00Z", state: "open" }),
      );
      expect(archivedItem.lockReason).toBe("archived");
      expect(archivedItem.recommendedNext).toBeNull();
      expect(archivedItem.stages.every((s) => s.transition === null)).toBe(
        true,
      );
    });
  });

  describe("deriveWorkItemWaitingBasis", () => {
    const fixedNow = Date.parse("2026-12-20T12:00:00Z");

    it("returns shouldShow: false for ordinary active items", () => {
      const basis = deriveWorkItemWaitingBasis(
        makeWorkItem({ state: "in_progress" }),
        fixedNow,
      );
      expect(basis.shouldShow).toBe(false);
    });

    it("aggregates explicit wait reason, wake source, future snooze, and active watchers", () => {
      const basis = deriveWorkItemWaitingBasis(
        makeWorkItem({
          active_automations: [
            {
              enabled: true,
              id: "a1",
              name: "PR Watcher",
              room_id: "room-all",
            },
            {
              enabled: false,
              id: "a2",
              name: "Nightly Soak",
              room_id: "room-all",
            },
            null as never,
          ],
          snoozed_until: "2026-12-23T09:00:00Z",
          state: "waiting",
          wait_reason: "Pending security sign-off",
          wake_source: "github:pr#402",
        }),
        fixedNow,
      );
      expect(basis.shouldShow).toBe(true);
      expect(basis.reasonKind).toBe("explicit");
      expect(basis.waitReason).toBe("Pending security sign-off");
      expect(basis.wakeSource).toBe("github:pr#402");
      expect(basis.snoozedUntil).toBe("2026-12-23T09:00:00Z");
      expect(basis.activeAutomations).toHaveLength(2);
      expect(basis.enabledWatcherCount).toBe(1);
    });

    it("covers approval, budget, generic fallbacks and ignores past snoozes", () => {
      const approval = deriveWorkItemWaitingBasis(
        makeWorkItem({
          state: "in_progress",
          task_execution: makeExecution("waiting_for_approval"),
        }),
        fixedNow,
      );
      expect(approval.shouldShow).toBe(true);
      expect(approval.reasonKind).toBe("approval");

      const budget = deriveWorkItemWaitingBasis(
        makeWorkItem({
          state: "in_progress",
          task_execution: makeExecution("idle", {
            reason_code: "budget_exhausted",
          }),
        }),
        fixedNow,
      );
      expect(budget.shouldShow).toBe(true);
      expect(budget.reasonKind).toBe("budget");

      const genericWithPastSnooze = deriveWorkItemWaitingBasis(
        makeWorkItem({
          snoozed_until: "2026-12-10T00:00:00Z",
          state: "waiting",
        }),
        fixedNow,
      );
      expect(genericWithPastSnooze.shouldShow).toBe(true);
      expect(genericWithPastSnooze.reasonKind).toBe("generic");
      expect(genericWithPastSnooze.snoozedUntil).toBeUndefined();
    });
  });

  describe("classifyTimelineEntries", () => {
    it("classifies transitions, comments, assignments, recovery, and meta entries", () => {
      const entries: TeamHubWorkItemTimelineEntry[] = [
        {
          activity: {
            actor: sampleActor,
            details: {},
            id: "a-created",
            kind: "created",
            occurred_at: "2026-12-18T08:00:00Z",
            work_item_id: "wi-model-1",
          },
          type: "activity",
        },
        {
          activity: {
            actor: sampleActor,
            details: {},
            id: "a-assign",
            kind: "assignment_added",
            occurred_at: "2026-12-18T09:00:00Z",
            work_item_id: "wi-model-1",
          },
          type: "activity",
        },
        {
          activity: {
            actor: sampleActor,
            details: {},
            id: "a-wait",
            kind: "state_transitioned",
            occurred_at: "2026-12-19T08:00:00Z",
            to_state: "waiting",
            work_item_id: "wi-model-1",
          },
          type: "activity",
        },
        {
          comment: {
            author: sampleActor,
            body: "Dry run succeeded cleanly.",
            created_at: "2026-12-19T10:00:00Z",
            id: "c-1",
            segments: [{ content: "Dry run succeeded cleanly.", type: "text" }],
            tenant_id: "tenant-northstar",
            updated_at: "2026-12-19T10:00:00Z",
            version: 1,
            work_item_id: "wi-model-1",
          },
          type: "comment",
        },
        {
          activity: {
            actor: sampleActor,
            details: {},
            id: "a-done",
            kind: "state_transitioned",
            occurred_at: "2026-12-20T08:00:00Z",
            to_state: "resolved",
            work_item_id: "wi-model-1",
          },
          type: "activity",
        },
      ];

      const classified = classifyTimelineEntries(entries);
      expect(
        classified.map((c) => [c.category, c.tone, c.isSimplePriority]),
      ).toEqual([
        ["meta", "neutral", true],
        ["assignment", "neutral", false],
        ["transition", "warning", true],
        ["comment", "ink", true],
        ["transition", "success", true],
      ]);
      expect(classified[3]?.commentExcerpt).toBe("Dry run succeeded cleanly.");
      expect(classifyTimelineEntries([])).toEqual([]);
    });
  });
});
