import { describe, expect, it } from "vitest";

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

  it("enforces strict priority order across all 6 global banners simultaneously", () => {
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
      "wrapped_promo",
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
      "model_recovery",
      "recovered_edit_draft",
      "correction_rule",
      "meeting_routine",
      "room_sharing",
    ]);
  });

  it("renders strictly 1 eave when queued messages, model recovery, draft recovery, and suggestions fire together", () => {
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

    // Deferring active_goal promotes model_recovery next.
    dismissed.add(second.activeEave!.token);
    const third = arbitrateComposerEave(candidates, {
      dismissedTokens: dismissed,
    });
    expect(third.activeEave?.kind).toBe("model_recovery");
    expect(third.queuedCount).toBe(2);

    // Deferring model_recovery promotes recovered_edit_draft next.
    dismissed.add(third.activeEave!.token);
    const fourth = arbitrateComposerEave(candidates, {
      dismissedTokens: dismissed,
    });
    expect(fourth.activeEave?.kind).toBe("recovered_edit_draft");
    expect(fourth.queuedCount).toBe(1);

    // Deferring recovered_edit_draft promotes correction_rule last.
    dismissed.add(fourth.activeEave!.token);
    const fifth = arbitrateComposerEave(candidates, {
      dismissedTokens: dismissed,
    });
    expect(fifth.activeEave?.kind).toBe("correction_rule");
    expect(fifth.queuedCount).toBe(0);
  });

  it("never allows deferring non-deferrable blocking privacy guards", () => {
    const blockingKinds: ComposerEaveKind[] = [
      "high_risk_send_guard",
      "airlock_decision",
      "privacy_hold",
    ];
    for (const kind of blockingKinds) {
      expect(COMPOSER_EAVE_CATALOG[kind].deferrable).toBe(false);
      const token = composerEaveToken({ kind, token: "evt-1" });
      const result = arbitrateComposerEave(
        [
          { kind, active: true, token: "evt-1" },
          { kind: "queued_messages", active: true },
        ],
        { dismissedTokens: new Set([token]) },
      );
      expect(result.activeEave?.kind).toBe(kind);
    }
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
