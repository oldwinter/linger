import { describe, expect, it } from "vitest";

import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

import {
  findEditableSavedMeetingRoutine,
  isMeetingRoutineVisible,
} from "../../interface-mode/meeting-routine-visibility";
import { findPendingOutboxReview } from "../../privacy-hold-lingerx/outbox-review";
import {
  arbitrateComposerEave,
  COMPOSER_EAVE_CATALOG,
  composerEaveToken,
  type ComposerEaveCandidate,
  type ComposerEaveKind,
} from "./composer-eave-arbiter";
import {
  arbitrateShellBanners,
  SHELL_BANNER_PRIORITY,
  type ShellBannerKind,
} from "./shell-banner-arbiter";

describe("arbitrateShellBanners", () => {
  it("returns null when no global banner is active", () => {
    const result = arbitrateShellBanners([
      { kind: "disconnect_read_only", active: false },
      { kind: "logout_failure", active: false },
      { kind: "engineering_mode", active: false },
    ]);
    expect(result).toEqual({ activeBanner: null, demotedBanners: [] });
  });

  it("enforces strict priority order across all global banners simultaneously", () => {
    const allActive = [...SHELL_BANNER_PRIORITY]
      .reverse()
      .map((kind) => ({ kind, active: true }));

    const result = arbitrateShellBanners(allActive);
    expect(result.activeBanner).toBe("disconnect_read_only");
    expect(result.demotedBanners).toEqual([
      "logout_failure",
      "active_call",
      "meeting_handoff",
      "engineering_mode",
    ]);
  });

  it("promotes the next highest-priority banner cleanly as higher ones clear", () => {
    const remaining: ShellBannerKind[] = [...SHELL_BANNER_PRIORITY];
    while (remaining.length > 0) {
      const expected = remaining[0]!;
      const res = arbitrateShellBanners(
        remaining.map((kind) => ({ kind, active: true })),
      );
      expect(res.activeBanner).toBe(expected);
      expect(res.demotedBanners).toEqual(remaining.slice(1));
      remaining.shift();
    }
  });

  it("deduplicates repeated active banner candidates deterministically", () => {
    const result = arbitrateShellBanners([
      { kind: "engineering_mode", active: true },
      { kind: "active_call", active: true },
      { kind: "active_call", active: true },
      { kind: "engineering_mode", active: false },
    ]);
    expect(result.activeBanner).toBe("active_call");
    expect(result.demotedBanners).toEqual(["engineering_mode"]);
  });
});

