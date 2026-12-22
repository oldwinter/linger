// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { memo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearLocalAuthenticatedStorage } from "@/features/auth/local-authenticated-state";
import { DeveloperModeProvider } from "@/features/developer-mode/developer-mode-context";
import * as developerModeContext from "@/features/developer-mode/developer-mode-context";
import type {
  TeamHubMessage,
  TeamHubMessageReplyTelemetry,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { setLanguage, translate } from "@/i18n/language";
import replyTelemetryZhCn from "@/i18n/locales/lingerx/reply-telemetry.zh-CN.json";

import {
  buildReplyTelemetryFromUsageEvent,
  deriveRoomReplyTelemetry,
  ReplyTelemetryCollector,
} from "./reply-telemetry-collector";
import { ReplyTelemetryFooter } from "./reply-telemetry-footer";
import { buildReplyTelemetrySegments } from "./reply-telemetry-format";
import {
  clearReplyTelemetryVisibility,
  hasReplyTelemetryVisibility,
  readReplyTelemetryVisibility,
  REPLY_TELEMETRY_VISIBILITY_STORAGE_KEY,
  writeReplyTelemetryVisibility,
} from "./reply-telemetry-preference";
import { ReplyTelemetryPersistedBaselineSync } from "./reply-telemetry-persisted-sync";
import { ReplyTelemetrySettingsRow } from "./reply-telemetry-settings-row";
import { MessageReplyTelemetrySlot } from "./reply-telemetry-slot";
import {
  mergeReplyTelemetry,
  purgeMessageReplyTelemetry,
  upsertMessageReplyTelemetry,
} from "./reply-telemetry-store";

function makeMessage(
  overrides: Partial<TeamHubMessage> & {
    readonly id: string;
    readonly reply_telemetry?: TeamHubMessageReplyTelemetry;
  },
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Linger",
      id: "agent-1",
      kind: "agent",
      tenant_id: "tenant-1",
    },
    created_at: "2026-12-21T10:00:05.000Z",
    message_kind: "conversation",
    raw_message: "Here is the summary.",
    room_id: "room-1",
    segments: [{ content: "Here is the summary.", type: "text" }],
    tenant_id: "tenant-1",
    ...overrides,
  };
}

function makeRunStatus(
  overrides?: Partial<TeamHubRunStatus>,
): TeamHubRunStatus {
  return {
    agent: {
      display_name: "Linger",
      id: "agent-1",
      kind: "agent",
    },
    created_at: "2026-12-21T10:00:00.000Z",
    finished_at: "2026-12-21T10:00:06.000Z",
    id: "run-status-1",
    replied: true,
    revision: 3,
    room_id: "room-1",
    run_id: "run-1",
    status: "completed",
    updated_at: "2026-12-21T10:00:06.000Z",
    ...overrides,
  };
}

function makeMockDevMode(
  openTraceTarget: NonNullable<
    ReturnType<typeof developerModeContext.useOptionalDeveloperMode>
  >["openTraceTarget"],
): NonNullable<
  ReturnType<typeof developerModeContext.useOptionalDeveloperMode>
> {
  return {
    activeTab: "traces",
    closeDebugPanel: vi.fn(),
    debugPanelOpen: false,
    error: null,
    openDebugPanel: vi.fn(),
    openDevTools: vi.fn(),
    openTraceTarget,
    recentTraces: [],
    retryLoad: vi.fn(),
    saving: false,
    selectTraceTarget: vi.fn(),
    selectedTrace: null,
    setActiveTab: vi.fn(),
    setCdpEnabled: vi.fn(async () => true),
    setCdpPort: vi.fn(async () => true),
    setEnabled: vi.fn(async () => true),
    state: {
      cdpEnabled: false,
      cdpPort: 9222,
      cdpRuntime: {
        active: false,
        bindState: "inactive",
        host: "127.0.0.1",
        source: "disabled",
      },
      clientId: "test-client",
      devToolsAvailable: false,
      enabled: true,
      isDesktop: false,
      loadStatus: "ready",
      restartRequired: false,
      savedCdpAddress: "127.0.0.1:9222",
    },
  };
}

