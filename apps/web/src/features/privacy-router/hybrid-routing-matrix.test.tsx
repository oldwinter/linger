import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HYBRID_TASK_KINDS,
  type HybridTaskKind,
  type TaskRoutingPolicy,
} from "./api";
import { HybridRoutingMatrix } from "./hybrid-routing-matrix";

afterEach(cleanup);

function makePolicies(): Record<HybridTaskKind, TaskRoutingPolicy> {
  return {
    background_memory: {
      taskKind: "background_memory",
      tier: "local_only",
      latencyBudgetMs: 120_000,
      minConfidence: 0.55,
      maxConsecutiveToolErrors: 3,
      maxSchemaRetries: 2,
      requirePrivacyAirlockOnCloud: true,
    },
    wiki_refresh: {
      taskKind: "wiki_refresh",
      tier: "local_only",
      latencyBudgetMs: 180_000,
      minConfidence: 0.55,
      maxConsecutiveToolErrors: 3,
      maxSchemaRetries: 2,
      requirePrivacyAirlockOnCloud: true,
    },
    proactive_shadow: {
      taskKind: "proactive_shadow",
      tier: "local_only",
      latencyBudgetMs: 60_000,
      minConfidence: 0.6,
      maxConsecutiveToolErrors: 2,
      maxSchemaRetries: 1,
      requirePrivacyAirlockOnCloud: true,
    },
    meeting_notes: {
      taskKind: "meeting_notes",
      tier: "local_first_escalate",
      latencyBudgetMs: 30_000,
      minConfidence: 0.72,
      maxConsecutiveToolErrors: 2,
      maxSchemaRetries: 1,
      requirePrivacyAirlockOnCloud: true,
    },
    title_generation: {
      taskKind: "title_generation",
      tier: "local_only",
      latencyBudgetMs: 8_000,
      minConfidence: 0.5,
      maxConsecutiveToolErrors: 1,
      maxSchemaRetries: 1,
      requirePrivacyAirlockOnCloud: true,
    },
    tool_review: {
      taskKind: "tool_review",
      tier: "local_first_escalate",
      latencyBudgetMs: 8_000,
      minConfidence: 0.8,
      maxConsecutiveToolErrors: 1,
      maxSchemaRetries: 1,
      requirePrivacyAirlockOnCloud: true,
    },
    interactive_chat: {
      taskKind: "interactive_chat",
      tier: "local_first_escalate",
      latencyBudgetMs: 15_000,
      minConfidence: 0.7,
      maxConsecutiveToolErrors: 2,
      maxSchemaRetries: 1,
      requirePrivacyAirlockOnCloud: true,
    },
    deep_coding: {
      taskKind: "deep_coding",
      tier: "cloud_with_airlock",
      latencyBudgetMs: 60_000,
      minConfidence: 0.8,
      maxConsecutiveToolErrors: 2,
      maxSchemaRetries: 1,
      requirePrivacyAirlockOnCloud: true,
    },
    task_delegation: {
      taskKind: "task_delegation",
      tier: "cloud_with_airlock",
      latencyBudgetMs: 45_000,
      minConfidence: 0.75,
      maxConsecutiveToolErrors: 2,
      maxSchemaRetries: 1,
      requirePrivacyAirlockOnCloud: true,
    },
  };
}

describe("HybridRoutingMatrix", () => {
  it("renders all 9 Linger workloads and updates routing tier on selection", async () => {
    const onUpdatePolicy = vi.fn();
    render(
      <HybridRoutingMatrix
        onUpdatePolicy={onUpdatePolicy}
        policies={makePolicies()}
      />,
    );

    for (const kind of HYBRID_TASK_KINDS) {
      expect(
        document.querySelector(`[data-routing-row="${kind}"]`),
      ).not.toBeNull();
    }

    const codingSelect = screen.getByRole("combobox", {
      name: "Select routing tier for Deep coding",
    });
    fireEvent.click(codingSelect);

    const localFirst = await waitFor(() =>
      screen.getByRole("option", { name: "Local first, escalate" }),
    );
    fireEvent.click(localFirst);

    expect(onUpdatePolicy).toHaveBeenCalledWith("deep_coding", {
      tier: "local_first_escalate",
      requirePrivacyAirlockOnCloud: true,
    });
  });

  it("opens and saves escalation threshold controls for local_first_escalate rows", () => {
    const onUpdatePolicy = vi.fn();
    render(
      <HybridRoutingMatrix
        onUpdatePolicy={onUpdatePolicy}
        policies={makePolicies()}
      />,
    );

    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-routing-thresholds-toggle="interactive_chat"]',
    );
    expect(toggle).not.toBeNull();
    fireEvent.click(toggle!);

    const latencyInput = screen.getByLabelText("Latency budget (ms)");
    const confidenceInput = screen.getByLabelText("Min confidence (%)");
    const toolErrorsInput = screen.getByLabelText(
      "Max consecutive tool errors",
    );

    fireEvent.change(latencyInput, { target: { value: "20000" } });
    fireEvent.change(confidenceInput, { target: { value: "85" } });
    fireEvent.change(toolErrorsInput, { target: { value: "3" } });

    fireEvent.click(screen.getByRole("button", { name: "Save thresholds" }));

    expect(onUpdatePolicy).toHaveBeenCalledWith("interactive_chat", {
      latencyBudgetMs: 20_000,
      minConfidence: 0.85,
      maxConsecutiveToolErrors: 3,
    });
  });
});
