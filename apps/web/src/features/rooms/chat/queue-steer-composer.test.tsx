import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type {
  TeamHubMessage,
  TeamHubRoomQueuedMessage,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LiveRunDetailsPanel } from "./live-run-capsule";
import { MessageComposer } from "./message-composer";
import { MessageRow } from "./message-row";
import { QueuedMessagesBar } from "./queued-messages-bar";
import { roomMessageSender } from "./room-message-sender";
import { useRoomQueuedMessages } from "./use-room-queued-messages";

const TENANT_ID = "tenant-northstar";
const ROOM_ID = "room-ops";

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

function makeRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: { display_name: "Codex", id: "actor-codex", kind: "agent" },
    created_at: "2026-12-06T12:00:00Z",
    id: "run-status-1",
    replied: false,
    revision: 1,
    room_id: ROOM_ID,
    run_id: "run-1",
    status: "active",
    updated_at: "2026-12-06T12:00:01Z",
    ...overrides,
  };
}

function makeQueuedItem(
  overrides: Partial<TeamHubRoomQueuedMessage> = {},
): TeamHubRoomQueuedMessage {
  return {
    author: {
      display_name: "Alice",
      id: "actor-alice",
      kind: "human",
      tenant_id: TENANT_ID,
    },
    can_steer: true,
    created_at: "2026-12-06T12:00:05Z",
    message_id: "msg-queued-1",
    raw_message: "Check deployment logs next",
    room_id: ROOM_ID,
    run_ids: ["run-queued-1"],
    target_agents: [
      {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent",
        tenant_id: TENANT_ID,
      },
    ],
    ...overrides,
  };
}

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Alice",
      id: "actor-alice",
      kind: "human",
      tenant_id: TENANT_ID,
    },
    created_at: "2026-12-06T12:00:00Z",
    id: "msg-1",
    message_kind: "conversation",
    raw_message: "Please switch approach",
    room_id: ROOM_ID,
    segments: [{ content: "Please switch approach", type: "text" }],
    tenant_id: TENANT_ID,
    ...overrides,
  };
}

function QueuedBarHarness({
  canManageAll = false,
  client,
  currentActorId = "actor-alice",
  runStatuses,
  showTargetAgents = true,
}: {
  canManageAll?: boolean;
  client: ReturnType<typeof createTestTeamHubRuntime>["client"];
  currentActorId?: string;
  runStatuses: readonly TeamHubRunStatus[];
  showTargetAgents?: boolean;
}) {
  const queued = useRoomQueuedMessages({
    client,
    roomId: ROOM_ID,
    runStatuses,
    tenantId: TENANT_ID,
  });
  return (
    <QueuedMessagesBar
      actionError={queued.actionError}
      canManageAll={canManageAll}
      currentActorId={currentActorId}
      items={queued.visibleItems}
      onCancel={queued.cancelMessage}
      onDismissError={queued.dismissError}
      onSteer={queued.steerMessage}
      pendingActionByMessageId={queued.pendingActionByMessageId}
      showTargetAgents={showTargetAgents}
    />
  );
}

