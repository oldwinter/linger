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
});
