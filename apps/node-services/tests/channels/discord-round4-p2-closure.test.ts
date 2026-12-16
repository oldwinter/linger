import type { PendingQuestionCardState } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type { AdapterStatusWriteOutcome } from "../../src/channels/adapter.js";
import { deliverChannelEvent } from "../../src/channels/outbound-delivery.js";
import {
  commitConditionalRateLimitClear,
  sendCardWithRetry,
  sendMediaWithRetry,
  sendTextWithRetry,
  type OutboundDeliveryContext,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery-helpers.js";
import { runConditionalAdapterStatusClear } from "../../src/channels/outbound-delivery-wal.js";
import {
  DiscordBotAdapter,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";
import { buildAdapterStatusReport } from "../../src/channels/supervisor-room-state.js";
import type {
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

const VALID_TOKEN = [
  Buffer.from("123456789012345678", "utf8").toString("base64url"),
  "TestTs",
  "SyntheticDiscordTokenFixtureR4P2",
].join(".");
const BOT_ID = "123456789012345678";
const OWNER_ID = "222333444555666777";
const DM_CHANNEL_ID = "888777666555444333";

function silentLogger() {
  return createJsonLogger({
    service: "discord-round4-test",
    write: () => {},
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

class ControlledSocket implements DiscordWebSocketLike {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose:
    | ((event: { readonly code?: number; readonly reason?: string }) => void)
    | null = null;
  readonly sent: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  emit(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  bootReady(): void {
    this.onopen?.();
    this.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
    this.emit({
      op: 0,
      s: 1,
      t: "READY",
      d: {
        session_id: "sess_r4",
        resume_gateway_url: "wss://gateway.discord.gg",
        user: { id: BOT_ID },
      },
    });
  }

  dispatchInteraction(
    seq: number,
    id: string,
    customId: string,
    messageId: string,
  ): void {
    this.emit({
      op: 0,
      s: seq,
      t: "INTERACTION_CREATE",
      d: {
        id,
        token: `tok_${id}`,
        application_id: BOT_ID,
        type: 3,
        channel_id: DM_CHANNEL_ID,
        channel: { id: DM_CHANNEL_ID, type: 1 },
        user: { id: OWNER_ID },
        message: { id: messageId, channel_id: DM_CHANNEL_ID },
        data: { component_type: 2, custom_id: customId },
      },
    });
  }
}

function makeCheckboxCard(decisionId: string): PendingQuestionCardState {
  return {
    kind: "question",
    decisionId,
    messageId: `msg_${decisionId}`,
    version: 1,
    title: "Select flags",
    currentIndex: 0,
    answers: {},
    questions: [
      {
        id: "flags",
        prompt: "Choose flags",
        input: "checkbox",
        options: [
          { id: "opt_a", label: "Alpha" },
          { id: "opt_b", label: "Beta" },
          { id: "opt_c", label: "Gamma" },
        ],
      },
    ],
  };
}

describe("PR #1603 Codex Round 4 — P2 invariant closure (R4-P2-1..3)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R4-P2-1: non-idempotent Discord POSTs (text, card, media) classify lost response headers / connection drop / 5xx as ambiguousDelivery with ZERO immediate retry and preserved inFlightIntent", async () => {
    const failureModes: Array<{
      readonly name: string;
      readonly fetchResponder: () => Promise<Response>;
    }> = [
      {
        name: "lost_response_headers_socket_hang_up",
        fetchResponder: async () => {
          throw new TypeError("fetch failed: socket hang up");
        },
      },
      {
        name: "http_502_bad_gateway",
        fetchResponder: async () =>
          new Response("Bad Gateway", { status: 502 }),
      },
      {
        name: "http_408_request_timeout",
        fetchResponder: async () =>
          new Response("Request Timeout", { status: 408 }),
      },
    ];

    for (const mode of failureModes) {
      let postCalls = 0;
      const adapter = new DiscordBotAdapter({
        bindingId: `imc_r4_p2_1_${mode.name}`,
        botToken: VALID_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: { dm_channel_id: DM_CHANNEL_ID },
        logger: silentLogger(),
        fetchImpl: async (input, init) => {
          const url = requestUrl(input);
          if (
            init?.method === "POST" &&
            url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
          ) {
            postCalls += 1;
            return mode.fetchResponder();
          }
          return Response.json({});
        },
      });

      const runner: OutboundRunnerState = {
        bindingId: `imc_r4_p2_1_${mode.name}`,
        adapter,
        roomId: "room_r4_p2_1",
        persistedOutboundRoomId: "room_r4_p2_1",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "bot_1",
        humanActorId: "human_1",
        outboundSeq: 0,
        pendingCard: undefined,
      };

      // 1. sendTextWithRetry MUST call POST exactly ONCE and return ambiguousDelivery!
      postCalls = 0;
      const textOut = await sendTextWithRetry(runner, "Hello once", 1);
      expect(postCalls, `${mode.name}/text`).toBe(1);
      expect(textOut).toMatchObject({
        ok: false,
        retryable: false,
        confirmedNotSent: false,
        ambiguousDelivery: true,
        errorCode: "DISCORD_AMBIGUOUS_DELIVERY",
      });

      // 2. sendCardWithRetry MUST call POST exactly ONCE and return ambiguousDelivery!
      postCalls = 0;
      const cardOut = await sendCardWithRetry(runner, {
        text: "Approve?",
        state: makeCheckboxCard("dec_r4_p2_1"),
        roomSeq: 1,
      });
      expect(postCalls, `${mode.name}/card`).toBe(1);
      expect(cardOut).toMatchObject({
        ok: false,
        retryable: false,
        confirmedNotSent: false,
        ambiguousDelivery: true,
        errorCode: "DISCORD_AMBIGUOUS_DELIVERY",
      });

      // 3. sendMediaWithRetry MUST call POST exactly ONCE and return ambiguousDelivery!
      postCalls = 0;
      const mediaOut = await sendMediaWithRetry(runner, {
        filename: "note.txt",
        mediaType: "text/plain",
        bytes: new TextEncoder().encode("payload"),
        roomSeq: 1,
      });
      expect(postCalls, `${mode.name}/media`).toBe(1);
      expect(mediaOut).toMatchObject({
        ok: false,
        retryable: false,
        confirmedNotSent: false,
        ambiguousDelivery: true,
        errorCode: "DISCORD_AMBIGUOUS_DELIVERY",
      });
    }

    // Also verify deliverChannelEvent preserves ambiguousDelivery + Write-Ahead inFlightIntent across retries!
    let outboundPosts = 0;
    const persistedState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
    };
    const adapterForEvent = new DiscordBotAdapter({
      bindingId: "imc_r4_p2_1_wal",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      fetchImpl: async (input, init) => {
        if (
          init?.method === "POST" &&
          requestUrl(input).endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
        ) {
          outboundPosts += 1;
          throw new TypeError("socket closed before headers");
        }
        return Response.json({});
      },
    });
    const eventRunner: OutboundRunnerState = {
      bindingId: "imc_r4_p2_1_wal",
      adapter: adapterForEvent,
      roomId: "room_r4_p2_1",
      persistedOutboundRoomId: "room_r4_p2_1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };
    const deliveryCtx: OutboundDeliveryContext = {
      teamHub: {
        listEnabledBindings: async () => [],
        reportStatus: async (_id, report) => {
          if (report.adapter_state_patch) {
            Object.assign(
              persistedState,
              structuredClone(report.adapter_state_patch),
            );
          }
          return true;
        },
        verifyBindingActive: async () => "active",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r4_p2_1" },
        }),
        listOutbound: async () => ({
          room_id: "room_r4_p2_1",
          another_me_actor_id: "bot_1",
          human_actor_id: "human_1",
          latest_room_seq: 1,
          has_more: false,
          items: [],
        }),
      },
      logger: silentLogger(),
      setTypingBestEffort: () => {},
      onBindingRevoked: () => {},
    };
    const ev: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r4_p2_1",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Deliver once only",
    };

    const first = await deliverChannelEvent(
      eventRunner,
      ev,
      deliveryCtx,
      "room_r4_p2_1",
    );
    expect(first).toBe(false);
    expect(outboundPosts).toBe(1);
    expect(persistedState.outbound_progress).toMatchObject({
      ambiguousDelivery: {
        stage: "chunk",
        index: 0,
        errorCode: "DISCORD_AMBIGUOUS_DELIVERY",
      },
    });

    // Subsequent poll MUST NOT re-POST!
    const second = await deliverChannelEvent(
      eventRunner,
      ev,
      deliveryCtx,
      "room_r4_p2_1",
    );
    expect(second).toBe(false);
    expect(outboundPosts).toBe(1);
  });

  it("R4-P2-2: delayed READY T2 cooldown re-assertion uses monotonic_cooldown_restore (and skips entirely on runtimeCleared=false) so newer T3 is never shortened", async () => {
    const t2 = new Date(Date.now() + 30_000).toISOString();
    const t3 = new Date(Date.now() + 120_000).toISOString();
    const sentReports: InternalIMChannelStatusReport[] = [];

    const runner: OutboundRunnerState = {
      bindingId: "imc_r4_p2_2",
      adapter: {
        provider: "discord",
        capabilities: { maxTextChars: 2000, supportsTyping: false },
        start: async () => {},
        sendText: async () => ({ ok: true }),
        canSend: () => ({
          ok: false,
          errorCode: "DISCORD_RATE_LIMITED",
          runtimeStatus: "cooldown",
          cooldownSec: 30,
          cooldownUntil: t2,
        }),
        getRateLimitGeneration: () => 2,
      },
      roomId: "room_1",
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: undefined,
      activeOutboundRateLimitErrorCode: "DISCORD_RATE_LIMITED",
      activeOutboundRateLimitCooldownUntil: t2,
      outboundRateLimitGeneration: 2,
    };

    // Case A: Modern TeamHub returned runtimeCleared=false -> ZERO re-assertion sent!
    await commitConditionalRateLimitClear(
      runner,
      {
        reportStatus: async (_id, report) => {
          sentReports.push(report);
          return true;
        },
      },
      {
        shouldClear: true,
        capturedCode: undefined,
        capturedCooldownUntil: undefined,
        capturedRunnerGen: 0,
        capturedAdapterGen: 0,
        fields: {},
      },
      {},
      false,
    );
    expect(sentReports).toHaveLength(0);

    // Case B: Legacy 204 (runtimeCleared=undefined) triggers re-assertion ->
    // MUST set monotonic_cooldown_restore=true so DB keeps newer T3 > T2!
    let dbCooldownUntil = t3;
    await commitConditionalRateLimitClear(
      runner,
      {
        reportStatus: async (_id, report) => {
          sentReports.push(report);
          if (report.monotonic_cooldown_restore && report.cooldown_until) {
            if (
              Date.parse(report.cooldown_until) > Date.parse(dbCooldownUntil)
            ) {
              dbCooldownUntil = report.cooldown_until;
            }
          }
          return true;
        },
      },
      {
        shouldClear: true,
        capturedCode: undefined,
        capturedCooldownUntil: undefined,
        capturedRunnerGen: 0,
        capturedAdapterGen: 0,
        fields: {},
      },
      {},
      undefined,
    );
    expect(sentReports).toHaveLength(1);
    expect(sentReports[0]).toMatchObject({
      runtime_status: "cooldown",
      runtime_error_code: "DISCORD_RATE_LIMITED",
      cooldown_until: t2,
      monotonic_cooldown_restore: true,
    });
    expect(dbCooldownUntil).toBe(t3);
  });

  it("R4-P2-3: expired 429 followed by network error clears stale cooldown_until, and READY recovers from mismatched authoritative snapshot without deadlocking while preserving active future 429", async () => {
    // Part A: Gateway 429 -> cooldown expires -> network error -> explicitly clears cooldown_until -> READY clears cleanly!
    let clockMs = Date.parse("2026-12-16T08:00:00.000Z");
    let gatewayCall = 0;
    const statusUpdates: Array<Record<string, unknown>> = [];
    const socket = new ControlledSocket();

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r4_p2_3a",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      logger: silentLogger(),
      nowMs: () => clockMs,
      sleepImpl: async (ms) => {
        clockMs += ms + 1_000;
      },
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          gatewayCall += 1;
          if (gatewayCall === 1) {
            return Response.json(
              { message: "rate limited", retry_after: 2 },
              { status: 429 },
            );
          }
          if (gatewayCall === 2) {
            throw new Error("ECONNRESET");
          }
          return Response.json({ url: "wss://gateway.discord.gg" });
        }
        return Response.json({});
      },
      webSocketFactory: () => {
        queueMicrotask(() => socket.bootReady());
        return socket;
      },
    });

    let dbStatus = "starting";
    let dbErrorCode: string | undefined;
    let dbCooldownUntil: string | undefined;

    const ac = new AbortController();
    const runPromise = adapter.start({
      signal: ac.signal,
      onInbound: async () => true,
      onStatus: async (u) => {
        statusUpdates.push(
          structuredClone(u) as unknown as Record<string, unknown>,
        );
        if (u.runtimeStatus) dbStatus = u.runtimeStatus;
        if (u.errorCode === null) dbErrorCode = undefined;
        else if (u.errorCode !== undefined) dbErrorCode = u.errorCode;
        if (u.cooldownUntil === null) dbCooldownUntil = undefined;
        else if (u.cooldownUntil !== undefined)
          dbCooldownUntil = u.cooldownUntil;
        return true;
      },
      onStatusDetailed: async (u): Promise<AdapterStatusWriteOutcome> => {
        statusUpdates.push(
          structuredClone(u) as unknown as Record<string, unknown>,
        );
        if (u.conditionalRuntimeClear) {
          const matched =
            (u.expectedCooldownAbsent &&
              !dbCooldownUntil &&
              dbStatus !== "cooldown") ||
            (u.expectedCooldownUntil !== undefined &&
              dbCooldownUntil === u.expectedCooldownUntil);
          if (matched) {
            dbStatus = "connected";
            dbErrorCode = undefined;
            dbCooldownUntil = undefined;
            return {
              ok: true,
              runtimeCleared: true,
              runtimeState: { runtimeStatus: "connected" },
            };
          }
          return {
            ok: true,
            runtimeCleared: false,
            runtimeState: {
              runtimeStatus: dbStatus as "error" | "cooldown" | "connected",
              ...(dbErrorCode ? { errorCode: dbErrorCode } : {}),
              ...(dbCooldownUntil ? { cooldownUntil: dbCooldownUntil } : {}),
            },
          };
        }
        if (u.runtimeStatus) dbStatus = u.runtimeStatus;
        if (u.errorCode === null) dbErrorCode = undefined;
        else if (u.errorCode !== undefined) dbErrorCode = u.errorCode;
        if (u.cooldownUntil === null) dbCooldownUntil = undefined;
        else if (u.cooldownUntil !== undefined)
          dbCooldownUntil = u.cooldownUntil;
        return { ok: true };
      },
    });

    await vi.waitFor(() => expect(dbStatus).toBe("connected"));
    expect(dbErrorCode).toBeUndefined();
    expect(dbCooldownUntil).toBeUndefined();
    // Network error report explicitly passed cooldownUntil: null (cleared expired 429)!
    expect(
      statusUpdates.some(
        (u) =>
          u.errorCode === "DISCORD_NETWORK_ERROR" && u.cooldownUntil === null,
      ),
    ).toBe(true);
    ac.abort();
    await runPromise;

    // Part B: Legacy DB row stuck in error + stale expired cooldown_until ->
    // runConditionalAdapterStatusClear receives runtimeCleared=false + authoritative snapshot
    // and issues exact-snapshot CAS retry to clear cleanly!
    const expiredT1 = new Date(Date.now() - 30_000).toISOString();
    let legacyStatus: "error" | "cooldown" | "connected" = "error";
    let legacyErr: string | undefined = "DISCORD_NETWORK_ERROR";
    let legacyCooldown: string | undefined = expiredT1;
    const clearAttempts: InternalIMChannelStatusReport[] = [];

    const runnerB: OutboundRunnerState = {
      bindingId: "imc_r4_p2_3b",
      adapter: {
        provider: "discord",
        capabilities: { maxTextChars: 2000, supportsTyping: false },
        start: async () => {},
        sendText: async () => ({ ok: true }),
        canSend: () => ({ ok: true }),
        getRateLimitGeneration: () => 0,
      },
      roomId: "room_1",
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: undefined,
      outboundRateLimitGeneration: 0,
    };

    const recovered = await runConditionalAdapterStatusClear(
      runnerB,
      {
        runtimeStatus: "connected",
        errorCode: null,
        cooldownUntil: null,
        conditionalRuntimeClear: true,
        expectedCooldownAbsent: true,
      },
      {
        teamHub: { reportStatus: async () => true },
        buildReport: buildAdapterStatusReport,
        reportDetailed: async (_id, report) => {
          clearAttempts.push(report);
          const statusOk =
            report.expected_runtime_status === undefined ||
            report.expected_runtime_status === legacyStatus;
          const errOk =
            report.expected_runtime_error_code === undefined ||
            report.expected_runtime_error_code === (legacyErr ?? "");
          const cdOk = report.expected_cooldown_absent
            ? legacyCooldown === undefined && legacyStatus !== "cooldown"
            : report.expected_cooldown_until !== undefined
              ? legacyCooldown === report.expected_cooldown_until
              : true;
          if (statusOk && errOk && cdOk) {
            legacyStatus = "connected";
            legacyErr = undefined;
            legacyCooldown = undefined;
            return {
              ok: true,
              runtimeCleared: true,
              runtimeState: { runtimeStatus: "connected" },
            };
          }
          return {
            ok: true,
            runtimeCleared: false,
            runtimeState: {
              runtimeStatus: legacyStatus,
              ...(legacyErr ? { errorCode: legacyErr } : {}),
              ...(legacyCooldown ? { cooldownUntil: legacyCooldown } : {}),
            },
          };
        },
      },
    );

    expect(recovered).toMatchObject({ ok: true, runtimeCleared: true });
    expect(clearAttempts).toHaveLength(2);
    expect(clearAttempts[1]).toMatchObject({
      conditional_runtime_clear: true,
      expected_runtime_status: "error",
      expected_runtime_error_code: "DISCORD_NETWORK_ERROR",
      expected_cooldown_until: expiredT1,
    });
    expect(clearAttempts[1]?.expected_cooldown_absent).toBeUndefined();
    expect(legacyStatus).toBe("connected");
    expect(legacyErr).toBeUndefined();
    expect(legacyCooldown).toBeUndefined();

    // Part C: DB holds a NEWER active future 429 -> READY MUST preserve it (NOT retry clear) and adopt cooldown!
    const futureT = new Date(Date.now() + 90_000).toISOString();
    let futureAttempts = 0;
    const preserved = await runConditionalAdapterStatusClear(
      runnerB,
      {
        runtimeStatus: "connected",
        errorCode: null,
        cooldownUntil: null,
        conditionalRuntimeClear: true,
        expectedCooldownAbsent: true,
      },
      {
        teamHub: { reportStatus: async () => true },
        buildReport: buildAdapterStatusReport,
        reportDetailed: async () => {
          futureAttempts += 1;
          return {
            ok: true,
            runtimeCleared: false,
            runtimeState: {
              runtimeStatus: "cooldown",
              errorCode: "DISCORD_RATE_LIMITED",
              cooldownUntil: futureT,
            },
          };
        },
      },
    );
    expect(futureAttempts).toBe(1);
    expect(preserved).toMatchObject({
      ok: false,
      reason: "conflict",
      status: 409,
      runtimeCleared: false,
      runtimeState: {
        runtimeStatus: "cooldown",
        errorCode: "DISCORD_RATE_LIMITED",
        cooldownUntil: futureT,
      },
    });
    expect(runnerB.activeOutboundRateLimitCooldownUntil).toBe(futureT);
  });
});
