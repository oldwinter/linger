import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import {
  TeamHubTestServer,
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";

import { DecisionCard, type DecisionMessageCard } from "./decision-card";
import { createRoomCardDecisionController } from "./room-card-decision-controller";

const SAMPLE_DIGEST =
  "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

const sponsor = {
  display_name: "Leo Xing",
  id: "actor_leo",
  kind: "human" as const,
};

const agent = {
  display_name: "Nova",
  id: "actor_nova",
  kind: "agent" as const,
};

function editableEmailCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    connector_write: {
      account: "alice@example.com",
      app: "gmail",
      editable_body: true,
      input: '{"recipient_email":"bob@example.com","subject":"Launch update"}',
      kind: "message",
      message: {
        body: "Hi Bob,\n\nWe are ready to launch on Friday.",
        format: "text",
        subject: "Launch update",
        to: ["bob@example.com"],
      },
      title: "Send an email to bob@example.com",
      tool: "GMAIL_SEND_EMAIL",
    },
    decision_id: "decision_draft_1",
    decision_owner: sponsor,
    intent: "decision_requested",
    kind: "connector_write",
    payload_digest: SAMPLE_DIGEST,
    requester: agent,
    status: "pending",
    title: "Send an email to bob@example.com",
    trigger_source: "foreground",
    version: 1,
    ...overrides,
  };
}

function editableSlackCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    connector_write: {
      account: "acme-workspace",
      app: "slack",
      editable_body: true,
      input: '{"channel":"C123","markdown_text":"Deploy finished"}',
      kind: "message",
      message: {
        body: "Deploy finished cleanly.",
        destination: "Slack #releases",
        format: "mrkdwn",
      },
      title: "Post to Slack #releases",
      tool: "SLACK_SEND_MESSAGE",
    },
    decision_id: "decision_slack_1",
    decision_owner: sponsor,
    intent: "decision_requested",
    kind: "connector_write",
    payload_digest: SAMPLE_DIGEST,
    requester: agent,
    status: "pending",
    title: "Post to Slack #releases",
    trigger_source: "foreground",
    version: 1,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Draft-First outbound card and payload lock", () => {
  it("shows payload digest lock and edits email subject and body in place before sending", () => {
    const onDecision = vi.fn();
    render(
      <DecisionCard
        card={editableEmailCard()}
        currentActorId={sponsor.id}
        messageId="message_1"
        onDecision={onDecision}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );

    const lockPill = screen.getByTestId("payload-digest-lock");
    expect(lockPill).toHaveTextContent("Payload locked · 9f86d081");
    expect(lockPill).toHaveAttribute(
      "title",
      expect.stringContaining(SAMPLE_DIGEST),
    );
    expect(
      screen.queryByTestId("background-approval-expiry"),
    ).not.toBeInTheDocument();

    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Edit body" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Discard" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Edit body" }));
    const editor = screen.getByTestId("draft-outbound-editor");
    const subjectInput = within(editor).getByLabelText("Subject");
    const bodyInput = within(editor).getByLabelText("Message body");

    expect(subjectInput).toHaveValue("Launch update");
    expect(bodyInput).toHaveValue(
      "Hi Bob,\n\nWe are ready to launch on Friday.",
    );

    // Clearing the body disables sending and shows an inline validation hint.
    fireEvent.change(bodyInput, { target: { value: "   " } });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Message body cannot be empty.",
    );
    expect(
      screen.getByRole("button", { name: "Send edited draft" }),
    ).toBeDisabled();

    // Enter revised subject and body.
    fireEvent.change(subjectInput, {
      target: { value: "Launch moved to Monday" },
    });
    fireEvent.change(bodyInput, {
      target: { value: "Hi Bob,\n\nLet's move the launch to Monday morning." },
    });

    const sendButton = screen.getByRole("button", {
      name: "Send edited draft",
    });
    expect(sendButton).toBeEnabled();

    // Preview draft reflects the edited subject before sending.
    fireEvent.click(screen.getByRole("button", { name: "Preview draft" }));
    expect(
      screen.queryByTestId("draft-outbound-editor"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 3, name: "Launch moved to Monday" }),
    ).toBeVisible();

    fireEvent.click(sendButton);
    expect(onDecision).toHaveBeenCalledExactlyOnceWith({
      approvalScope: undefined,
      decision: "approve",
      editedBody: "Hi Bob,\n\nLet's move the launch to Monday morning.",
      editedSubject: "Launch moved to Monday",
      expectedPayloadDigest: SAMPLE_DIGEST,
      expectedVersion: 1,
      feedback: undefined,
      messageId: "message_1",
      remember: undefined,
      requestId: "decision_draft_1",
    });
  });

  it("discards an outbound draft without sending edited fields or payload lock", () => {
    const onDecision = vi.fn();
    render(
      <DecisionCard
        card={editableEmailCard()}
        currentActorId={sponsor.id}
        messageId="message_1"
        onDecision={onDecision}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onDecision).toHaveBeenCalledExactlyOnceWith({
      approvalScope: undefined,
      decision: "deny",
      expectedVersion: 1,
      feedback: undefined,
      messageId: "message_1",
      remember: undefined,
      requestId: "decision_draft_1",
    });
  });

  it("supports body-only editing on Slack outbound cards and resets edits cleanly", async () => {
    const onDecision = vi.fn();
    render(
      <DecisionCard
        card={editableSlackCard()}
        currentActorId={sponsor.id}
        messageId="message_2"
        onDecision={onDecision}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit body" }));
    const editor = screen.getByTestId("draft-outbound-editor");
    expect(within(editor).queryByLabelText("Subject")).not.toBeInTheDocument();

    const bodyInput = within(editor).getByLabelText("Message body");
    fireEvent.change(bodyInput, {
      target: { value: "Deploy v2.4 finished with zero errors." },
    });
    expect(within(editor).getByRole("button", { name: "Reset" })).toBeVisible();

    fireEvent.click(within(editor).getByRole("button", { name: "Reset" }));
    expect(bodyInput).toHaveValue("Deploy finished cleanly.");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();

    fireEvent.change(bodyInput, {
      target: { value: "Deploy v2.4 finished with zero errors." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview draft" }));
    await vi.waitFor(() =>
      expect(
        screen.getByText("Deploy v2.4 finished with zero errors."),
      ).toBeVisible(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Send edited draft" }));
    expect(onDecision).toHaveBeenCalledExactlyOnceWith({
      approvalScope: undefined,
      decision: "approve",
      editedBody: "Deploy v2.4 finished with zero errors.",
      expectedPayloadDigest: SAMPLE_DIGEST,
      expectedVersion: 1,
      feedback: undefined,
      messageId: "message_2",
      remember: undefined,
      requestId: "decision_slack_1",
    });
  });

  it("counts down background approval auto-expiry and flips to Expired at deadline", async () => {
    vi.useFakeTimers();
    const start = new Date("2026-12-15T10:00:00.000Z");
    vi.setSystemTime(start);

    const expiresAt = new Date(start.getTime() + 30 * 60_000).toISOString();
    render(
      <DecisionCard
        card={editableEmailCard({
          expires_at: expiresAt,
          trigger_source: "background",
        })}
        currentActorId={sponsor.id}
        messageId="message_3"
        onDecision={vi.fn()}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );

    expect(screen.getByTestId("background-approval-expiry")).toHaveTextContent(
      "Background · expires in 30 min",
    );

    // Advance one minute to verify per-minute countdown ticks.
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByTestId("background-approval-expiry")).toHaveTextContent(
      "Background · expires in 29 min",
    );

    // Jump wall clock so the pending 60s tick lands inside the final minute (< 1 min remaining).
    await act(async () => {
      vi.setSystemTime(new Date(start.getTime() + 28 * 60_000 + 10_000));
      vi.runOnlyPendingTimers();
    });
    expect(screen.getByTestId("background-approval-expiry")).toHaveTextContent(
      "Background · expires in under 1 min",
    );

    // Advance past the deadline so the card transitions to Expired.
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText("Expired")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Send" }),
    ).not.toBeInTheDocument();
  });

  it("shows the edited-before-sending badge on a settled edited draft", () => {
    render(
      <DecisionCard
        card={editableEmailCard({
          answer: {
            approved_payload_digest: SAMPLE_DIGEST,
            decision: "approve",
            edited_body_applied: true,
          },
          decided_at: "2026-12-15T10:05:00Z",
          decided_by: sponsor,
          status: "succeeded",
          version: 2,
        })}
        currentActorId={sponsor.id}
        messageId="message_4"
        onDecision={vi.fn()}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );

    expect(screen.getByTestId("draft-edited-badge")).toHaveTextContent(
      "Edited before sending",
    );
    expect(screen.getByText("Sent")).toBeVisible();
  });
});

describe("Room card decision controller payload digest lock", () => {
  it("forwards expected_payload_digest, edited_body, and edited_subject to TeamHub", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const server = new TeamHubTestServer();
    server.on("POST", "/v0/decisions/{decisionId}", async ({ request }) => {
      capturedBody = (await request.json()) as Record<string, unknown>;
      const resolved: TeamHubMessage = {
        attachments: [],
        author: { ...agent, tenant_id: "tenant_1" },
        card: editableEmailCard({
          answer: {
            approved_payload_digest: SAMPLE_DIGEST,
            decision: "approve",
            edited_body_applied: true,
          },
          status: "succeeded",
          version: 2,
        }),
        created_at: "2026-12-15T10:00:00Z",
        id: "message_1",
        message_kind: "conversation",
        raw_message: "Send email",
        room_id: "room_1",
        segments: [{ content: "Send email", type: "text" }],
        tenant_id: "tenant_1",
      };
      return resolved;
    });

    const { api } = createHttpTeamHubClient({
      fetchRequest: server.fetch,
      onAuthenticationRequired: () => undefined,
    });
    const onResolved = vi.fn();
    const controller = createRoomCardDecisionController({
      client: { api },
      onResolved,
      roomId: "room_1",
      tenantId: "tenant_1",
    });

    await controller.decide({
      decision: "approve",
      editedBody: "Updated body",
      editedSubject: "Updated subject",
      expectedPayloadDigest: SAMPLE_DIGEST,
      expectedVersion: 1,
      messageId: "message_1",
      requestId: "decision_draft_1",
    });

    expect(capturedBody).toEqual({
      decision: "approve",
      edited_body: "Updated body",
      edited_subject: "Updated subject",
      expected_payload_digest: SAMPLE_DIGEST,
      expected_version: 1,
    });
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it("refuses PAYLOAD_DIGEST_MISMATCH after refreshing the latest card without treating 409 as an idempotent replay", async () => {
    const refreshed: TeamHubMessage = {
      attachments: [],
      author: { ...agent, tenant_id: "tenant_1" },
      card: editableEmailCard({
        payload_digest:
          "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        version: 2,
      }),
      created_at: "2026-12-15T10:00:00Z",
      id: "message_1",
      message_kind: "conversation",
      raw_message: "Send email",
      room_id: "room_1",
      segments: [{ content: "Send email", type: "text" }],
      tenant_id: "tenant_1",
    };
    const getMessage = vi.fn<TestRouteHandler>(() => refreshed);
    const server = new TeamHubTestServer();
    server.on("POST", "/v0/decisions/{decisionId}", () =>
      teamHubErrorResponse(
        409,
        "PAYLOAD_DIGEST_MISMATCH",
        "Approval payload changed since preview.",
      ),
    );
    server.on("GET", "/v0/rooms/{roomId}/messages/{messageId}", getMessage);

    const { api } = createHttpTeamHubClient({
      fetchRequest: server.fetch,
      onAuthenticationRequired: () => undefined,
    });
    const onResolved = vi.fn();
    const controller = createRoomCardDecisionController({
      client: { api },
      onResolved,
      roomId: "room_1",
      tenantId: "tenant_1",
    });

    await expect(
      controller.decide({
        decision: "approve",
        expectedPayloadDigest: SAMPLE_DIGEST,
        expectedVersion: 1,
        messageId: "message_1",
        requestId: "decision_draft_1",
      }),
    ).rejects.toThrow(
      "The action content changed after this approval card was shown.",
    );

    expect(getMessage).toHaveBeenCalledTimes(1);
    expect(onResolved).toHaveBeenCalledExactlyOnceWith(refreshed);
  });
});
