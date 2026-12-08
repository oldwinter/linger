import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  it("hides the delivery-mode toggle when idle and omits deliveryMode on send", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    renderWithQuery(<MessageComposer onSend={onSend} />);

    expect(screen.queryByTestId("composer-delivery-mode-toggle")).toBeNull();
    const input = screen.getByRole("textbox", { name: "Message Room" });
    fireEvent.change(input, { target: { value: "Hello idle room" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).not.toHaveProperty("deliveryMode");
  });

  it("shows Queue (default) / Steer toggle while working, sends explicit steer, and resets back to Queue", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const { rerender } = renderWithQuery(
      <MessageComposer agentWorking onSend={onSend} />,
    );

    const toggle = screen.getByTestId("composer-delivery-mode-toggle");
    expect(toggle).toBeVisible();
    const queueBtn = screen.getByRole("button", { name: "Queue" });
    const steerBtn = screen.getByRole("button", { name: "Steer" });
    expect(queueBtn).toHaveAttribute("aria-pressed", "true");
    expect(steerBtn).toHaveAttribute("aria-pressed", "false");

    const input = screen.getByRole("textbox", { name: "Message Room" });
    fireEvent.change(input, { target: { value: "Queued follow-up" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).toMatchObject({
      body: "Queued follow-up",
      deliveryMode: "queue",
    });

    fireEvent.click(steerBtn);
    expect(steerBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(input, { target: { value: "Urgent steer" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]![0]).toMatchObject({
      body: "Urgent steer",
      deliveryMode: "steer",
    });
    // Auto-resets to default Queue after sending a steer.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Queue" })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );

    // Selecting steer then becoming idle hides toggle and resets to Queue on next run.
    fireEvent.click(screen.getByRole("button", { name: "Steer" }));
    rerender(<MessageComposer agentWorking={false} onSend={onSend} />);
    expect(screen.queryByTestId("composer-delivery-mode-toggle")).toBeNull();
    rerender(<MessageComposer agentWorking onSend={onSend} />);
    expect(screen.getByRole("button", { name: "Queue" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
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
});
