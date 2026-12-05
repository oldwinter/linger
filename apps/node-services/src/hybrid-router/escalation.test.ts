import { describe, expect, it } from "vitest";

import { createJsonLogger } from "@linger/service-kit/node";

import {
  createEscalationTracker,
  createHybridTaskRouter,
  DEFAULT_ROUTING_POLICIES,
} from "./index.js";

describe("EscalationTracker", () => {
  it("accepts healthy local attempts without escalating", () => {
    const tracker = createEscalationTracker({
      logger: createJsonLogger({ service: "test", level: "off" }),
    });
    const decision = tracker.evaluateAttempt(
      "req-ok",
      DEFAULT_ROUTING_POLICIES.interactive_chat,
      {
        latencyMs: 1_200,
        confidence: 0.91,
        schemaValid: true,
        toolErrorOccurred: false,
      },
    );

    expect(decision.escalate).toBe(false);
    expect(decision.target).toBe("local");
    expect(decision.reasons).toEqual([]);
    expect(decision.shouldRetryLocal).toBe(false);
  });

  it("escalates to cloud through Privacy Airlock on low confidence marker or score", () => {
    const events: Record<string, unknown>[] = [];
    const tracker = createEscalationTracker({
      logger: createJsonLogger({
        service: "test",
        level: "info",
        write: (line) => {
          events.push(JSON.parse(line) as Record<string, unknown>);
        },
      }),
    });

    const byMarker = tracker.evaluateAttempt(
      "req-marker",
      DEFAULT_ROUTING_POLICIES.interactive_chat,
      { latencyMs: 800, lowConfidenceMarker: true },
    );
    expect(byMarker.escalate).toBe(true);
    expect(byMarker.target).toBe("cloud");
    expect(byMarker.usePrivacyAirlock).toBe(true);
    expect(byMarker.reasons).toContain("low_confidence");

    const byScore = tracker.evaluateAttempt(
      "req-score",
      DEFAULT_ROUTING_POLICIES.tool_review,
      { latencyMs: 500, confidence: 0.42 },
    );
    expect(byScore.escalate).toBe(true);
    expect(byScore.reasons).toContain("low_confidence");
    expect(events.some((e) => e.event === "hybrid_router.escalated")).toBe(
      true,
    );
  });

  it("allows local schema retries up to maxSchemaRetries before escalating", () => {
    const tracker = createEscalationTracker({
      logger: createJsonLogger({ service: "test", level: "off" }),
    });
    const policy = DEFAULT_ROUTING_POLICIES.meeting_notes; // maxSchemaRetries: 1

    const first = tracker.evaluateAttempt("req-schema", policy, {
      latencyMs: 2_000,
      schemaValid: false,
      schemaErrorCodes: ["missing_required_field"],
    });
    expect(first.escalate).toBe(false);
    expect(first.shouldRetryLocal).toBe(true);
    expect(first.schemaFailures).toBe(1);

    const second = tracker.evaluateAttempt("req-schema", policy, {
      latencyMs: 2_100,
      schemaValid: false,
      schemaErrorCodes: ["type_mismatch"],
    });
    expect(second.escalate).toBe(true);
    expect(second.target).toBe("cloud");
    expect(second.usePrivacyAirlock).toBe(true);
    expect(second.reasons).toContain("schema_validation_failed");
  });

  it("tracks consecutive tool errors and resets counter on a clean tool turn", () => {
    const tracker = createEscalationTracker({
      logger: createJsonLogger({ service: "test", level: "off" }),
    });
    const policy = DEFAULT_ROUTING_POLICIES.interactive_chat; // maxConsecutiveToolErrors: 2

    const err1 = tracker.evaluateAttempt("req-tools", policy, {
      latencyMs: 1_000,
      toolErrorOccurred: true,
    });
    expect(err1.escalate).toBe(false);
    expect(err1.consecutiveToolErrors).toBe(1);

    // A successful turn resets consecutive errors.
    const ok = tracker.evaluateAttempt("req-tools", policy, {
      latencyMs: 900,
      toolErrorOccurred: false,
    });
    expect(ok.escalate).toBe(false);
    expect(ok.consecutiveToolErrors).toBe(0);

    // Two consecutive tool errors trigger escalation.
    tracker.evaluateAttempt("req-tools", policy, {
      latencyMs: 1_100,
      toolErrorOccurred: true,
    });
    const err2 = tracker.evaluateAttempt("req-tools", policy, {
      latencyMs: 1_200,
      toolErrorOccurred: true,
    });
    expect(err2.escalate).toBe(true);
    expect(err2.reasons).toContain("consecutive_tool_errors");
    expect(err2.usePrivacyAirlock).toBe(true);
  });

  it("escalates when latency budget is exceeded and never escalates local_only policies", () => {
    const router = createHybridTaskRouter({
      logger: createJsonLogger({ service: "test", level: "off" }),
    });

    const slowChat = router.evaluateLocalOutcome(
      "req-slow-chat",
      "interactive_chat",
      { latencyMs: 25_000 },
    );
    expect(slowChat.escalate).toBe(true);
    expect(slowChat.reasons).toContain("latency_budget_exceeded");
    expect(slowChat.usePrivacyAirlock).toBe(true);

    // local_only must stay local even on latency overshoot or low confidence.
    const slowMemory = router.evaluateLocalOutcome(
      "req-slow-mem",
      "background_memory",
      { latencyMs: 250_000, lowConfidenceMarker: true },
    );
    expect(slowMemory.escalate).toBe(false);
    expect(slowMemory.target).toBe("local");
    expect(slowMemory.reasons).toEqual([
      "low_confidence",
      "latency_budget_exceeded",
    ]);

    router.finishRequest("req-slow-chat");
  });

  it("fails closed on NaN confidence, Infinity latency, unknown tiers, disabled airlock, and evicts stale keys", () => {
    let now = 1_000;
    const tracker = createEscalationTracker({
      maxTrackedRequests: 2,
      entryTtlMs: 5_000,
      nowMs: () => now,
      logger: createJsonLogger({ service: "test", level: "off" }),
    });

    // NaN confidence must fail closed as low_confidence, and Infinity latency triggers latency_budget_exceeded.
    const nanVerdict = tracker.evaluateAttempt(
      "req-nan",
      DEFAULT_ROUTING_POLICIES.interactive_chat,
      { latencyMs: Number.POSITIVE_INFINITY, confidence: Number.NaN },
    );
    expect(nanVerdict.escalate).toBe(true);
    expect(nanVerdict.reasons).toContain("low_confidence");
    expect(nanVerdict.reasons).toContain("latency_budget_exceeded");

    // Disabled airlock blocks escalation on airlock-requiring policies.
    const blocked = tracker.evaluateAttempt(
      "req-airlock-off",
      DEFAULT_ROUTING_POLICIES.interactive_chat,
      { latencyMs: 50_000 },
      { privacyAirlockAvailable: false },
    );
    expect(blocked.escalate).toBe(false);
    expect(blocked.target).toBe("local");
    expect(blocked.summary).toContain("escalation_blocked_airlock_disabled");

    // Unknown tier fails closed to local.
    const unknownTier = tracker.evaluateAttempt(
      "req-unknown-tier",
      {
        ...DEFAULT_ROUTING_POLICIES.interactive_chat,
        tier: "unknown" as unknown as "local_only",
      },
      { latencyMs: 50_000 },
    );
    expect(unknownTier.escalate).toBe(false);
    expect(unknownTier.target).toBe("local");

    // Eviction enforces maxTrackedRequests (req-nan evicted when req-unknown-tier inserted).
    expect(tracker.getState("req-nan")).toBeUndefined();
    expect(tracker.getState("req-airlock-off")).toBeDefined();

    // TTL expiration clears stale entries.
    now += 10_000;
    expect(tracker.getState("req-airlock-off")).toBeUndefined();
  });
});
