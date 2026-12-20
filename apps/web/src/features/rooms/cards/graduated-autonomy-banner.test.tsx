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

  it("hides fake streak and local rules badge on strict-confirm cards even with legacy dirty streak=5", () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const strictConnectorCard: DecisionMessageCard = {
      card_type: "personal_notice",
      connector_write: {
        account: "demo-user",
        app: "github",
        autonomy: {
          action_category: "connected_app.github.strict_confirm",
          can_remember: false,
          clean_approval_streak: 5,
          enterprise_locked: false,
          required_streak: 3,
          risk_tier: "high",
          suggest_auto_allow: false,
        },
        can_remember: false,
        input:
          '{"query":"mutation { closeIssue(input:{issueId:\\"1\\"}) { clientMutationId } }"}',
        kind: "change",
        title: "Run GITHUB_RUN_GRAPH_QL_QUERY",
        tool: "GITHUB_RUN_GRAPH_QL_QUERY",
      },
      decision_id: "dec-strict-gql-1",
      decision_owner: {
        display_name: "Alice",
        id: "act-alice",
        kind: "human",
      },
      intent: "decision_requested",
      kind: "connector_write",
      requester: {
        display_name: "Coder",
        id: "act-agent",
        kind: "agent",
      },
      status: "pending",
      title: "Run GITHUB_RUN_GRAPH_QL_QUERY",
      version: 1,
    };

    render(
      <DecisionCard
        card={strictConnectorCard}
        currentActorId="act-alice"
        messageId="msg-4"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    expect(
      screen.queryByTestId("autonomy-streak-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("autoreview-zero-egress-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("graduated-autonomy-suggestion"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("graduated-autonomy-upgrade-button"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Always allow/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("strict-approval-pill")).toHaveTextContent(
      "Strict approval · confirm each time",
    );
  });

  it("renders streak progress at 2/3 and upgrade suggestion at 3/3 on rememberable connector writes without local Auto-review badge", () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const makeConnectorCard = (
      streak: number,
      suggestAutoAllow: boolean,
    ): DecisionMessageCard => ({
      card_type: "personal_notice",
      connector_write: {
        account: "demo-user",
        app: "github",
        autonomy: {
          action_category: "connected_app.github.workspace_write",
          can_remember: true,
          clean_approval_streak: streak,
          enterprise_locked: false,
          required_streak: 3,
          risk_tier: "medium",
          suggest_auto_allow: suggestAutoAllow,
        },
        can_remember: true,
        input: '{"owner":"demo-org","repo":"sample-app"}',
        kind: "change",
        title: "Update GitHub issue",
        tool: "GITHUB_UPDATE_AN_ISSUE",
      },
      decision_id: `dec-gh-write-${streak}`,
      decision_owner: {
        display_name: "Alice",
        id: "act-alice",
        kind: "human",
      },
      intent: "decision_requested",
      kind: "connector_write",
      requester: {
        display_name: "Coder",
        id: "act-agent",
        kind: "agent",
      },
      status: "pending",
      title: "Update GitHub issue",
      version: 1,
    });

    const { rerender } = render(
      <DecisionCard
        card={makeConnectorCard(0, false)}
        currentActorId="act-alice"
        messageId="msg-5a"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(
      screen.queryByTestId("graduated-autonomy-banner"),
    ).not.toBeInTheDocument();

    rerender(
      <DecisionCard
        card={makeConnectorCard(2, false)}
        currentActorId="act-alice"
        messageId="msg-5b"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(screen.getByTestId("autonomy-streak-pill")).toHaveTextContent(
      "Safe streak: 2/3",
    );
    expect(
      screen.queryByTestId("strict-approval-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("autoreview-zero-egress-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Always allow GitHub" }),
    ).toBeInTheDocument();

    rerender(
      <DecisionCard
        card={makeConnectorCard(3, true)}
        currentActorId="act-alice"
        messageId="msg-5c"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(
      screen.queryByTestId("autonomy-streak-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("autoreview-zero-egress-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("graduated-autonomy-suggestion"),
    ).toHaveTextContent(
      "This type of action has completed safely 3 times in a row. Upgrade it to automatic approval?",
    );
    fireEvent.click(screen.getByTestId("graduated-autonomy-upgrade-button"));
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "approve",
        remember: true,
        requestId: "dec-gh-write-3",
      }),
    );
  });

  it("keeps the local rules + injection guard pill on runtime_permission cards with deterministic_fallback", () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const card = makeRuntimePermissionCard({
      action_category: "shell.cmd.pnpm.test",
      can_remember: true,
      clean_approval_streak: 2,
      local_zero_egress: true,
      required_streak: 3,
      review_engine: "deterministic_fallback",
      risk_tier: "medium",
      suggest_auto_allow: false,
    });

    render(
      <DecisionCard
        card={card}
        currentActorId="act-alice"
        messageId="msg-6"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    expect(screen.getByTestId("autoreview-zero-egress-pill")).toHaveTextContent(
      "Local rules + injection guard",
    );
    expect(screen.getByTestId("autonomy-streak-pill")).toHaveTextContent(
      "Safe streak: 2/3",
    );
    expect(
      screen.queryByTestId("strict-approval-pill"),
    ).not.toBeInTheDocument();
  });

  it("omits the zero-egress pill when review_engine is missing even if local_zero_egress is true", () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const card = makeRuntimePermissionCard({
      action_category: "connected_app.github.strict_confirm",
      can_remember: false,
      clean_approval_streak: 5,
      local_zero_egress: true,
      required_streak: 3,
      risk_tier: "high",
      suggest_auto_allow: false,
    });

    render(
      <DecisionCard
        card={card}
        currentActorId="act-alice"
        messageId="msg-7"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    expect(
      screen.queryByTestId("autoreview-zero-egress-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("autonomy-streak-pill"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("strict-approval-pill")).toHaveTextContent(
      "Strict approval · confirm each time",
    );
  });

  it("omits both strict-approval-pill and autonomy-streak-pill when legacy autonomy lacks can_remember", () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const legacyAutonomy = {
      action_category: "connected_app.github.workspace_write",
      clean_approval_streak: 5,
      required_streak: 3,
      risk_tier: "medium",
      suggest_auto_allow: false,
    } as unknown as NonNullable<
      NonNullable<DecisionMessageCard["connector_write"]>["autonomy"]
    >;
    const legacyCard: DecisionMessageCard = {
      card_type: "personal_notice",
      connector_write: {
        account: "demo-user",
        app: "github",
        autonomy: legacyAutonomy,
        can_remember: false,
        input: "{}",
        kind: "change",
        title: "Legacy GitHub change",
        tool: "GITHUB_UPDATE_AN_ISSUE",
      },
      decision_id: "dec-legacy-missing-can-remember",
      decision_owner: {
        display_name: "Alice",
        id: "act-alice",
        kind: "human",
      },
      intent: "decision_requested",
      kind: "connector_write",
      requester: {
        display_name: "Coder",
        id: "act-agent",
        kind: "agent",
      },
      status: "pending",
      title: "Legacy GitHub change",
      version: 1,
    };

    render(
      <DecisionCard
        card={legacyCard}
        currentActorId="act-alice"
        messageId="msg-8"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );

    expect(
      screen.queryByTestId("strict-approval-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("autonomy-streak-pill"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("graduated-autonomy-banner"),
    ).not.toBeInTheDocument();
  });

  it("hides strict-approval-pill on settled cards while keeping it visible to read-only viewers on pending cards", () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const makeStrictCard = (
      status: DecisionMessageCard["status"],
    ): DecisionMessageCard => ({
      card_type: "personal_notice",
      connector_write: {
        account: "demo-user",
        app: "github",
        autonomy: {
          action_category: "connected_app.github.strict_confirm",
          can_remember: false,
          clean_approval_streak: 0,
          enterprise_locked: false,
          required_streak: 3,
          risk_tier: "high",
          suggest_auto_allow: false,
        },
        can_remember: false,
        input:
          '{"query":"mutation { closeIssue(input:{issueId:\\"1\\"}) { clientMutationId } }"}',
        kind: "change",
        title: "Run GITHUB_RUN_GRAPH_QL_QUERY",
        tool: "GITHUB_RUN_GRAPH_QL_QUERY",
      },
      decision_id: `dec-strict-${status}`,
      decision_owner: {
        display_name: "Alice",
        id: "act-alice",
        kind: "human",
      },
      intent: "decision_requested",
      kind: "connector_write",
      requester: {
        display_name: "Coder",
        id: "act-agent",
        kind: "agent",
      },
      status,
      title: "Run GITHUB_RUN_GRAPH_QL_QUERY",
      version: 1,
    });

    const { rerender } = render(
      <DecisionCard
        card={makeStrictCard("pending")}
        currentActorId="act-bob"
        messageId="msg-9-pending-viewer"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-1"
      />,
    );
    expect(screen.getByTestId("strict-approval-pill")).toHaveTextContent(
      "Strict approval · confirm each time",
    );

    for (const settledStatus of ["approved", "denied", "expired"] as const) {
      rerender(
        <DecisionCard
          card={makeStrictCard(settledStatus)}
          currentActorId="act-alice"
          messageId={`msg-9-${settledStatus}`}
          onDecision={onDecision}
          roomId="room-1"
          tenantId="tenant-1"
        />,
      );
      expect(
        screen.queryByTestId("strict-approval-pill"),
      ).not.toBeInTheDocument();
    }
  });
});
