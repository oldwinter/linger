import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DecisionCard } from "@/features/rooms/cards/decision-card";
import type { DecisionMessageCard } from "@/features/rooms/cards/room-message-card-contract";

import { ExternalAccessRequestDecisionView } from "./external-access-request-view";

function buildAccessRequestCard(): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "decision_ext_01",
    decision_owner: {
      display_name: "Owner",
      id: "actor-owner",
      kind: "human",
    },
    external_access_request: {
      agent_actor_id: "actor-agent",
      agent_display_name: "CodeBot",
      channel_id: "C0123",
      external_display_name: "Bob Chen",
      external_url: "https://acme.slack.com/archives/C0123/p1750000000000100",
      external_user_id: "U77777",
      message_preview: "@codebot can you inspect PR #42?",
      prompt: "Allow Bob Chen to ask CodeBot from Slack?",
      provider: "slack",
      thread_id: "1750000000.000100",
      workspace_id: "T012345",
      workspace_name: "Acme Workspace",
    },
    intent: "decision_requested",
    kind: "external_access_request",
    requester: {
      display_name: "CodeBot",
      id: "actor-agent",
      kind: "agent",
    },
    status: "pending",
    title: "Allow Bob Chen to ask CodeBot from Slack?",
    version: 1,
  };
}

describe("external_access_request DecisionCard", () => {
  it("allows the Sponsor to inspect details and grant external access", async () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <DecisionCard
        card={buildAccessRequestCard()}
        currentActorId="actor-owner"
        messageId="msg-1"
        onDecision={onDecision}
        roomId="room-1"
        roomMemberDecisionAllowed={true}
        tenantId="tenant-1"
      />,
    );

    expect(
      screen.getByRole("region", { name: "External access request" }),
    ).toBeVisible();
    expect(screen.getByText("Bob Chen on Slack")).toBeVisible();

    // Expand details to inspect requester, workspace, preview, and security note.
    fireEvent.click(screen.getByRole("button", { name: /Bob Chen on Slack/i }));
    expect(screen.getByText("Bob Chen (U77777)")).toBeInTheDocument();
    expect(
      screen.getByText("@codebot can you inspect PR #42?"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Write approvals remain locked to you/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Grant access" }));
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "approve",
        expectedVersion: 1,
        requestId: "decision_ext_01",
      }),
    );
  });

  it("hides Grant/Decline actions from non-Sponsor viewers even if roomMemberDecisionAllowed is true", () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <DecisionCard
        card={buildAccessRequestCard()}
        currentActorId="actor-other-human"
        messageId="msg-1"
        onDecision={onDecision}
        roomId="room-1"
        roomMemberDecisionAllowed={true}
        tenantId="tenant-1"
      />,
    );

    expect(screen.queryByRole("button", { name: "Grant access" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
  });

  it("falls back to the raw provider string for unknown providers", () => {
    const view = {
      ...buildAccessRequestCard().external_access_request!,
      provider: "discord" as never,
    };
    render(<ExternalAccessRequestDecisionView view={view} />);

    expect(screen.getByText("discord")).toBeVisible();
  });
});
