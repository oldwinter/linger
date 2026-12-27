import { formatRunReceipt } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ChannelProvider,
  InboundChannelMessage,
} from "../../src/channels/adapter.js";
import { parseRunCommand } from "../../src/channels/inbound-commands-lingerx.js";
import {
  handleInboundChannelMessage,
  MAX_INBOUND_INTENTS,
  type InboundDeliveryContext,
  type InboundDeliveryRunner,
} from "../../src/channels/inbound-delivery.js";
import { parseInboundIntents } from "../../src/channels/pending-card-codec.js";
import { createDefaultChannelProviderRegistry } from "../../src/channels/providers/registry.js";
import {
  HttpChannelsTeamHubClient,
  type ChannelsTeamHubClient,
  type ChannelRunSummary,
} from "../../src/channels/teamhub-client.js";

const now = Date.parse("2026-01-01T00:01:15Z");
const active: ChannelRunSummary = {
  agent_name: "Linger",
  phase: "running",
  created_at: "2026-01-01T00:00:00Z",
  event_ordinal: 7,
  total_tokens: 321,
};

function setup(provider: ChannelProvider = "telegram") {
  const runner: InboundDeliveryRunner = {
    bindingId: "binding",
    ownerExternalId: "owner",
    roomId: "isolated",
    outboundRoomEpoch: 1,
    botUsername: "my_linger_bot",
    botId: "B123",
    anotherMeActorId: "agent",
    humanActorId: "human",
    outboundSeq: 10,
    pendingCard: undefined,
    controller: new AbortController(),
    handledCardExternalIds: new Set(),
    inboundIntents: new Map(),
    persistedInboundIntentIds: new Set(),
    initialOutboundSynced: true,
    adapter: {
      provider,
      capabilities: { maxTextChars: 2000, supportsTyping: false },
      start: async () => {},
      sendText: async () => ({ ok: true }),
    },
  };
  const runCommand = vi
    .fn<NonNullable<ChannelsTeamHubClient["runCommand"]>>()
    .mockResolvedValue({ ok: true, value: { runs: [] } });
  const reportStatus = vi
    .fn<ChannelsTeamHubClient["reportStatus"]>()
    .mockResolvedValue(true);
  const ingestInbound = vi
    .fn<ChannelsTeamHubClient["ingestInbound"]>()
    .mockResolvedValue({
      ok: true,
      value: { accepted: true, kind: "message" },
    });
  const sendNotice = vi
    .fn<InboundDeliveryContext["sendNotice"]>()
    .mockResolvedValue(undefined);
  const ctx: InboundDeliveryContext = {
    teamHub: {
      runCommand,
      reportStatus,
      ingestInbound,
      listEnabledBindings: async () => [],
      listOutbound: async () => undefined,
    },
    logger: createJsonLogger({ service: "test", write: () => {} }),
    drainOutbound: vi.fn(),
    resetRunnerForRoomSwitch: vi.fn(),
    rememberHandledCard: vi.fn(),
    sendNotice,
    setTypingBestEffort: vi.fn(),
    tryHandlePendingCardReply: vi.fn(),
  };
  const message = (text: string, extra?: Partial<InboundChannelMessage>) => ({
    externalId: "event",
    senderExternalId: "owner",
    receivedAtMs: now,
    text,
    ...extra,
  });
  const deliver = (text: string, extra?: Partial<InboundChannelMessage>) =>
    handleInboundChannelMessage(runner, message(text, extra), ctx);
  return {
    runner,
    ctx,
    runCommand,
    reportStatus,
    ingestInbound,
    sendNotice,
    message,
    deliver,
  };
}

afterEach(() => vi.useRealTimers());

