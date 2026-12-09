import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CloudEscalationPrivacyDecision } from "./decision-cloud-escalation-view";
import type { DecisionMessageCard } from "./room-message-card-contract";

afterEach(cleanup);

function makeCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    intent: "decision_requested",
    version: 1,
    decision_id: "dec-esc-1",
    kind: "cloud_escalation_privacy",
    title: "Privacy check before escalating to claude (2 items)",
    status: "pending",
    decision_owner: {
      id: "actor-owner",
      kind: "human",
      display_name: "Owner",
    },
    requester: {
      id: "actor-local-bot",
      kind: "agent",
      display_name: "Local Bot",
    },
    cloud_escalation_privacy: {
      escalation_id: "esc-1",
      computer_id: "comp-macbook",
      route_from: "local",
      route_to: "claude",
      target_model: "claude-sonnet-4-5",
      reason: "deep_coding",
      channel_kind: "protected",
      workspace_risk_warning: false,
      engine_used: "dedicated_ner",
      block_reason: "blocked_category:PRIVATE_KEY",
      sanitized_brief_preview:
        "Debug TLS with {{PRIVATE_KEY_1}} on {{COMPANY_1}}.",
      total_masked: 2,
      entity_counts: { PRIVATE_KEY: 1, COMPANY: 1 },
      items: [
        {
          index: 0,
          category: "PRIVATE_KEY",
          label: "PEM_PRIVATE_KEY",
          placeholder: "{{PRIVATE_KEY_1}}",
          risk: "critical",
          source: "deterministic",
          confidence: 1,
          redacted_preview: "[private key]",
          masked_by_default: true,
          snippet_index: -1,
        },
        {
          index: 1,
          category: "COMPANY",
          label: "NER_COMPANY",
          placeholder: "{{COMPANY_1}}",
          risk: "medium",
          source: "dedicated_ner",
          confidence: 0.92,
          redacted_preview: "No****gs",
          masked_by_default: true,
          snippet_index: -1,
        },
      ],
      can_remember: false,
    },
    ...overrides,
  };
}

describe("CloudEscalationPrivacyDecision", () => {
  it("lets owner uncheck a false positive, refreshes cloud preview, and submits mask_and_escalate", () => {
    const onDecision = vi.fn();
    render(
      <CloudEscalationPrivacyDecision
        card={makeCard()}
        currentActorId="actor-owner"
        messageId="msg-1"
        onDecision={onDecision}
      />,
    );

    const preview = document.querySelector(
      '[data-escalation-cloud-preview="true"]',
    )!;
    expect(preview.textContent).toContain("{{PRIVATE_KEY_1}}");
    expect(preview.textContent).toContain("{{COMPANY_1}}");

    // Uncheck item 1 (false-positive company) -> preview updates and unmasked_indices=["1"].
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    fireEvent.click(checkboxes[1]!);
    expect(preview.textContent).toContain("No****gs");

    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-escalation-mask-send="true"]',
      )!,
    );
    expect(onDecision).toHaveBeenCalledWith({
      decision: "approve",
      expectedVersion: 1,
      messageId: "msg-1",
      requestId: "dec-esc-1",
      answers: {
        choice: "mask_and_escalate",
        unmasked_indices: ["1"],
      },
    });
  });

  it("submits deny when owner chooses Stay local and renders terminal receipt when decided", () => {
    const onDecision = vi.fn();
    const { rerender } = render(
      <CloudEscalationPrivacyDecision
        card={makeCard()}
        currentActorId="actor-owner"
        messageId="msg-1"
        onDecision={onDecision}
      />,
    );

    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-escalation-stay-local="true"]',
      )!,
    );
    expect(onDecision).toHaveBeenCalledWith({
      decision: "deny",
      expectedVersion: 1,
      messageId: "msg-1",
      requestId: "dec-esc-1",
    });

    rerender(
      <CloudEscalationPrivacyDecision
        card={makeCard({
          status: "answered",
          answer: {
            decision: "approve",
            answers: { choice: "mask_and_escalate" },
          },
        })}
        currentActorId="actor-owner"
        messageId="msg-1"
        onDecision={onDecision}
      />,
    );
    expect(
      screen.getByText(/masked and escalated to Claude Code/i),
    ).toBeTruthy();
  });
});