describe("reply-telemetry-lingerx", () => {
  beforeEach(async () => {
    window.localStorage.clear();
    clearReplyTelemetryVisibility();
    purgeMessageReplyTelemetry();
    await setLanguage("en");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.localStorage.clear();
    clearReplyTelemetryVisibility();
    purgeMessageReplyTelemetry();
  });

  it("formats mathematically consistent single-step local, multi-step Agent, and cache-write-only summaries in EN and zh-CN", async () => {
    // 180 + 820 = 1,000 prompt -> 820 / 1,000 = 82%; 242 / 2.8s = 86.43 tok/s; 400 + 2,800 = 3,200ms; total = 1,242
    const localSingle: TeamHubMessageReplyTelemetry = {
      cache_hit_ratio: 0.82,
      cache_read_tokens: 820,
      decode_ms: 2800,
      duration_ms: 3200,
      engine: "llama.cpp",
      final: true,
      granularity: "delta",
      input_tokens: 180,
      is_local: true,
      model: "localmodels-lib-qwen/Qwen3-14B",
      output_tokens: 242,
      step_count: 1,
      tokens_per_second: 86.4,
      tool_count: 0,
      total_tokens: 1242,
      ttft_ms: 400,
    };

    await setLanguage("en");
    const enSingle = buildReplyTelemetrySegments(
      localSingle,
      translate,
      "en",
    ).map((s) => s.text);
    expect(enSingle.join(" · ")).toBe(
      "1,242 tok · 3.2s (TTFT 0.4s) · 86.4 tok/s · Cache 82% · Qwen3-14B",
    );

    await setLanguage("zh-CN");
    const zhCache82 = replyTelemetryZhCn.replyTelemetryLingerx.cacheHit.replace(
      "{percent}",
      "82",
    );
    const zhSingle = buildReplyTelemetrySegments(
      localSingle,
      translate,
      "zh-CN",
    ).map((s) => s.text);
    expect(zhSingle.join(" · ")).toBe(
      `1,242 tok · 3.2s (TTFT 0.4s) · 86.4 tok/s · ${zhCache82} · Qwen3-14B`,
    );

    // 1,230 + 4,700 + 250 = 6,180 prompt -> 4,700 / 6,180 = 76.05% (76%); 6,180 + 620 = 6,800; 620 / 9.657s = 64.2 tok/s
    const cloudMulti: TeamHubMessageReplyTelemetry = {
      cache_hit_ratio: 0.76,
      cache_read_tokens: 4700,
      cache_write_tokens: 250,
      decode_ms: 9657,
      duration_ms: 42500,
      engine: "claude",
      final: true,
      granularity: "delta",
      input_tokens: 1230,
      is_local: false,
      model: "Claude Sonnet 4",
      output_tokens: 620,
      step_count: 4,
      tokens_per_second: 64.2,
      tool_count: 3,
      total_tokens: 6800,
    };
    const zhSteps4 =
      replyTelemetryZhCn.replyTelemetryLingerx.stepCount.other.replace(
        "{count}",
        "4",
      );
    const zhTools3 =
      replyTelemetryZhCn.replyTelemetryLingerx.toolCount.other.replace(
        "{count}",
        "3",
      );
    const zhCache76 = replyTelemetryZhCn.replyTelemetryLingerx.cacheHit.replace(
      "{percent}",
      "76",
    );
    const zhMulti = buildReplyTelemetrySegments(
      cloudMulti,
      translate,
      "zh-CN",
    ).map((s) => s.text);
    expect(zhMulti.join(" · ")).toBe(
      `42.5s · ${zhSteps4} · ${zhTools3} · 6.8k tok · 64.2 tok/s · ${zhCache76} · Claude Sonnet 4`,
    );

    // Cache-write-only turn (0% hit rate) must honestly display `Cache 0%`.
    await setLanguage("en");
    const cacheWriteOnly: TeamHubMessageReplyTelemetry = {
      cache_hit_ratio: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 480,
      duration_ms: 2100,
      engine: "claude",
      final: true,
      granularity: "delta",
      input_tokens: 520,
      is_local: false,
      model: "Claude Sonnet 4",
      output_tokens: 100,
      step_count: 1,
      total_tokens: 1100,
    };
    expect(
      buildReplyTelemetrySegments(cacheWriteOnly, translate, "en").map(
        (s) => s.text,
      ),
    ).toContain("Cache 0%");
  });

  it("honestly omits tok/s for whole-item external runners, omits cache when absent, and suppresses empty shells", () => {
    const codexItem: TeamHubMessageReplyTelemetry = {
      duration_ms: 6400,
      engine: "codex",
      final: true,
      granularity: "item",
      input_tokens: 920,
      is_local: false,
      model: "gpt-5.3-codex",
      output_tokens: 190,
      step_count: 1,
      tool_count: 0,
      total_tokens: 1110,
      ttft_ms: 6000,
    };

    const segments = buildReplyTelemetrySegments(codexItem, translate, "en");
    expect(segments.map((s) => s.id)).toEqual(["tokens", "duration", "model"]);
    expect(segments.map((s) => s.text).join(" · ")).toBe(
      "1,110 tok · 6.4s · gpt-5.3-codex",
    );

    // Empty shell renders nothing.
    const emptyMsg = makeMessage({
      id: "msg-empty",
      reply_telemetry: {},
    });
    const { container } = render(
      <MessageReplyTelemetrySlot message={emptyMsg} />,
    );
    expect(container.firstChild).toBeNull();

    // Interim `continues: true` message renders nothing even if telemetry exists.
    const continuesMsg = makeMessage({
      continues: true,
      id: "msg-continues",
      reply_telemetry: codexItem,
    });
    const { container: continuesContainer } = render(
      <MessageReplyTelemetrySlot message={continuesMsg} />,
    );
    expect(continuesContainer.firstChild).toBeNull();
  });

  it("never cross-assigns across Runs via time window, retracts moved/thread targets, respects output continues, and avoids premature final on active+replied", async () => {
    // Run B already has persisted telemetry on msg-b (125 tok, 50% cache).
    // Run A only emitted an interim `continues: true` progress message from the
    // same Agent 1 second later — Run A must NEVER overwrite Run B's msg-b.
    const msgB = makeMessage({
      created_at: "2026-12-21T10:00:04.000Z",
      id: "msg-b",
      reply_telemetry: {
        cache_hit_ratio: 0.5,
        cache_read_tokens: 50,
        duration_ms: 1500,
        engine: "llama.cpp",
        final: true,
        granularity: "delta",
        input_tokens: 50,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 25,
        run_id: "run-b",
        step_count: 1,
        total_tokens: 125,
      },
    });
    // Intentionally omit `message.continues` on the message object to verify
    // the collector still honors `event.continues === true` on output_created.
    const msgAProgress = makeMessage({
      created_at: "2026-12-21T10:00:05.000Z",
      id: "msg-a-progress",
      raw_message: "Checking files…",
    });
    const runA = makeRunStatus({
      created_at: "2026-12-21T10:00:04.500Z",
      finished_at: undefined,
      id: "run-status-a",
      replied: true,
      run_id: "run-a",
      status: "active",
      updated_at: "2026-12-21T10:00:06.000Z",
    });

    const eventsAProgressOnly: readonly TeamHubRuntimePresentationEventRecord[] =
      [
        {
          created_at: "2026-12-21T10:00:05.000Z",
          event: {
            continues: true,
            output_id: "out-a1",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          },
          event_ordinal: "1",
          message_id: msgAProgress.id,
          message_room_id: "room-1",
          segment_id: "seg-a1",
        },
        {
          created_at: "2026-12-21T10:00:06.000Z",
          event: {
            cumulative_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 200,
              output: 100,
            },
            engine: "llama.cpp",
            granularity: "delta",
            is_local: true,
            last_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 200,
              output: 100,
            },
            model: "Qwen3-14B",
            request_count: 1,
            responded_at_unix_ms: 4000,
            started_at_unix_ms: 1000,
            tool_count: 0,
            tool_error_count: 0,
            tool_total_ms: 0,
            type: "usage.updated",
          },
          event_ordinal: "2",
          segment_id: "seg-a1",
        },
      ];

    // Cross-run merge guard rejects merging Run A into Run B.
    expect(
      mergeReplyTelemetry(msgB.reply_telemetry, {
        final: true,
        run_id: "run-a",
        step_count: 3,
        total_tokens: 300,
      }),
    ).toBe(msgB.reply_telemetry);

    // Collector yields 0 entries for Run A (no fuzzy time-window steal of msgB).
    expect(
      deriveRoomReplyTelemetry({
        messages: [msgB, msgAProgress],
        roomId: "room-1",
        runStatuses: [runA],
        runtimePresentationEventsByRunStatusId: {
          [runA.id]: eventsAProgressOnly,
        },
      }),
    ).toEqual([]);

    // Now Run A emits a non-continuing reply msg-a1 while still `active + replied`.
    const msgA1 = makeMessage({
      created_at: "2026-12-21T10:00:07.000Z",
      id: "msg-a1",
      raw_message: "First answer.",
    });
    const eventsWithA1: readonly TeamHubRuntimePresentationEventRecord[] = [
      ...eventsAProgressOnly,
      {
        created_at: "2026-12-21T10:00:07.000Z",
        event: {
          output_id: "out-a2",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "3",
        message_id: msgA1.id,
        message_room_id: "room-1",
        segment_id: "seg-a2",
      },
    ];

    const derivedA1 = deriveRoomReplyTelemetry({
      messages: [msgB, msgAProgress, msgA1],
      roomId: "room-1",
      runStatuses: [runA],
      runtimePresentationEventsByRunStatusId: { [runA.id]: eventsWithA1 },
    });
    expect(derivedA1).toHaveLength(1);
    expect(derivedA1[0]?.messageId).toBe(msgA1.id);
    // `active + replied` without `usage.updated(final: true)` must stay non-final!
    expect(derivedA1[0]?.telemetry.final).toBe(false);

    const view = render(
      <>
        <ReplyTelemetryCollector
          messages={[msgB, msgAProgress, msgA1]}
          roomId="room-1"
          runStatuses={[runA]}
          runtimePresentationEventsByRunStatusId={{ [runA.id]: eventsWithA1 }}
        />
        <MessageReplyTelemetrySlot message={msgB} />
        <MessageReplyTelemetrySlot message={msgAProgress} />
        <MessageReplyTelemetrySlot message={msgA1} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(2);
      expect(footers[0]?.textContent).toContain("125 tok");
      expect(footers[0]?.textContent).toContain("Cache 50%");
      expect(footers[1]?.textContent).toContain("300 tok");
    });
    expect(screen.getByTestId("reply-telemetry-updating")).toBeTruthy();

    // Now Run A emits a newer final reply msg-a2 in the same room -> msg-a1 MUST be retracted!
    const msgA2 = makeMessage({
      created_at: "2026-12-21T10:00:09.000Z",
      id: "msg-a2",
      raw_message: "Final answer.",
    });
    const runACompleted = makeRunStatus({
      ...runA,
      finished_at: "2026-12-21T10:00:10.000Z",
      status: "completed",
    });
    const eventsWithA2: readonly TeamHubRuntimePresentationEventRecord[] = [
      ...eventsWithA1,
      {
        created_at: "2026-12-21T10:00:09.000Z",
        event: {
          output_id: "out-a3",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "4",
        message_id: msgA2.id,
        message_room_id: "room-1",
        segment_id: "seg-a3",
      },
      {
        created_at: "2026-12-21T10:00:10.000Z",
        event: {
          cumulative_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 450,
            output: 150,
          },
          engine: "llama.cpp",
          final: true,
          granularity: "delta",
          is_local: true,
          last_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 250,
            output: 50,
          },
          model: "Qwen3-14B",
          request_count: 2,
          responded_at_unix_ms: 6000,
          started_at_unix_ms: 1000,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          type: "usage.updated",
        },
        event_ordinal: "5",
        segment_id: "seg-a3",
      },
    ];

    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[msgB, msgAProgress, msgA1, msgA2]}
          roomId="room-1"
          runStatuses={[runACompleted]}
          runtimePresentationEventsByRunStatusId={{
            [runACompleted.id]: eventsWithA2,
          }}
        />
        <MessageReplyTelemetrySlot message={msgB} />
        <MessageReplyTelemetrySlot message={msgAProgress} />
        <MessageReplyTelemetrySlot message={msgA1} />
        <MessageReplyTelemetrySlot message={msgA2} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      // Only msgB (persisted) and msgA2 (Run A's new final reply); msgA1 was retracted!
      expect(footers).toHaveLength(2);
      expect(footers[0]?.textContent).toContain("125 tok");
      expect(footers[1]?.textContent).toContain("600 tok");
    });
    expect(screen.queryByTestId("reply-telemetry-updating")).toBeNull();

    // Finally, if Run A posts an even later reply into a Thread (`message_room_id: "room-thread"`),
    // parent room `room-1` must retract msgA2 so the Run isn't duplicated across parent and Thread.
    const eventsMovedToThread: readonly TeamHubRuntimePresentationEventRecord[] =
      [
        ...eventsWithA2,
        {
          created_at: "2026-12-21T10:00:11.000Z",
          event: {
            output_id: "out-a4-thread",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          },
          event_ordinal: "6",
          message_id: "msg-a-thread",
          message_room_id: "room-thread",
          segment_id: "seg-a4",
        },
      ];

    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[msgB, msgAProgress, msgA1, msgA2]}
          roomId="room-1"
          runStatuses={[runACompleted]}
          runtimePresentationEventsByRunStatusId={{
            [runACompleted.id]: eventsMovedToThread,
          }}
        />
        <MessageReplyTelemetrySlot message={msgB} />
        <MessageReplyTelemetrySlot message={msgAProgress} />
        <MessageReplyTelemetrySlot message={msgA1} />
        <MessageReplyTelemetrySlot message={msgA2} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("125 tok");
    });
  });

  it("converges deterministically under split and out-of-order SSE arrivals by event_ordinal", async () => {
    const finalMsg = makeMessage({ id: "msg-ooo" });
    const runStatus = makeRunStatus({
      finished_at: undefined,
      id: "run-status-ooo",
      run_id: "run-ooo",
      status: "active",
    });

    const outputEvent: TeamHubRuntimePresentationEventRecord = {
      event: {
        output_id: "out-ooo",
        output_kind: "message",
        surface: "room_timeline",
        type: "presentation.output_created",
      },
      event_ordinal: "1",
      message_id: finalMsg.id,
      message_room_id: "room-1",
      segment_id: "seg-1",
    };
    const staleUsageOrdinal2: TeamHubRuntimePresentationEventRecord = {
      event: {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 900,
          output: 300,
        },
        engine: "llama.cpp",
        final: false,
        granularity: "delta",
        is_local: true,
        last_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 900,
          output: 300,
        },
        model: "Qwen3-14B",
        request_count: 1,
        responded_at_unix_ms: 3000,
        started_at_unix_ms: 1000,
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      event_ordinal: "2",
      segment_id: "seg-1",
    };
    const newerUsageOrdinal5: TeamHubRuntimePresentationEventRecord = {
      event: {
        cumulative_usage: {
          cache_read: 400,
          cache_write: 0,
          input: 350,
          output: 250,
        },
        decode_ms: 2500,
        engine: "llama.cpp",
        final: true,
        first_item_at_unix_ms: 1500,
        granularity: "delta",
        is_local: true,
        last_usage: {
          cache_read: 400,
          cache_write: 0,
          input: 350,
          output: 250,
        },
        model: "Qwen3-14B",
        request_count: 2,
        responded_at_unix_ms: 4000,
        started_at_unix_ms: 1000,
        tokens_per_second: 100,
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      event_ordinal: "5",
      segment_id: "seg-1",
    };

    // First batch arrives with ordinal 5 before ordinal 2 (out of order).
    const view = render(
      <>
        <ReplyTelemetryCollector
          messages={[finalMsg]}
          roomId="room-1"
          runStatuses={[runStatus]}
          runtimePresentationEventsByRunStatusId={{
            [runStatus.id]: [newerUsageOrdinal5, outputEvent],
          }}
        />
        <MessageReplyTelemetrySlot message={finalMsg} />
      </>,
    );

    await waitFor(() => {
      const footer = screen.getByTestId("reply-telemetry-footer");
      expect(footer.textContent).toContain("1k tok");
      expect(footer.textContent).toContain("100.0 tok/s");
    });

    // Late arrival of older ordinal 2 (which even has larger raw total_tokens 1200 > 1000)
    // must NEVER overwrite newer ordinal 5!
    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[finalMsg]}
          roomId="room-1"
          runStatuses={[runStatus]}
          runtimePresentationEventsByRunStatusId={{
            [runStatus.id]: [
              newerUsageOrdinal5,
              outputEvent,
              staleUsageOrdinal2,
            ],
          }}
        />
        <MessageReplyTelemetrySlot message={finalMsg} />
      </>,
    );

    await waitFor(() => {
      const footer = screen.getByTestId("reply-telemetry-footer");
      expect(footer.textContent).toContain("1k tok");
      expect(footer.textContent).toContain("100.0 tok/s");
      expect(footer.textContent).not.toContain("1,200");
    });
  });

  it("excludes context_used window occupancy, suppresses tool-spanning delta tok/s, preserves native item tok/s, and omits 1e308 overflow floats", () => {
    const runStatus = makeRunStatus();

    // 1. context_used occupancy-only reading must not report consumed tokens or tok/s.
    const contextUsed = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 12000,
          output: 0,
        },
        engine: "acp",
        final: true,
        first_item_at_unix_ms: 1200,
        granularity: "delta",
        last_usage: { cache_read: 0, cache_write: 0, input: 12000, output: 0 },
        last_usage_source: "context_used",
        model: "acp-agent",
        request_count: 1,
        responded_at_unix_ms: 3200,
        started_at_unix_ms: 1000,
        tool_count: 1,
        tool_error_count: 0,
        tool_total_ms: 1600,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(contextUsed?.total_tokens).toBeUndefined();
    expect(contextUsed?.input_tokens).toBeUndefined();
    expect(contextUsed?.tokens_per_second).toBeUndefined();
    expect(contextUsed?.duration_ms).toBe(2200);

    // 2. Single-request ACP turn spanning tools must omit client delta tok/s.
    const toolSpanDelta = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 400,
          output: 100,
        },
        engine: "acp",
        final: true,
        first_item_at_unix_ms: 1200,
        granularity: "delta",
        last_usage: { cache_read: 0, cache_write: 0, input: 400, output: 100 },
        model: "acp-agent",
        request_count: 1,
        responded_at_unix_ms: 3200,
        started_at_unix_ms: 1000,
        tool_count: 2,
        tool_error_count: 0,
        tool_total_ms: 1600,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(toolSpanDelta?.tokens_per_second).toBeUndefined();
    expect(toolSpanDelta?.decode_ms).toBeUndefined();

    // 3. Native engine step tokens_per_second without decode_ms is preserved even on item granularity.
    const nativeItemTps = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 400,
          output: 100,
        },
        engine: "llama.cpp",
        final: true,
        granularity: "item",
        is_local: true,
        last_usage: { cache_read: 0, cache_write: 0, input: 400, output: 100 },
        model: "Qwen3-14B",
        request_count: 1,
        responded_at_unix_ms: 3200,
        started_at_unix_ms: 1000,
        steps: [
          {
            granularity: "item",
            responded_at_unix_ms: 3200,
            sequence: 1,
            started_at_unix_ms: 1000,
            tokens_per_second: 86.4,
            usage: { cache_read: 0, cache_write: 0, input: 400, output: 100 },
          },
        ],
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(nativeItemTps?.tokens_per_second).toBe(86.4);
    expect(nativeItemTps?.decode_ms).toBeUndefined();

    // 4. Huge overflow float (1e308) omits only the malformed speed, preserving remaining metrics.
    const overflowTps = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 300,
          output: 120,
        },
        engine: "llama.cpp",
        final: true,
        granularity: "item",
        is_local: true,
        last_usage: { cache_read: 0, cache_write: 0, input: 300, output: 120 },
        model: "Qwen3-14B",
        request_count: 1,
        responded_at_unix_ms: 3000,
        started_at_unix_ms: 1000,
        tokens_per_second: 1e308,
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(overflowTps?.tokens_per_second).toBeUndefined();
    expect(overflowTps?.total_tokens).toBe(420);

    // 5. New Agent Service (cumulative_usage_source="usage"):
    //    usage-verified-step-1 real 150 in / 0 out AND real 150 followed by a
    //    context_used 8192 step must preserve 150 tokens despite last_usage_source.
    const verifiedInputOnly = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 150,
          output: 0,
        },
        cumulative_usage_source: "usage",
        engine: "gemini",
        final: true,
        granularity: "delta",
        last_usage: { cache_read: 0, cache_write: 0, input: 150, output: 0 },
        last_usage_source: "context_used",
        model: "gemini-2.5-pro",
        request_count: 1,
        responded_at_unix_ms: 1600,
        started_at_unix_ms: 1000,
        steps: [
          {
            granularity: "delta",
            responded_at_unix_ms: 1600,
            sequence: 1,
            started_at_unix_ms: 1000,
            usage: { cache_read: 0, cache_write: 0, input: 150, output: 0 },
          },
        ],
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(verifiedInputOnly?.total_tokens).toBe(150);
    expect(verifiedInputOnly?.input_tokens).toBe(150);

    const realThenContextUsed = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 150,
          output: 0,
        },
        cumulative_usage_source: "usage",
        engine: "gemini",
        final: true,
        granularity: "delta",
        last_usage: { cache_read: 0, cache_write: 0, input: 8192, output: 0 },
        last_usage_source: "context_used",
        model: "gemini-2.5-pro",
        request_count: 2,
        responded_at_unix_ms: 2200,
        started_at_unix_ms: 1000,
        steps: [
          {
            granularity: "delta",
            responded_at_unix_ms: 1500,
            sequence: 1,
            started_at_unix_ms: 1000,
            usage: { cache_read: 0, cache_write: 0, input: 150, output: 0 },
          },
          {
            granularity: "item",
            responded_at_unix_ms: 2200,
            sequence: 2,
            started_at_unix_ms: 1600,
            usage: { cache_read: 0, cache_write: 0, input: 0, output: 0 },
          },
        ],
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(realThenContextUsed?.total_tokens).toBe(150);
    expect(realThenContextUsed?.input_tokens).toBe(150);

    // 6. New RunTimeline pure context_used snapshot (cumulative_usage_source="context_used",
    //    cumulative_usage == 0, last_usage == 8192) must never fall back to last_usage.
    const pureContextUsedNew = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 0,
          output: 0,
        },
        cumulative_usage_source: "context_used",
        engine: "gemini",
        final: true,
        granularity: "item",
        last_usage: { cache_read: 0, cache_write: 0, input: 8192, output: 0 },
        last_usage_source: "context_used",
        model: "gemini-2.5-pro",
        request_count: 1,
        responded_at_unix_ms: 2200,
        started_at_unix_ms: 1000,
        steps: [
          {
            granularity: "item",
            responded_at_unix_ms: 2200,
            sequence: 1,
            started_at_unix_ms: 1000,
            usage: { cache_read: 0, cache_write: 0, input: 0, output: 0 },
          },
        ],
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(pureContextUsedNew?.total_tokens).toBeUndefined();
    expect(pureContextUsedNew?.input_tokens).toBeUndefined();
    expect(pureContextUsedNew?.duration_ms).toBe(1200);

    // 7. Legacy Agent Service (5c2e46337, omitting cumulative_usage_source) that
    //    wrote ACP context_used occupancy directly into steps must NEVER leak
    //    pure 8192 or mixed 8342 (8192 + 100/50) token counts.
    const legacyAgentPureSteps = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 8192,
          output: 0,
        },
        final: true,
        granularity: "item",
        last_usage: { cache_read: 0, cache_write: 0, input: 8192, output: 0 },
        last_usage_source: "context_used",
        model: "gemini-2.5-pro",
        request_count: 1,
        responded_at_unix_ms: 2000,
        started_at_unix_ms: 1000,
        steps: [
          {
            granularity: "item",
            responded_at_unix_ms: 2000,
            sequence: 1,
            started_at_unix_ms: 1000,
            usage: { cache_read: 0, cache_write: 0, input: 8192, output: 0 },
          },
        ],
        tool_count: 0,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(legacyAgentPureSteps?.total_tokens).toBeUndefined();
    expect(legacyAgentPureSteps?.input_tokens).toBeUndefined();

    const legacyAgentMixedSteps = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 8292,
          output: 50,
        },
        final: true,
        granularity: "item",
        last_usage: { cache_read: 0, cache_write: 0, input: 100, output: 50 },
        model: "gemini-2.5-pro",
        request_count: 2,
        responded_at_unix_ms: 3000,
        started_at_unix_ms: 1000,
        steps: [
          {
            granularity: "item",
            responded_at_unix_ms: 2000,
            sequence: 1,
            started_at_unix_ms: 1000,
            usage: { cache_read: 0, cache_write: 0, input: 8192, output: 0 },
          },
          {
            granularity: "item",
            responded_at_unix_ms: 3000,
            sequence: 2,
            started_at_unix_ms: 2100,
            usage: { cache_read: 0, cache_write: 0, input: 100, output: 50 },
          },
        ],
        tool_count: 1,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(legacyAgentMixedSteps?.total_tokens).toBeUndefined();
    expect(legacyAgentMixedSteps?.input_tokens).toBeUndefined();

    // 8. Legacy Agent Service (5c2e46337) 33-step truncated ACP run (step 1
    //    occupancy shifted out of 32 retained steps) must hide polluted 8342,
    //    while new Agent Service 33-step truncated run WITH explicit
    //    cumulative_usage_source="usage" renders 3300 tokens normally.
    const retained32Steps = Array.from({ length: 32 }, (_, idx) => ({
      granularity: "item" as const,
      responded_at_unix_ms: 1100 + idx * 100,
      sequence: idx + 2,
      started_at_unix_ms: 1000 + idx * 100,
      usage: { cache_read: 0, cache_write: 0, input: 60, output: 40 },
    }));
    const legacyTruncated33 = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 8292,
          output: 50,
        },
        final: true,
        granularity: "item",
        last_usage: { cache_read: 0, cache_write: 0, input: 60, output: 40 },
        model: "gemini-2.5-pro",
        request_count: 33,
        responded_at_unix_ms: 5000,
        started_at_unix_ms: 1000,
        steps: retained32Steps,
        tool_count: 4,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(legacyTruncated33?.total_tokens).toBeUndefined();
    expect(legacyTruncated33?.input_tokens).toBeUndefined();

    const modernTruncated33 = buildReplyTelemetryFromUsageEvent(
      {
        cumulative_usage: {
          cache_read: 0,
          cache_write: 0,
          input: 1980,
          output: 1320,
        },
        cumulative_usage_source: "usage",
        engine: "gemini",
        final: true,
        granularity: "item",
        last_usage: { cache_read: 0, cache_write: 0, input: 60, output: 40 },
        model: "gemini-2.5-pro",
        request_count: 33,
        responded_at_unix_ms: 5000,
        started_at_unix_ms: 1000,
        steps: retained32Steps,
        tool_count: 4,
        tool_error_count: 0,
        tool_total_ms: 0,
        type: "usage.updated",
      },
      runStatus,
    );
    expect(modernTruncated33?.total_tokens).toBe(3300);
    expect(modernTruncated33?.input_tokens).toBe(1980);
  });

  it("supports interactive Settings select switching across visibility modes and purges both localStorage and volatile store on logout", async () => {
    const remoteMsg = makeMessage({
      id: "msg-remote",
      reply_telemetry: {
        duration_ms: 2100,
        engine: "claude",
        final: true,
        granularity: "delta",
        input_tokens: 400,
        is_local: false,
        model: "Claude Sonnet 4",
        output_tokens: 120,
        total_tokens: 520,
      },
    });
    const localMsg = makeMessage({
      id: "msg-local",
      reply_telemetry: {
        duration_ms: 1800,
        engine: "omlx",
        final: true,
        granularity: "delta",
        input_tokens: 300,
        is_local: true,
        model: "omlx/Qwen3-8B",
        output_tokens: 100,
        tokens_per_second: 92.5,
        total_tokens: 400,
      },
    });
    const liveOnlyMsg = makeMessage({ id: "msg-live-only" });

    upsertMessageReplyTelemetry([
      {
        messageId: liveOnlyMsg.id,
        roomId: "room-1",
        telemetry: {
          duration_ms: 900,
          final: true,
          is_local: true,
          model: "Qwen3-4B",
          run_id: "run-live-logout",
          total_tokens: 210,
        },
      },
    ]);

    render(
      <>
        <ReplyTelemetrySettingsRow />
        <MessageReplyTelemetrySlot message={remoteMsg} />
        <MessageReplyTelemetrySlot message={localMsg} />
        <MessageReplyTelemetrySlot message={liveOnlyMsg} />
      </>,
    );

    expect(await screen.findAllByTestId("reply-telemetry-footer")).toHaveLength(
      3,
    );

    // Interactively switch the Settings <Select> from `always` to `local_only`.
    const selectTrigger = screen.getByRole("combobox", {
      name: "Reply inference stats",
    });
    fireEvent.click(selectTrigger);
    const localOnlyOption = await screen.findByRole("option", {
      name: "Local models only",
    });
    fireEvent.click(localOnlyOption);

    expect(hasReplyTelemetryVisibility()).toBe(true);
    expect(
      window.localStorage.getItem(REPLY_TELEMETRY_VISIBILITY_STORAGE_KEY),
    ).toBe("local_only");
    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(2);
      expect(footers[0]?.textContent).toContain("Qwen3-8B");
      expect(footers[1]?.textContent).toContain("Qwen3-4B");
    });

    // Interactively switch to `hidden` via the Settings <Select>.
    fireEvent.click(selectTrigger);
    const hiddenOption = await screen.findByRole("option", { name: "Hidden" });
    fireEvent.click(hiddenOption);
    await waitFor(() => {
      expect(screen.queryAllByTestId("reply-telemetry-footer")).toHaveLength(0);
    });

    // Switch to `hover` via preference API and verify attribute.
    act(() => {
      writeReplyTelemetryVisibility("hover");
    });
    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(3);
      expect(footers[0]?.getAttribute("data-visibility")).toBe("hover");
    });

    // Logout clears localStorage preference (back to `always`) AND purges the
    // volatile RAM telemetry store so live-only telemetry vanishes immediately.
    act(() => {
      clearLocalAuthenticatedStorage();
    });
    expect(readReplyTelemetryVisibility()).toBe("always");
    expect(hasReplyTelemetryVisibility()).toBe(false);
    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(2);
      expect(
        footers.every((node) => !node.textContent?.includes("Qwen3-4B")),
      ).toBe(true);
    });
  });

  it("supports keyboard Tab navigation, Escape timer cleanup and focus return, ResizeObserver repositioning, and Developer Mode Trace jump", () => {
    const openTraceTarget = vi.fn();
    vi.spyOn(developerModeContext, "useOptionalDeveloperMode").mockReturnValue(
      makeMockDevMode(openTraceTarget),
    );

    const resizeObservers: MockResizeObserver[] = [];
    class MockResizeObserver implements ResizeObserver {
      readonly callback: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.callback = cb;
        resizeObservers.push(this);
      }
      disconnect = vi.fn();
      observe = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    const longModel =
      "localmodels-lib-ultra-long-provider-name/Qwen3-235B-A22B-Instruct-2507-UD-Q4_K_XL-Quantized-Experimental";
    const telemetry: TeamHubMessageReplyTelemetry = {
      cache_hit_ratio: 0.85,
      cache_read_tokens: 1700,
      cache_write_tokens: 120,
      decode_ms: 2100,
      duration_ms: 2500,
      engine: "polystrata",
      final: true,
      granularity: "delta",
      input_tokens: 180,
      is_local: true,
      model: longModel,
      output_tokens: 240,
      reasoning_tokens: 80,
      run_id: "run-trace-99",
      runtime_type: "pi",
      step_count: 1,
      tokens_per_second: 114.3,
      tool_count: 0,
      total_tokens: 2240,
      ttft_ms: 400,
    };
    const msg = makeMessage({
      id: "msg-popover",
      raw_message: "Detailed analysis complete.",
      reply_telemetry: telemetry,
    });

    render(
      <DeveloperModeProvider>
        <ReplyTelemetryFooter
          message={msg}
          telemetry={telemetry}
          visibility="always"
        />
      </DeveloperModeProvider>,
    );

    const modelSegment = document.querySelector(
      '[data-telemetry-segment="model"]',
    );
    expect(modelSegment?.className).toContain("truncate");
    expect(modelSegment?.getAttribute("title")).toBe(longModel);

    // Focus trigger via keyboard opens popover immediately.
    const trigger = screen.getByTestId("reply-telemetry-trigger");
    fireEvent.focus(trigger);
    const popover = screen.getByTestId("reply-telemetry-popover");
    expect(popover.textContent).toContain("180");
    expect(popover.textContent).toContain("240");
    expect(popover.textContent).toContain("80");
    expect(popover.textContent).toContain("1,700");
    expect(popover.textContent).toContain("120");
    expect(popover.textContent).toContain("2,240");
    expect(popover.textContent).toContain("114.3 tok/s");
    expect(popover.textContent).toContain("PolyStrata");
    expect(
      screen.getByTestId("reply-telemetry-locality-badge").textContent,
    ).toContain("Local");

    // Tab forward from trigger moves focus into the portaled Trace button.
    fireEvent.keyDown(trigger, { key: "Tab" });
    const traceButton = screen.getByTestId("reply-telemetry-view-trace");
    expect(document.activeElement).toBe(traceButton);

    // ResizeObserver callback recomputes coordinates when popover height changes.
    expect(resizeObservers.length).toBeGreaterThan(0);
    const containerEl = screen.getByTestId("reply-telemetry-footer");
    vi.spyOn(containerEl, "getBoundingClientRect").mockReturnValue({
      bottom: 780,
      height: 20,
      left: 100,
      right: 300,
      toJSON: () => ({}),
      top: 760,
      width: 200,
      x: 100,
      y: 760,
    });
    vi.spyOn(popover, "getBoundingClientRect").mockReturnValue({
      bottom: 340,
      height: 340,
      left: 100,
      right: 436,
      toJSON: () => ({}),
      top: 0,
      width: 336,
      x: 100,
      y: 0,
    });
    act(() => {
      for (const observer of resizeObservers) {
        observer.callback([], observer);
      }
    });
    // Flipped upward cleanly above trigger (760 - 340 - 6 = 414px).
    expect(popover.style.top).toBe("414px");

    // Pressing Escape while focused inside popover clears hover timers, closes
    // the popover, returns focus to the trigger, and does NOT reopen it!
    fireEvent.mouseEnter(containerEl);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("reply-telemetry-popover")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Click to pin open and jump to Developer Mode Trace.
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("reply-telemetry-view-trace"));
    expect(openTraceTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: "Linger",
        id: "run-trace-99",
        messageId: "msg-popover",
        roomId: "room-1",
        runId: "run-trace-99",
      }),
    );
  });

  it("causes zero extra re-renders on 200 historical rows across 20 live streaming usage ticks", async () => {
    const slotRenderCounts = new Map<string, number>();
    const TrackedSlot = memo(function TrackedSlot({
      message,
    }: {
      readonly message: TeamHubMessage;
    }) {
      slotRenderCounts.set(
        message.id,
        (slotRenderCounts.get(message.id) ?? 0) + 1,
      );
      return <MessageReplyTelemetrySlot message={message} />;
    });

    const historicalMessages = Array.from({ length: 200 }, (_, index) =>
      makeMessage({
        id: `msg-hist-${index}`,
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
      }),
    );
    const liveMessage = makeMessage({ id: "msg-live-stream" });
    const allMessages = [...historicalMessages, liveMessage];

    const makeLiveEvents = (
      tick: number,
    ): readonly TeamHubRuntimePresentationEventRecord[] => [
      {
        event: {
          output_id: "out-live",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "1",
        message_id: liveMessage.id,
        message_room_id: "room-1",
        segment_id: "seg-live",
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
        segment_id: "seg-live",
      },
    ];

    const liveRun = makeRunStatus({
      finished_at: undefined,
      id: "run-status-live",
      run_id: "run-live-stream",
      status: "active",
    });

    const renderScene = (tick: number) => (
      <>
        <ReplyTelemetryCollector
          messages={allMessages}
          roomId="room-1"
          runStatuses={[
            tick === 20 ? { ...liveRun, status: "completed" } : liveRun,
          ]}
          runtimePresentationEventsByRunStatusId={{
            [liveRun.id]: makeLiveEvents(tick),
          }}
        />
        {historicalMessages.map((msg) => (
          <TrackedSlot key={msg.id} message={msg} />
        ))}
        <TrackedSlot message={liveMessage} />
      </>
    );

    const view = render(renderScene(1));
    await waitFor(() => {
      expect(screen.getAllByTestId("reply-telemetry-footer")).toHaveLength(201);
    });

    for (const msg of historicalMessages) {
      expect(slotRenderCounts.get(msg.id)).toBe(1);
    }

    for (let tick = 2; tick <= 20; tick += 1) {
      view.rerender(renderScene(tick));
    }

    let extraHistoricalRenders = 0;
    for (const msg of historicalMessages) {
      extraHistoricalRenders += (slotRenderCounts.get(msg.id) ?? 0) - 1;
    }
    expect(extraHistoricalRenders).toBe(0);

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers[200]?.textContent).toContain("500 tok");
    });
  });

  it("suppresses persisted older message A when same Run emits newer message B, and prevents older out-of-order batches from retracting B", async () => {
    const persistedMsgA = makeMessage({
      created_at: "2026-12-21T10:00:02.000Z",
      id: "msg-persisted-a",
      raw_message: "Earlier reply from run-same.",
      reply_telemetry: {
        duration_ms: 1200,
        engine: "llama.cpp",
        final: true,
        granularity: "delta",
        input_tokens: 70,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 30,
        run_id: "run-same",
        step_count: 1,
        total_tokens: 100,
      },
      room_seq: 1,
    });
    const newerMsgB = makeMessage({
      created_at: "2026-12-21T10:00:05.000Z",
      id: "msg-newer-b",
      raw_message: "Final reply from run-same.",
      room_seq: 2,
    });
    const runSame = makeRunStatus({
      id: "run-status-same",
      run_id: "run-same",
      status: "completed",
    });

    const newerBatchEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          output_id: "out-a",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "2",
        message_id: persistedMsgA.id,
        message_room_id: "room-1",
        segment_id: "seg-1",
      },
      {
        event: {
          output_id: "out-b",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "4",
        message_id: newerMsgB.id,
        message_room_id: "room-1",
        segment_id: "seg-2",
      },
      {
        event: {
          cumulative_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 150,
            output: 60,
          },
          engine: "llama.cpp",
          final: true,
          granularity: "delta",
          is_local: true,
          last_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 80,
            output: 30,
          },
          model: "Qwen3-14B",
          request_count: 2,
          responded_at_unix_ms: 4000,
          started_at_unix_ms: 1000,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          type: "usage.updated",
        },
        event_ordinal: "5",
        segment_id: "seg-2",
      },
    ];

    const view = render(
      <>
        <ReplyTelemetryCollector
          messages={[persistedMsgA, newerMsgB]}
          roomId="room-1"
          runStatuses={[runSame]}
          runtimePresentationEventsByRunStatusId={{
            [runSame.id]: newerBatchEvents,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedMsgA} />
        <MessageReplyTelemetrySlot message={newerMsgB} />
      </>,
    );

    // Persisted message A (100 tok) MUST be suppressed once newer same-Run B (210 tok) arrives.
    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
    });

    // Replaying an older independent batch (ordinal 2 -> A only, or ordinal 1 continuing-only)
    // must NEVER retract B or revert to A!
    const olderBatchPointingToA: readonly TeamHubRuntimePresentationEventRecord[] =
      [
        {
          event: {
            output_id: "out-a",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          },
          event_ordinal: "2",
          message_id: persistedMsgA.id,
          message_room_id: "room-1",
          segment_id: "seg-1",
        },
        {
          event: {
            cumulative_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 70,
              output: 30,
            },
            engine: "llama.cpp",
            final: false,
            granularity: "delta",
            is_local: true,
            last_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 70,
              output: 30,
            },
            model: "Qwen3-14B",
            request_count: 1,
            responded_at_unix_ms: 2200,
            started_at_unix_ms: 1000,
            tool_count: 0,
            tool_error_count: 0,
            tool_total_ms: 0,
            type: "usage.updated",
          },
          event_ordinal: "3",
          segment_id: "seg-1",
        },
      ];

    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[persistedMsgA, newerMsgB]}
          roomId="room-1"
          runStatuses={[runSame]}
          runtimePresentationEventsByRunStatusId={{
            [runSame.id]: olderBatchPointingToA,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedMsgA} />
        <MessageReplyTelemetrySlot message={newerMsgB} />
      </>,
    );

    const olderContinuingOnlyBatch: readonly TeamHubRuntimePresentationEventRecord[] =
      [
        {
          event: {
            continues: true,
            output_id: "out-interim",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          },
          event_ordinal: "1",
          message_id: "msg-interim-0",
          message_room_id: "room-1",
          segment_id: "seg-0",
        },
      ];

    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[persistedMsgA, newerMsgB]}
          roomId="room-1"
          runStatuses={[runSame]}
          runtimePresentationEventsByRunStatusId={{
            [runSame.id]: olderContinuingOnlyBatch,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedMsgA} />
        <MessageReplyTelemetrySlot message={newerMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
    });

    // Regression: a newer output ordinal targeting B paired with an older
    // usage.updated (ordinal 3 = 100 tok) must NEVER downgrade B from 210 tok
    // back to 100 tok.
    const newerOutputWithOlderUsage: readonly TeamHubRuntimePresentationEventRecord[] =
      [
        {
          event: {
            output_id: "out-b-redelivered",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          },
          event_ordinal: "6",
          message_id: newerMsgB.id,
          message_room_id: "room-1",
          segment_id: "seg-2",
        },
        {
          event: {
            cumulative_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 70,
              output: 30,
            },
            engine: "llama.cpp",
            final: false,
            granularity: "delta",
            is_local: true,
            last_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 70,
              output: 30,
            },
            model: "Qwen3-14B",
            request_count: 1,
            responded_at_unix_ms: 2200,
            started_at_unix_ms: 1000,
            tool_count: 0,
            tool_error_count: 0,
            tool_total_ms: 0,
            type: "usage.updated",
          },
          event_ordinal: "3",
          segment_id: "seg-1",
        },
      ];

    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[persistedMsgA, newerMsgB]}
          roomId="room-1"
          runStatuses={[runSame]}
          runtimePresentationEventsByRunStatusId={{
            [runSame.id]: newerOutputWithOlderUsage,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedMsgA} />
        <MessageReplyTelemetrySlot message={newerMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
    });

    // Regression: a missing-page replay where `messages` omits `newerMsgB`
    // (only `[persistedMsgA]` is loaded) MUST NOT retract `newerMsgB` or
    // resurrect `persistedMsgA`.
    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[persistedMsgA]}
          roomId="room-1"
          runStatuses={[runSame]}
          runtimePresentationEventsByRunStatusId={{
            [runSame.id]: newerBatchEvents,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedMsgA} />
        <MessageReplyTelemetrySlot message={newerMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
    });

    // Even when a missing-page replay carries no presentation events yet and
    // only sees persistedMsgA in `messages`, newerMsgB stays bound at 210 tok.
    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[persistedMsgA]}
          roomId="room-1"
          runStatuses={[runSame]}
          runtimePresentationEventsByRunStatusId={{}}
        />
        <MessageReplyTelemetrySlot message={persistedMsgA} />
        <MessageReplyTelemetrySlot message={newerMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
    });
  });

  it("preserves monotonic Run usage (210 tok) when advancing from A to new target B with an older usage snapshot (100 tok)", async () => {
    const msgA = makeMessage({
      id: "msg-advance-a",
      room_seq: 10,
    });
    const msgB = makeMessage({
      id: "msg-advance-b",
      room_seq: 11,
    });
    const runAdv = makeRunStatus({
      id: "run-status-adv",
      run_id: "run-adv",
      status: "completed",
    });

    // First batch: target A (output ordinal 2) with usage ordinal 5 (210 tok).
    const view = render(
      <>
        <ReplyTelemetryCollector
          messages={[msgA, msgB]}
          roomId="room-1"
          runStatuses={[runAdv]}
          runtimePresentationEventsByRunStatusId={{
            [runAdv.id]: [
              {
                event: {
                  output_id: "out-adv-a",
                  output_kind: "message",
                  surface: "room_timeline",
                  type: "presentation.output_created",
                },
                event_ordinal: "2",
                message_id: msgA.id,
                message_room_id: "room-1",
                segment_id: "seg-1",
              },
              {
                event: {
                  cumulative_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 150,
                    output: 60,
                  },
                  engine: "llama.cpp",
                  final: true,
                  granularity: "delta",
                  is_local: true,
                  last_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 150,
                    output: 60,
                  },
                  model: "Qwen3-14B",
                  request_count: 2,
                  responded_at_unix_ms: 4000,
                  started_at_unix_ms: 1000,
                  tool_count: 0,
                  tool_error_count: 0,
                  tool_total_ms: 0,
                  type: "usage.updated",
                },
                event_ordinal: "5",
                segment_id: "seg-2",
              },
            ],
          }}
        />
        <MessageReplyTelemetrySlot message={msgA} />
        <MessageReplyTelemetrySlot message={msgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
    });

    // Second batch: target advances to B (output ordinal 4), paired with an
    // older usage snapshot (usage ordinal 3 = 100 tok). Target B must inherit
    // Run's monotonic 210 tok (never regress to 100 tok) and retract A.
    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[msgA, msgB]}
          roomId="room-1"
          runStatuses={[runAdv]}
          runtimePresentationEventsByRunStatusId={{
            [runAdv.id]: [
              {
                event: {
                  output_id: "out-adv-b",
                  output_kind: "message",
                  surface: "room_timeline",
                  type: "presentation.output_created",
                },
                event_ordinal: "4",
                message_id: msgB.id,
                message_room_id: "room-1",
                segment_id: "seg-2",
              },
              {
                event: {
                  cumulative_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 70,
                    output: 30,
                  },
                  engine: "llama.cpp",
                  final: false,
                  granularity: "delta",
                  is_local: true,
                  last_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 70,
                    output: 30,
                  },
                  model: "Qwen3-14B",
                  request_count: 1,
                  responded_at_unix_ms: 2000,
                  started_at_unix_ms: 1000,
                  tool_count: 0,
                  tool_error_count: 0,
                  tool_total_ms: 0,
                  type: "usage.updated",
                },
                event_ordinal: "3",
                segment_id: "seg-1",
              },
            ],
          }}
        />
        <MessageReplyTelemetrySlot message={msgA} />
        <MessageReplyTelemetrySlot message={msgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
    });
  });

  it("parks missing-page older output A (unknown room_seq) without hiding persisted target B (room_seq=11, 210 tok)", async () => {
    const persistedMsgB = makeMessage({
      created_at: "2026-12-21T10:00:05.000Z",
      id: "msg-persisted-b-11",
      raw_message: "Final persisted reply at seq 11.",
      reply_telemetry: {
        duration_ms: 2400,
        engine: "llama.cpp",
        final: true,
        granularity: "delta",
        input_tokens: 150,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 60,
        run_id: "run-park-1",
        step_count: 2,
        total_tokens: 210,
      },
      room_seq: 11,
    });
    const runPark = makeRunStatus({
      id: "run-status-park-1",
      run_id: "run-park-1",
      status: "completed",
    });

    // Only persisted B (room_seq=11) is in the loaded `messages` page; an older
    // missing-page output A (#2, absent from `messages` -> unknown room_seq)
    // arrives in presentation events. A must be parked and MUST NOT hide B!
    const missingPageOldOutputA: readonly TeamHubRuntimePresentationEventRecord[] =
      [
        {
          event: {
            output_id: "out-missing-a",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          },
          event_ordinal: "2",
          message_id: "msg-missing-a-unknown-seq",
          message_room_id: "room-1",
          segment_id: "seg-1",
        },
        {
          event: {
            cumulative_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 70,
              output: 30,
            },
            engine: "llama.cpp",
            final: false,
            granularity: "delta",
            is_local: true,
            last_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 70,
              output: 30,
            },
            model: "Qwen3-14B",
            request_count: 1,
            responded_at_unix_ms: 1900,
            started_at_unix_ms: 1000,
            tool_count: 0,
            tool_error_count: 0,
            tool_total_ms: 0,
            type: "usage.updated",
          },
          event_ordinal: "3",
          segment_id: "seg-1",
        },
      ];

    const view = render(
      <>
        <ReplyTelemetryCollector
          messages={[persistedMsgB]}
          roomId="room-1"
          runStatuses={[runPark]}
          runtimePresentationEventsByRunStatusId={{
            [runPark.id]: missingPageOldOutputA,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
    });

    // Even if a subsequent render temporarily omits `persistedMsgB` from the
    // collector's `messages` slice while replaying `missingPageOldOutputA`, the
    // store must still park A and never hide persisted B (seq 11).
    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[]}
          roomId="room-1"
          runStatuses={[runPark]}
          runtimePresentationEventsByRunStatusId={{
            [runPark.id]: missingPageOldOutputA,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
    });

    // Reverse arrival order: missing-page output A arrives first while messages
    // are still empty, then persisted B (seq 11, 210 tok) loads, and finally a
    // newer live usage snapshot (250 tok) arrives — B must be promoted active
    // (A parked) and receive the 250 tok update without ever being hidden.
    view.unmount();
    purgeMessageReplyTelemetry();
    const viewReverse = render(
      <>
        <ReplyTelemetryCollector
          messages={[]}
          roomId="room-1"
          runStatuses={[runPark]}
          runtimePresentationEventsByRunStatusId={{
            [runPark.id]: missingPageOldOutputA,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
    });

    viewReverse.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[persistedMsgB]}
          roomId="room-1"
          runStatuses={[runPark]}
          runtimePresentationEventsByRunStatusId={{
            [runPark.id]: [
              ...missingPageOldOutputA,
              {
                event: {
                  cumulative_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 170,
                    output: 80,
                  },
                  engine: "llama.cpp",
                  final: true,
                  granularity: "delta",
                  is_local: true,
                  last_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 170,
                    output: 80,
                  },
                  model: "Qwen3-14B",
                  request_count: 2,
                  responded_at_unix_ms: 2800,
                  started_at_unix_ms: 1000,
                  tool_count: 0,
                  tool_error_count: 0,
                  tool_total_ms: 0,
                  type: "usage.updated",
                },
                event_ordinal: "5",
                segment_id: "seg-2",
              },
            ],
          }}
        />
        <MessageReplyTelemetrySlot message={persistedMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("250 tok");
    });
  });

  it("initializes Run usage baseline from persisted A (210 tok) so switching to new target B never regresses to 100 tok", async () => {
    const persistedMsgA = makeMessage({
      created_at: "2026-12-21T10:00:02.000Z",
      id: "msg-persisted-base-a",
      raw_message: "Persisted reply A at seq 10.",
      reply_telemetry: {
        duration_ms: 2400,
        engine: "llama.cpp",
        final: true,
        granularity: "delta",
        input_tokens: 150,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 60,
        run_id: "run-persisted-base",
        step_count: 2,
        total_tokens: 210,
      },
      room_seq: 10,
    });
    const newMsgB = makeMessage({
      created_at: "2026-12-21T10:00:06.000Z",
      id: "msg-persisted-base-b",
      raw_message: "New target B at seq 11.",
      room_seq: 11,
    });
    const runBase = makeRunStatus({
      id: "run-status-persisted-base",
      run_id: "run-persisted-base",
      status: "completed",
    });

    // Pass 1: ONLY persisted A (210 tok) is loaded, with no live runStatuses yet.
    const view = render(
      <>
        <ReplyTelemetryCollector
          messages={[persistedMsgA]}
          roomId="room-1"
          runStatuses={[]}
          runtimePresentationEventsByRunStatusId={{}}
        />
        <MessageReplyTelemetrySlot message={persistedMsgA} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
    });

    // Pass 2: Same Run switches target to B (seq 11, output ordinal 4) paired
    // with an older/smaller usage.updated (100 tok, step_count 1, ordinal 3).
    // A must be suppressed and B must inherit the 210 tok baseline (never 100).
    view.rerender(
      <>
        <ReplyTelemetryCollector
          messages={[persistedMsgA, newMsgB]}
          roomId="room-1"
          runStatuses={[runBase]}
          runtimePresentationEventsByRunStatusId={{
            [runBase.id]: [
              {
                event: {
                  output_id: "out-base-b",
                  output_kind: "message",
                  surface: "room_timeline",
                  type: "presentation.output_created",
                },
                event_ordinal: "4",
                message_id: newMsgB.id,
                message_room_id: "room-1",
                segment_id: "seg-2",
              },
              {
                event: {
                  cumulative_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 70,
                    output: 30,
                  },
                  engine: "llama.cpp",
                  final: false,
                  granularity: "delta",
                  is_local: true,
                  last_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 70,
                    output: 30,
                  },
                  model: "Qwen3-14B",
                  request_count: 1,
                  responded_at_unix_ms: 1900,
                  started_at_unix_ms: 1000,
                  tool_count: 0,
                  tool_error_count: 0,
                  tool_total_ms: 0,
                  type: "usage.updated",
                },
                event_ordinal: "3",
                segment_id: "seg-1",
              },
            ],
          }}
        />
        <MessageReplyTelemetrySlot message={persistedMsgA} />
        <MessageReplyTelemetrySlot message={newMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
    });
  });

  it("cancels pending 180ms hover open timer when Escape is pressed before the popover opens", () => {
    vi.useFakeTimers();
    try {
      const telemetry: TeamHubMessageReplyTelemetry = {
        duration_ms: 1500,
        engine: "llama.cpp",
        final: true,
        granularity: "delta",
        input_tokens: 100,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 50,
        tokens_per_second: 80,
        total_tokens: 150,
      };
      const msg = makeMessage({
        id: "msg-hover-esc",
        reply_telemetry: telemetry,
      });

      render(
        <ReplyTelemetryFooter
          message={msg}
          telemetry={telemetry}
          visibility="always"
        />,
      );

      const containerEl = screen.getByTestId("reply-telemetry-footer");
      fireEvent.mouseEnter(containerEl);
      act(() => {
        vi.advanceTimersByTime(80);
      });
      expect(screen.queryByTestId("reply-telemetry-popover")).toBeNull();

      // Press Escape during the 180ms delay window -> cancels pending timer.
      fireEvent.keyDown(document, { key: "Escape" });

      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(screen.queryByTestId("reply-telemetry-popover")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("seeds persisted Run baseline when runStatuses is empty so A=210 leaving the page still protects live B#4 + usage#3=100", async () => {
    const persistedMsgA = makeMessage({
      created_at: "2026-12-21T10:00:02.000Z",
      id: "msg-r5-persisted-a",
      raw_message: "Persisted reply A at seq 10.",
      reply_telemetry: {
        duration_ms: 2400,
        engine: "llama.cpp",
        final: true,
        granularity: "delta",
        input_tokens: 150,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 60,
        run_id: "run-r5-seed-empty-statuses",
        step_count: 2,
        total_tokens: 210,
      },
      room_seq: 10,
    });
    const liveMsgB = makeMessage({
      created_at: "2026-12-21T10:00:06.000Z",
      id: "msg-r5-live-b",
      raw_message: "New reply B at seq 11 after A leaves the page.",
      room_seq: 11,
    });
    const runStatus = makeRunStatus({
      id: "run-status-r5-seed",
      run_id: "run-r5-seed-empty-statuses",
      status: "completed",
    });

    // Pass 1: Mirrors RoomChatTimelineSection when runStatuses=[] —
    // ReplyTelemetryCollector is NOT mounted, ONLY ReplyTelemetryPersistedBaselineSync is.
    const view = render(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[persistedMsgA]}
          roomId="room-1"
        />
        <MessageReplyTelemetrySlot message={persistedMsgA} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
    });

    // Pass 2: A scrolls off-page (`messages=[liveMsgB]`), runStatuses becomes
    // non-empty and ReplyTelemetryCollector mounts with B#4 + stale usage#3=100.
    // B must keep the seeded 210 tok floor instead of dropping to 100 tok.
    view.rerender(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[liveMsgB]}
          roomId="room-1"
        />
        <ReplyTelemetryCollector
          messages={[liveMsgB]}
          roomId="room-1"
          runStatuses={[runStatus]}
          runtimePresentationEventsByRunStatusId={{
            [runStatus.id]: [
              {
                event: {
                  output_id: "out-r5-b",
                  output_kind: "message",
                  surface: "room_timeline",
                  type: "presentation.output_created",
                },
                event_ordinal: "4",
                message_id: liveMsgB.id,
                message_room_id: "room-1",
                segment_id: "seg-2",
              },
              {
                event: {
                  cumulative_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 70,
                    output: 30,
                  },
                  cumulative_usage_source: "usage",
                  engine: "llama.cpp",
                  final: false,
                  granularity: "delta",
                  is_local: true,
                  last_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 70,
                    output: 30,
                  },
                  model: "Qwen3-14B",
                  request_count: 1,
                  responded_at_unix_ms: 1900,
                  started_at_unix_ms: 1000,
                  tool_count: 0,
                  tool_error_count: 0,
                  tool_total_ms: 0,
                  type: "usage.updated",
                },
                event_ordinal: "3",
                segment_id: "seg-1",
              },
            ],
          }}
        />
        <MessageReplyTelemetrySlot message={liveMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
    });
  });

  it("merges late non-final persisted B=210 after A#2 + 100#3 so Run transitioning to completed never regresses B to 100 tok", async () => {
    const persistedNonFinalB = makeMessage({
      created_at: "2026-12-21T10:00:05.000Z",
      id: "msg-r5-late-b",
      raw_message: "Persisted non-final B at seq 11.",
      reply_telemetry: {
        duration_ms: 2100,
        engine: "llama.cpp",
        final: false,
        granularity: "delta",
        input_tokens: 150,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 60,
        run_id: "run-r5-late-baseline",
        step_count: 2,
        total_tokens: 210,
      },
      room_seq: 11,
    });
    const activeRun = makeRunStatus({
      finished_at: undefined,
      id: "run-status-r5-late",
      run_id: "run-r5-late-baseline",
      status: "active",
    });
    const completedRun = makeRunStatus({
      id: "run-status-r5-late",
      run_id: "run-r5-late-baseline",
      status: "completed",
    });
    const missingPageAAndUsage100: readonly TeamHubRuntimePresentationEventRecord[] =
      [
        {
          event: {
            output_id: "out-r5-missing-a",
            output_kind: "message",
            surface: "room_timeline",
            type: "presentation.output_created",
          },
          event_ordinal: "2",
          message_id: "msg-r5-missing-a",
          message_room_id: "room-1",
          segment_id: "seg-1",
        },
        {
          event: {
            cumulative_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 70,
              output: 30,
            },
            cumulative_usage_source: "usage",
            engine: "llama.cpp",
            final: false,
            granularity: "delta",
            is_local: true,
            last_usage: {
              cache_read: 0,
              cache_write: 0,
              input: 70,
              output: 30,
            },
            model: "Qwen3-14B",
            request_count: 1,
            responded_at_unix_ms: 1800,
            started_at_unix_ms: 1000,
            tool_count: 0,
            tool_error_count: 0,
            tool_total_ms: 0,
            type: "usage.updated",
          },
          event_ordinal: "3",
          segment_id: "seg-1",
        },
      ];

    // Step 1: Missing-page A#2 + live 100#3 arrive BEFORE persisted B loads.
    const view = render(
      <>
        <ReplyTelemetryPersistedBaselineSync messages={[]} roomId="room-1" />
        <ReplyTelemetryCollector
          messages={[]}
          roomId="room-1"
          runStatuses={[activeRun]}
          runtimePresentationEventsByRunStatusId={{
            [activeRun.id]: missingPageAAndUsage100,
          }}
        />
      </>,
    );

    // Step 2: Late non-final persisted B (seq 11, 210 tok) loads while live
    // stream still only holds A#2 + 100#3.
    view.rerender(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[persistedNonFinalB]}
          roomId="room-1"
        />
        <ReplyTelemetryCollector
          messages={[persistedNonFinalB]}
          roomId="room-1"
          runStatuses={[activeRun]}
          runtimePresentationEventsByRunStatusId={{
            [activeRun.id]: missingPageAAndUsage100,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedNonFinalB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
    });

    // Step 3: Run transitions to `completed`, promoting usage#3=100 to final=true.
    // B MUST stay at 210 tok (never regress to 100 tok) and stop showing updating.
    view.rerender(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[persistedNonFinalB]}
          roomId="room-1"
        />
        <ReplyTelemetryCollector
          messages={[persistedNonFinalB]}
          roomId="room-1"
          runStatuses={[completedRun]}
          runtimePresentationEventsByRunStatusId={{
            [completedRun.id]: missingPageAAndUsage100,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedNonFinalB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
      expect(screen.queryByTestId("reply-telemetry-updating")).toBeNull();
    });

    // Step 4: When a genuinely newer live usage#5 (260 tok, final=true) arrives,
    // B advances monotonically to 260 tok.
    view.rerender(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[persistedNonFinalB]}
          roomId="room-1"
        />
        <ReplyTelemetryCollector
          messages={[persistedNonFinalB]}
          roomId="room-1"
          runStatuses={[completedRun]}
          runtimePresentationEventsByRunStatusId={{
            [completedRun.id]: [
              ...missingPageAAndUsage100,
              {
                event: {
                  cumulative_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 180,
                    output: 80,
                  },
                  cumulative_usage_source: "usage",
                  engine: "llama.cpp",
                  final: true,
                  granularity: "delta",
                  is_local: true,
                  last_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 180,
                    output: 80,
                  },
                  model: "Qwen3-14B",
                  request_count: 2,
                  responded_at_unix_ms: 2900,
                  started_at_unix_ms: 1000,
                  tool_count: 0,
                  tool_error_count: 0,
                  tool_total_ms: 0,
                  type: "usage.updated",
                },
                event_ordinal: "5",
                segment_id: "seg-2",
              },
            ],
          }}
        />
        <MessageReplyTelemetrySlot message={persistedNonFinalB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("260 tok");
    });
  });

  it("protects persisted 210 tok baseline regardless of omitted step_count or 1 vs 2 step_count across off-page switch and late completion", async () => {
    // Subcase A: Persisted A=210 legally omits step_count (Go fallback) while
    // live B carries step_count=2 with only 100 tok — B must stay at 210 tok.
    const persistedFallbackA = makeMessage({
      created_at: "2026-12-21T10:00:02.000Z",
      id: "msg-r6-fallback-a",
      raw_message: "Persisted fallback reply A (no step_count).",
      reply_telemetry: {
        duration_ms: 2400,
        engine: "llama.cpp",
        final: true,
        input_tokens: 150,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 60,
        run_id: "run-r6-no-step-count",
        total_tokens: 210,
      },
      room_seq: 10,
    });
    const liveSwitchB = makeMessage({
      created_at: "2026-12-21T10:00:06.000Z",
      id: "msg-r6-fallback-b",
      raw_message: "Live B after fallback A left page.",
      room_seq: 11,
    });
    const completedRunA = makeRunStatus({
      id: "run-status-r6-no-step",
      run_id: "run-r6-no-step-count",
      status: "completed",
    });

    const viewA = render(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[persistedFallbackA]}
          roomId="room-1"
        />
        <MessageReplyTelemetrySlot message={persistedFallbackA} />
      </>,
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("reply-telemetry-footer").textContent,
      ).toContain("210 tok");
    });

    viewA.rerender(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[liveSwitchB]}
          roomId="room-1"
        />
        <ReplyTelemetryCollector
          messages={[liveSwitchB]}
          roomId="room-1"
          runStatuses={[completedRunA]}
          runtimePresentationEventsByRunStatusId={{
            [completedRunA.id]: [
              {
                event: {
                  output_id: "out-r6-b",
                  output_kind: "message",
                  surface: "room_timeline",
                  type: "presentation.output_created",
                },
                event_ordinal: "4",
                message_id: liveSwitchB.id,
                message_room_id: "room-1",
                segment_id: "seg-2",
              },
              {
                event: {
                  cumulative_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 70,
                    output: 30,
                  },
                  cumulative_usage_source: "usage",
                  engine: "llama.cpp",
                  final: true,
                  granularity: "delta",
                  is_local: true,
                  last_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 70,
                    output: 30,
                  },
                  model: "Qwen3-14B",
                  request_count: 2,
                  responded_at_unix_ms: 1900,
                  started_at_unix_ms: 1000,
                  tool_count: 0,
                  tool_error_count: 0,
                  tool_total_ms: 0,
                  type: "usage.updated",
                },
                event_ordinal: "3",
                segment_id: "seg-1",
              },
            ],
          }}
        />
        <MessageReplyTelemetrySlot message={liveSwitchB} />
      </>,
    );
    await waitFor(() => {
      const text = screen.getByTestId("reply-telemetry-footer").textContent;
      expect(text).toContain("210 tok");
      expect(text).not.toContain("100 tok");
    });
    viewA.unmount();
    purgeMessageReplyTelemetry();

    // Subcase B: Late non-final persisted B (step_count=1, 210 tok) vs live
    // usage#3 (step_count=2, 100 tok) promoted on completed — B must stay 210 tok.
    const persistedStep1B = makeMessage({
      created_at: "2026-12-21T10:00:05.000Z",
      id: "msg-r6-step1-b",
      raw_message: "Late non-final persisted B with step_count=1.",
      reply_telemetry: {
        duration_ms: 2200,
        engine: "llama.cpp",
        final: false,
        granularity: "delta",
        input_tokens: 150,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 60,
        run_id: "run-r6-step-1-vs-2",
        step_count: 1,
        total_tokens: 210,
      },
      room_seq: 11,
    });
    const activeRunB = makeRunStatus({
      finished_at: undefined,
      id: "run-status-r6-step12",
      run_id: "run-r6-step-1-vs-2",
      status: "active",
    });
    const completedRunB = makeRunStatus({
      id: "run-status-r6-step12",
      run_id: "run-r6-step-1-vs-2",
      status: "completed",
    });
    const step2LiveEvents: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          output_id: "out-r6-step12-a",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "2",
        message_id: "msg-r6-missing-a",
        message_room_id: "room-1",
        segment_id: "seg-1",
      },
      {
        event: {
          cumulative_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 70,
            output: 30,
          },
          cumulative_usage_source: "usage",
          engine: "llama.cpp",
          final: false,
          granularity: "delta",
          is_local: true,
          last_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 70,
            output: 30,
          },
          model: "Qwen3-14B",
          request_count: 2,
          responded_at_unix_ms: 1800,
          started_at_unix_ms: 1000,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          type: "usage.updated",
        },
        event_ordinal: "3",
        segment_id: "seg-1",
      },
    ];

    const viewB = render(
      <>
        <ReplyTelemetryPersistedBaselineSync messages={[]} roomId="room-1" />
        <ReplyTelemetryCollector
          messages={[]}
          roomId="room-1"
          runStatuses={[activeRunB]}
          runtimePresentationEventsByRunStatusId={{
            [activeRunB.id]: step2LiveEvents,
          }}
        />
      </>,
    );

    viewB.rerender(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[persistedStep1B]}
          roomId="room-1"
        />
        <ReplyTelemetryCollector
          messages={[persistedStep1B]}
          roomId="room-1"
          runStatuses={[completedRunB]}
          runtimePresentationEventsByRunStatusId={{
            [completedRunB.id]: step2LiveEvents,
          }}
        />
        <MessageReplyTelemetrySlot message={persistedStep1B} />
      </>,
    );

    await waitFor(() => {
      const text = screen.getByTestId("reply-telemetry-footer").textContent;
      expect(text).toContain("210 tok");
      expect(text).not.toContain("100 tok");
      expect(screen.queryByTestId("reply-telemetry-updating")).toBeNull();
    });
  });

  it("preserves raw live #3=100 ordinal when A and newer persisted B=210 share the page so older #1=300 cannot overwrite 210", async () => {
    const msgA = makeMessage({
      created_at: "2026-12-21T10:00:02.000Z",
      id: "msg-r6-samepage-a",
      raw_message: "Earlier reply A on same page.",
      room_seq: 10,
    });
    const persistedMsgB = makeMessage({
      created_at: "2026-12-21T10:00:05.000Z",
      id: "msg-r6-samepage-b",
      raw_message: "Newer persisted reply B on same page.",
      reply_telemetry: {
        duration_ms: 2100,
        engine: "llama.cpp",
        final: false,
        granularity: "delta",
        input_tokens: 150,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 60,
        run_id: "run-r6-samepage-ordinal",
        step_count: 2,
        total_tokens: 210,
      },
      room_seq: 11,
    });
    const activeRun = makeRunStatus({
      finished_at: undefined,
      id: "run-status-r6-samepage",
      run_id: "run-r6-samepage-ordinal",
      status: "active",
    });
    const completedRun = makeRunStatus({
      id: "run-status-r6-samepage",
      run_id: "run-r6-samepage-ordinal",
      status: "completed",
    });

    const batchWithLive3: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        event: {
          output_id: "out-r6-sp-a",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "2",
        message_id: msgA.id,
        message_room_id: "room-1",
        segment_id: "seg-1",
      },
      {
        event: {
          cumulative_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 70,
            output: 30,
          },
          cumulative_usage_source: "usage",
          engine: "llama.cpp",
          final: false,
          granularity: "delta",
          is_local: true,
          last_usage: {
            cache_read: 0,
            cache_write: 0,
            input: 70,
            output: 30,
          },
          model: "Qwen3-14B",
          request_count: 1,
          responded_at_unix_ms: 1800,
          started_at_unix_ms: 1000,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          type: "usage.updated",
        },
        event_ordinal: "3",
        segment_id: "seg-1",
      },
    ];

    // Step 1: A and newer persisted B (seq 11, 210 tok) are both on-page while
    // live stream holds output A#2 + usage#3=100. Collector must forward raw
    // live #3=100 & ordinal 3n intact to the store while B displays 210 tok.
    const view = render(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[msgA, persistedMsgB]}
          roomId="room-1"
        />
        <ReplyTelemetryCollector
          messages={[msgA, persistedMsgB]}
          roomId="room-1"
          runStatuses={[activeRun]}
          runtimePresentationEventsByRunStatusId={{
            [activeRun.id]: batchWithLive3,
          }}
        />
        <MessageReplyTelemetrySlot message={msgA} />
        <MessageReplyTelemetrySlot message={persistedMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
    });

    // Step 2: Run completes (keeping live #3=100 at ordinal 3n, never recording
    // persisted 210 as live #3), AND a stale out-of-order replay arrives with
    // older usage#1=300 tok. Ordinal 1n < 3n MUST be rejected so B stays 210 tok.
    view.rerender(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[msgA, persistedMsgB]}
          roomId="room-1"
        />
        <ReplyTelemetryCollector
          messages={[msgA, persistedMsgB]}
          roomId="room-1"
          runStatuses={[completedRun]}
          runtimePresentationEventsByRunStatusId={{
            [completedRun.id]: [
              {
                event: {
                  output_id: "out-r6-sp-a",
                  output_kind: "message",
                  surface: "room_timeline",
                  type: "presentation.output_created",
                },
                event_ordinal: "2",
                message_id: msgA.id,
                message_room_id: "room-1",
                segment_id: "seg-1",
              },
              {
                event: {
                  cumulative_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 200,
                    output: 100,
                  },
                  cumulative_usage_source: "usage",
                  engine: "llama.cpp",
                  final: true,
                  granularity: "delta",
                  is_local: true,
                  last_usage: {
                    cache_read: 0,
                    cache_write: 0,
                    input: 200,
                    output: 100,
                  },
                  model: "Qwen3-14B",
                  request_count: 1,
                  responded_at_unix_ms: 1600,
                  started_at_unix_ms: 1000,
                  tool_count: 0,
                  tool_error_count: 0,
                  tool_total_ms: 0,
                  type: "usage.updated",
                },
                event_ordinal: "1",
                segment_id: "seg-1",
              },
            ],
          }}
        />
        <MessageReplyTelemetrySlot message={msgA} />
        <MessageReplyTelemetrySlot message={persistedMsgB} />
      </>,
    );

    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(1);
      expect(footers[0]?.textContent).toContain("210 tok");
      expect(footers[0]?.textContent).not.toContain("300 tok");
      expect(footers[0]?.textContent).not.toContain("100 tok");
      expect(screen.queryByTestId("reply-telemetry-updating")).toBeNull();
    });

    // Step 3: Even when a Run reaches `completed` with zero usage.updated events
    // on a separate non-final persisted message, `runFinal` latches and clears
    // Updating… immediately.
    view.unmount();
    purgeMessageReplyTelemetry();

    const nonFinalPersistedOnly = makeMessage({
      created_at: "2026-12-21T10:00:05.000Z",
      id: "msg-r7-no-usage-final",
      raw_message: "Persisted non-final reply with no usage events.",
      reply_telemetry: {
        duration_ms: 2100,
        engine: "llama.cpp",
        final: false,
        granularity: "delta",
        input_tokens: 150,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 60,
        run_id: "run-r7-no-usage-final",
        step_count: 1,
        total_tokens: 210,
      },
      room_seq: 12,
    });
    const activeNoUsage = makeRunStatus({
      finished_at: undefined,
      id: "run-status-r7-no-usage",
      run_id: "run-r7-no-usage-final",
      status: "active",
    });
    const completedNoUsage = makeRunStatus({
      id: "run-status-r7-no-usage",
      run_id: "run-r7-no-usage-final",
      status: "completed",
    });

    const viewNoUsage = render(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[nonFinalPersistedOnly]}
          roomId="room-1"
        />
        <ReplyTelemetryCollector
          messages={[nonFinalPersistedOnly]}
          roomId="room-1"
          runStatuses={[activeNoUsage]}
          runtimePresentationEventsByRunStatusId={{}}
        />
        <MessageReplyTelemetrySlot message={nonFinalPersistedOnly} />
      </>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("reply-telemetry-footer").textContent,
      ).toContain("210 tok");
      expect(screen.getByTestId("reply-telemetry-updating")).toBeTruthy();
    });

    viewNoUsage.rerender(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[nonFinalPersistedOnly]}
          roomId="room-1"
        />
        <ReplyTelemetryCollector
          messages={[nonFinalPersistedOnly]}
          roomId="room-1"
          runStatuses={[completedNoUsage]}
          runtimePresentationEventsByRunStatusId={{}}
        />
        <MessageReplyTelemetrySlot message={nonFinalPersistedOnly} />
      </>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("reply-telemetry-footer").textContent,
      ).toContain("210 tok");
      expect(screen.queryByTestId("reply-telemetry-updating")).toBeNull();
    });
  });

  it("displays merged 210 tok Run baseline on persisted B=100 (2 steps) even when runStatuses is empty after persisted A=210 (no step_count) leaves page", async () => {
    const persistedA = makeMessage({
      created_at: "2026-12-21T10:00:02.000Z",
      id: "msg-r7-empty-rs-a",
      raw_message: "Persisted fallback A=210 without step_count.",
      reply_telemetry: {
        duration_ms: 2400,
        engine: "llama.cpp",
        final: true,
        input_tokens: 150,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 60,
        run_id: "run-r7-empty-rs-baseline",
        total_tokens: 210,
      },
      room_seq: 10,
    });
    const persistedB = makeMessage({
      created_at: "2026-12-21T10:00:06.000Z",
      id: "msg-r7-empty-rs-b",
      raw_message: "Persisted B=100 (2 steps) after A scrolls off-page.",
      reply_telemetry: {
        duration_ms: 1900,
        engine: "llama.cpp",
        final: true,
        granularity: "delta",
        input_tokens: 70,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 30,
        run_id: "run-r7-empty-rs-baseline",
        step_count: 2,
        total_tokens: 100,
      },
      room_seq: 11,
    });

    // Pass 1: runStatuses=[] — only ReplyTelemetryPersistedBaselineSync mounts with A=210.
    const view = render(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[persistedA]}
          roomId="room-1"
        />
        <MessageReplyTelemetrySlot message={persistedA} />
      </>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("reply-telemetry-footer").textContent,
      ).toContain("210 tok");
    });

    // Pass 2: Still runStatuses=[] — A leaves the page and persisted B=100 loads.
    // MessageReplyTelemetrySlot must subscribe to the Run baseline and display 210 tok.
    view.rerender(
      <>
        <ReplyTelemetryPersistedBaselineSync
          messages={[persistedB]}
          roomId="room-1"
        />
        <MessageReplyTelemetrySlot message={persistedB} />
      </>,
    );

    await waitFor(() => {
      const text = screen.getByTestId("reply-telemetry-footer").textContent;
      expect(text).toContain("210 tok");
      expect(text).not.toContain("100 tok");
    });
  });
});
