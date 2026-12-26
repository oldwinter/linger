import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useRef, type ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRoomQueuedMessage,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";
import { defineGlobalProperty } from "@/test/global-properties";
import {
  acceptRoomMessages,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { DecisionCard } from "../cards/decision-card";
import type { DecisionMessageCard } from "../cards/room-message-card-contract";
import {
  MessageComposer,
  type MessageComposerHandle,
} from "../chat/message-composer";
import { QueuedMessagesBar } from "../chat/queued-messages-bar";
import { ThreadPanel } from "../chat/thread-panel";
import { useRoomQueuedMessages } from "../chat/use-room-queued-messages";
import {
  noopOpenPanelTab,
  RoomChromeProvider,
  type RoomOutletContext,
} from "../room-connectivity";
import { teamHubIdentityQueryOptions } from "../room-queries";

const TENANT_ID = "tenant-northstar";
const ROOM_ID = "room-ops";

const ACTOR_ALICE = {
  display_name: "Alice",
  id: "actor-alice",
  kind: "human" as const,
  tenant_id: TENANT_ID,
};

const ACTOR_CODEX = {
  display_name: "Codex",
  id: "actor-codex",
  kind: "agent" as const,
  tenant_id: TENANT_ID,
};

function makeOutletContext(
  overrides: Partial<RoomOutletContext> = {},
): RoomOutletContext {
  return {
    focusPanelMessageId: null,
    lastAppliedRoomSeq: 0,
    messagePresentations: {},
    openPanelTab: noopOpenPanelTab,
    openProfile: vi.fn(),
    recordMessagePresentation: vi.fn(),
    status: "connected",
    ...overrides,
  };
}

function makeExpiredConnectorCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    connector_write: {
      account: "alice@example.com",
      app: "gmail",
      can_remember: false,
      input: "{}",
      kind: "message",
      message: {
        body: "Summary body",
        format: "text",
        subject: "Q4 Board Brief",
        to: ["board@example.com"],
      },
      title: "Send Q4 Board Brief",
      tool: "GMAIL_SEND_EMAIL",
    },
    decision_id: "dec-expired-1",
    decision_owner: ACTOR_ALICE,
    expires_at: new Date(Date.now() - 60_000).toISOString(),
    intent: "decision_requested",
    kind: "connector_write",
    payload_digest: "sha256:abcdef0123456789",
    requester: ACTOR_CODEX,
    status: "expired",
    title: "Send Q4 Board Brief",
    version: 2,
    ...overrides,
  };
}

function makeRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: ACTOR_CODEX,
    created_at: "2026-12-20T10:00:00Z",
    id: "run-status-1",
    replied: false,
    revision: 1,
    room_id: ROOM_ID,
    run_id: "run-1",
    status: "active",
    updated_at: "2026-12-20T10:00:01Z",
    ...overrides,
  };
}

function makeQueuedItem(
  overrides: Partial<TeamHubRoomQueuedMessage> = {},
): TeamHubRoomQueuedMessage {
  return {
    author: ACTOR_ALICE,
    can_steer: true,
    created_at: "2026-12-20T10:00:05Z",
    message_id: "msg-q-1",
    raw_message: "Line 1 \u{1F680}\n\n- Line 2 \u{1F4CC}\u2705\u{1F6E1}\uFE0F",
    room_id: ROOM_ID,
    run_ids: ["run-q-1"],
    target_agents: [ACTOR_CODEX],
    ...overrides,
  };
}

