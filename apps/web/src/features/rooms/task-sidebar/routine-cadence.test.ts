import { describe, expect, it } from "vitest";

import {
  cadenceFromDraft,
  cadenceLabel,
  composeWaitEventKinds,
  dayHeading,
  describeCronExpression,
  draftFromRoutine,
  emptyRoutineDraft,
  extractWorkflowConclusionFromKinds,
  formatEventRuleChip,
  formatWhen,
  hasCadenceDraftChanged,
  isCompletedOneShotRoutine,
  isEditableRoutine,
  isInspectableRoutine,
  isScheduled,
  normalizeGitHubPrReference,
  normalizeGitHubWorkflowRunKey,
  routineEventRules,
  sanitizeExternalTargetDisplay,
  validateCronExpressionClient,
  validateOrchestrationModes,
  waitEventSourceLabel,
} from "./routine-cadence";
import type {
  TeamHubRoutine,
  TeamHubRoutineCadence,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";

describe("editing a legacy Routine timezone", () => {
  it.each(["Local", "localtime", " LOCALTIME "])(
    "submits the browser zone instead of %s",
    (timezone) => {
      const routine = {
        instruction: "Check",
        cadence: { kind: "daily", timezone, hour: 9, minute: 15 },
      } as Parameters<typeof draftFromRoutine>[0];
      const cadence = cadenceFromDraft(draftFromRoutine(routine));
      expect(cadence.timezone).toBe(emptyRoutineDraft().timezone);
      expect(cadence.hour).toBe(9);
      expect(cadence.minute).toBe(15);
    },
  );

  it("keeps an explicit timezone", () => {
    const routine = {
      instruction: "Check",
      cadence: { kind: "daily", timezone: "Asia/Tokyo", hour: 9, minute: 15 },
    } as Parameters<typeof draftFromRoutine>[0];
    expect(draftFromRoutine(routine).timezone).toBe("Asia/Tokyo");
  });
});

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
    // P2-2: 0,55 in a single hour (or non-adjacent hours) has a >=55 min gap and must pass.
    expect(validateCronExpressionClient("0,55 9 * * *")).toBeNull();
    expect(validateCronExpressionClient("0,55 9,11 * * *")).toBeNull();
    expect(validateCronExpressionClient("0,55 0,23 * * 1,3,5")).toBeNull();
    // Adjacent hours or consecutive midnight days with 0,55 have a 5-min gap and must fail.
    expect(validateCronExpressionClient("0,55 * * * *")).toBe(
      "Cron schedule must run at least 10 minutes apart.",
    );
    expect(validateCronExpressionClient("0,55 9,10 * * *")).toBe(
      "Cron schedule must run at least 10 minutes apart.",
    );
    expect(validateCronExpressionClient("0,55 0,23 * * *")).toBe(
      "Cron schedule must run at least 10 minutes apart.",
    );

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
        waitEventKindsText: "workflow_finished, ci_finished",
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
      wait_event_kinds: ["workflow_finished:failure", "ci_finished"],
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
    expect(roundTripped.waitEventKindsText).toBe(
      "workflow_finished, ci_finished",
    );

    // P1-2: Clearing conclusion restores bare workflow_finished without emptying events or dropping sibling kinds.
    expect(
      extractWorkflowConclusionFromKinds(["workflow_finished:failure"]),
    ).toEqual({
      conclusion: "failure",
      otherKinds: ["workflow_finished"],
    });
    expect(composeWaitEventKinds("workflow_finished", "")).toEqual([
      "workflow_finished",
    ]);
    expect(
      extractWorkflowConclusionFromKinds([
        "comment",
        "workflow_finished:failure",
      ]),
    ).toEqual({
      conclusion: "failure",
      otherKinds: ["comment", "workflow_finished"],
    });
    expect(composeWaitEventKinds("comment, workflow_finished", "")).toEqual([
      "comment",
      "workflow_finished",
    ]);
    expect(
      composeWaitEventKinds("comment, workflow_finished", "failure"),
    ).toEqual(["comment", "workflow_finished:failure"]);
  });

  it("preserves sub-minute ISO seconds, every_n_hours timezone, unknown enums, and detects early-matched once_wait completion", () => {
    // P1-5: Preserve ISO seconds on once / once_wait and timezone on every_n_hours.
    const hourlyRoutine = {
      name: "Poll",
      instruction: "Check health",
      cadence: {
        kind: "every_n_hours" as const,
        timezone: "America/New_York",
        interval_hours: 4,
      },
      enabled: true,
    } as Parameters<typeof draftFromRoutine>[0];
    const hourlyDraft = draftFromRoutine(hourlyRoutine);
    expect(hourlyDraft.timezone).toBe("America/New_York");
    expect(hasCadenceDraftChanged(hourlyDraft, { ...hourlyDraft })).toBe(false);
    expect(
      hasCadenceDraftChanged(hourlyDraft, {
        ...hourlyDraft,
        instruction: "Updated instruction",
      }),
    ).toBe(false);

    const onceSecondsRoutine = {
      name: "Precise once",
      instruction: "Fire at :45",
      cadence: {
        kind: "once" as const,
        timezone: "UTC",
        run_at: "2026-12-20T10:00:45Z",
      },
      enabled: true,
    } as Parameters<typeof draftFromRoutine>[0];
    const onceDraft = draftFromRoutine(onceSecondsRoutine);
    expect(cadenceFromDraft(onceDraft).run_at).toBe("2026-12-20T10:00:45Z");

    // P1-6: Preserve unknown non-empty runs_in_mode, results_to_mode, wait_event_source.
    const futureEnumRoutine = {
      name: "Future enum wait",
      instruction: "Watch future source",
      cadence: {
        kind: "once_wait" as const,
        timezone: "UTC",
        run_at: "2026-12-20T10:00:45Z",
        wait_event_source:
          "jira" as unknown as TeamHubRoutineCadence["wait_event_source"],
        wait_event_key: "proj-42",
      },
      runs_in_mode:
        "ephemeral_sandbox" as unknown as TeamHubScheduledRoutine["runs_in_mode"],
      results_to_mode:
        "slack_dm" as unknown as TeamHubScheduledRoutine["results_to_mode"],
      enabled: true,
    } as Parameters<typeof draftFromRoutine>[0];
    const futureDraft = draftFromRoutine(futureEnumRoutine);
    expect(futureDraft.waitEventSource).toBe("jira");
    expect(futureDraft.runsInMode).toBe("ephemeral_sandbox");
    expect(futureDraft.resultsToMode).toBe("slack_dm");
    expect(
      validateOrchestrationModes(
        futureDraft.runsInMode,
        futureDraft.resultsToMode,
        false,
      ),
    ).toBeNull();
    const rebuiltCadence = cadenceFromDraft(
      futureDraft,
      Date.parse("2026-12-14T10:00:00Z"),
    );
    expect(rebuiltCadence.wait_event_source).toBe("jira");
    expect(rebuiltCadence.run_at).toBe("2026-12-20T10:00:45Z");

    // P2-3: Early-matched plain once_wait with future run_at is Done, not Paused.
    const nowMs = Date.parse("2026-12-14T10:00:00Z");
    const earlyMatchedWait = {
      id: "rt-early-wait",
      enabled: false,
      last_fire_status: "event_triggered",
      cadence: {
        kind: "once_wait",
        timezone: "UTC",
        run_at: "2027-01-10T10:00:00Z",
        wait_event_source: "github",
        wait_event_key: "oldwinter/linger#42",
      },
    } as unknown as TeamHubRoutine;
    expect(isCompletedOneShotRoutine(earlyMatchedWait, nowMs)).toBe(true);

    const manuallyPausedWait = {
      ...earlyMatchedWait,
      last_fire_status: undefined,
    } as unknown as TeamHubRoutine;
    expect(isCompletedOneShotRoutine(manuallyPausedWait, nowMs)).toBe(false);

    // Manually paused composite watch_pr without paused_reason stays Paused even after an earlier event_triggered wake.
    const manuallyPausedWatchPr = {
      ...earlyMatchedWait,
      watch_pr: {
        pr_subject: "oldwinter/linger#42",
        attempt: 1,
        max_attempts: 2,
        awaiting_push: false,
      },
    } as unknown as TeamHubRoutine;
    expect(isCompletedOneShotRoutine(manuallyPausedWatchPr, nowMs)).toBe(false);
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

    expect(waitEventSourceLabel("future_source_v99")).toBe("External event");
    expect(waitEventSourceLabel(undefined)).toBe("External event");
    expect(waitEventSourceLabel("webhook")).toBe("Webhook");

    expect(describeCronExpression(null)).toBeNull();
    expect(formatWhen(null as unknown as string)).toBe("");
  });
});