describe("IM run command parsing", () => {
  it.each([
    [" /STATUS\t", "status"],
    ["\n/sToP  ", "stop"],
    ["/status@My_Linger_bot", "status"],
    ["@Linger /stop", "stop"],
    ["@my_linger_bot   /status", "status"],
    ["<@B123> /stop", "stop"],
    ["<@!B123> /STATUS", "status"],
  ])("accepts %s", (text, expected) => {
    const { runner, message } = setup();
    expect(parseRunCommand(message(text), runner)).toBe(expected);
  });
  it.each([
    "/status help",
    "/stop now",
    "/status\nexplain",
    "/stop@another_bot",
    "/status@",
    "/status!",
    "status",
    "/stop/",
    "//stop",
    "/stop@bad.name",
    "@someone /stop",
    "<@X> /stop",
    "<@b123> /stop",
    "/\u017ftop",
    "@Linger/stop",
    "hello /status",
    "/stop\u200b",
  ])("preserves ordinary text %s", async (text) => {
    const { deliver, ingestInbound, runCommand } = setup();
    await deliver(text);
    expect(ingestInbound).toHaveBeenCalledWith(
      "binding",
      expect.objectContaining({ text }),
    );
    expect(runCommand).not.toHaveBeenCalled();
  });
  it("excludes captions, quotes, attachment messages and non-Telegram suffixes", () => {
    const { runner, message } = setup("slack");
    expect(
      parseRunCommand(message("/status@my_linger_bot"), runner),
    ).toBeUndefined();
    for (const extra of [
      { allowTextDecisionReply: false },
      { hasMedia: true },
      { hasQuoteReference: true },
      { contextMessageIds: ["quoted"] },
      { quotedText: "code" },
      { replyToExternalId: "msg" },
      { attachments: [{ filename: "x", bytes: new Uint8Array() }] },
    ]) {
      expect(parseRunCommand(message("/stop", extra), runner)).toBeUndefined();
    }
  });
});

