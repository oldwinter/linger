import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { memo, type ComponentProps, type ComponentType } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageReplyTelemetry,
  TeamHubRoom,
  TeamHubRoomMember,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { setLanguage, translate } from "@/i18n/language";
import truncationContinueZhCn from "@/i18n/locales/lingerx/truncation-continue-lingerx.zh-CN.json";

import type { MessageComposition } from "../message-composer";
import { ReplyTelemetryCollector } from "../reply-telemetry-lingerx/reply-telemetry-collector";
import {
  clearReplyTelemetryVisibility,
  writeReplyTelemetryVisibility,
} from "../reply-telemetry-lingerx/reply-telemetry-preference";
import {
  mergeReplyTelemetry,
  purgeMessageReplyTelemetry,
} from "../reply-telemetry-lingerx/reply-telemetry-store";
import type { projectDirectPeerState } from "../room-composer-dock";
import { TruncationContinueRoomBridge } from "./truncation-continue-bridge";
import { truncationContinueMessages } from "./truncation-continue.messages";
import { MessageTruncationContinueSlot } from "./truncation-continue-slot";
import {
  buildContinueIdempotencyKey,
  purgeTruncationContinueState,
  resolveRoomTruncationEligibility,
  type TruncationPendingMessageLike,
} from "./truncation-continue-store";

const rowRenderCounts = vi.hoisted(() => new Map<string, number>());

vi.mock("../message-row", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../message-row")>();
  type RowProps = ComponentProps<typeof actual.MessageRow>;
  const InnerMessageRow = (
    actual.MessageRow as unknown as { type: ComponentType<RowProps> }
  ).type;
  const InstrumentedMessageRow = memo(function InstrumentedMessageRow(
    props: RowProps,
  ) {
    rowRenderCounts.set(
      props.message.id,
      (rowRenderCounts.get(props.message.id) ?? 0) + 1,
    );
    return <InnerMessageRow {...props} />;
  });
  return {
    ...actual,
    MessageRow: InstrumentedMessageRow,
  };
});

import { MessageTimeline } from "../message-timeline";

const HUMAN_ACTOR = {
  display_name: "Alice",
  id: "actor-alice",
  kind: "human",
  tenant_id: "tenant-1",
} as const satisfies TeamHubActorRef;

const AGENT_ACTOR = {
  display_name: "Qwen Assistant",
  id: "actor-qwen",
  kind: "agent",
  tenant_id: "tenant-1",
} as const satisfies TeamHubActorRef;

const SECOND_AGENT_ACTOR = {
  display_name: "Reviewer",
  id: "actor-reviewer",
  kind: "agent",
  tenant_id: "tenant-1",
} as const satisfies TeamHubActorRef;

function makeRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    created_at: "2026-12-22T01:00:00Z",
    created_by: HUMAN_ACTOR,
    direct_peer: AGENT_ACTOR,
    direct_peer_active: true,
    id: "room-trunc-1",
    kind: "direct",
    name: "Qwen Assistant",
    tenant_id: "tenant-1",
    updated_at: "2026-12-22T01:00:00Z",
    ...overrides,
  };
}

function makeDirectPeerState(
  overrides: Partial<ReturnType<typeof projectDirectPeerState>> = {},
): ReturnType<typeof projectDirectPeerState> {
  return {
    deleted: false,
    directoryUnavailable: false,
    runtimeHealthy: true,
    runtimeIssue: undefined,
    runtimeStatusUnavailable: false,
    scopeId: "tenant-1:room-trunc-1",
    ...overrides,
  };
}

function makeMembers(actors: readonly TeamHubActorRef[]): TeamHubRoomMember[] {
  return actors.map((actor) => ({
    actor,
    added_by: HUMAN_ACTOR,
    joined_at: "2026-12-22T01:00:00Z",
    role: actor.kind === "human" ? "owner" : "member",
    room_id: "room-trunc-1",
    updated_at: "2026-12-22T01:00:00Z",
  }));
}

function makeMessage(
  id: string,
  author: TeamHubActorRef,
  options: {
    readonly body?: string;
    readonly roomId?: string;
    readonly roomSeq?: number;
    readonly continues?: boolean;
    readonly replyTelemetry?: TeamHubMessageReplyTelemetry;
  } = {},
): TeamHubMessage {
  const body = options.body ?? `Message body for ${id}`;
  return {
    attachments: [],
    author,
    created_at: "2026-12-22T01:01:00Z",
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: options.roomId ?? "room-trunc-1",
    ...(options.roomSeq !== undefined ? { room_seq: options.roomSeq } : {}),
    ...(options.continues ? { continues: true } : {}),
    ...(options.replyTelemetry !== undefined
      ? { reply_telemetry: options.replyTelemetry }
      : {}),
    segments: [{ content: body, type: "text" }],
    tenant_id: "tenant-1",
  };
}