describe("arbitrateComposerEave", () => {
  it("returns null when no composer notice is active", () => {
    const result = arbitrateComposerEave([
      { kind: "queued_messages", active: false },
      { kind: "correction_rule", active: false },
    ]);
    expect(result).toEqual({
      activeEave: null,
      canCycle: false,
      queuedEaves: [],
      queuedCount: 0,
    });
  });

  it("ranks High-risk Privacy/Airlock > QueuedMessagesBar > ActiveGoalBar > Model/Draft recovery > Suggestion cards", () => {
    const simultaneous: ComposerEaveCandidate[] = [
      { kind: "room_sharing", active: true },
      { kind: "meeting_routine", active: true },
      { kind: "correction_rule", active: true },
      { kind: "recovered_edit_draft", active: true },
      { kind: "model_recovery", active: true },
      { kind: "active_goal", active: true },
      { kind: "queued_messages", active: true },
      { kind: "high_risk_send_guard", active: true },
    ];

    const result = arbitrateComposerEave(simultaneous);
    expect(result.activeEave?.kind).toBe("high_risk_send_guard");
    expect(result.activeEave?.tier).toBe("privacy_airlock");
    expect(result.queuedCount).toBe(7);
    expect(result.queuedEaves.map((item) => item.kind)).toEqual([
      "queued_messages",
      "active_goal",
      "recovered_edit_draft",
      "model_recovery",
      "correction_rule",
      "meeting_routine",
      "room_sharing",
    ]);
  });

  it("renders strictly 1 eave when queued messages, draft recovery, model recovery, and suggestions fire together", () => {
    const candidates: ComposerEaveCandidate[] = [
      { kind: "correction_rule", active: true },
      { kind: "recovered_edit_draft", active: true, token: "rec-1" },
      { kind: "model_recovery", active: true },
      { kind: "active_goal", active: true, token: "goal-1" },
      { kind: "queued_messages", active: true, token: "q-2" },
    ];

    const first = arbitrateComposerEave(candidates);
    expect(first.activeEave?.kind).toBe("queued_messages");
    expect(first.queuedCount).toBe(4);

    // Deferring queued_messages promotes active_goal next in queue.
    const dismissed = new Set([first.activeEave!.token]);
    const second = arbitrateComposerEave(candidates, {
      dismissedTokens: dismissed,
    });
    expect(second.activeEave?.kind).toBe("active_goal");
    expect(second.queuedCount).toBe(3);

    // Deferring active_goal promotes recovered_edit_draft ahead of model_recovery.
    dismissed.add(second.activeEave!.token);
    const third = arbitrateComposerEave(candidates, {
      dismissedTokens: dismissed,
    });
    expect(third.activeEave?.kind).toBe("recovered_edit_draft");
    expect(third.queuedCount).toBe(2);

    // Deferring recovered_edit_draft promotes model_recovery next.
    dismissed.add(third.activeEave!.token);
    const fourth = arbitrateComposerEave(candidates, {
      dismissedTokens: dismissed,
    });
    expect(fourth.activeEave?.kind).toBe("model_recovery");
    expect(fourth.queuedCount).toBe(1);

    // Deferring model_recovery promotes correction_rule last.
    dismissed.add(fourth.activeEave!.token);
    const fifth = arbitrateComposerEave(candidates, {
      dismissedTokens: dismissed,
    });
    expect(fifth.activeEave?.kind).toBe("correction_rule");
    expect(fifth.queuedCount).toBe(0);
  });

  it("never allows deferring or cycling past non-deferrable blocking privacy guards and docked approvals", () => {
    const blockingKinds: ComposerEaveKind[] = [
      "high_risk_send_guard",
      "airlock_manual_continue",
      "airlock_decision",
      "outbox_review",
      "privacy_hold",
      "docked_approval",
    ];
    for (const kind of blockingKinds) {
      expect(COMPOSER_EAVE_CATALOG[kind].deferrable).toBe(false);
      const token = composerEaveToken({ kind, token: "evt-1" });
      const result = arbitrateComposerEave(
        [
          { kind, active: true, token: "evt-1" },
          { kind: "queued_messages", active: true },
        ],
        { cycleOffset: 1, dismissedTokens: new Set([token]) },
      );
      expect(result.activeEave?.kind).toBe(kind);
    }
  });

  it("ranks docked_approval behind Tier-1 privacy/airlock safety gates and ahead of Tier 2-5 eaves", () => {
    const behindSafety = arbitrateComposerEave([
      { kind: "outbox_review", active: true, token: "client-1" },
      { kind: "docked_approval", active: true, token: "dec-1:1" },
      { kind: "queued_messages", active: true, token: "q-1" },
    ]);
    expect(behindSafety.activeEave?.kind).toBe("outbox_review");
    expect(behindSafety.queuedCount).toBe(2);
    expect(behindSafety.queuedEaves.map((item) => item.kind)).toEqual([
      "docked_approval",
      "queued_messages",
    ]);

    const behindLiveAirlock = arbitrateComposerEave([
      { kind: "live_airlock_bar", active: true, token: "live-1" },
      { kind: "docked_approval", active: true, token: "dec-1:1" },
      { kind: "active_goal", active: true, token: "goal-1" },
    ]);
    expect(behindLiveAirlock.activeEave?.kind).toBe("live_airlock_bar");
    expect(behindLiveAirlock.canCycle).toBe(false);
    expect(behindLiveAirlock.queuedCount).toBe(2);

    const approvalWins = arbitrateComposerEave([
      { kind: "docked_approval", active: true, token: "dec-1:1" },
      { kind: "queued_messages", active: true, token: "q-1" },
      { kind: "active_goal", active: true, token: "goal-1" },
      { kind: "model_recovery", active: true, token: "rec-1" },
      { kind: "meeting_routine", active: true, token: "m-1" },
    ]);
    expect(approvalWins.activeEave?.kind).toBe("docked_approval");
    expect(approvalWins.canCycle).toBe(false);
    expect(approvalWins.activeEave?.tier).toBe("approval");
    expect(approvalWins.activeEave?.deferrable).toBe(false);
    expect(approvalWins.queuedCount).toBe(4);
    expect(approvalWins.queuedEaves.map((item) => item.kind)).toEqual([
      "queued_messages",
      "active_goal",
      "model_recovery",
      "meeting_routine",
    ]);
  });

  it("never rotates onto or past non-deferrable docked_approval when deferrable Tier-1 eaves precede it", () => {
    const singlePrefix: ComposerEaveCandidate[] = [
      { kind: "live_airlock_bar", active: true, token: "live-1" },
      { kind: "docked_approval", active: true, token: "dec-1:1" },
      { kind: "queued_messages", active: true, token: "q-1" },
    ];
    for (const cycleOffset of [0, 1, 2]) {
      const result = arbitrateComposerEave(singlePrefix, { cycleOffset });
      expect(result.activeEave?.kind).toBe("live_airlock_bar");
      expect(result.canCycle).toBe(false);
      expect(result.queuedEaves.map((item) => item.kind)).toEqual([
        "docked_approval",
        "queued_messages",
      ]);
    }

    const multiPrefix: ComposerEaveCandidate[] = [
      { kind: "live_airlock_bar", active: true, token: "live-1" },
      { kind: "high_risk_send_notice", active: true, token: "warn-1" },
      { kind: "docked_approval", active: true, token: "dec-1:1" },
      { kind: "queued_messages", active: true, token: "q-1" },
    ];
    const expectedOrder = [
      ["live_airlock_bar", "high_risk_send_notice"],
      ["high_risk_send_notice", "live_airlock_bar"],
      ["live_airlock_bar", "high_risk_send_notice"],
      ["high_risk_send_notice", "live_airlock_bar"],
    ] as const;
    expectedOrder.forEach(([expectedActive, expectedSecond], cycleOffset) => {
      const result = arbitrateComposerEave(multiPrefix, { cycleOffset });
      expect(result.canCycle).toBe(true);
      expect(result.activeEave?.kind).toBe(expectedActive);
      expect(result.queuedEaves.map((item) => item.kind)).toEqual([
        expectedSecond,
        "docked_approval",
        "queued_messages",
      ]);
    });

    // Dismissing live_airlock_bar reveals docked_approval cleanly.
    const liveToken = composerEaveToken({
      kind: "live_airlock_bar",
      token: "live-1",
    });
    const afterDismiss = arbitrateComposerEave(
      [
        { kind: "live_airlock_bar", active: true, token: "live-1" },
        { kind: "docked_approval", active: true, token: "dec-1:1" },
      ],
      { cycleOffset: 2, dismissedTokens: new Set([liveToken]) },
    );
    expect(afterDismiss.activeEave?.kind).toBe("docked_approval");
    expect(afterDismiss.canCycle).toBe(false);
    expect(afterDismiss.queuedCount).toBe(0);
  });

  it("surfaces airlock_manual_continue immediately ahead of stale airlock_decision and promotes outbox_review independently of privacy_hold", () => {
    const manualContinue = arbitrateComposerEave([
      { kind: "airlock_decision", active: true, token: "dec-1" },
      { kind: "airlock_manual_continue", active: true },
    ]);
    expect(manualContinue.activeEave?.kind).toBe("airlock_manual_continue");

    const outboxOnly = arbitrateComposerEave([
      { kind: "outbox_review", active: true, token: "client-1" },
      { kind: "privacy_hold", active: false },
      { kind: "queued_messages", active: true },
    ]);
    expect(outboxOnly.activeEave?.kind).toBe("outbox_review");
  });

  it("cycles across deferrable notices via cycleOffset without dismissing them", () => {
    const candidates: ComposerEaveCandidate[] = [
      { kind: "queued_messages", active: true, token: "q-1" },
      { kind: "active_goal", active: true, token: "g-1" },
      { kind: "meeting_routine", active: true, token: "m-1" },
    ];
    expect(
      arbitrateComposerEave(candidates, { cycleOffset: 0 }).activeEave?.kind,
    ).toBe("queued_messages");
    expect(
      arbitrateComposerEave(candidates, { cycleOffset: 1 }).activeEave?.kind,
    ).toBe("active_goal");
    expect(
      arbitrateComposerEave(candidates, { cycleOffset: 2 }).activeEave?.kind,
    ).toBe("meeting_routine");
    // Wraps cleanly back to the highest-priority notice without losing it.
    expect(
      arbitrateComposerEave(candidates, { cycleOffset: 3 }).activeEave?.kind,
    ).toBe("queued_messages");
  });

  it("resurfaces a deferrable notice when its occurrence token changes", () => {
    const dismissed = new Set([
      composerEaveToken({ kind: "queued_messages", token: "msg-1" }),
    ]);
    const sameOccurrence = arbitrateComposerEave(
      [
        { kind: "queued_messages", active: true, token: "msg-1" },
        { kind: "active_goal", active: true },
      ],
      { dismissedTokens: dismissed },
    );
    expect(sameOccurrence.activeEave?.kind).toBe("active_goal");

    const newOccurrence = arbitrateComposerEave(
      [
        { kind: "queued_messages", active: true, token: "msg-2" },
        { kind: "active_goal", active: true },
      ],
      { dismissedTokens: dismissed },
    );
    expect(newOccurrence.activeEave?.kind).toBe("queued_messages");
    expect(newOccurrence.queuedCount).toBe(1);
  });

  it("assigns strictly unique priorities across all catalog entries", () => {
    const priorities = Object.values(COMPOSER_EAVE_CATALOG).map(
      (entry) => entry.priority,
    );
    expect(new Set(priorities).size).toBe(priorities.length);
  });

  it("deduplicates repeated active candidates of the same kind", () => {
    const result = arbitrateComposerEave([
      { kind: "correction_rule", active: true },
      { kind: "correction_rule", active: true },
      { kind: "meeting_routine", active: true },
    ]);
    expect(result.activeEave?.kind).toBe("correction_rule");
    expect(result.queuedCount).toBe(1);
  });
});

