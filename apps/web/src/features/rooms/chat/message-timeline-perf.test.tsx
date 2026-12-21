import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { memo, type ComponentProps, type ComponentType } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

const rowRenderCounts = vi.hoisted(() => new Map<string, number>());

vi.mock("./message-row", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./message-row")>();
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

import {
  hasAgentStreamingStatusDockEntries,
  MessageTimeline,
  type RuntimeTimelineViewCache,
} from "./message-timeline";
import { ReplyTelemetryCollector } from "./reply-telemetry-lingerx/reply-telemetry-collector";
import { purgeMessageReplyTelemetry } from "./reply-telemetry-lingerx/reply-telemetry-store";

function makeMessage(
  index: number,
  author: TeamHubMessage["author"],
): TeamHubMessage {
  const minute = String(Math.floor(index / 60)).padStart(2, "0");
  const second = String(index % 60).padStart(2, "0");
  const body = `Historical message ${index}`;
  return {
    attachments: [],
    author,
    created_at: `2026-08-14T10:${minute}:${second}Z`,
    id: `message-${index}`,
    message_kind: "conversation",
    raw_message: body,
    room_id: "room-perf",
    segments: [{ content: body, type: "text" }],
    tenant_id: "tenant-1",
  };
}

function makeActiveRunStatus(): TeamHubRunStatus {
  return {
    agent: { display_name: "Codex", id: "actor-codex", kind: "agent" },
    created_at: "2026-08-14T11:00:00Z",
    id: "run-status-codex",
    replied: false,
    revision: 1,
    room_id: "room-perf",
    run_id: "run-codex",
    status: "active",
    updated_at: "2026-08-14T11:00:01Z",
  };
}

function makeStreamingEvents(
  tick: number,
): readonly TeamHubRuntimePresentationEventRecord[] {
  const records: TeamHubRuntimePresentationEventRecord[] = [
    {
      event: { status: "working", type: "status.changed" },
      event_ordinal: "1",
      segment_id: "segment-1",
    },
  ];
  for (let step = 1; step <= tick; step += 1) {
    const isFinalTick = step === 21;
    records.push({
      event: {
        activity_id: `act-${step}`,
        kind: isFinalTick ? "search" : "read",
        title: `Inspecting module ${step}`,
        type: "activity.started",
      },
      event_ordinal: String(step * 2),
      segment_id: "segment-1",
    });
    if (step < tick) {
      records.push({
        event: {
          activity_id: `act-${step}`,
          outcome: "succeeded",
          type: "activity.finished",
        },
        event_ordinal: String(step * 2 + 1),
        segment_id: "segment-1",
      });
    }
  }
  return records;
}

describe("MessageTimeline streaming memoization", () => {
  beforeEach(() => {
    rowRenderCounts.clear();
    purgeMessageReplyTelemetry();
  });

  it("keeps historical MessageRow re-renders at 0 across 20 streaming updates on a 200-message timeline", () => {
    const human = {
      display_name: "Alice",
      id: "actor-alice",
      kind: "human" as const,
      tenant_id: "tenant-1",
    };
    const codex = {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: "tenant-1",
    };
    const reviewer = {
      display_name: "Reviewer",
      id: "actor-reviewer",
      kind: "agent" as const,
      tenant_id: "tenant-1",
    };
    const authors = [human, codex, reviewer] as const;
    const messages = Array.from({ length: 200 }, (_, index) =>
      makeMessage(index, authors[index % authors.length]!),
    );
    const runStatuses = [makeActiveRunStatus()];
    const actorDisplayNames = {
      "actor-alice": "Alice",
      "actor-codex": "Codex",
      "actor-reviewer": "Reviewer",
    };
    const actorKinds = {
      "actor-alice": "human" as const,
      "actor-codex": "agent" as const,
      "actor-reviewer": "agent" as const,
    };
    const memberActorIds = new Set([
      "actor-alice",
      "actor-codex",
      "actor-reviewer",
    ]);
    const mentionableActorIds = new Set(["actor-codex", "actor-reviewer"]);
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
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const renderTimeline = (tick: number) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <MessageTimeline
            actorDisplayNames={actorDisplayNames}
            actorKinds={actorKinds}
            canLoadOlder={false}
            currentActorId="actor-alice"
            loadingOlder={false}
            memberActorIds={memberActorIds}
            mentionableActorIds={mentionableActorIds}
            messages={messages}
            pendingMessages={emptyPending}
            presentations={emptyPresentations}
            runStatuses={runStatuses}
            runtimePresentationEventsByRunStatusId={{
              "run-status-codex": makeStreamingEvents(tick),
            }}
            tenantId="tenant-1"
            {...callbacks}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );

    const view = render(renderTimeline(1));

    expect(rowRenderCounts.size).toBe(200);
    for (const count of rowRenderCounts.values()) {
      expect(count).toBe(1);
    }

    // Stream 20 consecutive runtime presentation updates.
    for (let tick = 2; tick <= 21; tick += 1) {
      view.rerender(renderTimeline(tick));
    }

    let extraRowRenders = 0;
    for (const count of rowRenderCounts.values()) {
      extraRowRenders += count - 1;
    }
    expect(extraRowRenders).toBe(0);

    // Active Agent avatar still updates live via the per-actor store (tick 21 switched to search).
    const codexStatusButtons = screen.getAllByRole("button", {
      name: "Open Codex status",
    });
    expect(codexStatusButtons.length).toBeGreaterThan(0);
    fireEvent.click(codexStatusButtons[0]!);
    expect(screen.getByText("Searching")).toBeVisible();

    // Unrelated Agent avatar stays idle.
    expect(
      screen.getAllByRole("button", { name: "Open Reviewer profile" }).length,
    ).toBeGreaterThan(0);
  });

  it("reuses a shared RuntimeTimelineViewCache across repeated dock visibility checks", () => {
    const cache: RuntimeTimelineViewCache = new Map();
    const runStatuses = [makeActiveRunStatus()];
    const events = {
      "run-status-codex": makeStreamingEvents(3),
    };

    const first = hasAgentStreamingStatusDockEntries({
      cache,
      runStatuses,
      runtimePresentationEventsByRunStatusId: events,
      t: translate,
    });
    expect(first).toBe(true);
    expect(cache.size).toBe(1);
    const cachedEntry = cache.get("run-status-codex");
    expect(cachedEntry).toBeDefined();

    const second = hasAgentStreamingStatusDockEntries({
      cache,
      runStatuses,
      runtimePresentationEventsByRunStatusId: events,
      t: translate,
    });
    expect(second).toBe(true);
    expect(cache.get("run-status-codex")).toBe(cachedEntry);
  });

  it("keeps 200 historical MessageRow rows with reply_telemetry at 0 extra re-renders across 20 live usage.updated ticks", () => {
    const human = {
      display_name: "Alice",
      id: "actor-alice",
      kind: "human" as const,
      tenant_id: "tenant-1",
    };
    const codex = {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: "tenant-1",
    };
    const historicalMessages: TeamHubMessage[] = Array.from(
      { length: 200 },
      (_, index) => {
        const base = makeMessage(index, index % 2 === 0 ? human : codex);
        return index % 2 === 1
          ? {
              ...base,
              reply_telemetry: {
                duration_ms: 1500 + index,
                engine: "llama.cpp",
                final: true,
                granularity: "delta",
                input_tokens: 200,
                is_local: true,
                model: "Qwen3-14B",
                output_tokens: 80,
                run_id: `run-hist-${index}`,
                step_count: 1,
                tokens_per_second: 80,
                total_tokens: 280,
              },
            }
          : base;
      },
    );
    const liveMessage = makeMessage(200, codex);
    const allMessages = [...historicalMessages, liveMessage];
    const runStatuses = [makeActiveRunStatus()];
    const actorDisplayNames = {
      "actor-alice": "Alice",
      "actor-codex": "Codex",
    };
    const actorKinds = {
      "actor-alice": "human" as const,
      "actor-codex": "agent" as const,
    };
    const memberActorIds = new Set(["actor-alice", "actor-codex"]);
    const mentionableActorIds = new Set(["actor-codex"]);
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
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const makeTelemetryEvents = (
      tick: number,
    ): readonly TeamHubRuntimePresentationEventRecord[] => [
      {
        event: {
          output_id: "out-live-200",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "1",
        message_id: liveMessage.id,
        message_room_id: "room-perf",
        segment_id: "segment-1",
      },
      {
        event: {
          cumulative_usage: {
            cache_read: 100,
            cache_write: 0,
            input: 200,
            output: tick * 10,
          },
          decode_ms: tick * 120,
          engine: "llama.cpp",
          final: tick === 20,
          first_item_at_unix_ms: 1200,
          granularity: "delta",
          is_local: true,
          last_usage: {
            cache_read: 100,
            cache_write: 0,
            input: 200,
            output: tick * 10,
          },
          model: "Qwen3-14B",
          request_count: 1,
          responded_at_unix_ms: 1200 + tick * 120,
          started_at_unix_ms: 1000,
          tokens_per_second: 83.3,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          type: "usage.updated",
        },
        event_ordinal: String(tick + 1),
        segment_id: "segment-1",
      },
    ];

    const renderTimeline = (tick: number) => {
      const runtimeEvents = {
        "run-status-codex": makeTelemetryEvents(tick),
      };
      return (
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ReplyTelemetryCollector
              messages={allMessages}
              roomId="room-perf"
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={runtimeEvents}
            />
            <MessageTimeline
              actorDisplayNames={actorDisplayNames}
              actorKinds={actorKinds}
              canLoadOlder={false}
              currentActorId="actor-alice"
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

    const view = render(renderTimeline(1));
    expect(rowRenderCounts.size).toBe(201);
    for (const msg of historicalMessages) {
      expect(rowRenderCounts.get(msg.id)).toBe(1);
    }

    for (let tick = 2; tick <= 20; tick += 1) {
      view.rerender(renderTimeline(tick));
    }

    let extraHistoricalRowRenders = 0;
    for (const msg of historicalMessages) {
      extraHistoricalRowRenders += (rowRenderCounts.get(msg.id) ?? 0) - 1;
    }
    expect(extraHistoricalRowRenders).toBe(0);
  });
});