function makeTruncatedTelemetry(
  overrides: Partial<TeamHubMessageReplyTelemetry> = {},
): TeamHubMessageReplyTelemetry {
  return {
    decode_ms: 3200,
    duration_ms: 3500,
    engine: "llama.cpp",
    final: true,
    granularity: "delta",
    input_tokens: 200,
    is_local: true,
    model: "localmodels-lib-qwen/Qwen3-14B",
    output_tokens: 2048,
    run_id: "run-trunc-1",
    step_count: 1,
    tokens_per_second: 64,
    total_tokens: 2248,
    truncated_reason: "max_tokens",
    ...overrides,
  };
}

function makeRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: AGENT_ACTOR,
    created_at: "2026-12-22T01:01:00Z",
    id: "rs-1",
    replied: false,
    revision: 1,
    room_id: "room-trunc-1",
    run_id: "run-trunc-1",
    status: "completed",
    updated_at: "2026-12-22T01:01:04Z",
    ...overrides,
  };
}

describe("truncation-continue-lingerx", () => {
  beforeEach(async () => {
    window.localStorage.clear();
    rowRenderCounts.clear();
    clearReplyTelemetryVisibility();
    purgeMessageReplyTelemetry();
    purgeTruncationContinueState();
    await setLanguage("en");
  });

  afterEach(async () => {
    await setLanguage("en");
    window.localStorage.clear();
    clearReplyTelemetryVisibility();
    purgeMessageReplyTelemetry();
    purgeTruncationContinueState();
    vi.restoreAllMocks();
  });

  it("renders gentle EN and zh-CN truncation banners with local/remote hints and stays visible when telemetry footer is hidden", async () => {
    writeReplyTelemetryVisibility("hidden");
    const room = makeRoom();
    const localTruncated = makeMessage("msg-local", AGENT_ACTOR, {
      roomSeq: 2,
      replyTelemetry: makeTruncatedTelemetry({ is_local: true }),
    });
    const normalReply = makeMessage("msg-normal", AGENT_ACTOR, {
      roomSeq: 1,
      replyTelemetry: {
        final: true,
        output_tokens: 120,
        run_id: "run-normal",
        total_tokens: 300,
      },
    });
    const sendMessage = vi.fn(async (_value: MessageComposition) => undefined);

    const view = render(
      <>
        <TruncationContinueRoomBridge
          actorDisplayNames={{
            [HUMAN_ACTOR.id]: HUMAN_ACTOR.display_name,
            [AGENT_ACTOR.id]: AGENT_ACTOR.display_name,
          }}
          directPeerState={makeDirectPeerState()}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR]}
          messages={[normalReply, localTruncated]}
          pendingMessages={[]}
          room={room}
          runStatuses={[]}
          sendMessage={sendMessage}
        />
        <MessageTruncationContinueSlot message={normalReply} />
        <MessageTruncationContinueSlot message={localTruncated} />
      </>,
    );

    const banner = await screen.findByTestId("truncation-continue-banner");
    expect(banner).toHaveTextContent(
      "Output limit reached — reply was truncated",
    );
    expect(screen.getByTestId("truncation-continue-hint")).toHaveTextContent(
      "For local models, you can increase the context or output budget in model settings.",
    );
    const button = screen.getByTestId("truncation-continue-button");
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent("Continue");
    expect(
      screen.queryByTestId("truncation-continue-readonly"),
    ).not.toBeInTheDocument();

    // Switch to zh-CN and verify localized notice + Continue button.
    await act(async () => {
      await setLanguage("zh-CN");
    });
    view.rerender(
      <>
        <TruncationContinueRoomBridge
          actorDisplayNames={{
            [HUMAN_ACTOR.id]: HUMAN_ACTOR.display_name,
            [AGENT_ACTOR.id]: AGENT_ACTOR.display_name,
          }}
          directPeerState={makeDirectPeerState()}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR]}
          messages={[normalReply, localTruncated]}
          pendingMessages={[]}
          room={room}
          runStatuses={[]}
          sendMessage={sendMessage}
        />
        <MessageTruncationContinueSlot message={localTruncated} />
      </>,
    );

    expect(screen.getByTestId("truncation-continue-banner")).toHaveTextContent(
      truncationContinueZhCn.truncationContinueLingerx.title,
    );
    expect(screen.getByTestId("truncation-continue-hint")).toHaveTextContent(
      truncationContinueZhCn.truncationContinueLingerx.hintLocal,
    );
    expect(screen.getByTestId("truncation-continue-button")).toHaveTextContent(
      truncationContinueZhCn.truncationContinueLingerx.continueButton,
    );
  });

  it("gates the active Continue button strictly to the latest uncontinued truncated reply and collapses once continued", async () => {
    const room = makeRoom();
    const olderTruncated = makeMessage("msg-old-trunc", AGENT_ACTOR, {
      roomSeq: 2,
      replyTelemetry: makeTruncatedTelemetry({ run_id: "run-1" }),
    });
    const latestTruncated = makeMessage("msg-latest-trunc", AGENT_ACTOR, {
      roomSeq: 4,
      replyTelemetry: makeTruncatedTelemetry({
        is_local: false,
        run_id: "run-2",
      }),
    });
    const sendMessage = vi.fn(async (_value: MessageComposition) => undefined);

    const renderMessages = (messages: readonly TeamHubMessage[]) => (
      <>
        <TruncationContinueRoomBridge
          actorDisplayNames={{ [AGENT_ACTOR.id]: AGENT_ACTOR.display_name }}
          directPeerState={makeDirectPeerState()}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR]}
          messages={messages}
          pendingMessages={[]}
          room={room}
          runStatuses={[]}
          sendMessage={sendMessage}
        />
        {messages.map((message) => (
          <div data-testid={`wrap-${message.id}`} key={message.id}>
            <MessageTruncationContinueSlot message={message} />
          </div>
        ))}
      </>
    );

    const view = render(renderMessages([olderTruncated, latestTruncated]));

    // Only the latest truncated reply gets the active Continue button;
    // the older truncated reply collapses to a read-only indicator.
    await screen.findByTestId("truncation-continue-banner");
    expect(screen.getAllByTestId("truncation-continue-banner")).toHaveLength(1);
    expect(screen.getAllByTestId("truncation-continue-readonly")).toHaveLength(
      1,
    );
    expect(screen.getByTestId("truncation-continue-hint")).toHaveTextContent(
      "Click Continue to resume right from where the reply stopped.",
    );

    // Once a new completed assistant reply arrives after latestTruncated,
    // both truncated messages collapse to gentle read-only badges (0 buttons).
    const continuationReply = makeMessage("msg-continued", AGENT_ACTOR, {
      roomSeq: 6,
      replyTelemetry: {
        final: true,
        output_tokens: 640,
        run_id: "run-3",
        total_tokens: 2888,
      },
    });
    view.rerender(
      renderMessages([olderTruncated, latestTruncated, continuationReply]),
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("truncation-continue-banner"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getAllByTestId("truncation-continue-readonly")).toHaveLength(
      2,
    );
  });

  it("gracefully disables Continue with explicit reasons when room is running, archived, read-only, or agent unavailable", async () => {
    const truncated = makeMessage("msg-1", AGENT_ACTOR, {
      roomSeq: 2,
      replyTelemetry: makeTruncatedTelemetry(),
    });
    const sendMessage = vi.fn(async (_value: MessageComposition) => undefined);

    const cases: Array<{
      readonly name: string;
      readonly room: TeamHubRoom;
      readonly runStatuses: readonly TeamHubRunStatus[];
      readonly pendingMessages: readonly TruncationPendingMessageLike[];
      readonly directPeerState: ReturnType<typeof projectDirectPeerState>;
      readonly expectedReason: string;
      readonly expectedHint: string;
    }> = [
      {
        name: "active run in progress",
        room: makeRoom(),
        runStatuses: [makeRunStatus({ status: "active" })],
        pendingMessages: [],
        directPeerState: makeDirectPeerState(),
        expectedReason: "running",
        expectedHint: "Assistant is currently replying",
      },
      {
        name: "archived room",
        room: makeRoom({ archived_at: "2026-12-22T02:00:00Z" }),
        runStatuses: [],
        pendingMessages: [],
        directPeerState: makeDirectPeerState(),
        expectedReason: "archived",
        expectedHint: "Conversation is archived",
      },
      {
        name: "left / read-only room",
        room: makeRoom({ participation: "left" }),
        runStatuses: [],
        pendingMessages: [],
        directPeerState: makeDirectPeerState(),
        expectedReason: "readonly",
        expectedHint: "This conversation is read-only",
      },
      {
        name: "deleted direct agent",
        room: makeRoom({ direct_peer_active: false }),
        runStatuses: [],
        pendingMessages: [],
        directPeerState: makeDirectPeerState({ deleted: true }),
        expectedReason: "agent_unavailable",
        expectedHint: "Assistant is currently unavailable",
      },
    ];

    for (const tc of cases) {
      purgeTruncationContinueState();
      const view = render(
        <>
          <TruncationContinueRoomBridge
            actorDisplayNames={{ [AGENT_ACTOR.id]: AGENT_ACTOR.display_name }}
            directPeerState={tc.directPeerState}
            members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
            mentionOptions={[AGENT_ACTOR]}
            messages={[truncated]}
            pendingMessages={tc.pendingMessages}
            room={tc.room}
            runStatuses={tc.runStatuses}
            sendMessage={sendMessage}
          />
          <MessageTruncationContinueSlot message={truncated} />
        </>,
      );

      const banner = await screen.findByTestId("truncation-continue-banner");
      expect(banner).toHaveAttribute("data-disable-reason", tc.expectedReason);
      expect(screen.getByTestId("truncation-continue-hint")).toHaveTextContent(
        tc.expectedHint,
      );
      const button = screen.getByTestId("truncation-continue-button");
      expect(button).toBeDisabled();
      fireEvent.click(button);
      expect(sendMessage).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it("prevents double-click re-entry, sends clean direct & group room continuation prompts, and surfaces retryable send errors", async () => {
    const room = makeRoom();
    const truncated = makeMessage("msg-reentry", AGENT_ACTOR, {
      roomSeq: 2,
      replyTelemetry: makeTruncatedTelemetry(),
    });

    let resolveFirst!: () => void;
    const sendMessage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const view = render(
      <>
        <TruncationContinueRoomBridge
          actorDisplayNames={{ [AGENT_ACTOR.id]: AGENT_ACTOR.display_name }}
          directPeerState={makeDirectPeerState()}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR]}
          messages={[truncated]}
          pendingMessages={[]}
          room={room}
          runStatuses={[]}
          sendMessage={sendMessage}
        />
        <MessageTruncationContinueSlot message={truncated} />
      </>,
    );

    const button = await screen.findByTestId("truncation-continue-button");
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({
      body: translate(truncationContinueMessages.continuePrompt),
      contextMessages: [],
      files: [],
      mentions: [],
      messageIdempotencyKey: buildContinueIdempotencyKey(room.id, truncated.id),
    });
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("Continuing…");

    // P1-5: Even after sendMessage resolves before Run SSE arrives, the
    // per-message latch stays engaged so rapid follow-up clicks cannot send a
    // second duplicate request.
    await act(async () => {
      resolveFirst();
    });
    fireEvent.click(button);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    view.unmount();

    // Group room explicitly @mentions the truncated author, binds contextMessages,
    // and re-uses the exact same deterministic Idempotency-Key across retry after failure.
    purgeTruncationContinueState();
    const groupRoom = makeRoom({
      direct_peer: undefined,
      id: "room-group-1",
      kind: "room",
      name: "Architecture Group",
    });
    const groupTruncated = makeMessage("msg-group-trunc", SECOND_AGENT_ACTOR, {
      roomId: groupRoom.id,
      roomSeq: 5,
      replyTelemetry: makeTruncatedTelemetry({ run_id: "run-group-1" }),
    });
    const failingThenSucceedingSend = vi
      .fn<(_value: MessageComposition) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Temporary network timeout"))
      .mockResolvedValueOnce(undefined);

    render(
      <>
        <TruncationContinueRoomBridge
          actorDisplayNames={{
            [SECOND_AGENT_ACTOR.id]: SECOND_AGENT_ACTOR.display_name,
          }}
          directPeerState={makeDirectPeerState({
            scopeId: `tenant-1:${groupRoom.id}`,
          })}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR, SECOND_AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR, SECOND_AGENT_ACTOR]}
          messages={[groupTruncated]}
          pendingMessages={[]}
          room={groupRoom}
          runStatuses={[]}
          sendMessage={failingThenSucceedingSend}
        />
        <MessageTruncationContinueSlot message={groupTruncated} />
      </>,
    );

    const groupBtn = await screen.findByTestId("truncation-continue-button");
    fireEvent.click(groupBtn);

    const alert = await screen.findByTestId("truncation-continue-error");
    expect(alert).toHaveTextContent("Temporary network timeout");
    expect(groupBtn).toBeEnabled();

    fireEvent.click(groupBtn);
    await waitFor(() => {
      expect(failingThenSucceedingSend).toHaveBeenCalledTimes(2);
    });
    const expectedGroupKey = buildContinueIdempotencyKey(
      groupRoom.id,
      groupTruncated.id,
    );
    expect(failingThenSucceedingSend.mock.calls[0]?.[0]).toMatchObject({
      messageIdempotencyKey: expectedGroupKey,
    });
    expect(failingThenSucceedingSend.mock.calls[1]?.[0]).toMatchObject({
      body: expect.stringContaining("@Reviewer"),
      contextMessages: [groupTruncated],
      mentions: [SECOND_AGENT_ACTOR],
      messageIdempotencyKey: expectedGroupKey,
    });
  });

  it("P1-5: immediately disables/collapses Continue when a Human follow-up message arrives or is pending", async () => {
    const room = makeRoom();
    const truncated = makeMessage("msg-trunc-human-followup", AGENT_ACTOR, {
      roomSeq: 2,
      replyTelemetry: makeTruncatedTelemetry(),
    });
    const humanFollowUp = makeMessage("msg-human-followup", HUMAN_ACTOR, {
      body: "Actually let us switch topics.",
      roomSeq: 3,
    });
    const sendMessage = vi.fn(async (_value: MessageComposition) => undefined);

    // 1. Queued/sending pending Human message disables Continue immediately.
    expect(
      resolveRoomTruncationEligibility({
        directPeerState: makeDirectPeerState(),
        liveTruncatedMessageIdsKey: "",
        messages: [truncated],
        pendingMessages: [{ status: "queued" }],
        room,
        runStatuses: [],
      }),
    ).toEqual({
      baseDisableReason: "running",
      eligibleMessageId: truncated.id,
    });

    // 2. Committed Human follow-up message immediately collapses Continue to read-only.
    const view = render(
      <>
        <TruncationContinueRoomBridge
          actorDisplayNames={{ [AGENT_ACTOR.id]: AGENT_ACTOR.display_name }}
          directPeerState={makeDirectPeerState()}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR]}
          messages={[truncated]}
          pendingMessages={[]}
          room={room}
          runStatuses={[]}
          sendMessage={sendMessage}
        />
        <MessageTruncationContinueSlot message={truncated} />
      </>,
    );
    await screen.findByTestId("truncation-continue-banner");

    view.rerender(
      <>
        <TruncationContinueRoomBridge
          actorDisplayNames={{ [AGENT_ACTOR.id]: AGENT_ACTOR.display_name }}
          directPeerState={makeDirectPeerState()}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR]}
          messages={[truncated, humanFollowUp]}
          pendingMessages={[]}
          room={room}
          runStatuses={[]}
          sendMessage={sendMessage}
        />
        <MessageTruncationContinueSlot message={truncated} />
      </>,
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("truncation-continue-banner"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("truncation-continue-readonly")).toBeVisible();
  });

  it("P1-2 & P2-2: never labels an earlier complete message without matching truncated_message_id and clears provisional max_tokens on equal-volume clean final", async () => {
    const room = makeRoom();
    const earlierComplete = makeMessage("msg-complete-earlier", AGENT_ACTOR, {
      roomSeq: 10,
    });
    const runStatus = makeRunStatus({
      id: "rs-p12-p22",
      run_id: "run-p12-p22",
      status: "active",
    });
    const sendMessage = vi.fn(async (_value: MessageComposition) => undefined);

    // 1. P1-2: Unbound truncated_reason (missing truncated_message_id) OR mismatched
    // truncated_message_id MUST NOT show a truncation banner on earlierComplete.
    const unboundEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          output_id: "out-earlier",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "1",
        message_id: earlierComplete.id,
        message_room_id: room.id,
        segment_id: "seg-1",
      },
      {
        event: {
          cumulative_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 200,
            output: 800,
          },
          engine: "llama.cpp",
          final: false,
          granularity: "delta",
          is_local: true,
          last_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 200,
            output: 800,
          },
          model: "localmodels-lib-qwen/Qwen3-14B",
          request_count: 2,
          responded_at_unix_ms: 4000,
          started_at_unix_ms: 1000,
          tool_count: 1,
          tool_error_count: 0,
          tool_total_ms: 50,
          truncated_reason: "max_tokens",
          type: "usage.updated",
        },
        event_ordinal: "2",
        segment_id: "seg-1",
      },
    ];

    const view = render(
      <>
        <ReplyTelemetryCollector
          messages={[earlierComplete]}
          roomId={room.id}
          runStatuses={[runStatus]}
          runtimePresentationEventsByRunStatusId={{
            [runStatus.id]: unboundEvents,
          }}
        />
        <TruncationContinueRoomBridge
          actorDisplayNames={{ [AGENT_ACTOR.id]: AGENT_ACTOR.display_name }}
          directPeerState={makeDirectPeerState()}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR]}
          messages={[earlierComplete]}
          pendingMessages={[]}
          room={room}
          runStatuses={[runStatus]}
          sendMessage={sendMessage}
        />
        <MessageTruncationContinueSlot message={earlierComplete} />
      </>,
    );
    expect(
      screen.queryByTestId("truncation-continue-banner"),
    ).not.toBeInTheDocument();

    // 2. P2-2: Equal-volume clean final:true clears earlier provisional max_tokens
    // both in mergeReplyTelemetry and across live SSE ordinal updates.
    const provisional = makeTruncatedTelemetry({
      final: false,
      input_tokens: 200,
      output_tokens: 800,
      run_id: "run-eq-vol",
      total_tokens: 1000,
      truncated_reason: "max_tokens",
    });
    const cleanFinalSameVolume: TeamHubMessageReplyTelemetry = {
      final: true,
      input_tokens: 200,
      output_tokens: 800,
      run_id: "run-eq-vol",
      step_count: 1,
      total_tokens: 1000,
    };
    expect(
      mergeReplyTelemetry(provisional, cleanFinalSameVolume)?.truncated_reason,
    ).toBeUndefined();
    expect(
      mergeReplyTelemetry(cleanFinalSameVolume, provisional)?.truncated_reason,
    ).toBeUndefined();

    // Live SSE: provisional bound max_tokens at ordinal 3 (1000 tok) ->
    // clean final:true at ordinal 4 with the EXACT SAME 1000 tok clears banner.
    const withProvisional: readonly TeamHubRuntimePresentationEventRecord[] = [
      unboundEvents[0]!,
      {
        event: {
          cumulative_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 200,
            output: 800,
          },
          engine: "llama.cpp",
          final: false,
          granularity: "delta",
          is_local: true,
          last_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 200,
            output: 800,
          },
          model: "localmodels-lib-qwen/Qwen3-14B",
          request_count: 2,
          responded_at_unix_ms: 4000,
          started_at_unix_ms: 1000,
          tool_count: 1,
          tool_error_count: 0,
          tool_total_ms: 50,
          truncated_message_id: earlierComplete.id,
          truncated_reason: "max_tokens",
          type: "usage.updated",
        },
        event_ordinal: "3",
        segment_id: "seg-1",
      },
    ];
    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[earlierComplete]}
          roomId={room.id}
          runStatuses={[runStatus]}
          runtimePresentationEventsByRunStatusId={{
            [runStatus.id]: withProvisional,
          }}
        />
        <TruncationContinueRoomBridge
          actorDisplayNames={{ [AGENT_ACTOR.id]: AGENT_ACTOR.display_name }}
          directPeerState={makeDirectPeerState()}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR]}
          messages={[earlierComplete]}
          pendingMessages={[]}
          room={room}
          runStatuses={[runStatus]}
          sendMessage={sendMessage}
        />
        <MessageTruncationContinueSlot message={earlierComplete} />
      </>,
    );
    await screen.findByTestId("truncation-continue-banner");

    const withCleanFinalSameVolume: readonly TeamHubRuntimePresentationEventRecord[] =
      [
        ...withProvisional,
        {
          event: {
            cumulative_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 200,
              output: 800,
            },
            engine: "llama.cpp",
            final: true,
            granularity: "delta",
            is_local: true,
            last_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 200,
              output: 800,
            },
            model: "localmodels-lib-qwen/Qwen3-14B",
            request_count: 2,
            responded_at_unix_ms: 4000,
            started_at_unix_ms: 1000,
            tool_count: 1,
            tool_error_count: 0,
            tool_total_ms: 50,
            type: "usage.updated",
          },
          event_ordinal: "4",
          segment_id: "seg-1",
        },
      ];
    const completedRun = makeRunStatus({
      id: runStatus.id,
      run_id: runStatus.run_id,
      status: "completed",
    });
    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[earlierComplete]}
          roomId={room.id}
          runStatuses={[completedRun]}
          runtimePresentationEventsByRunStatusId={{
            [runStatus.id]: withCleanFinalSameVolume,
          }}
        />
        <TruncationContinueRoomBridge
          actorDisplayNames={{ [AGENT_ACTOR.id]: AGENT_ACTOR.display_name }}
          directPeerState={makeDirectPeerState()}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR]}
          messages={[earlierComplete]}
          pendingMessages={[]}
          room={room}
          runStatuses={[completedRun]}
          sendMessage={sendMessage}
        />
        <MessageTruncationContinueSlot message={earlierComplete} />
      </>,
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("truncation-continue-banner"),
      ).not.toBeInTheDocument();
    });
  });

  it("converges immediately from live SSE usage.updated truncated_reason without page refresh", async () => {
    const room = makeRoom();
    // Newly streamed message arrives WITHOUT persisted reply_telemetry yet.
    const liveMessage = makeMessage("msg-live-sse", AGENT_ACTOR, {
      roomSeq: 10,
    });
    const sendMessage = vi.fn(async (_value: MessageComposition) => undefined);
    const runStatus = makeRunStatus({
      id: "rs-live",
      run_id: "run-live-sse",
      status: "completed",
    });

    const sseEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          output_id: "out-live",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "1",
        message_id: liveMessage.id,
        message_room_id: room.id,
        segment_id: "seg-1",
      },
      {
        event: {
          cumulative_usage: {
            cache_read: 400,
            cache_write: 0,
            input: 200,
            output: 2048,
          },
          decode_ms: 2800,
          engine: "llama.cpp",
          final: true,
          first_item_at_unix_ms: 1200,
          granularity: "delta",
          is_local: true,
          last_usage: {
            cache_read: 400,
            cache_write: 0,
            input: 200,
            output: 2048,
          },
          model: "localmodels-lib-qwen/Qwen3-14B",
          request_count: 1,
          responded_at_unix_ms: 4000,
          started_at_unix_ms: 1000,
          tokens_per_second: 73.14,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          truncated_message_id: liveMessage.id,
          truncated_reason: "max_tokens",
          type: "usage.updated",
        },
        event_ordinal: "2",
        segment_id: "seg-1",
      },
    ];

    render(
      <>
        <ReplyTelemetryCollector
          messages={[liveMessage]}
          roomId={room.id}
          runStatuses={[runStatus]}
          runtimePresentationEventsByRunStatusId={{
            [runStatus.id]: sseEvents,
          }}
        />
        <TruncationContinueRoomBridge
          actorDisplayNames={{ [AGENT_ACTOR.id]: AGENT_ACTOR.display_name }}
          directPeerState={makeDirectPeerState()}
          members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
          mentionOptions={[AGENT_ACTOR]}
          messages={[liveMessage]}
          pendingMessages={[]}
          room={room}
          runStatuses={[runStatus]}
          sendMessage={sendMessage}
        />
        <MessageTruncationContinueSlot message={liveMessage} />
      </>,
    );

    const banner = await screen.findByTestId("truncation-continue-banner");
    expect(banner).toBeVisible();
    const button = screen.getByTestId("truncation-continue-button");
    expect(button).toBeEnabled();

    // Pure eligibility resolver also recognizes live SSE truncated IDs.
    expect(
      resolveRoomTruncationEligibility({
        directPeerState: makeDirectPeerState(),
        liveTruncatedMessageIdsKey: liveMessage.id,
        messages: [liveMessage],
        pendingMessages: [],
        room,
        runStatuses: [runStatus],
      }),
    ).toEqual({
      eligibleMessageId: liveMessage.id,
    });
  });

  it("preserves 0 extra MessageRow re-renders on 200 historical rows across 20 live SSE ticks with truncation slot mounted", () => {
    const room = makeRoom({ id: "room-perf-trunc" });
    const historicalMessages: TeamHubMessage[] = Array.from(
      { length: 200 },
      (_, index) =>
        makeMessage(
          `hist-${index}`,
          index % 2 === 0 ? HUMAN_ACTOR : AGENT_ACTOR,
          {
            roomId: room.id,
            roomSeq: index + 1,
            ...(index === 15
              ? {
                  replyTelemetry: makeTruncatedTelemetry({
                    run_id: "run-old-hist",
                  }),
                }
              : {}),
          },
        ),
    );
    const liveMessage = makeMessage("live-200", AGENT_ACTOR, {
      roomId: room.id,
      roomSeq: 201,
    });
    const allMessages = [...historicalMessages, liveMessage];
    const runStatuses = [
      makeRunStatus({
        id: "rs-perf",
        room_id: room.id,
        run_id: "run-perf-live",
        status: "active",
      }),
    ];
    const actorDisplayNames = {
      [HUMAN_ACTOR.id]: HUMAN_ACTOR.display_name,
      [AGENT_ACTOR.id]: AGENT_ACTOR.display_name,
    };
    const actorKinds = {
      [HUMAN_ACTOR.id]: "human" as const,
      [AGENT_ACTOR.id]: "agent" as const,
    };
    const memberActorIds = new Set([HUMAN_ACTOR.id, AGENT_ACTOR.id]);
    const mentionableActorIds = new Set([AGENT_ACTOR.id]);
    const emptyPending: ComponentProps<
      typeof MessageTimeline
    >["pendingMessages"] = [];
    const emptyPresentations: ComponentProps<
      typeof MessageTimeline
    >["presentations"] = {};
    const callbacks = {
      onCancel: vi.fn(),
      onCardDecision: vi.fn(),
      onCloseLinkedSource: vi.fn(),
      onOpenAgentActivity: vi.fn(),
      onOpenArtifact: vi.fn(),
      onOpenMessageFile: vi.fn(async () => undefined),
      onOpenProfile: vi.fn(),
      onRetry: vi.fn(),
    };
    const sendMessage = vi.fn(async (_value: MessageComposition) => undefined);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const renderTick = (tick: number) => {
      const runtimeEvents: Record<
        string,
        readonly TeamHubRuntimePresentationEventRecord[]
      > = {
        "rs-perf": [
          {
            event: {
              output_id: "out-live",
              output_kind: "message",
              surface: "room_timeline",
              type: "presentation.output_created",
            },
            event_ordinal: "1",
            message_id: liveMessage.id,
            message_room_id: room.id,
            segment_id: "seg-1",
          },
          {
            event: {
              cumulative_usage: {
                cache_read: 50,
                cache_write: 0,
                input: 120,
                output: tick * 20,
              },
              decode_ms: tick * 100,
              engine: "llama.cpp",
              final: tick === 20,
              first_item_at_unix_ms: 1200,
              granularity: "delta",
              is_local: true,
              last_usage: {
                cache_read: 50,
                cache_write: 0,
                input: 120,
                output: tick * 20,
              },
              model: "localmodels-lib-qwen/Qwen3-14B",
              request_count: 1,
              responded_at_unix_ms: 1200 + tick * 100,
              started_at_unix_ms: 1000,
              tokens_per_second: 80,
              tool_count: 0,
              tool_error_count: 0,
              tool_total_ms: 0,
              ...(tick === 20
                ? {
                    truncated_message_id: liveMessage.id,
                    truncated_reason: "max_tokens" as const,
                  }
                : {}),
              type: "usage.updated",
            },
            event_ordinal: String(tick + 1),
            segment_id: "seg-1",
          },
        ],
      };

      return (
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ReplyTelemetryCollector
              messages={allMessages}
              roomId={room.id}
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={runtimeEvents}
            />
            <TruncationContinueRoomBridge
              actorDisplayNames={actorDisplayNames}
              directPeerState={makeDirectPeerState({
                scopeId: `tenant-1:${room.id}`,
              })}
              members={makeMembers([HUMAN_ACTOR, AGENT_ACTOR])}
              mentionOptions={[AGENT_ACTOR]}
              messages={allMessages}
              pendingMessages={emptyPending}
              room={room}
              runStatuses={runStatuses}
              sendMessage={sendMessage}
            />
            <MessageTimeline
              actorDisplayNames={actorDisplayNames}
              actorKinds={actorKinds}
              canLoadOlder={false}
              currentActorId={HUMAN_ACTOR.id}
              loadingOlder={false}
              memberActorIds={memberActorIds}
              mentionableActorIds={mentionableActorIds}
              messages={allMessages}
              pendingMessages={emptyPending}
              presentations={emptyPresentations}
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={runtimeEvents}
              tenantId="tenant-1"
              {...callbacks}
            />
          </MemoryRouter>
        </QueryClientProvider>
      );
    };

    const view = render(renderTick(1));
    expect(rowRenderCounts.size).toBe(201);
    for (const msg of historicalMessages) {
      expect(rowRenderCounts.get(msg.id)).toBe(1);
    }

    for (let tick = 2; tick <= 20; tick += 1) {
      view.rerender(renderTick(tick));
    }

    let extraHistoricalRenders = 0;
    for (const msg of historicalMessages) {
      extraHistoricalRenders += (rowRenderCounts.get(msg.id) ?? 0) - 1;
    }
    expect(extraHistoricalRenders).toBe(0);
  });
});