describe("persistent event_listener cadence compatibility and redaction", () => {
  it("formats redacted rule chips without leaking webhook_id, contains, or token-like subjects", () => {
    expect(
      formatEventRuleChip({
        source: "github",
        event: "pr_opened",
        in: ["oldwinter/linger"],
        from: ["me"],
        except: ["dependabot[bot]"],
        contains: "top-secret-phrase",
      }),
    ).toBe(
      "github.pr_opened in=oldwinter/linger from=me except=dependabot[bot] contains=•••",
    );

    expect(
      formatEventRuleChip({
        source: "webhook",
        event: "call",
        webhook_id: "wh_0123456789abcdef0123456789abcdef",
        subject: "deploy/prod",
      }),
    ).toBe("webhook.call subject=deploy/prod webhook_id=•••");

    expect(
      formatEventRuleChip({
        source: "webhook",
        event: "call",
        subject: "ghp_secretTokenValue1234567890",
      }),
    ).toBe("webhook.call subject=•••");

    for (const secret of [
      "https://api.example.com/hooks/v1/wh_secret_path_12345678",
      "whsec_abcdef1234567890",
      "sk_live_51Abcdef1234567890",
      "xoxb-1234567890-secret",
      "lin_api_secretTokenValue123",
      "wh_0123456789abcdef",
    ]) {
      expect(
        formatEventRuleChip({
          source: "webhook",
          event: "call",
          subject: secret,
        }),
        secret,
      ).toBe("webhook.call subject=•••");
      expect(
        formatEventRuleChip({
          source: "slack",
          event: "mention",
          in: [secret],
        }),
        secret,
      ).toBe("slack.mention in=•••");
    }

    expect(
      formatEventRuleChip({
        source: "slack",
        event: "mention",
        in: ["#ops"],
      }),
    ).toBe("slack.mention in=#ops");
  });

  it("never routes an event_listener into watch_pr mode even if stale watch_pr metadata is present", () => {
    const staleWatchEventListener = {
      id: "rt-evt-stale-watch",
      room_id: "room-1",
      created_by_actor_id: "actor-1",
      name: "Converted Listener",
      instruction: "Inspect CI failures.",
      cadence: {
        kind: "event_listener" as const,
        timezone: "UTC",
        event_rules: [
          {
            source: "github" as const,
            event: "ci_failed",
            in: ["oldwinter/linger"],
          },
        ],
      },
      watch_pr: {
        pr_subject: "oldwinter/linger#42",
        max_attempts: 2,
      },
      precheck_command: "echo legacy",
      enabled: true,
      revision: 4,
      created_at: "2026-12-10T00:00:00Z",
      updated_at: "2026-12-10T00:00:00Z",
    } as unknown as TeamHubScheduledRoutine;

    const draft = draftFromRoutine(staleWatchEventListener);
    expect(draft.mode).toBe("event_listener");
    expect(draft.kind).toBe("event_listener");
    expect(draft.watchPr).toBe("");
    expect(draft.precheckCommand).toBe("");
  });

  it("round-trips event_listener rules losslessly and never classifies paused listeners as completed one-shots", () => {
    const eventListenerRoutine = {
      id: "rt-evt-1",
      room_id: "room-1",
      created_by_actor_id: "actor-1",
      name: "CI Failure Listener",
      instruction: "Inspect failing CI runs.",
      cadence: {
        kind: "event_listener" as const,
        timezone: "UTC",
        event_rules: [
          {
            source: "github" as const,
            event: "ci_failed",
            in: ["oldwinter/linger"],
          },
          {
            source: "webhook" as const,
            event: "call",
            webhook_id: "wh_opaque_secret_handle",
          },
        ],
      },
      enabled: false,
      revision: 2,
      created_at: "2026-12-10T00:00:00Z",
      updated_at: "2026-12-10T00:00:00Z",
    } as TeamHubScheduledRoutine;

    expect(isEditableRoutine(eventListenerRoutine)).toBe(true);
    expect(isInspectableRoutine(eventListenerRoutine)).toBe(true);
    expect(isCompletedOneShotRoutine(eventListenerRoutine)).toBe(false);
    expect(cadenceLabel(eventListenerRoutine.cadence)).toBe(
      "On github.ci_failed in=oldwinter/linger +1",
    );

    const draft = draftFromRoutine(eventListenerRoutine);
    expect(draft.mode).toBe("event_listener");
    expect(draft.eventRules).toEqual(eventListenerRoutine.cadence.event_rules);
    expect(
      hasCadenceDraftChanged(draft, { ...draft, instruction: "Updated" }),
    ).toBe(false);
    expect(cadenceFromDraft({ ...draft, timezone: "Asia/Shanghai" })).toEqual({
      kind: "event_listener",
      timezone: "Asia/Shanghai",
      event_rules: eventListenerRoutine.cadence.event_rules,
    });
  });

  it("filters null elements from event_rules and formats incomplete rules without throwing (#1462)", () => {
    const cadence = {
      kind: "event_listener" as const,
      timezone: "UTC",
      event_rules: [
        null as never,
        { source: "github" as const, event: "pr.opened" },
      ],
    };
    expect(routineEventRules(cadence)).toEqual([
      { source: "github", event: "pr.opened" },
    ]);
    expect(cadenceLabel(cadence)).toBe("On github.pr.opened");
    expect(formatEventRuleChip(null)).toBe("");
    expect(
      formatEventRuleChip({
        source: undefined as never,
        event: "opened",
      }),
    ).toBe("opened");
  });

  it("guards invalid Date values in dayHeading without throwing RangeError (#1352)", () => {
    expect(dayHeading(new Date("not-a-valid-date"))).toEqual({
      day: "—",
      distance: "",
    });
  });

  it("treats rrule routines as lossless metadata-editable and sanitizes external targets (P2-8, P2-10)", () => {
    const rruleRoutine = {
      id: "rt-rrule-1",
      room_id: "room-1",
      created_by_actor_id: "actor-1",
      mention_actor_id: "actor-agent-1",
      name: "Monthly First Monday",
      instruction: "Prepare monthly review.",
      cadence: {
        kind: "rrule" as const,
        timezone: "America/New_York",
        rrule: "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0",
      },
      results_to_mode: "external_channel" as const,
      results_to_target: "channel:T_ACME:C_OPS_1",
      enabled: true,
      revision: 3,
      created_at: "2026-12-10T00:00:00Z",
      updated_at: "2026-12-10T00:00:00Z",
    } as TeamHubScheduledRoutine;

    expect(isEditableRoutine(rruleRoutine)).toBe(true);
    expect(isInspectableRoutine(rruleRoutine)).toBe(true);

    const draft = draftFromRoutine(rruleRoutine);
    expect(draft.mode).toBe("rrule");
    expect(draft.rruleExpression).toBe(
      "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0",
    );
    expect(
      hasCadenceDraftChanged(draft, { ...draft, instruction: "Edited copy" }),
    ).toBe(false);
    expect(
      validateOrchestrationModes("room", "external_channel", true),
    ).toBeNull();
    expect(
      validateOrchestrationModes("room", "external_channel", false),
    ).not.toBeNull();
    expect(
      validateOrchestrationModes("new_thread", "linear_issue", true),
    ).not.toBeNull();

    // P2-8: sanitizeExternalTargetDisplay accepts canonical tokens and strips secret-shaped/malformed strings.
    expect(
      sanitizeExternalTargetDisplay(
        "channel:T_ACME:C_OPS_1",
        "external_channel",
      ),
    ).toBe("T_ACME:C_OPS_1");
    expect(sanitizeExternalTargetDisplay("linear:eng-42", "linear_issue")).toBe(
      "ENG-42",
    );
    expect(
      sanitizeExternalTargetDisplay(
        "channel:xoxb-1234567890-secret",
        "external_channel",
      ),
    ).toBe("");
    expect(
      sanitizeExternalTargetDisplay(
        "linear:lin_api_secret12345",
        "linear_issue",
      ),
    ).toBe("");
    expect(
      sanitizeExternalTargetDisplay("channel:foo/bar", "external_channel"),
    ).toBe("");
  });
});