describe("inbound command delivery", () => {
  it.each(
    createDefaultChannelProviderRegistry()
      .list()
      .map((p) => p.provider),
  )("handles commands before cards and chat on %s", async (provider) => {
    const { runner, deliver, runCommand, ctx, sendNotice, ingestInbound } =
      setup(provider);
    runner.initialOutboundSynced = false;
    await deliver("/status");
    await deliver("/stop", { externalId: "second" });
    expect(runCommand.mock.calls.map(([, r]) => r.command)).toEqual([
      "status",
      "stop",
    ]);
    expect(runCommand).toHaveBeenCalledWith(
      "binding",
      {
        command: "stop",
        sender_external_id: "owner",
        expected_room_id: "isolated",
        sent_at: new Date(now).toISOString(),
      },
      runner.controller.signal,
    );
    expect(sendNotice.mock.calls).toEqual([
      ["No tasks are running right now."],
      ["No active task to stop."],
    ]);
    expect(ctx.drainOutbound).not.toHaveBeenCalled();
    expect(ctx.tryHandlePendingCardReply).not.toHaveBeenCalled();
    expect(ctx.setTypingBestEffort).not.toHaveBeenCalled();
    expect(ingestInbound).not.toHaveBeenCalled();
  });
  it.each([undefined, "", "stranger"])(
    "rejects missing or mismatched owner %s before writing",
    async (owner) => {
      const {
        runner,
        deliver,
        runCommand,
        reportStatus,
        sendNotice,
        ingestInbound,
      } = setup();
      runner.ownerExternalId = owner;
      expect(await deliver("/stop")).toBe(false);
      expect(
        [runCommand, reportStatus, sendNotice, ingestInbound].every(
          (fn) => !fn.mock.calls.length,
        ),
      ).toBe(true);
    },
  );
  it("formats live single and multiple Run summaries without inventing usage", () => {
    vi.useFakeTimers({ now });
    expect(formatRunReceipt("status", [active])).toBe(
      "Linger · running · 1m 15s · event 7 · 321 tokens",
    );
    expect(
      formatRunReceipt("status", [
        active,
        {
          ...active,
          agent_name: "Other",
          phase: "queued",
          event_ordinal: 0,
          total_tokens: undefined,
        },
      ]),
    ).toContain("\nOther · queued · 1m 15s");
  });
  it.each([
    ["cancel_requested", "Stop requested for Linger"],
    ["canceled", "Stop requested for Linger"],
    ["already_terminal", "already finished"],
    ["unavailable", "unavailable"],
    ["unconfirmed", "Could not confirm"],
  ] as const)("reports %s honestly", async (stop_status, receipt) => {
    const { deliver, runCommand, sendNotice } = setup();
    runCommand.mockResolvedValue({
      ok: true,
      value: { runs: [{ ...active, stop_status }] },
    });
    await deliver("/stop");
    expect(sendNotice).toHaveBeenCalledWith(expect.stringContaining(receipt));
  });
  it("persists the provider cursor and prevents a concurrent or restarted stop replay", async () => {
    const { deliver, runCommand, reportStatus } = setup();
    await Promise.all([
      deliver("/stop", {
        adapterStatePatch: { update_offset: 5, remote_user_id: "other" },
      }),
      deliver("/stop"),
    ]);
    expect(runCommand).toHaveBeenCalledOnce();
    const patch = reportStatus.mock.calls[0]![1].adapter_state_patch;
    expect(patch?.update_offset).toBe(5);
    expect(patch).not.toHaveProperty("remote_user_id");
    const next = setup("matrix");
    for (const [id, intent] of parseInboundIntents(patch?.inbound_intents)) {
      next.runner.inboundIntents.set(id, intent);
      next.runner.persistedInboundIntentIds.add(id);
    }
    expect(await next.deliver("/stop")).toBe(true);
    expect(
      await next.deliver("/stop", {
        adapterStatePatch: { remote_user_id: "other" },
      }),
    ).toBe(true);
    expect(next.reportStatus).not.toHaveBeenCalled();
    const adapterStatePatch = { sync_since: "s2", remote_user_id: "other" };
    expect(await next.deliver("/stop", { adapterStatePatch })).toBe(true);
    expect(next.reportStatus).toHaveBeenCalledExactlyOnceWith("binding", {
      adapter_state_patch: { sync_since: "s2" },
    });
    expect(adapterStatePatch.remote_user_id).toBe("other");
    expect(next.runCommand).not.toHaveBeenCalled();
    expect(next.ingestInbound).not.toHaveBeenCalled();
    expect(next.sendNotice).not.toHaveBeenCalled();
  });
  it("retries only the cursor when a persisted command is replayed", async () => {
    const { deliver, runCommand, reportStatus, ingestInbound, sendNotice } =
      setup();
    expect(await deliver("/stop")).toBe(true);
    const patch = {
      adapterStatePatch: { update_offset: 6, remote_user_id: "other" },
    };
    reportStatus
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("offline"));
    expect(await deliver("/stop", patch)).toBe(false);
    expect(await deliver("/stop", patch)).toBe(false);
    expect(await deliver("/stop", patch)).toBe(true);
    expect(reportStatus).toHaveBeenLastCalledWith("binding", {
      adapter_state_patch: { update_offset: 6 },
    });
    expect(runCommand).toHaveBeenCalledOnce();
    expect(ingestInbound).not.toHaveBeenCalled();
    expect(sendNotice).toHaveBeenCalledOnce();
  });
  it.each(["false", "throw"])(
    "keeps the same event retryable when the intent write returns %s",
    async (failure) => {
      const { runner, deliver, runCommand, reportStatus, ingestInbound } =
        setup("matrix");
      for (let i = 0; i < MAX_INBOUND_INTENTS; i++) {
        runner.inboundIntents.set(String(i), { kind: "chat" });
        runner.persistedInboundIntentIds.add(String(i));
      }
      if (failure === "false") reportStatus.mockResolvedValueOnce(false);
      else reportStatus.mockRejectedValueOnce(new Error("offline"));
      expect(await deliver("/stop")).toBe(false);
      expect(runner.inboundIntents.has("event")).toBe(false);
      expect(runner.persistedInboundIntentIds.has("event")).toBe(false);
      expect(runner.inboundIntents.has("0")).toBe(true);
      expect(runner.persistedInboundIntentIds.has("0")).toBe(true);
      expect(runCommand).not.toHaveBeenCalled();
      expect(await deliver("/stop")).toBe(true);
      expect(await deliver("/stop")).toBe(true);
      expect(runner.inboundIntents.get("event")).toEqual({ kind: "command" });
      expect(runner.persistedInboundIntentIds.has("event")).toBe(true);
      expect(runner.inboundIntents.has("0")).toBe(false);
      expect(runner.persistedInboundIntentIds.has("0")).toBe(false);
      expect(
        reportStatus.mock.calls[1]![1].adapter_state_patch?.inbound_intents,
      ).toHaveLength(MAX_INBOUND_INTENTS);
      expect(runCommand).toHaveBeenCalledOnce();
      expect(ingestInbound).not.toHaveBeenCalled();
    },
  );
  it("does not expose a pending command to other intent snapshots", async () => {
    const { runner, deliver, reportStatus, runCommand } = setup();
    const original = deliver("/stop");
    expect(runner.inboundIntents.has("event")).toBe(false);
    const duplicate = deliver("/stop");
    const edited = deliver("edited text");
    expect(reportStatus).toHaveBeenCalledOnce();
    expect(await Promise.all([original, duplicate, edited])).toEqual([
      true,
      false,
      false,
    ]);
    expect(runCommand).toHaveBeenCalledOnce();
  });
  it("refreshes a stale Room before inviting a fresh command without replaying the stop", async () => {
    const { runner, deliver, ctx, runCommand, sendNotice } = setup();
    runCommand.mockResolvedValueOnce({
      ok: false,
      status: 409,
      retryable: false,
    });
    vi.mocked(ctx.drainOutbound).mockImplementationOnce(async () => {
      runner.roomId = "new-room";
      runner.outboundRoomEpoch = 2;
    });
    expect(await deliver("/stop")).toBe(true);
    expect(ctx.drainOutbound).toHaveBeenCalledOnce();
    expect(sendNotice).toHaveBeenCalledWith(
      expect.stringContaining("Room changed"),
    );
    expect(runCommand).toHaveBeenCalledOnce();
    expect(await deliver("/stop", { externalId: "retry" })).toBe(true);
    expect(runCommand.mock.calls[1]![1].expected_room_id).toBe("new-room");
  });
  it("contains refresh failures and suppresses conflict notices after owner rotation", async () => {
    const { runner, deliver, ctx, runCommand, sendNotice } = setup();
    runCommand.mockResolvedValue({ ok: false, status: 409, retryable: false });
    vi.mocked(ctx.drainOutbound)
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => {
        runner.ownerExternalId = "different";
      });
    expect(await deliver("/status")).toBe(true);
    expect(sendNotice).toHaveBeenCalledWith(
      expect.stringContaining("Room changed"),
    );
    expect(await deliver("/status", { externalId: "retry" })).toBe(true);
    expect(ctx.drainOutbound).toHaveBeenCalledTimes(2);
    expect(sendNotice).toHaveBeenCalledOnce();
  });
  it("never dispatches after a failed intent write or after a Room switch", async () => {
    const { deliver, runCommand, reportStatus, runner } = setup();
    reportStatus.mockResolvedValueOnce(false);
    expect(await deliver("/stop")).toBe(false);
    reportStatus.mockImplementationOnce(async () => {
      runner.roomId = "other";
      return true;
    });
    await deliver("/stop", { externalId: "second" });
    expect(runCommand).not.toHaveBeenCalled();
  });
  it("does not disclose stale status after a Room epoch change or a server rejection", async () => {
    const { deliver, runner, runCommand, sendNotice } = setup();
    runCommand.mockImplementationOnce(async () => {
      runner.outboundRoomEpoch = 2;
      return { ok: true, value: { runs: [active] } };
    });
    await deliver("/status");
    runCommand.mockResolvedValueOnce({
      ok: false,
      status: 403,
      retryable: false,
    });
    await deliver("/stop", { externalId: "second" });
    expect(sendNotice).not.toHaveBeenCalled();
  });
  it("falls back to Date.now() for out-of-range timestamps without silently dropping /stop or /status", async () => {
    vi.useFakeTimers({ now });
    const events: string[] = [];
    const outOfRangeCases = [
      { label: "nanosecond timestamp", ts: 1_735_200_000_000_000_000 },
      { label: "microsecond timestamp", ts: 1_735_200_000_000_000 },
      { label: "above ECMAScript Date max", ts: 8.64e15 + 1 },
      { label: "below ECMAScript Date min", ts: -8.64e15 - 1 },
    ];
    for (const { label, ts } of outOfRangeCases) {
      const harness = setup();
      const logger = createJsonLogger({
        service: "test",
        write: (line) => {
          const parsed = JSON.parse(line) as { event?: string };
          if (parsed.event) events.push(parsed.event);
        },
      });
      harness.runCommand.mockResolvedValue({
        ok: true,
        value: { runs: [{ ...active, stop_status: "cancel_requested" }] },
      });

      const saved = await handleInboundChannelMessage(
        harness.runner,
        harness.message("/stop", {
          externalId: `stop-${label}`,
          providerTimestampMs: ts,
        }),
        { ...harness.ctx, logger },
      );
      expect(saved, label).toBe(true);
      expect(harness.runCommand, label).toHaveBeenCalledOnce();
      const sentAt = harness.runCommand.mock.calls[0]![1].sent_at;
      expect(sentAt, label).toBe(new Date(now).toISOString());
      expect(sentAt, label).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      );
      expect(harness.sendNotice, label).toHaveBeenCalledWith(
        expect.stringContaining("Stop requested for Linger"),
      );
    }

    // Also verify /status when receivedAtMs itself is out of range (no providerTimestampMs)
    // and that command arguments are constructed before persisting the dedupe cursor.
    const statusHarness = setup();
    const beforePersistIso = new Date(now).toISOString();
    statusHarness.reportStatus.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(5_000);
      return true;
    });
    statusHarness.runCommand.mockResolvedValue({
      ok: true,
      value: { runs: [active] },
    });
    expect(
      await statusHarness.deliver("/status", {
        externalId: "status-oob-received",
        receivedAtMs: 1_735_200_000_000_000_000,
      }),
    ).toBe(true);
    expect(statusHarness.runCommand).toHaveBeenCalledOnce();
    expect(statusHarness.runCommand.mock.calls[0]![1].sent_at).toBe(
      beforePersistIso,
    );
    expect(statusHarness.sendNotice).toHaveBeenCalledWith(
      expect.stringContaining("Linger · running"),
    );
    expect(events).not.toContain("channels.run_command_failed");
  });
  it("contains transport errors and continues processing later inbound messages", async () => {
    const { deliver, runCommand, sendNotice, ingestInbound } = setup();
    runCommand.mockRejectedValueOnce(new Error("private detail"));
    sendNotice.mockRejectedValueOnce(new Error("delivery failed"));
    await expect(deliver("/stop")).resolves.toBe(true);
    expect(sendNotice).toHaveBeenCalledWith(
      expect.stringContaining("Could not confirm"),
    );
    await deliver("ordinary", { externalId: "second" });
    expect(ingestInbound).toHaveBeenCalledOnce();
  });
  it("uses only the binding-scoped route, including when an older server lacks it", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ runs: [active] }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const client = new HttpChannelsTeamHubClient({
      baseUrl: "http://localhost",
      credential: "test",
      fetchImpl,
    });
    const signal = new AbortController().signal;
    expect(
      await client.runCommand(
        "a/b",
        { command: "status", sender_external_id: "owner" },
        signal,
      ),
    ).toEqual({ ok: true, value: { runs: [active] } });
    expect(fetchImpl.mock.calls[0]![0]).toEqual(
      new URL(
        "http://localhost/internal/v1/channels/bindings/a%2Fb/run-command",
      ),
    );
    expect(
      await client.runCommand(
        "binding",
        { command: "stop", sender_external_id: "owner" },
        signal,
      ),
    ).toMatchObject({ ok: false, status: 404 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
