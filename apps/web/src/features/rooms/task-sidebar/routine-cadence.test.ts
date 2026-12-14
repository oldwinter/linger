import { describe, expect, it } from "vitest";

import {
  cadenceFromDraft,
  cadenceLabel,
  dayHeading,
  describeCronExpression,
  draftFromRoutine,
  emptyRoutineDraft,
  formatWhen,
  isEditableRoutine,
  isScheduled,
  normalizeGitHubPrReference,
  normalizeGitHubWorkflowRunKey,
  validateCronExpressionClient,
  validateOrchestrationModes,
  waitEventSourceLabel,
} from "./routine-cadence";
import type {
  TeamHubRoutine,
  TeamHubRoutineCadence,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";

describe("once Routine cadence", () => {
  it("displays dates in English while using the local time", () => {
    const date = new Date(2026, 10, 1, 9, 0);
    expect(formatWhen(date.toISOString())).toMatch(/Nov 1, 9:00 AM/);
    expect(dayHeading(date, new Date(2026, 9, 28)).day).toBe("Nov 1");
  });

  it("turns the chosen local time into run_at and back", () => {
    const draft = {
      ...emptyRoutineDraft(),
      mode: "once" as const,
      kind: "once" as const,
      runAt: "2026-10-22T14:30",
    };
    const cadence = cadenceFromDraft(draft);
    expect(cadence.kind).toBe("once");
    expect(cadence.run_at).toBe(new Date("2026-10-22T14:30").toISOString());
    expect(cadenceLabel(cadence)).toMatch(/^Once · /u);
    const routine = {
      name: "check",
      instruction: "look",
      cadence,
      enabled: false,
    } as Parameters<typeof draftFromRoutine>[0];
    expect(draftFromRoutine(routine).runAt).toBe("2026-10-22T14:30");
  });

  it("asks for a time before saving", () => {
    expect(() =>
      cadenceFromDraft({
        ...emptyRoutineDraft(),
        mode: "once",
        kind: "once",
        runAt: "",
      }),
    ).toThrow("Choose when the Automation runs.");
  });
});

describe("full-type P1 cadence round-trips (every_n_minutes, cron, once_wait, watch_pr)", () => {
  it("formats every_n_minutes and round-trips losslessly through draftFromRoutine and cadenceFromDraft", () => {
    const cadence = {
      kind: "every_n_minutes" as const,
      timezone: "Asia/Shanghai",
      interval_minutes: 30,
    };
    expect(cadenceLabel(cadence)).toBe("Every 30 min");
    expect(
      cadenceLabel({
        kind: "every_n_minutes",
        timezone: "UTC",
        interval_minutes: 90,
      }),
    ).toBe("Every 90 min");
    const routine = {
      name: "Poll",
      instruction: "Check CI",
      cadence,
      model_override: "sonnet",
      reasoning_effort_override: "high",
      precheck_command: "gh pr status",
      missed_run_grace_minutes: 45,
      runs_in_mode: "new_thread",
      results_to_mode: "thread",
      work_item_id: "wi-42",
      enabled: true,
    } as Parameters<typeof draftFromRoutine>[0];
    expect(isEditableRoutine(routine)).toBe(true);
    const draft = draftFromRoutine(routine);
    expect(draft.mode).toBe("recurring");
    expect(draft.kind).toBe("every_n_minutes");
    expect(draft.intervalMinutes).toBe(30);
    expect(draft.timezone).toBe("Asia/Shanghai");
    expect(draft.modelOverride).toBe("sonnet");
    expect(draft.reasoningEffortOverride).toBe("high");
    expect(draft.precheckCommand).toBe("gh pr status");
    expect(draft.missedRunGraceMinutes).toBe("45");
    expect(draft.runsInMode).toBe("new_thread");
    expect(draft.resultsToMode).toBe("thread");
    expect(draft.workItemId).toBe("wi-42");
    expect(cadenceFromDraft(draft)).toEqual(cadence);
  });

  it("validates 5-field cron minimum 10-minute interval and round-trips cron routines", () => {
    expect(validateCronExpressionClient("*/5 * * * *")).toBe(
      "Cron schedule must run at least 10 minutes apart.",
    );
    expect(validateCronExpressionClient("* * * * *")).toBe(
      "Cron schedule must run at least 10 minutes apart.",
    );
    expect(validateCronExpressionClient("0,5 * * * *")).toBe(
      "Cron schedule must run at least 10 minutes apart.",
    );
    expect(validateCronExpressionClient("0 9 * *")).toBe(
      "Enter a valid 5-field cron expression.",
    );
    expect(validateCronExpressionClient("*/10 * * * *")).toBeNull();
    expect(validateCronExpressionClient("30 9 * * 1-5")).toBeNull();

    const routine = {
      name: "Standup",
      instruction: "Summarize PRs",
      cadence: {
        kind: "cron" as const,
        timezone: "America/New_York",
        cron_expression: "30 9 * * 1-5",
      },
      enabled: true,
    } as Parameters<typeof draftFromRoutine>[0];
    const draft = draftFromRoutine(routine);
    expect(draft.kind).toBe("cron");
    expect(draft.cronExpression).toBe("30 9 * * 1-5");
    expect(cadenceFromDraft(draft)).toEqual(routine.cadence);
  });

  it("normalizes GitHub Actions run URLs and folds workflow_finished conclusion filters losslessly", () => {
    expect(
      normalizeGitHubWorkflowRunKey(
        "https://github.com/OldWinter/Linger/actions/runs/987654321?attempt=2",
      ),
    ).toBe("oldwinter/linger#run:987654321");
    expect(
      normalizeGitHubPrReference(
        "https://github.com/OldWinter/Linger/pull/1245/files",
      ),
    ).toBe("oldwinter/linger#1245");

    const nowMs = Date.parse("2026-12-14T10:00:00Z");
    const cadence = cadenceFromDraft(
      {
        ...emptyRoutineDraft(),
        mode: "once_wait",
        kind: "once_wait",
        timezone: "UTC",
        waitEventSource: "github",
        waitEventKey: "https://github.com/OldWinter/Linger/actions/runs/555",
        waitEventKindsText: "workflow_finished, checks_completed",
        waitWorkflowConclusion: "failure",
        waitDeadlinePreset: "24h",
      },
      nowMs,
    );
    expect(cadence).toEqual({
      kind: "once_wait",
      timezone: "UTC",
      run_at: "2026-12-15T10:00:00.000Z",
      wait_event_source: "github",
      wait_event_key: "oldwinter/linger#run:555",
      wait_event_kinds: ["checks_completed", "workflow_finished:failure"],
    });

    const roundTripped = draftFromRoutine({
      name: "Watch CI",
      instruction: "Diagnose failure",
      cadence,
      enabled: true,
    } as Parameters<typeof draftFromRoutine>[0]);
    expect(roundTripped.mode).toBe("once_wait");
    expect(roundTripped.waitEventKey).toBe("oldwinter/linger#run:555");
    expect(roundTripped.waitWorkflowConclusion).toBe("failure");
    expect(roundTripped.waitEventKindsText).toBe("checks_completed");
  });

  it("prefills watch_pr routines losslessly and blocks system-managed quota_reset editing", () => {
    const watchPrRoutine = {
      name: "Watch PR #1245",
      instruction: "Fix CI cleanly",
      cadence: {
        kind: "once_wait" as const,
        timezone: "UTC",
        run_at: "2026-12-16T10:00:00Z",
        wait_event_source: "github" as const,
        wait_event_key: "oldwinter/linger#1245",
      },
      watch_pr: {
        pr_subject: "oldwinter/linger#1245",
        attempt: 1,
        max_attempts: 3,
        awaiting_push: false,
        work_item_id: "wi-99",
      },
      reasoning_effort_override: "xhigh" as const,
      enabled: true,
    } as Parameters<typeof draftFromRoutine>[0];
    expect(isEditableRoutine(watchPrRoutine)).toBe(true);
    const draft = draftFromRoutine(watchPrRoutine);
    expect(draft.mode).toBe("watch_pr");
    expect(draft.watchPr).toBe("oldwinter/linger#1245");
    expect(draft.watchPrMaxAttempts).toBe(3);
    expect(draft.workItemId).toBe("wi-99");
    expect(draft.reasoningEffortOverride).toBe("xhigh");

    const quotaResetRoutine = {
      cadence: {
        kind: "once_wait" as const,
        timezone: "UTC",
        wait_event_source: "quota_reset" as const,
      },
    } as TeamHubScheduledRoutine;
    expect(isEditableRoutine(quotaResetRoutine)).toBe(false);
  });

  it("enforces orchestration mode constraints matching TeamHub backend rules", () => {
    expect(
      validateOrchestrationModes("new_thread", "room", true),
    ).not.toBeNull();
    expect(validateOrchestrationModes("new_thread", "thread", true)).toBeNull();
    expect(
      validateOrchestrationModes("fresh_session", "thread", true),
    ).not.toBeNull();
    expect(
      validateOrchestrationModes("fresh_session", "room", false),
    ).not.toBeNull();
    expect(validateOrchestrationModes("room", "none", false)).not.toBeNull();
    expect(
      validateOrchestrationModes("fresh_session", "none", true),
    ).toBeNull();
  });
});

describe("null-safety and unknown enum fallbacks", () => {
  it("treats Go JSON cadence: null as unscheduled rather than crashing", () => {
    const nullCadenceRoutine = {
      id: "rt-null-cadence",
      room_id: "room-1",
      created_by_actor_id: "actor-1",
      name: "Null cadence",
      instruction: "Do work",
      cadence: null,
      enabled: true,
      revision: 1,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    } as unknown as TeamHubRoutine;

    expect(isScheduled(nullCadenceRoutine)).toBe(false);
    expect(
      isScheduled({
        ...nullCadenceRoutine,
        cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
      }),
    ).toBe(true);
  });

  it("falls back cleanly for unknown cadence.kind, null weekdays, and unknown wait_event_source", () => {
    const unknownCadence = {
      kind: "future_cadence_v99",
      timezone: "UTC",
    } as unknown as TeamHubRoutineCadence;

    expect(cadenceLabel(unknownCadence)).toBe("Custom schedule");
    expect(cadenceLabel(null)).toBe("Custom schedule");
    expect(
      cadenceLabel({
        kind: "weekly",
        timezone: "UTC",
        hour: 9,
        minute: 0,
        weekdays: null as unknown as TeamHubRoutineCadence["weekdays"],
      }),
    ).toBe("Weekly · 9:00 AM");

    expect(
      isEditableRoutine({
        cadence: unknownCadence,
      } as unknown as TeamHubScheduledRoutine),
    ).toBe(false);
    expect(
      isEditableRoutine({
        cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
      } as unknown as TeamHubScheduledRoutine),
    ).toBe(true);

    expect(
      waitEventSourceLabel(
        "future_source_v99" as unknown as TeamHubRoutineCadence["wait_event_source"],
      ),
    ).toBe("External event");
    expect(waitEventSourceLabel(undefined)).toBe("External event");
    expect(waitEventSourceLabel("webhook")).toBe("Webhook");

    expect(describeCronExpression(null)).toBeNull();
    expect(formatWhen(null as unknown as string)).toBe("");
  });
});