describe("Universal Queue / Steer Composer", () => {
  it("hides follow-up controls when idle, ignores Meta/Control holds, and omits deliveryMode on send", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    renderWithQuery(<MessageComposer onSend={onSend} />);

    expect(screen.queryByTestId("composer-delivery-mode-toggle")).toBeNull();
    const sendButton = screen.getByRole("button", { name: "Send message" });
    expect(sendButton).not.toHaveAttribute("data-delivery-mode");

    // Holding Meta or Control while idle must never morph the send button to Queue.
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(sendButton).toHaveAttribute("aria-label", "Send message");
    expect(sendButton).not.toHaveAttribute("data-delivery-mode");
    fireEvent.keyUp(window, { key: "Meta", metaKey: false });

    fireEvent.keyDown(window, { ctrlKey: true, key: "Control" });
    expect(sendButton).toHaveAttribute("aria-label", "Send message");
    expect(sendButton).not.toHaveAttribute("data-delivery-mode");
    fireEvent.keyUp(window, { ctrlKey: false, key: "Control" });

    const input = screen.getByRole("textbox", { name: "Message Room" });
    fireEvent.change(input, { target: { value: "Hello idle room" } });
    fireEvent.click(sendButton, { metaKey: true });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).not.toHaveProperty("deliveryMode");
  });

  it("defaults to Steer while working, hides Queue toggle on empty composer, supports manual Queue toggle with post-send reset, and resets on idle", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { rerender } = renderWithQuery(
      <MessageComposer agentWorking onSend={onSend} />,
    );

    // Empty composer while working hides the Queue/Steer toggle pill.
    expect(screen.queryByTestId("composer-delivery-mode-toggle")).toBeNull();

    const sendButton = screen.getByTestId("composer-send-button");
    expect(sendButton).toHaveAttribute("data-delivery-mode", "steer");
    expect(sendButton).toHaveAttribute("aria-label", "Steer message");
    expect(sendButton).toHaveTextContent("Steer");

    const input = screen.getByRole("textbox", { name: "Message Room" });
    fireEvent.change(input, { target: { value: "Default steer via click" } });
    const toggle = screen.getByTestId("composer-delivery-mode-toggle");
    expect(toggle).toBeVisible();
    expect(toggle).toHaveAttribute("data-delivery-mode", "steer");
    expect(toggle).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(sendButton);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).toMatchObject({
      body: "Default steer via click",
      deliveryMode: "steer",
    });

    // After sending, empty composer hides the toggle again.
    await waitFor(() => {
      expect(screen.queryByTestId("composer-delivery-mode-toggle")).toBeNull();
    });

    // Plain Enter also steers by default.
    fireEvent.change(input, { target: { value: "Default steer via Enter" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]![0]).toMatchObject({
      body: "Default steer via Enter",
      deliveryMode: "steer",
    });

    // Manual toggle switches to Queue and resets back to Steer after send.
    fireEvent.change(input, { target: { value: "Manually queued follow-up" } });
    const toggleForQueue = screen.getByTestId("composer-delivery-mode-toggle");
    fireEvent.click(toggleForQueue);
    expect(toggleForQueue).toHaveAttribute("data-delivery-mode", "queue");
    expect(toggleForQueue).toHaveAttribute("aria-pressed", "true");
    expect(sendButton).toHaveAttribute("data-delivery-mode", "queue");
    expect(sendButton).toHaveAttribute("aria-label", "Queue message");
    expect(sendButton).toHaveTextContent("Queue");

    fireEvent.click(sendButton);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(3));
    expect(onSend.mock.calls[2]![0]).toMatchObject({
      body: "Manually queued follow-up",
      deliveryMode: "queue",
    });
    await waitFor(() => {
      expect(sendButton).toHaveAttribute("data-delivery-mode", "steer");
      expect(screen.queryByTestId("composer-delivery-mode-toggle")).toBeNull();
    });

    // Selecting Queue then becoming idle hides controls and resets to Steer on next run.
    fireEvent.change(input, { target: { value: "Pending queue draft" } });
    fireEvent.click(screen.getByTestId("composer-delivery-mode-toggle"));
    expect(sendButton).toHaveAttribute("data-delivery-mode", "queue");
    rerender(<MessageComposer agentWorking={false} onSend={onSend} />);
    expect(screen.queryByTestId("composer-delivery-mode-toggle")).toBeNull();
    expect(screen.getByTestId("composer-send-button")).not.toHaveAttribute(
      "data-delivery-mode",
    );
    rerender(<MessageComposer agentWorking onSend={onSend} />);
    expect(screen.getByTestId("composer-send-button")).toHaveAttribute(
      "data-delivery-mode",
      "steer",
    );
  });

  it("morphs send button live while Meta/Control is held, sends Queue on Cmd/Ctrl+Enter or Cmd/Ctrl+click, and resets on blur/visibilitychange", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    renderWithQuery(<MessageComposer agentWorking onSend={onSend} />);

    const input = screen.getByRole("textbox", { name: "Message Room" });
    const sendButton = screen.getByTestId("composer-send-button");
    fireEvent.change(input, { target: { value: "Queued via Cmd+Enter" } });

    // Holding Meta switches button style/label/aria-label live to Queue.
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(sendButton).toHaveAttribute("data-delivery-mode", "queue");
    expect(sendButton).toHaveAttribute("data-queue-modifier-held", "true");
    expect(sendButton).toHaveAttribute("aria-label", "Queue message");
    expect(sendButton).toHaveTextContent("Queue");

    // Cmd+Enter queues.
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).toMatchObject({
      body: "Queued via Cmd+Enter",
      deliveryMode: "queue",
    });

    // Releasing Meta immediately restores Steer.
    fireEvent.keyUp(window, { key: "Meta", metaKey: false });
    expect(sendButton).toHaveAttribute("data-delivery-mode", "steer");
    expect(sendButton).toHaveAttribute("data-queue-modifier-held", "false");
    expect(sendButton).toHaveAttribute("aria-label", "Steer message");
    expect(sendButton).toHaveTextContent("Steer");

    // Ctrl+Enter also queues cross-platform.
    fireEvent.change(input, { target: { value: "Queued via Ctrl+Enter" } });
    fireEvent.keyDown(window, { ctrlKey: true, key: "Control" });
    expect(sendButton).toHaveAttribute("data-delivery-mode", "queue");
    fireEvent.keyDown(input, { ctrlKey: true, key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]![0]).toMatchObject({
      body: "Queued via Ctrl+Enter",
      deliveryMode: "queue",
    });
    fireEvent.keyUp(window, { ctrlKey: false, key: "Control" });
    expect(sendButton).toHaveAttribute("data-delivery-mode", "steer");

    // Holding Meta and clicking send submits as Queue (WYSIWYG).
    fireEvent.change(input, { target: { value: "Queued via Meta+click" } });
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(sendButton).toHaveAttribute("data-delivery-mode", "queue");
    fireEvent.click(sendButton, { metaKey: true });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(3));
    expect(onSend.mock.calls[2]![0]).toMatchObject({
      body: "Queued via Meta+click",
      deliveryMode: "queue",
    });
    fireEvent.keyUp(window, { key: "Meta", metaKey: false });

    // Holding Control and clicking send submits as Queue too.
    fireEvent.change(input, { target: { value: "Queued via Ctrl+click" } });
    fireEvent.keyDown(window, { ctrlKey: true, key: "Control" });
    fireEvent.click(sendButton, { ctrlKey: true });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(4));
    expect(onSend.mock.calls[3]![0]).toMatchObject({
      body: "Queued via Ctrl+click",
      deliveryMode: "queue",
    });

    // Window blur immediately clears held modifier state (Cmd+Tab protection).
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(sendButton).toHaveAttribute("data-delivery-mode", "steer");
    expect(sendButton).toHaveAttribute("data-queue-modifier-held", "false");

    // Document visibilitychange (hidden) also clears held modifier state.
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(sendButton).toHaveAttribute("data-delivery-mode", "queue");
    const originalHidden = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "hidden",
    );
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    try {
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(sendButton).toHaveAttribute("data-delivery-mode", "steer");
      expect(sendButton).toHaveAttribute("data-queue-modifier-held", "false");
    } finally {
      if (originalHidden) {
        Object.defineProperty(Document.prototype, "hidden", originalHidden);
      }
      Reflect.deleteProperty(document, "hidden");
    }

    // Shift+Enter and IME composition Enter never send.
    fireEvent.change(input, { target: { value: "Keep editing" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.compositionEnd(input);
    expect(onSend).toHaveBeenCalledTimes(4);
  });

  it("loads queued messages only when active, suppresses idle-starting flash, and supports Steer and Cancel", async () => {
    const runtime = createTestTeamHubRuntime();
    const listSpy = vi.fn(() => ({
      items: [makeQueuedItem({ can_steer: false })],
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/queued-messages", listSpy);

    const { unmount } = renderWithQuery(
      <QueuedBarHarness client={runtime.client} runStatuses={[]} />,
    );
    expect(screen.queryByTestId("queued-messages-bar")).toBeNull();
    expect(listSpy).not.toHaveBeenCalled();
    unmount();

    // Solitary queued item with no running Run does not flash the bar.
    const starting = renderWithQuery(
      <QueuedBarHarness
        client={runtime.client}
        runStatuses={[makeRunStatus({ queued: true })]}
      />,
    );
    await waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("queued-messages-bar")).toBeNull();
    starting.unmount();

    // Active running Run displays queued messages with steer & cancel actions.
    let items: TeamHubRoomQueuedMessage[] = [
      makeQueuedItem({
        message_id: "msg-q1",
        raw_message: "First queued task",
      }),
      makeQueuedItem({
        message_id: "msg-q2",
        raw_message: "Second queued task",
      }),
    ];
    const steerSpy = vi.fn(({ params }: { params: Record<string, string> }) => {
      const messageId = params.messageId ?? "";
      items = items.filter((item) => item.message_id !== messageId);
      return {
        message_id: messageId,
        status: "steered" as const,
        steered_count: 1,
      };
    });
    const cancelSpy = vi.fn(
      ({ params }: { params: Record<string, string> }) => {
        const messageId = params.messageId ?? "";
        items = items.filter((item) => item.message_id !== messageId);
        return {
          canceled_count: 1,
          message_id: messageId,
          status: "canceled" as const,
        };
      },
    );
    runtime.server.on("GET", "/v0/rooms/{roomId}/queued-messages", () => ({
      items,
    }));
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/queued-messages/{messageId}/steer",
      steerSpy,
    );
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
      cancelSpy,
    );

    renderWithQuery(
      <QueuedBarHarness
        client={runtime.client}
        runStatuses={[makeRunStatus()]}
      />,
    );

    expect(await screen.findByTestId("queued-messages-bar")).toBeVisible();
    expect(screen.getByText("2 queued")).toBeVisible();
    expect(screen.getAllByText("@Codex")).toHaveLength(2);

    fireEvent.click(screen.getByTestId("queued-message-steer-msg-q1"));
    await waitFor(() => expect(steerSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByText("First queued task")).toBeNull(),
    );

    fireEvent.click(screen.getByTestId("queued-message-cancel-msg-q2"));
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByTestId("queued-messages-bar")).toBeNull(),
    );
  });

  it("hides queued item action buttons when currentActorId is unavailable or caller is neither author nor owner, and prepends @mention in thread LiveRunDetailsPanel", async () => {
    const runtime = createTestTeamHubRuntime();
    const { rerender } = renderWithQuery(
      <QueuedMessagesBar
        canManageAll={false}
        currentActorId={undefined}
        items={[makeQueuedItem({ message_id: "msg-alice" })]}
        onCancel={vi.fn()}
        onSteer={vi.fn()}
      />,
    );
    expect(screen.getByText("Check deployment logs next")).toBeVisible();
    expect(screen.queryByTestId("queued-message-steer-msg-alice")).toBeNull();
    expect(screen.queryByTestId("queued-message-cancel-msg-alice")).toBeNull();

    rerender(
      <QueuedMessagesBar
        canManageAll={false}
        currentActorId="actor-bob"
        items={[makeQueuedItem({ message_id: "msg-alice" })]}
        onCancel={vi.fn()}
        onSteer={vi.fn()}
      />,
    );
    expect(screen.getByText("Check deployment logs next")).toBeVisible();
    expect(screen.queryByTestId("queued-message-steer-msg-alice")).toBeNull();
    expect(screen.queryByTestId("queued-message-cancel-msg-alice")).toBeNull();

    const onSendSteer = vi.fn().mockResolvedValue(undefined);
    renderWithQuery(
      <LiveRunDetailsPanel
        client={runtime.client}
        onSendSteer={onSendSteer}
        roomId="thread-room-1"
        roomKind="thread"
        run={makeRunStatus({ room_id: "thread-room-1" })}
        tenantId={TENANT_ID}
      />,
    );
    const input = screen.getByRole("textbox", {
      name: "Steer or follow up with Codex",
    });
    fireEvent.change(input, { target: { value: "Pivot in thread" } });
    fireEvent.click(screen.getByRole("button", { name: "Steer" }));
    await waitFor(() =>
      expect(onSendSteer).toHaveBeenCalledWith({
        body: "@Codex Pivot in thread",
        deliveryMode: "steer",
        files: [],
        mentions: [
          {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: TENANT_ID,
          },
        ],
      }),
    );
  });

  it("renders a subtle Steered micro-badge only for Human conversation messages with delivery_mode='steer'", () => {
    const baseProps = {
      actorDisplayNames: { "actor-alice": "Alice", "actor-codex": "Codex" },
      currentActorId: "actor-alice",
      documentMetadata: {},
      documentTitles: {},
      onCardDecision: vi.fn(),
      onOpenArtifact: vi.fn(),
      onOpenMessageFile: vi.fn(),
      onOpenProfile: vi.fn(),
      tenantId: TENANT_ID,
      workspaceAgentIds: new Set<string>(),
    };

    const { rerender } = renderWithQuery(
      <MessageRow
        {...baseProps}
        message={makeMessage({ delivery_mode: "steer" })}
      />,
    );
    expect(screen.getByTestId("message-steered-badge")).toHaveTextContent(
      "Steered",
    );

    rerender(
      <MessageRow
        {...baseProps}
        message={makeMessage({ delivery_mode: "queue" })}
      />,
    );
    expect(screen.queryByTestId("message-steered-badge")).toBeNull();

    rerender(
      <MessageRow
        {...baseProps}
        message={makeMessage({
          author: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: TENANT_ID,
          },
          delivery_mode: "steer",
        })}
      />,
    );
    expect(screen.queryByTestId("message-steered-badge")).toBeNull();
  });

  it("forwards delivery_mode on POST /v0/rooms/{roomId}/messages", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenBodies: unknown[] = [];
    runtime.server.on("POST", "/v0/rooms/{roomId}/messages", ({ body }) => {
      seenBodies.push(body);
      return makeMessage({
        delivery_mode:
          (body as { delivery_mode?: "queue" | "steer" }).delivery_mode ??
          "queue",
      });
    });
    const sender = roomMessageSender(runtime.client);
    await sender.createMessage({
      attachments: [],
      body: "Steer now",
      deliveryMode: "steer",
      idempotencyKey: "key-steer-1",
      mentions: [],
      roomId: ROOM_ID,
    });
    await sender.createMessage({
      attachments: [],
      body: "Idle default",
      idempotencyKey: "key-default-2",
      mentions: [],
      roomId: ROOM_ID,
    });
    expect(seenBodies[0]).toMatchObject({ delivery_mode: "steer" });
    expect(seenBodies[1]).not.toHaveProperty("delivery_mode");
  });

  it("survives null target_agents / author in QueuedMessagesBar and ignores stale steer/cancel errors after switching Rooms (#668)", async () => {
    renderWithQuery(
      <QueuedMessagesBar
        canManageAll={false}
        currentActorId="actor-alice"
        items={[
          makeQueuedItem({
            author: null as never,
            message_id: "msg-nil-agents",
            raw_message: "Nil target agents safety check",
            target_agents: null as never,
          }),
        ]}
        onCancel={vi.fn()}
        onSteer={vi.fn()}
        showTargetAgents
      />,
    );
    expect(screen.getByText("Nil target agents safety check")).toBeVisible();
    expect(
      screen.queryByTestId("queued-message-steer-msg-nil-agents"),
    ).toBeNull();

    const runtime = createTestTeamHubRuntime();
    let rejectSteer: ((error: Error) => void) | undefined;
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/queued-messages",
      ({ params }) => ({
        items:
          params.roomId === "room-old"
            ? [makeQueuedItem({ message_id: "msg-stale", room_id: "room-old" })]
            : [],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/queued-messages/{messageId}/steer",
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectSteer = reject;
        }),
    );

    function SwitchableRoomHarness({ activeRoomId }: { activeRoomId: string }) {
      const queued = useRoomQueuedMessages({
        client: runtime.client,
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
          onDismissError={queued.dismissError}
          onSteer={queued.steerMessage}
          pendingActionByMessageId={queued.pendingActionByMessageId}
          showTargetAgents
        />
      );
    }

    const { rerender } = renderWithQuery(
      <SwitchableRoomHarness activeRoomId="room-old" />,
    );
    const steerButton = await screen.findByTestId(
      "queued-message-steer-msg-stale",
    );
    fireEvent.click(steerButton);
    await waitFor(() => expect(rejectSteer).toBeDefined());

    rerender(<SwitchableRoomHarness activeRoomId="room-new" />);
    rejectSteer!(new Error("Stale room steer error"));
    await waitFor(() => {
      expect(screen.queryByText("Stale room steer error")).toBeNull();
    });
  });

  it("deduplicates same-tick Steer double-clicks and concurrent Steer+Cancel per message without flashing Already claimed while keeping distinct messages independent", async () => {
    const runtime = createTestTeamHubRuntime();
    let items: TeamHubRoomQueuedMessage[] = [
      makeQueuedItem({
        message_id: "qmsg-1",
        raw_message: "First queued step",
      }),
      makeQueuedItem({
        message_id: "qmsg-2",
        raw_message: "Second queued step",
      }),
    ];
    let steerCalls = 0;
    let cancelCalls = 0;
    const steeredIds = new Set<string>();
    const resolvers = new Map<string, () => void>();

    runtime.server.on("GET", "/v0/rooms/{roomId}/queued-messages", () => ({
      items,
    }));
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/queued-messages/{messageId}/steer",
      async ({ params }) => {
        const messageId = params.messageId ?? "";
        steerCalls += 1;
        await new Promise<void>((resolve) => {
          resolvers.set(`steer:${messageId}:${steerCalls}`, resolve);
        });
        if (steeredIds.has(messageId)) {
          return {
            message_id: messageId,
            status: "already_claimed" as const,
            steered_count: 0,
          };
        }
        steeredIds.add(messageId);
        items = items.filter((item) => item.message_id !== messageId);
        return {
          message_id: messageId,
          status: "steered" as const,
          steered_count: 1,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
      async ({ params }) => {
        const messageId = params.messageId ?? "";
        cancelCalls += 1;
        items = items.filter((item) => item.message_id !== messageId);
        return {
          canceled_count: 1,
          message_id: messageId,
          status: "canceled" as const,
        };
      },
    );

    renderWithQuery(
      <QueuedBarHarness
        client={runtime.client}
        runStatuses={[makeRunStatus()]}
      />,
    );

    const steer1 = await screen.findByTestId("queued-message-steer-qmsg-1");
    const cancel1 = screen.getByTestId("queued-message-cancel-qmsg-1");
    const steer2 = screen.getByTestId("queued-message-steer-qmsg-2");

    // Same-tick double-click Steer + concurrent Cancel on qmsg-1 fires strictly 1 mutation,
    // while qmsg-2 remains independently actionable in the same tick.
    steer1.click();
    steer1.click();
    cancel1.click();
    steer2.click();
    steer2.click();

    await waitFor(() => expect(steerCalls).toBe(2));
    expect(cancelCalls).toBe(0);

    for (const resolve of resolvers.values()) resolve();

    await waitFor(() =>
      expect(screen.queryByTestId("queued-messages-bar")).toBeNull(),
    );
    expect(steerCalls).toBe(2);
    expect(cancelCalls).toBe(0);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Already claimed/i)).toBeNull();
  });

  it("releases shared pendingIdsRef on failure and guards standalone QueuedMessagesBar against same-tick Steer+Cancel races", async () => {
    let rejectSteer!: (reason?: unknown) => void;
    let resolveSteer!: () => void;
    const onSteer = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSteer = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSteer = resolve;
          }),
      );
    const onCancel = vi.fn(async () => "canceled" as const);

    renderWithQuery(
      <QueuedMessagesBar
        currentActorId="actor-alice"
        items={[
          makeQueuedItem({ message_id: "qmsg-solo", raw_message: "Retry me" }),
        ]}
        onCancel={onCancel}
        onSteer={onSteer}
      />,
    );

    const steerBtn = screen.getByTestId("queued-message-steer-qmsg-solo");
    const cancelBtn = screen.getByTestId("queued-message-cancel-qmsg-solo");

    // Same-tick Steer + Steer + Cancel calls only the first Steer.
    steerBtn.click();
    steerBtn.click();
    cancelBtn.click();
    expect(onSteer).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(0);

    // After failure settles, lock releases so retry succeeds cleanly.
    rejectSteer(new Error("transient"));
    await waitFor(() => {
      steerBtn.click();
      expect(onSteer).toHaveBeenCalledTimes(2);
    });
    resolveSteer();
  });

  it("does not restore room A draft into room B when room switches while cancel invalidations are pending", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const restoreDraft = vi.fn(() => true);
    let resolveInvalidation!: () => void;
    let holdInvalidation = false;
    const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
    vi.spyOn(queryClient, "invalidateQueries").mockImplementation((...args) => {
      if (holdInvalidation) {
        return new Promise<void>((resolve) => {
          const prev = resolveInvalidation;
          resolveInvalidation = () => {
            prev?.();
            resolve();
          };
        });
      }
      return origInvalidate(...args);
    });

    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/queued-messages",
      ({ params }) => ({
        items:
          params.roomId === "room-a"
            ? [
                makeQueuedItem({
                  message_id: "qmsg-a1",
                  raw_message: "draft A 1",
                  room_id: "room-a",
                }),
              ]
            : [],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/queued-messages/{messageId}/cancel",
      ({ params }) => {
        holdInvalidation = true;
        return {
          canceled_count: 1,
          message_id: params.messageId ?? "qmsg-a1",
          status: "canceled" as const,
        };
      },
    );

    const outcomes: string[] = [];
    function SwitchableCancelHarness({
      activeRoomId,
    }: {
      activeRoomId: string;
    }) {
      const queued = useRoomQueuedMessages({
        client: runtime.client,
        roomId: activeRoomId,
        runStatuses: [makeRunStatus({ room_id: activeRoomId })],
        tenantId: TENANT_ID,
      });
      return (
        <QueuedMessagesBar
          actionError={queued.actionError}
          currentActorId="actor-alice"
          items={queued.visibleItems}
          onCancel={async (id) => {
            const outcome = await queued.cancelMessage(id);
            outcomes.push(outcome);
            return outcome;
          }}
          onDismissError={queued.dismissError}
          onRestoreDraft={restoreDraft}
          onSteer={queued.steerMessage}
          pendingActionByMessageId={queued.pendingActionByMessageId}
          showTargetAgents
        />
      );
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <SwitchableCancelHarness activeRoomId="room-a" />
      </QueryClientProvider>,
    );

    const cancelBtn = await screen.findByTestId(
      "queued-message-cancel-qmsg-a1",
    );
    fireEvent.click(cancelBtn);
    await waitFor(() => expect(holdInvalidation).toBe(true));

    // Switch room in-place while post-cancel query invalidations are still pending.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <SwitchableCancelHarness activeRoomId="room-b" />
      </QueryClientProvider>,
    );

    await act(async () => {
      resolveInvalidation();
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(outcomes).toEqual(["stale_room"]));
    expect(restoreDraft).not.toHaveBeenCalled();
  });
});
