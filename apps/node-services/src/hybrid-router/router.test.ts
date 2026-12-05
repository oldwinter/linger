import { describe, expect, it } from "vitest";

import { createJsonLogger } from "@linger/service-kit/node";

import {
  modelCallPolicies,
  RECORDING_PRIORITY,
  runPriorities,
  RunPriority,
} from "../model-tasks.js";
import {
  createHybridTaskRouter,
  defaultQueuePriorityForTask,
  HYBRID_TASK_KINDS,
  resolveHybridTaskKind,
} from "./index.js";

describe("HybridTaskRouter", () => {
  it("maps Linger ModelCallKind and RunKind values to HybridTaskKind", () => {
    expect(resolveHybridTaskKind({ modelCallKind: "memory" })).toBe(
      "background_memory",
    );
    expect(resolveHybridTaskKind({ modelCallKind: "agent_memory" })).toBe(
      "background_memory",
    );
    expect(resolveHybridTaskKind({ modelCallKind: "wiki" })).toBe(
      "wiki_refresh",
    );
    expect(resolveHybridTaskKind({ modelCallKind: "meeting_notes" })).toBe(
      "meeting_notes",
    );
    expect(resolveHybridTaskKind({ modelCallKind: "approval" })).toBe(
      "tool_review",
    );
    expect(resolveHybridTaskKind({ runKind: "proactive" })).toBe(
      "proactive_shadow",
    );
    expect(resolveHybridTaskKind({ runKind: "chat" })).toBe("interactive_chat");
    expect(resolveHybridTaskKind({ runKind: "task", effort: "high" })).toBe(
      "deep_coding",
    );
    expect(resolveHybridTaskKind({ runKind: "task", effort: "low" })).toBe(
      "task_delegation",
    );
    expect(resolveHybridTaskKind({ isTitleGeneration: true })).toBe(
      "title_generation",
    );
  });

  it("aligns default queue priorities with model-tasks policies", () => {
    expect(defaultQueuePriorityForTask("tool_review")).toBe(
      modelCallPolicies.approval.priority,
    );
    expect(defaultQueuePriorityForTask("meeting_notes")).toBe(
      RECORDING_PRIORITY,
    );
    expect(defaultQueuePriorityForTask("interactive_chat")).toBe(
      runPriorities.chat,
    );
    expect(defaultQueuePriorityForTask("background_memory")).toBe(
      modelCallPolicies.memory.priority,
    );
    expect(defaultQueuePriorityForTask("wiki_refresh")).toBe(
      modelCallPolicies.wiki.priority,
    );
  });

  it("routes every default workload according to the task-granularity matrix", () => {
    const logs: string[] = [];
    const router = createHybridTaskRouter({
      logger: createJsonLogger({
        service: "hybrid-router-test",
        level: "debug",
        write: (line) => logs.push(line),
      }),
    });

    for (const kind of HYBRID_TASK_KINDS) {
      const decision = router.route({ taskKind: kind });
      expect(decision.taskKind).toBe(kind);
      expect(decision.available).toBe(true);
    }

    const memoryRoute = router.route({ taskKind: "background_memory" });
    expect(memoryRoute.tier).toBe("local_only");
    expect(memoryRoute.target).toBe("local");
    expect(memoryRoute.fallbackAllowed).toBe(false);

    const chatRoute = router.route({
      taskKind: "interactive_chat",
      priority: new RunPriority(runPriorities.chat),
    });
    expect(chatRoute.tier).toBe("local_first_escalate");
    expect(chatRoute.target).toBe("local");
    expect(chatRoute.fallbackAllowed).toBe(true);
    expect(chatRoute.queuePriority).toBe(runPriorities.chat);

    const codingRoute = router.route({ taskKind: "deep_coding" });
    expect(codingRoute.tier).toBe("cloud_with_airlock");
    expect(codingRoute.target).toBe("cloud");
    expect(codingRoute.usePrivacyAirlock).toBe(true);

    expect(logs.some((line) => line.includes("hybrid_router.routed"))).toBe(
      true,
    );
  });

  it("never leaks local_only workloads to cloud when local model is unavailable", () => {
    const router = createHybridTaskRouter({ localModelAvailable: false });

    const wiki = router.route({ taskKind: "wiki_refresh" });
    expect(wiki.target).toBe("local");
    expect(wiki.available).toBe(false);
    expect(wiki.reason).toBe("local_only_model_unavailable");

    // local_first_escalate falls back to cloud WITH Privacy Airlock engaged.
    const chat = router.route({ taskKind: "interactive_chat" });
    expect(chat.target).toBe("cloud");
    expect(chat.available).toBe(true);
    expect(chat.usePrivacyAirlock).toBe(true);
    expect(chat.reason).toBe("local_unavailable_escalated_to_cloud");
  });

  it("supports dynamic policy updates and respects privacySensitive on cloud_direct", () => {
    const router = createHybridTaskRouter();
    router.updatePolicy("task_delegation", {
      tier: "cloud_direct",
      latencyBudgetMs: 90_000,
    });

    const normal = router.route({ taskKind: "task_delegation" });
    expect(normal.target).toBe("cloud");
    expect(normal.usePrivacyAirlock).toBe(false);

    const sensitive = router.route({
      taskKind: "task_delegation",
      privacySensitive: true,
    });
    expect(sensitive.target).toBe("cloud");
    expect(sensitive.usePrivacyAirlock).toBe(true);
    expect(sensitive.reason).toBe("policy_cloud_direct_sensitive_airlock");
  });

  it("reads raised RunPriority dynamically at routing time", () => {
    const router = createHybridTaskRouter();
    const priority = new RunPriority(runPriorities.task);
    priority.raise(runPriorities.chat);

    const decision = router.route({
      taskKind: "task_delegation",
      priority,
    });
    expect(decision.queuePriority).toBe(runPriorities.chat);
  });

  it("fails closed when Privacy Airlock is disabled for airlock-required or privacy-sensitive workloads", () => {
    const router = createHybridTaskRouter({
      localModelAvailable: false,
      privacyAirlockEnabled: false,
      logger: createJsonLogger({ service: "test", level: "off" }),
    });

    // cloud_with_airlock must NEVER route to unredacted cloud when airlock is disabled.
    const deepCoding = router.route({ taskKind: "deep_coding" });
    expect(deepCoding.target).toBe("local");
    expect(deepCoding.available).toBe(false);
    expect(deepCoding.usePrivacyAirlock).toBe(false);
    expect(deepCoding.reason).toBe("privacy_airlock_required_but_disabled");

    // local_first_escalate requiring airlock must fail closed when local is unavailable and airlock disabled.
    const chat = router.route({ taskKind: "interactive_chat" });
    expect(chat.target).toBe("local");
    expect(chat.available).toBe(false);
    expect(chat.reason).toBe("privacy_airlock_required_but_disabled");

    // Even when local IS ready, fallbackAllowed must be false while airlock is disabled.
    const chatLocal = router.route({
      taskKind: "interactive_chat",
      localModelReady: true,
    });
    expect(chatLocal.target).toBe("local");
    expect(chatLocal.available).toBe(true);
    expect(chatLocal.fallbackAllowed).toBe(false);

    // cloud_direct with privacySensitive: true must also fail closed when airlock is disabled.
    router.updatePolicy("task_delegation", { tier: "cloud_direct" });
    const sensitiveDirect = router.route({
      taskKind: "task_delegation",
      privacySensitive: true,
    });
    expect(sensitiveDirect.target).toBe("local");
    expect(sensitiveDirect.available).toBe(false);
    expect(sensitiveDirect.reason).toBe(
      "privacy_airlock_required_but_disabled",
    );

    // evaluateLocalOutcome must also refuse cloud escalation while airlock is disabled.
    const esc = router.evaluateLocalOutcome("req-1", "interactive_chat", {
      latencyMs: 50_000,
      lowConfidenceMarker: true,
    });
    expect(esc.escalate).toBe(false);
    expect(esc.target).toBe("local");
    expect(esc.summary).toContain("escalation_blocked_airlock_disabled");
  });

  it("rejects unknown or prototype-pollution taskKind, enforces cloud_with_airlock, and redacts secret log IDs", () => {
    const logs: string[] = [];
    const router = createHybridTaskRouter({
      logger: createJsonLogger({
        service: "test",
        level: "debug",
        write: (line) => logs.push(line),
      }),
    });

    expect(() =>
      router.route({ taskKind: "__proto__" as unknown as "deep_coding" }),
    ).toThrow(/Unsupported hybrid task kind/i);
    expect(() =>
      router.updatePolicy("deep_coding", {
        tier: "bogus" as unknown as "local_only",
      }),
    ).toThrow(/Unsupported routing tier/i);

    // cloud_with_airlock cannot have requirePrivacyAirlockOnCloud disabled.
    const patched = router.updatePolicy("deep_coding", {
      tier: "cloud_with_airlock",
      requirePrivacyAirlockOnCloud: false,
      latencyBudgetMs: Number.POSITIVE_INFINITY,
      maxConsecutiveToolErrors: Number.POSITIVE_INFINITY,
    });
    expect(patched.requirePrivacyAirlockOnCloud).toBe(true);
    expect(Number.isFinite(patched.latencyBudgetMs)).toBe(true);
    expect(Number.isFinite(patched.maxConsecutiveToolErrors)).toBe(true);

    const syntheticBearer = `Bearer synthetic_token_${"Z".repeat(20)}`;
    router.route({
      taskKind: "background_memory",
      requestId: `req ${syntheticBearer}`,
    });
    expect(logs.join("\n")).not.toContain("synthetic_token_");
  });
});