function renderWithQuery(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("Wave 2B recovery interactions", () => {
  beforeEach(() => {
    clearToasts();
  });

  afterEach(() => {
    clearToasts();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("Expired approval safe re-request", () => {
    it.each([
      ["withdrawn_by_agent", "Withdrawn"],
      ["stopped_by_user", "Stopped"],
      ["future_terminal_reason", "Expired"],
    ])("keeps %s read-only even with a composer", (outcome_code, label) => {
      const insertComposerDraft = vi.fn();
      const onDecision = vi.fn();
      renderWithQuery(
        <RoomChromeProvider value={makeOutletContext({ insertComposerDraft })}>
          <DecisionCard
            card={makeExpiredConnectorCard({ outcome_code })}
            currentActorId={ACTOR_ALICE.id}
            messageId="msg-1"
            onDecision={onDecision}
            roomId={ROOM_ID}
            tenantId={TENANT_ID}
          />
        </RoomChromeProvider>,
      );
      expect(screen.getByText(label)).toBeVisible();
      expect(screen.queryByText("Request again")).toBeNull();
      expect(insertComposerDraft).not.toHaveBeenCalled();
      expect(onDecision).not.toHaveBeenCalled();
    });

    it("appends a sanitized draft into an existing composer draft without calling onDecision or reusing payload digest", async () => {
      const onDecision = vi.fn();
      const card = makeExpiredConnectorCard();

      function Harness() {
        const composerRef = useRef<MessageComposerHandle>(null);
        const context = makeOutletContext({
          insertComposerDraft: (text) => {
            if (!composerRef.current) return false;
            composerRef.current.restoreDraft({ body: text });
            return true;
          },
        });
        return (
          <RoomChromeProvider value={context}>
            <DecisionCard
              card={card}
              currentActorId="actor-alice"
              messageId="msg-card-1"
              onDecision={onDecision}
              roomId={ROOM_ID}
              tenantId={TENANT_ID}
            />
            <MessageComposer onSend={vi.fn()} ref={composerRef} />
          </RoomChromeProvider>
        );
      }

      renderWithQuery(<Harness />);

      const textbox = screen.getByRole("textbox", { name: "Message Room" });
      fireEvent.change(textbox, { target: { value: "Keep my existing note" } });

      const button = screen.getByTestId(
        "expired-approval-rerequest-dec-expired-1",
      );
      expect(button).toBeVisible();
      expect(button).toHaveTextContent("Request again");
      expect(button).not.toHaveAttribute("data-voice-risk");

      fireEvent.click(button);

      expect(onDecision).not.toHaveBeenCalled();
      expect(button).toHaveTextContent("Placed in draft");
      expect(textbox).toHaveValue(
        "Keep my existing note\n\nThe earlier confirmation for \u201cQ4 Board Brief\u201d expired. Please prepare a fresh confirmation with the latest details.",
      );
      expect(getToastsSnapshot()).toHaveLength(1);
      expect(getToastsSnapshot()[0]?.tone).toBe("neutral");

      // Double-click during the 2s placed confirmation does not duplicate draft.
      fireEvent.click(button);
      expect(textbox).toHaveValue(
        "Keep my existing note\n\nThe earlier confirmation for \u201cQ4 Board Brief\u201d expired. Please prepare a fresh confirmation with the latest details.",
      );
    });

    it("handles false return from insertComposerDraft with a danger toast and resets confirmation after 2s", () => {
      vi.useFakeTimers();
      const insertFalse = vi.fn(() => false);
      const insertTrue = vi.fn(() => true);
      const card = makeExpiredConnectorCard();

      const { rerender } = renderWithQuery(
        <RoomChromeProvider
          value={makeOutletContext({ insertComposerDraft: insertFalse })}
        >
          <DecisionCard
            card={card}
            currentActorId="actor-alice"
            messageId="msg-card-1"
            onDecision={vi.fn()}
            roomId={ROOM_ID}
            tenantId={TENANT_ID}
          />
        </RoomChromeProvider>,
      );

      const button = screen.getByTestId(
        "expired-approval-rerequest-dec-expired-1",
      );
      fireEvent.click(button);
      expect(insertFalse).toHaveBeenCalledTimes(1);
      expect(button).toHaveTextContent("Request again");
      expect(getToastsSnapshot()[0]?.tone).toBe("danger");

      clearToasts();
      rerender(
        <MemoryRouter>
          <QueryClientProvider client={new QueryClient()}>
            <RoomChromeProvider
              value={makeOutletContext({ insertComposerDraft: insertTrue })}
            >
              <DecisionCard
                card={card}
                currentActorId="actor-alice"
                messageId="msg-card-1"
                onDecision={vi.fn()}
                roomId={ROOM_ID}
                tenantId={TENANT_ID}
              />
            </RoomChromeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      fireEvent.click(
        screen.getByTestId("expired-approval-rerequest-dec-expired-1"),
      );
      expect(
        screen.getByTestId("expired-approval-rerequest-dec-expired-1"),
      ).toHaveTextContent("Placed in draft");

      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(
        screen.getByTestId("expired-approval-rerequest-dec-expired-1"),
      ).toHaveTextContent("Request again");
    });

    it("hides the re-request button for non-owners, non-expired states, and drawers without insertComposerDraft", () => {
      const insertDraft = vi.fn(() => true);
      const expiredCard = makeExpiredConnectorCard();

      // 1. Standalone / Action Center drawer without insertComposerDraft.
      const standalone = renderWithQuery(
        <DecisionCard
          card={expiredCard}
          currentActorId="actor-alice"
          messageId="msg-1"
          onDecision={vi.fn()}
          roomId={ROOM_ID}
          tenantId={TENANT_ID}
        />,
      );
      expect(
        screen.queryByTestId("expired-approval-rerequest-dec-expired-1"),
      ).toBeNull();
      standalone.unmount();

      // 2. Non-owner cannot re-request another user's expired approval.
      const nonOwner = renderWithQuery(
        <RoomChromeProvider
          value={makeOutletContext({ insertComposerDraft: insertDraft })}
        >
          <DecisionCard
            card={expiredCard}
            currentActorId="actor-bob"
            messageId="msg-1"
            onDecision={vi.fn()}
            roomId={ROOM_ID}
            tenantId={TENANT_ID}
          />
        </RoomChromeProvider>,
      );
      expect(
        screen.queryByTestId("expired-approval-rerequest-dec-expired-1"),
      ).toBeNull();
      nonOwner.unmount();

      // 3. Denied / succeeded / pending cards do not show re-request.
      for (const status of ["pending", "denied", "succeeded"] as const) {
        const view = renderWithQuery(
          <RoomChromeProvider
            value={makeOutletContext({ insertComposerDraft: insertDraft })}
          >
            <DecisionCard
              card={makeExpiredConnectorCard({
                expires_at: new Date(Date.now() + 300_000).toISOString(),
                status,
              })}
              currentActorId="actor-alice"
              messageId="msg-1"
              onDecision={vi.fn()}
              roomId={ROOM_ID}
              tenantId={TENANT_ID}
            />
          </RoomChromeProvider>,
        );
        expect(
          screen.queryByTestId("expired-approval-rerequest-dec-expired-1"),
        ).toBeNull();
        view.unmount();
      }
    });

    it("renders calm re-request for expired high-risk CLI cards and roomMemberDecisionAllowed room creations", () => {
      const insertDraft = vi.fn((_text: string) => true);
      const cliCard = makeExpiredConnectorCard({
        cli_action_confirmation: {
          action_code: "privacy.vault.purge",
          action_digest: "sha256:999988887777",
          can_remember: false,
          domain: "privacy",
          risk_flags: ["irreversible"],
          risk_level: "high",
        },
        connector_write: undefined,
        decision_id: "dec-cli-expired",
        kind: "cli_action_confirmation" as DecisionMessageCard["kind"],
      } as unknown as Partial<DecisionMessageCard>);

      renderWithQuery(
        <RoomChromeProvider
          value={makeOutletContext({ insertComposerDraft: insertDraft })}
        >
          <DecisionCard
            card={cliCard}
            currentActorId="actor-alice"
            messageId="msg-cli"
            onDecision={vi.fn()}
            roomId={ROOM_ID}
            tenantId={TENANT_ID}
          />
        </RoomChromeProvider>,
      );

      const cliBtn = screen.getByTestId(
        "expired-approval-rerequest-dec-cli-expired",
      );
      expect(cliBtn).not.toHaveAttribute("data-voice-risk");
      fireEvent.click(cliBtn);
      expect(insertDraft).toHaveBeenCalledTimes(1);
      const cliDraft = insertDraft.mock.calls[0]?.[0] ?? "";
      expect(cliDraft).toContain("new confirmation card");
      expect(cliDraft).not.toContain("privacy.vault.purge");
      expect(cliDraft).not.toContain("sha256:");
    });
  });

  describe("Queued message withdraw-to-draft recovery", () => {
    it("restores multiline + emoji text losslessly via RoomOutletContext without clobbering existing draft", async () => {
      const runtime = createTestTeamHubRuntime();
      let items: TeamHubRoomQueuedMessage[] = [makeQueuedItem()];
      runtime.server.on("GET", "/v0/rooms/{roomId}/queued-messages", () => ({
        items,
      }));
      runtime.server.on(
        "POST",
        "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
        ({ params }) => {
          items = items.filter((item) => item.message_id !== params.messageId);
          return {
            canceled_count: 1,
            message_id: params.messageId ?? "",
            status: "canceled" as const,
          };
        },
      );

      function Harness() {
        const composerRef = useRef<MessageComposerHandle>(null);
        const queued = useRoomQueuedMessages({
          client: runtime.client,
          roomId: ROOM_ID,
          runStatuses: [makeRunStatus()],
          tenantId: TENANT_ID,
        });
        const context = makeOutletContext({
          insertComposerDraft: (text) => {
            if (!composerRef.current) return false;
            composerRef.current.restoreDraft({ body: text });
            return true;
          },
        });
        return (
          <RoomChromeProvider value={context}>
            <QueuedMessagesBar
              actionError={queued.actionError}
              currentActorId="actor-alice"
              items={queued.visibleItems}
              onCancel={queued.cancelMessage}
              onDismissError={queued.dismissError}
              onSteer={queued.steerMessage}
              pendingActionByMessageId={queued.pendingActionByMessageId}
            />
            <MessageComposer onSend={vi.fn()} ref={composerRef} />
          </RoomChromeProvider>
        );
      }

      renderWithQuery(<Harness />);

      const withdrawBtn = await screen.findByTestId(
        "queued-message-cancel-msg-q-1",
      );
      const steerBtn = screen.getByTestId("queued-message-steer-msg-q-1");
      expect(steerBtn).toHaveAttribute("data-voice-risk", "never");
      expect(withdrawBtn).toHaveAttribute("data-voice-risk", "never");

      const textbox = screen.getByRole("textbox", { name: "Message Room" });
      fireEvent.change(textbox, {
        target: { value: "Existing composer note" },
      });

      fireEvent.click(withdrawBtn);

      await waitFor(() =>
        expect(textbox).toHaveValue(
          "Existing composer note\n\nLine 1 \u{1F680}\n\n- Line 2 \u{1F4CC}\u2705\u{1F6E1}\uFE0F",
        ),
      );
      expect(getToastsSnapshot()).toHaveLength(1);
      expect(getToastsSnapshot()[0]?.tone).toBe("neutral");
    });

    it("never restores draft on already_claimed, not_queued, failed, or stale_room outcomes", async () => {
      const restoreSpy = vi.fn(() => true);

      for (const status of ["already_claimed", "not_queued"] as const) {
        const runtime = createTestTeamHubRuntime();
        runtime.server.on("GET", "/v0/rooms/{roomId}/queued-messages", () => ({
          items: [makeQueuedItem({ message_id: `msg-${status}` })],
        }));
        runtime.server.on(
          "POST",
          "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
          ({ params }) => ({
            canceled_count: 0,
            message_id: params.messageId ?? "",
            status,
          }),
        );

        function StatusHarness() {
          const queued = useRoomQueuedMessages({
            client: runtime.client,
            roomId: ROOM_ID,
            runStatuses: [makeRunStatus()],
            tenantId: TENANT_ID,
          });
          return (
            <QueuedMessagesBar
              actionError={queued.actionError}
              currentActorId="actor-alice"
              items={queued.visibleItems}
              onCancel={queued.cancelMessage}
              onRestoreDraft={restoreSpy}
              onSteer={queued.steerMessage}
              pendingActionByMessageId={queued.pendingActionByMessageId}
            />
          );
        }

        const view = renderWithQuery(<StatusHarness />);
        const btn = await screen.findByTestId(
          `queued-message-cancel-msg-${status}`,
        );
        fireEvent.click(btn);
        await waitFor(() => {
          expect(btn).not.toBeDisabled();
        });
        if (status === "already_claimed") {
          expect(screen.getByRole("alert")).toHaveTextContent(
            "Already claimed",
          );
        }
        expect(restoreSpy).not.toHaveBeenCalled();
        view.unmount();
      }

      // Network / 5xx failure must never restore draft.
      const failRuntime = createTestTeamHubRuntime();
      failRuntime.server.on(
        "GET",
        "/v0/rooms/{roomId}/queued-messages",
        () => ({
          items: [makeQueuedItem({ message_id: "msg-fail" })],
        }),
      );
      failRuntime.server.on(
        "POST",
        "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
        () => {
          throw new Error("Server unreachable");
        },
      );
      function FailHarness() {
        const queued = useRoomQueuedMessages({
          client: failRuntime.client,
          roomId: ROOM_ID,
          runStatuses: [makeRunStatus()],
          tenantId: TENANT_ID,
        });
        return (
          <QueuedMessagesBar
            actionError={queued.actionError}
            currentActorId="actor-alice"
            items={queued.visibleItems}
            onCancel={queued.cancelMessage}
            onRestoreDraft={restoreSpy}
            onSteer={queued.steerMessage}
            pendingActionByMessageId={queued.pendingActionByMessageId}
          />
        );
      }
      const failView = renderWithQuery(<FailHarness />);
      fireEvent.click(
        await screen.findByTestId("queued-message-cancel-msg-fail"),
      );
      expect(await screen.findByRole("alert")).toHaveTextContent(
        /Couldn't reach the server|Could not update/i,
      );
      expect(restoreSpy).not.toHaveBeenCalled();
      failView.unmount();

      // Stale room switch while cancel is in flight must never restore into new room.
      const staleRuntime = createTestTeamHubRuntime();
      let resolveCancel:
        | ((value: {
            canceled_count: number;
            message_id: string;
            status: "canceled";
          }) => void)
        | undefined;
      staleRuntime.server.on(
        "GET",
        "/v0/rooms/{roomId}/queued-messages",
        ({ params }) => ({
          items:
            params.roomId === "room-old"
              ? [
                  makeQueuedItem({
                    message_id: "msg-stale",
                    room_id: "room-old",
                  }),
                ]
              : [],
        }),
      );
      staleRuntime.server.on(
        "POST",
        "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
        () =>
          new Promise((resolve) => {
            resolveCancel = resolve;
          }),
      );

      function SwitchRoomHarness({ activeRoomId }: { activeRoomId: string }) {
        const queued = useRoomQueuedMessages({
          client: staleRuntime.client,
          roomId: activeRoomId,
          runStatuses: [makeRunStatus({ room_id: activeRoomId })],
          tenantId: TENANT_ID,
        });
        return (
          <QueuedMessagesBar
            actionError={queued.actionError}
            currentActorId="actor-alice"
            items={queued.visibleItems}
            onCancel={queued.cancelMessage}
            onRestoreDraft={restoreSpy}
            onSteer={queued.steerMessage}
            pendingActionByMessageId={queued.pendingActionByMessageId}
          />
        );
      }

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const { rerender } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <SwitchRoomHarness activeRoomId="room-old" />
          </QueryClientProvider>
        </MemoryRouter>,
      );

      fireEvent.click(
        await screen.findByTestId("queued-message-cancel-msg-stale"),
      );
      await waitFor(() => expect(resolveCancel).toBeDefined());

      rerender(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <SwitchRoomHarness activeRoomId="room-new" />
          </QueryClientProvider>
        </MemoryRouter>,
      );

      await act(async () => {
        resolveCancel!({
          canceled_count: 1,
          message_id: "msg-stale",
          status: "canceled",
        });
      });

      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it("guards against double-click races and renders an inline Copy text + Dismiss fallback when composer is unavailable", async () => {
      let resolveCancel: (() => void) | undefined;
      const onCancel = vi.fn(
        () =>
          new Promise<"canceled">((resolve) => {
            resolveCancel = () => resolve("canceled");
          }),
      );
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
        writable: true,
      });

      const item = makeQueuedItem({
        message_id: "msg-fallback",
        raw_message: "Important queued note\nWith second line \u{1F680}",
      });

      renderWithQuery(
        <QueuedMessagesBar
          currentActorId="actor-alice"
          items={[item]}
          onCancel={onCancel}
          onRestoreDraft={() => false}
          onSteer={vi.fn()}
        />,
      );

      const cancelBtn = screen.getByTestId(
        "queued-message-cancel-msg-fallback",
      );
      fireEvent.click(cancelBtn);
      fireEvent.click(cancelBtn);
      expect(onCancel).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveCancel?.();
      });

      const fallbackBar = await screen.findByTestId(
        "queued-withdraw-fallback-bar",
      );
      expect(fallbackBar).toBeVisible();

      const copyBtn = screen.getByTestId("queued-withdraw-fallback-copy");
      const dismissBtn = screen.getByTestId("queued-withdraw-fallback-dismiss");
      expect(copyBtn).not.toHaveAttribute("data-voice-risk");
      expect(dismissBtn).not.toHaveAttribute("data-voice-risk");
      expect(dismissBtn).toHaveAttribute("data-voice-close", "");

      fireEvent.click(copyBtn);
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(
          "Important queued note\nWith second line \u{1F680}",
        ),
      );
      expect(getToastsSnapshot().at(-1)?.tone).toBe("neutral");

      fireEvent.click(dismissBtn);
      expect(screen.queryByTestId("queued-withdraw-fallback-bar")).toBeNull();
    });
  });

  describe("ThreadPanel isolation", () => {
    it("routes both Thread queued withdraw and Thread expired approval re-request into Thread composer without touching main Room composer", async () => {
      const store = new Map<string, string>();
      defineGlobalProperty(window, "localStorage", {
        configurable: true,
        value: {
          clear: () => store.clear(),
          getItem: (key: string) => store.get(key) ?? null,
          key: (index: number) => [...store.keys()][index] ?? null,
          get length() {
            return store.size;
          },
          removeItem: (key: string) => {
            store.delete(key);
          },
          setItem: (key: string, value: string) => {
            store.set(key, value);
          },
        } satisfies Storage,
      });

      const runtime = createTestTeamHubRuntime();
      acceptRoomMessages(runtime);

      const page = await teamHubData(
        runtime.client.api.GET("/v0/rooms/{roomId}/messages", {
          params: { path: { roomId: "room-all" } },
        }),
      );
      const root = page.items.find((item) => item.id === "message-2");
      if (!root) throw new Error("Fixture root message-2 missing");

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const identity = await queryClient.fetchQuery(
        teamHubIdentityQueryOptions(runtime.client),
      );
      const jennyActor = identity.actors.find(
        (actor) => actor.tenant_id === TENANT_ID,
      );
      if (!jennyActor) throw new Error("Fixture actor for tenant missing");

      const threadRoomId = "room-thread-isolated-1";
      const expiredCardMessage: TeamHubMessage = {
        attachments: [],
        author: ACTOR_CODEX,
        card: makeExpiredConnectorCard({
          decision_id: "dec-thread-expired-1",
          decision_owner: {
            display_name: jennyActor.display_name,
            id: jennyActor.id,
            kind: "human",
          },
          expires_at: new Date(Date.now() - 60_000).toISOString(),
          status: "pending",
          title: "Publish thread release summary",
          connector_write: {
            account: "jenny@example.com",
            app: "slack",
            can_remember: false,
            input: "{}",
            kind: "change",
            title: "Publish thread release summary",
            tool: "SLACK_POST_MESSAGE",
          },
        }),
        created_at: "2026-12-20T10:01:00Z",
        id: "msg-thread-reply-1",
        message_kind: "conversation",
        raw_message: "Need approval to publish summary",
        room_id: threadRoomId,
        segments: [
          { content: "Need approval to publish summary", type: "text" },
        ],
        tenant_id: TENANT_ID,
      };

      let threadQueuedItems: TeamHubRoomQueuedMessage[] = [
        makeQueuedItem({
          author: jennyActor,
          message_id: "msg-thread-q-1",
          raw_message: "Thread queued follow-up \u{1F680}",
          room_id: threadRoomId,
        }),
      ];

      runtime.server.on(
        "POST",
        "/v0/rooms/{roomId}/messages/{messageId}/thread",
        () => ({
          created: true,
          room: {
            created_at: "2026-12-20T10:00:00Z",
            id: threadRoomId,
            kind: "thread",
            name: "Thread",
            parent_message_id: root.id,
            parent_room_id: root.room_id,
            tenant_id: TENANT_ID,
          },
        }),
      );
      runtime.server.on("GET", "/v0/rooms/{roomId}/messages", ({ params }) => {
        if (params.roomId === threadRoomId) {
          return {
            items: [expiredCardMessage],
            page: { has_more: false },
            snapshot_room_seq: 1,
          };
        }
        return page;
      });
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/run-statuses",
        ({ params }) => ({
          items:
            params.roomId === threadRoomId
              ? [makeRunStatus({ room_id: threadRoomId })]
              : [],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/rooms/{roomId}/queued-messages",
        ({ params }) => ({
          items: params.roomId === threadRoomId ? threadQueuedItems : [],
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
        ({ params }) => {
          threadQueuedItems = threadQueuedItems.filter(
            (item) => item.message_id !== params.messageId,
          );
          return {
            canceled_count: 1,
            message_id: params.messageId ?? "",
            status: "canceled" as const,
          };
        },
      );

      const mainRoomInsertComposerDraft = vi.fn(() => true);

      render(
        <MemoryRouter>
          <TeamHubRuntimeProvider runtime={runtime}>
            <QueryClientProvider client={queryClient}>
              <RoomChromeProvider
                value={makeOutletContext({
                  insertComposerDraft: mainRoomInsertComposerDraft,
                })}
              >
                <ThreadPanel
                  accountId="account-jenny"
                  mentionOptions={[ACTOR_CODEX]}
                  rootMessage={root}
                  tenantId={TENANT_ID}
                />
              </RoomChromeProvider>
            </QueryClientProvider>
          </TeamHubRuntimeProvider>
        </MemoryRouter>,
      );

      const threadTextbox = await screen.findByRole("textbox", {
        name: "Reply in Thread",
      });

      // 1. Withdrawing a queued message in Thread populates Thread composer only.
      const threadWithdrawBtn = await screen.findByTestId(
        "queued-message-cancel-msg-thread-q-1",
      );
      fireEvent.click(threadWithdrawBtn);

      await waitFor(() =>
        expect(threadTextbox).toHaveValue("Thread queued follow-up \u{1F680}"),
      );
      expect(mainRoomInsertComposerDraft).not.toHaveBeenCalled();

      // 2. Clicking Request again on an expired approval card in Thread appends to Thread composer only.
      const threadRerequestBtn = await screen.findByTestId(
        "expired-approval-rerequest-dec-thread-expired-1",
      );
      fireEvent.click(threadRerequestBtn);

      await waitFor(() =>
        expect(threadTextbox).toHaveValue(
          "Thread queued follow-up \u{1F680}\n\nThe earlier confirmation for \u201cPublish thread release summary\u201d expired. Please prepare a fresh confirmation with the latest details.",
        ),
      );
      expect(mainRoomInsertComposerDraft).not.toHaveBeenCalled();
    });
  });
});
