import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DecisionCard, type DecisionMessageCard } from "./decision-card";

function makeRuntimePermissionCard(
  autonomy: NonNullable<
    NonNullable<DecisionMessageCard["runtime_permission"]>["autonomy"]
  >,
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "dec-t07-1",
    decision_owner: {
      display_name: "Alice",
      id: "act-alice",
      kind: "human",
    },
    intent: "decision_requested",
    kind: "runtime_permission",
    requester: {
      display_name: "Coder",
      id: "act-agent",
      kind: "agent",
    },
    runtime_permission: {
      autonomy,
      input: "pnpm test",
      kind: "code",
      rationale: "Shell command requires confirmation.",
      title: "Run pnpm test",
      tool: "Bash",
    },
    status: "pending",
    title: "Run pnpm test",
    version: 1,
  };
}

describe("DecisionCard Graduated Autonomy & 3-tier choices (Track T07)", () => {
  it("offers Allow once, Remember rule for this type, Deny, and 3-run upgrade suggestion", async () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const card = makeRuntimePermissionCard({
      action_category: "shell.workspace_command",
      can_remember: true,
      clean_approval_streak: 3,
      local_zero_egress: true,
      required_streak: 3,
      review_engine: "local_model",
      risk_tier: "medium",
      suggest_auto_allow: true,
    });

    render(
      <DecisionCard
        card={card}
        currentActorId="act-alice"
        messageId="msg-1"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    expect(
      screen.getByTestId("autoreview-zero-egress-pill"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("graduated-autonomy-suggestion"),
    ).toHaveTextContent(
      "This type of action has completed safely 3 times in a row. Upgrade it to automatic approval?",
    );
    expect(
      screen.getByRole("button", { name: "Allow once" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Remember rule for this type" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Remember rule for this type" }),
    );
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "approve",
        remember: true,
        requestId: "dec-t07-1",
      }),
    );
  });

  it("locks high-risk irreversible actions to Ask First with no remember button or suggestion", () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const card = makeRuntimePermissionCard({
      action_category: "shell.destructive_delete",
      can_remember: false,
      clean_approval_streak: 5,
      irreversible_boundary: "destructive_delete",
      local_zero_egress: true,
      required_streak: 3,
      review_engine: "deterministic_fallback",
      risk_tier: "irreversible",
      suggest_auto_allow: false,
    });

    render(
      <DecisionCard
        card={card}
        currentActorId="act-alice"
        messageId="msg-2"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    expect(
      screen.getByTestId("irreversible-boundary-pill"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("graduated-autonomy-suggestion"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Remember rule for this type" }),
    ).not.toBeInTheDocument();
  });

  it("renders a neutral localized fallback for unknown forward irreversible_boundary enums (#1513)", () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const card = makeRuntimePermissionCard({
      action_category: "quantum.signoff",
      can_remember: false,
      clean_approval_streak: 0,
      irreversible_boundary: "future_quantum_signoff_v2" as NonNullable<
        NonNullable<DecisionMessageCard["runtime_permission"]>["autonomy"]
      >["irreversible_boundary"],
      local_zero_egress: true,
      required_streak: 3,
      review_engine: "deterministic_fallback",
      risk_tier: "irreversible",
      suggest_auto_allow: false,
    });

    render(
      <DecisionCard
        card={card}
        currentActorId="act-alice"
        messageId="msg-3"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    expect(screen.getByTestId("irreversible-boundary-pill")).toHaveTextContent(
      "Protected action boundary",
    );
  });
});
