import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearNodeAirgapLedger,
  getNodeAirgapSnapshot,
  resetNodeAirgapForTest,
} from "../../src/airgap-runtime.js";
import { deliverChannelEvent } from "../../src/channels/outbound-delivery.js";
import {
  isPermanentSendRejection,
  shouldPauseOnSendFailure,
  syncRunnerRateLimitFromAdapterStatus,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery-helpers.js";
import {
  DISCORD_GATEWAY_OP,
  DISCORD_MAX_TEXT_CHARS,
  DiscordBotAdapter,
  DiscordGatewayClient,
  discordRestCall,
  splitDiscordText,
  testDiscordConnection,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";
import {
  discordUploadMultipart,
  openDiscordDmChannel,
} from "../../src/channels/providers/discord/rest.js";
import type { InternalIMChannelStatusReport } from "../../src/channels/teamhub-client.js";

const BOT_ID = "123456789012345678";
const VALID_TOKEN = [
  Buffer.from(BOT_ID, "utf8").toString("base64url"),
  "Round1Ts",
  "SyntheticDiscordRound1Token01234",
].join(".");
const OWNER_ID = "222333444555666777";
const DM_CHANNEL_ID = "888777666555444333";

function silentLogger() {
  return createJsonLogger({
    service: "channels-discord-r1-p2",
    level: "off",
  });
}

class ControlledSocket implements DiscordWebSocketLike {
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose:
    | ((event: { readonly code?: number; readonly reason?: string }) => void)
    | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly closedWith: Array<{
    readonly code?: number;
    readonly reason?: string;
  }> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.closedWith.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    this.readyState = 3;
    const h = this.onclose;
    if (h) {
      queueMicrotask(() => {
        h({
          ...(code !== undefined ? { code } : {}),
          ...(reason !== undefined ? { reason } : {}),
        });
      });
    }
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

afterEach(() => {
  vi.useRealTimers();
  resetNodeAirgapForTest();
});

describe("PR #1603 Codex Round 1 Closure — P2-1 through P2-6", () => {
  it("P2-1: stops retrying /gateway/bot on HTTP 403 with DISCORD_FORBIDDEN fatal error and pauses outbound without burning watermark", async () => {
    let discoveryCalls = 0;
    const fatalReports: Array<{ errorCode: string; runtimeStatus: string }> =
      [];

    const client = new DiscordGatewayClient({
      bindingId: "imc_dc_p2_1",
      botToken: VALID_TOKEN,
      baseOrigin: "https://discord.com",
      logger: silentLogger(),
      fetchImpl: async () => {
        discoveryCalls += 1;
        return Response.json({ message: "Missing Access" }, { status: 403 });
      },
      sleepImpl: async () => undefined,
    });

    const controller = new AbortController();
    const runPromise = client.run(controller.signal, {
      onReady: async () => undefined,
      onDispatch: () => undefined,
      onFatalError: async (info) => {
        fatalReports.push({
          errorCode: info.errorCode,
          runtimeStatus: info.runtimeStatus,
        });
      },
      onTransientError: async () => undefined,
    });

    await vi.waitFor(() => expect(fatalReports).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 25));

    expect(discoveryCalls).toBe(1);
    expect(fatalReports).toEqual([
      { errorCode: "DISCORD_FORBIDDEN", runtimeStatus: "error" },
    ]);
    expect(
      isPermanentSendRejection({
        ok: false,
        retryable: false,
        errorCode: "DISCORD_FORBIDDEN",
        runtimeStatus: "error",
      }),
    ).toBe(false);
    expect(
      shouldPauseOnSendFailure({
        ok: false,
        retryable: false,
        errorCode: "DISCORD_FORBIDDEN",
        runtimeStatus: "error",
      }),
    ).toBe(true);

    controller.abort();
    await runPromise;
  });

  it("P2-2: times out stalled HELLO and READY/RESUMED handshakes, closes zombie sockets, reconnects with backoff, and leaves zero timers on abort", async () => {
    vi.useFakeTimers();
    const sockets: ControlledSocket[] = [];
    const transientErrors: string[] = [];
    const readyEvents: boolean[] = [];

    const client = new DiscordGatewayClient({
      bindingId: "imc_dc_p2_2",
      botToken: VALID_TOKEN,
      baseOrigin: "https://discord.com",
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets.push(s);
        return s;
      },
      sleepImpl: async () => undefined,
      helloTimeoutMs: 100,
      readyTimeoutMs: 150,
    });

    const controller = new AbortController();
    const runPromise = client.run(controller.signal, {
      onReady: async ({ resumed }) => {
        readyEvents.push(resumed);
      },
      onDispatch: () => undefined,
      onFatalError: async () => undefined,
      onTransientError: async ({ errorCode }) => {
        transientErrors.push(errorCode);
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);

    // Socket 1 opens but NEVER sends HELLO -> times out at 100ms, closes 4000, reconnects!
    sockets[0]!.emitOpen();
    await vi.advanceTimersByTimeAsync(100);
    expect(sockets[0]!.closedWith[0]).toEqual({
      code: 4000,
      reason: "hello timeout",
    });
    expect(sockets).toHaveLength(2);
    expect(transientErrors).toContain("DISCORD_NETWORK_ERROR");

    // Socket 2 sends HELLO -> client sends IDENTIFY -> NEVER sends READY -> times out at 150ms!
    sockets[1]!.emitOpen();
    sockets[1]!.emitMessage({
      op: DISCORD_GATEWAY_OP.HELLO,
      d: { heartbeat_interval: 60_000 },
    });
    expect(sockets[1]!.sent[0]?.op).toBe(DISCORD_GATEWAY_OP.IDENTIFY);
    await vi.advanceTimersByTimeAsync(150);
    expect(sockets[1]!.closedWith[0]).toEqual({
      code: 4000,
      reason: "ready timeout",
    });
    expect(sockets).toHaveLength(3);

    // Socket 3 completes HELLO + READY -> timers cleared cleanly!
    sockets[2]!.emitOpen();
    sockets[2]!.emitMessage({
      op: DISCORD_GATEWAY_OP.HELLO,
      d: { heartbeat_interval: 60_000 },
    });
    sockets[2]!.emitMessage({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 1,
      t: "READY",
      d: { session_id: "sess_ok", user: { id: BOT_ID } },
    });
    expect(readyEvents).toEqual([false]);

    controller.abort();
    await runPromise;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("P2-3: splits overlong single-line code blocks into balanced <=2000-char chunks without orphaned fence headers or empty blocks", () => {
    const rawCode = "a".repeat(5000);
    const singleLineFence = `\`\`\`ts\n${rawCode}\n\`\`\``;
    const chunks = splitDiscordText(singleLineFence, DISCORD_MAX_TEXT_CHARS);

    expect(chunks.length).toBeGreaterThanOrEqual(3);
    let reconstructed = "";
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
      expect(chunk.startsWith("```ts\n")).toBe(true);
      expect(chunk.endsWith("\n```")).toBe(true);
      const body = chunk.slice("```ts\n".length, -"\n```".length);
      expect(body.length).toBeGreaterThan(0);
      reconstructed += body;
    }
    expect(reconstructed).toBe(rawCode);

    // Boundary: leading blank lines inside a fence before an overlong single line.
    const leadingBlanks = `\`\`\`ts\n\n\n${"b".repeat(2500)}\n\`\`\``;
    const blankChunks = splitDiscordText(leadingBlanks, DISCORD_MAX_TEXT_CHARS);
    expect(blankChunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of blankChunks) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
      expect(chunk.startsWith("```ts\n")).toBe(true);
      expect(chunk.endsWith("\n```")).toBe(true);
      expect(
        chunk.slice("```ts\n".length, -"\n```".length).trim().length,
      ).toBeGreaterThan(0);
    }

    // Boundary: prose filling up to near 2000 chars right before an overlong fenced line.
    const nearLimitProse = `${"p".repeat(1990)}\n\`\`\`js\n${"z".repeat(2500)}\n\`\`\``;
    const nearLimitChunks = splitDiscordText(
      nearLimitProse,
      DISCORD_MAX_TEXT_CHARS,
    );
    expect(nearLimitChunks[0]).toBe("p".repeat(1990));
    for (const chunk of nearLimitChunks.slice(1)) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
      expect(chunk.startsWith("```js\n")).toBe(true);
      expect(chunk.endsWith("\n```")).toBe(true);
      expect(
        chunk.slice("```js\n".length, -"\n```".length).length,
      ).toBeGreaterThan(0);
    }

    // Boundary: exact 1990 chars inside ```ts\n...\n``` and trailing blank line before closing fence.
    const boundary = `\`\`\`ts\n${"x".repeat(1990)}\n\n\`\`\``;
    const boundaryChunks = splitDiscordText(boundary, DISCORD_MAX_TEXT_CHARS);
    for (const chunk of boundaryChunks) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
      expect(chunk).not.toBe("```ts");
      expect(chunk).not.toBe("```ts\n```");
    }
  });

  it("P2-4: rejects 2xx responses missing required IDs with DISCORD_AMBIGUOUS_DELIVERY without advancing watermark or blindly resending", async () => {
    // 1. testDiscordConnection rejects 200 without bot id.
    const badMe = await testDiscordConnection(
      { bot_token: VALID_TOKEN },
      { fetchImpl: async () => Response.json({ username: "no_id_bot" }) },
    );
    expect(badMe.ok).toBe(false);
    expect(badMe.errorCode).toBe("DISCORD_API_ERROR");

    // 2. openDiscordDmChannel rejects 200 without channel id.
    await expect(
      openDiscordDmChannel({
        baseOrigin: "https://discord.com",
        botToken: VALID_TOKEN,
        recipientUserId: OWNER_ID,
        fetchImpl: async () => Response.json({ type: 1 }),
      }),
    ).rejects.toThrow(/omitted channel id/i);

    // 3. Message send returning 200 {} -> ambiguous delivery, zero blind retry, watermark stays at 0.
    let sendAttempts = 0;
    const reports: InternalIMChannelStatusReport[] = [];
    const adapter = new DiscordBotAdapter({
      bindingId: "imc_dc_p2_4",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      fetchImpl: async () => {
        sendAttempts += 1;
        return Response.json({ channel_id: DM_CHANNEL_ID });
      },
    });
    const runner: OutboundRunnerState = {
      bindingId: "imc_dc_p2_4",
      adapter,
      roomId: "room_p2_4",
      persistedOutboundRoomId: "room_p2_4",
      outboundRoomEpoch: 1,
      anotherMeActorId: "act_am",
      humanActorId: "act_h",
      outboundSeq: 0,
      pendingCard: undefined,
    };

    const delivered = await deliverChannelEvent(
      runner,
      {
        room_seq: 1,
        event_type: "message_created",
        message_id: "msg_p2_4",
        author_actor_id: "act_am",
        message_kind: "conversation",
        raw_message: "ambiguous test",
      },
      {
        teamHub: {
          listEnabledBindings: async () => [],
          reportStatus: async (_id, report) => {
            reports.push(report);
            return true;
          },
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        setTypingBestEffort: () => undefined,
      },
      "room_p2_4",
    );

    expect(delivered).toBe(false);
    expect(sendAttempts).toBe(1);
    expect(runner.outboundSeq).toBe(0);
    expect(reports.at(-1)).toMatchObject({
      runtime_status: "error",
      runtime_error_code: "DISCORD_AMBIGUOUS_DELIVERY",
    });

    // 4. Multipart upload returning 200 without id also maps to DISCORD_AMBIGUOUS_DELIVERY.
    const mediaRes = await adapter.sendMedia({
      filename: "file.txt",
      mediaType: "text/plain",
      bytes: new Uint8Array([65, 66, 67]),
      roomSeq: 2,
    });
    expect(mediaRes).toMatchObject({
      ok: false,
      retryable: false,
      permanentRejection: false,
      errorCode: "DISCORD_AMBIGUOUS_DELIVERY",
      runtimeStatus: "error",
    });
  });

  it("P2-5: reports exactly one redacted Network Activity entry when REST or multipart response body streaming fails or aborts", async () => {
    clearNodeAirgapLedger();
    const brokenStreamResponse = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            throw new Error(`stream reset Bot ${VALID_TOKEN}`);
          },
        }),
        { status: 200 },
      );

    await expect(
      discordRestCall({
        baseOrigin: "https://discord.com",
        botToken: VALID_TOKEN,
        method: "GET",
        path: "/users/@me",
        activityKind: "auth",
        maxRateLimitRetries: 0,
        fetchImpl: async () => brokenStreamResponse(),
      }),
    ).rejects.toThrow(/Bot <redacted>/);

    const afterRest = getNodeAirgapSnapshot().activity_events;
    expect(afterRest).toHaveLength(1);
    expect(afterRest[0]).toMatchObject({
      source: "channel",
      kind: "auth",
      target: "discord.com",
      state: "failed",
    });

    // Multipart upload body stream abort -> exactly 1 cancelled activity entry!
    clearNodeAirgapLedger();
    const abortCtrl = new AbortController();
    const form = new FormData();
    form.set("payload_json", "{}");
    await expect(
      discordUploadMultipart({
        baseOrigin: "https://discord.com",
        botToken: VALID_TOKEN,
        channelId: DM_CHANNEL_ID,
        form,
        sentBytesEstimate: 64,
        abortSignal: abortCtrl.signal,
        fetchImpl: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                abortCtrl.abort();
                throw new DOMException("Aborted", "AbortError");
              },
            }),
            { status: 200 },
          ),
      }),
    ).rejects.toThrow();

    const afterUpload = getNodeAirgapSnapshot().activity_events;
    expect(afterUpload).toHaveLength(1);
    expect(afterUpload[0]).toMatchObject({
      source: "channel",
      kind: "media",
      target: "discord.com",
      state: "cancelled",
    });
  });

  it("P2-6: conditionally clears stale rate-limit runtime state after retry succeeds without overwriting newer error or airgap state", async () => {
    let callCount = 0;
    const reportsA: InternalIMChannelStatusReport[] = [];
    const adapterA = new DiscordBotAdapter({
      bindingId: "imc_dc_p2_6_a",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      maxInlineRateLimitWaitMs: 100,
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1 || callCount === 3) {
          return Response.json(
            { message: "Rate limited", retry_after: 10 },
            { status: 429 },
          );
        }
        return Response.json({
          id: `79500000000000000${String(callCount)}`,
          channel_id: DM_CHANNEL_ID,
          timestamp: "2026-12-16T01:30:00.000Z",
        });
      },
    });
    const runnerA: OutboundRunnerState = {
      bindingId: "imc_dc_p2_6_a",
      adapter: adapterA,
      roomId: "room_p2_6",
      persistedOutboundRoomId: "room_p2_6",
      outboundRoomEpoch: 1,
      anotherMeActorId: "act_am",
      humanActorId: "act_h",
      outboundSeq: 0,
      pendingCard: undefined,
    };
    const deliveryCtxA = {
      teamHub: {
        listEnabledBindings: async () => [],
        reportStatus: async (_id: string, r: InternalIMChannelStatusReport) => {
          reportsA.push(r);
          return true;
        },
        ingestInbound: async () => ({
          ok: true as const,
          value: { accepted: true, kind: "message" as const },
        }),
        listOutbound: async () => undefined,
      },
      logger: silentLogger(),
      setTypingBestEffort: () => undefined,
    };
    const event1 = {
      room_seq: 1,
      event_type: "message_created" as const,
      message_id: "msg_p2_6_1",
      author_actor_id: "act_am",
      message_kind: "conversation" as const,
      raw_message: "after cooldown",
    };

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T01:30:00.000Z"));
    const firstTry = await deliverChannelEvent(
      runnerA,
      event1,
      deliveryCtxA,
      "room_p2_6",
    );
    expect(firstTry).toBe(false);
    expect(reportsA[0]).toMatchObject({
      adapter_state_patch: {
        outbound_progress: {
          inFlightIntent: {
            stage: "chunk",
            index: 0,
            messageId: "msg_p2_6_1",
            roomId: "room_p2_6",
            roomSeq: 1,
            roomEpoch: 1,
          },
        },
      },
    });
    expect(reportsA.at(-1)).toMatchObject({
      runtime_status: "cooldown",
      runtime_error_code: "DISCORD_RATE_LIMITED",
    });
    expect(runnerA.activeOutboundRateLimitErrorCode).toBe(
      "DISCORD_RATE_LIMITED",
    );

    // Part A: Advance past 10s cooldown -> retry succeeds -> conditionally clears stale rate-limit state!
    vi.advanceTimersByTime(11_000);
    const secondTry = await deliverChannelEvent(
      runnerA,
      event1,
      deliveryCtxA,
      "room_p2_6",
    );
    expect(secondTry).toBe(true);
    expect(reportsA.at(-1)).toMatchObject({
      outbound_room_seq: 1,
      runtime_status: "connected",
      clear_error_code: true,
      clear_cooldown: true,
    });
    expect(runnerA.activeOutboundRateLimitErrorCode).toBeUndefined();

    // Part B: Enter rate-limit cooldown again, then a newer non-rate-limit adapter status arrives
    // (e.g. gateway DISCORD_NETWORK_ERROR) -> syncRunnerRateLimitFromAdapterStatus clears the
    // tracked rate-limit marker so a later successful outbound send MUST NOT overwrite the newer error!
    const event2 = {
      ...event1,
      room_seq: 2,
      message_id: "msg_p2_6_2",
    };
    const thirdTry = await deliverChannelEvent(
      runnerA,
      event2,
      deliveryCtxA,
      "room_p2_6",
    );
    expect(thirdTry).toBe(false);
    expect(runnerA.activeOutboundRateLimitErrorCode).toBe(
      "DISCORD_RATE_LIMITED",
    );

    syncRunnerRateLimitFromAdapterStatus(runnerA, {
      runtimeStatus: "error",
      errorCode: "DISCORD_NETWORK_ERROR",
    });
    expect(runnerA.activeOutboundRateLimitErrorCode).toBeUndefined();

    vi.advanceTimersByTime(11_000);
    const reportsB: InternalIMChannelStatusReport[] = [];
    const fourthTry = await deliverChannelEvent(
      runnerA,
      event2,
      {
        ...deliveryCtxA,
        teamHub: {
          ...deliveryCtxA.teamHub,
          reportStatus: async (_id, r) => {
            reportsB.push(r);
            return true;
          },
        },
      },
      "room_p2_6",
    );
    expect(fourthTry).toBe(true);
    expect(reportsB.at(-1)?.runtime_status).toBeUndefined();
    expect(reportsB.at(-1)?.clear_error_code).toBeUndefined();
    expect(reportsB.at(-1)?.clear_cooldown).toBeUndefined();
  });
});