describe("shared eave visibility predicates", () => {
  it("matches pending outbox review items even when the composer draft is empty", () => {
    const pending = findPendingOutboxReview(
      [
        {
          clientId: "msg-1",
          confirmedMessageId: undefined,
          reviewRequired: true,
        },
      ],
      ["actor-a", "actor-b"],
    );
    expect(pending?.clientId).toBe("msg-1");
    expect(findPendingOutboxReview([], ["actor-a"])).toBeUndefined();
    expect(
      findPendingOutboxReview([{ reviewRequired: true }], undefined),
    ).toBeUndefined();
  });

  it("keeps saved meeting routines visible when suggest=false and hides dismissed/loading/busy states", () => {
    expect(
      isMeetingRoutineVisible({
        busy: false,
        dismissed: true,
        editing: false,
        hasSavedRoutine: true,
        loadingSavedRoutine: false,
        suggest: false,
      }),
    ).toBe(true);
    expect(
      isMeetingRoutineVisible({
        busy: false,
        dismissed: true,
        editing: false,
        hasSavedRoutine: false,
        loadingSavedRoutine: false,
        suggest: true,
      }),
    ).toBe(false);
    expect(
      isMeetingRoutineVisible({
        busy: true,
        dismissed: false,
        editing: false,
        hasSavedRoutine: true,
        loadingSavedRoutine: false,
        suggest: true,
      }),
    ).toBe(false);
    expect(
      isMeetingRoutineVisible({
        busy: true,
        dismissed: true,
        editing: true,
        hasSavedRoutine: false,
        loadingSavedRoutine: false,
        suggest: false,
      }),
    ).toBe(true);
  });

  it("matches server-shaped routines without a top-level kind field across weekly, cron, once_wait, and event_listener cadences", () => {
    const base = {
      room_id: "room-1",
      created_by_actor_id: "actor-jenny",
      mention_actor_id: "actor-codex",
      name: "Scheduled check",
      instruction: "Run check",
      enabled: true,
      revision: 1,
      created_at: "2026-07-21T12:00:00Z",
      updated_at: "2026-07-21T12:00:00Z",
    };
    const weekly: TeamHubRoutine = {
      ...base,
      id: "r-weekly",
      cadence: {
        kind: "weekly",
        weekdays: ["friday"],
        hour: 17,
        minute: 0,
        timezone: "UTC",
      },
    };
    const cron: TeamHubRoutine = {
      ...base,
      id: "r-cron",
      cadence: {
        kind: "cron",
        cron_expression: "0 9 * * 1-5",
        timezone: "UTC",
      },
    };
    const onceWaitGithub: TeamHubRoutine = {
      ...base,
      id: "r-wait-gh",
      cadence: {
        kind: "once_wait",
        wait_event_source: "github",
        wait_event_key: "org/repo#1",
        run_at: "2026-08-01T00:00:00Z",
        timezone: "UTC",
      },
    };
    const eventListener: TeamHubRoutine = {
      ...base,
      id: "r-listener",
      cadence: {
        kind: "event_listener",
        timezone: "UTC",
      },
    };
    const quotaResetWait: TeamHubRoutine = {
      ...base,
      id: "r-quota-reset",
      cadence: {
        kind: "once_wait",
        wait_event_source: "quota_reset",
        run_at: "2026-08-01T00:00:00Z",
        timezone: "UTC",
      },
    };
    const routines: readonly TeamHubRoutine[] = [
      weekly,
      cron,
      onceWaitGithub,
      eventListener,
      quotaResetWait,
    ];

    expect(findEditableSavedMeetingRoutine(routines, "r-weekly")?.id).toBe(
      "r-weekly",
    );
    expect(findEditableSavedMeetingRoutine(routines, "r-cron")?.id).toBe(
      "r-cron",
    );
    expect(findEditableSavedMeetingRoutine(routines, "r-wait-gh")?.id).toBe(
      "r-wait-gh",
    );
    expect(findEditableSavedMeetingRoutine(routines, "r-listener")?.id).toBe(
      "r-listener",
    );
    expect(
      findEditableSavedMeetingRoutine(routines, "r-quota-reset"),
    ).toBeUndefined();
    expect(findEditableSavedMeetingRoutine(routines, null)).toBeUndefined();
  });
});
