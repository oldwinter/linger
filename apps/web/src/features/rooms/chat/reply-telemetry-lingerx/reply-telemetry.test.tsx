// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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
    window.localStorage.clear();
    clearReplyTelemetryVisibility();
    purgeMessageReplyTelemetry();
  });

  it("formats single-step local and multi-step Agent summaries with professional units in EN and zh-CN", async () => {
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
      output_tokens: 284,
      step_count: 1,
      tokens_per_second: 86.4,
      tool_count: 0,
      total_tokens: 1284,
      ttft_ms: 400,
    };

    await setLanguage("en");
    const enSingle = buildReplyTelemetrySegments(
      localSingle,
      translate,
      "en",
    ).map((s) => s.text);
    expect(enSingle.join(" · ")).toBe(
      "1,284 tok · 3.2s (TTFT 0.4s) · 86.4 tok/s · Cache 82% · Qwen3-14B",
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
      `1,284 tok · 3.2s (TTFT 0.4s) · 86.4 tok/s · ${zhCache82} · Qwen3-14B`,
    );

    const cloudMulti: TeamHubMessageReplyTelemetry = {
      cache_hit_ratio: 0.76,
      cache_read_tokens: 4120,
      duration_ms: 42500,
      engine: "claude",
      final: true,
      granularity: "delta",
      input_tokens: 2060,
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
    await setLanguage("en");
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

  it("closes the message.created to usage.updated(final) race window and attributes multi-message runs only to the final reply", async () => {
    const interimMsg = makeMessage({
      continues: true,
      created_at: "2026-12-21T10:00:02.000Z",
      id: "msg-interim",
      raw_message: "Working on it…",
    });
    const finalMsg = makeMessage({
      created_at: "2026-12-21T10:00:05.000Z",
      id: "msg-final",
      raw_message: "Done.",
    });
    const runStatus = makeRunStatus();
    const events: readonly TeamHubRuntimePresentationEventRecord[] = [
      {
        created_at: "2026-12-21T10:00:02.000Z",
        event: {
          output_id: "out-1",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "1",
        message_id: interimMsg.id,
        segment_id: "seg-1",
      },
      {
        created_at: "2026-12-21T10:00:05.000Z",
        event: {
          output_id: "out-2",
          output_kind: "message",
          surface: "room_timeline",
          type: "presentation.output_created",
        },
        event_ordinal: "2",
        message_id: finalMsg.id,
        segment_id: "seg-1",
      },
      {
        created_at: "2026-12-21T10:00:06.000Z",
        event: {
          cumulative_kv_hit_ratio: 0.82,
          cumulative_usage: {
            cache_read: 820,
            cache_write: 0,
            input: 180,
            output: 284,
          },
          decode_ms: 2800,
          engine: "llama.cpp",
          final: true,
          first_item_at_unix_ms: 1400,
          granularity: "delta",
          is_local: true,
          last_usage: {
            cache_read: 820,
            cache_write: 0,
            input: 180,
            output: 284,
          },
          model: "localmodels-lib-qwen/Qwen3-14B",
          request_count: 1,
          responded_at_unix_ms: 4200,
          started_at_unix_ms: 1000,
          tokens_per_second: 86.4,
          tool_count: 0,
          tool_error_count: 0,
          tool_total_ms: 0,
          type: "usage.updated",
        },
        event_ordinal: "3",
        segment_id: "seg-1",
      },
    ];

    const derived = deriveRoomReplyTelemetry({
      messages: [interimMsg, finalMsg],
      roomId: "room-1",
      runStatuses: [runStatus],
      runtimePresentationEventsByRunStatusId: { [runStatus.id]: events },
    });
    expect(derived).toHaveLength(1);
    expect(derived[0]?.messageId).toBe(finalMsg.id);
    expect(derived[0]?.telemetry.tokens_per_second).toBe(86.4);

    // Mount slot before collector populates live telemetry (message.created arrived first).
    render(
      <>
        <ReplyTelemetryCollector
          messages={[interimMsg, finalMsg]}
          roomId="room-1"
          runStatuses={[runStatus]}
          runtimePresentationEventsByRunStatusId={{ [runStatus.id]: events }}
        />
        <MessageReplyTelemetrySlot message={interimMsg} />
        <MessageReplyTelemetrySlot message={finalMsg} />
      </>,
    );

    const footer = await screen.findByTestId("reply-telemetry-footer");
    expect(footer.textContent).toContain("1,284 tok");
    expect(footer.textContent).toContain("86.4 tok/s");
    expect(footer.textContent).toContain("Cache 82%");
    expect(screen.getAllByTestId("reply-telemetry-footer")).toHaveLength(1);

    // Merge semantics: final live wins over partial persisted; final persisted beats partial live.
    expect(
      mergeReplyTelemetry(
        { final: false, step_count: 1, total_tokens: 500 },
        { final: true, step_count: 2, total_tokens: 1200 },
      )?.total_tokens,
    ).toBe(1200);
    expect(
      mergeReplyTelemetry(
        { final: true, step_count: 2, total_tokens: 1200 },
        { final: false, step_count: 1, total_tokens: 500 },
      )?.total_tokens,
    ).toBe(1200);
  });

  it("supports always / local_only / hover / hidden visibility preferences, settings switch, and logout cleanup", async () => {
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

    const { rerender } = render(
      <>
        <MessageReplyTelemetrySlot message={remoteMsg} />
        <MessageReplyTelemetrySlot message={localMsg} />
      </>,
    );

    expect(await screen.findAllByTestId("reply-telemetry-footer")).toHaveLength(
      2,
    );

    // Switch to local_only -> only local model message remains.
    act(() => {
      writeReplyTelemetryVisibility("local_only");
    });
    expect(hasReplyTelemetryVisibility()).toBe(true);
    expect(
      window.localStorage.getItem(REPLY_TELEMETRY_VISIBILITY_STORAGE_KEY),
    ).toBe("local_only");
    await waitFor(() => {
      expect(screen.getAllByTestId("reply-telemetry-footer")).toHaveLength(1);
    });
    expect(screen.getByTestId("reply-telemetry-footer").textContent).toContain(
      "Qwen3-8B",
    );

    // Switch to hover -> both render with hover visibility attribute.
    act(() => {
      writeReplyTelemetryVisibility("hover");
    });
    await waitFor(() => {
      const footers = screen.getAllByTestId("reply-telemetry-footer");
      expect(footers).toHaveLength(2);
      expect(footers[0]?.getAttribute("data-visibility")).toBe("hover");
    });

    // Switch to hidden -> none render.
    act(() => {
      writeReplyTelemetryVisibility("hidden");
    });
    await waitFor(() => {
      expect(screen.queryAllByTestId("reply-telemetry-footer")).toHaveLength(0);
    });

    // Logout cleanup resets visibility back to default `always` and purges volatile store.
    upsertMessageReplyTelemetry([
      {
        messageId: "msg-live-only",
        roomId: "room-1",
        telemetry: { total_tokens: 42 },
      },
    ]);
    act(() => {
      clearLocalAuthenticatedStorage();
    });
    expect(readReplyTelemetryVisibility()).toBe("always");
    expect(hasReplyTelemetryVisibility()).toBe(false);

    rerender(<ReplyTelemetrySettingsRow />);
    expect(screen.getByTestId("reply-telemetry-setting-row")).toBeTruthy();
  });

  it("opens the detail popover with full breakdown, truncates long model names, and jumps to Developer Mode Trace", () => {
    const openTraceTarget = vi.fn();
    vi.spyOn(developerModeContext, "useOptionalDeveloperMode").mockReturnValue({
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
    });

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

    fireEvent.click(screen.getByTestId("reply-telemetry-trigger"));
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

    // Escape closes the popover cleanly.
    fireEvent.click(screen.getByTestId("reply-telemetry-trigger"));
    expect(screen.getByTestId("reply-telemetry-popover")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("reply-telemetry-popover")).toBeNull();
  });
});
