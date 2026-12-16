import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import {
  deliverChannelEvent,
  sendCardWithRetry,
  sendTextWithRetry,
} from "../../src/channels/outbound-delivery.js";
import {
  parseOutboundEventProgress,
  sendMediaWithRetry,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery-helpers.js";
import {
  DISCORD_GATEWAY_OP,
  DISCORD_MAX_TEXT_CHARS,
  DiscordBotAdapter,
  splitDiscordText,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";
import { DISCORD_MAX_API_RESPONSE_BYTES } from "../../src/channels/providers/discord/protocol.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

const BOT_ID = "123456789012345678";
const VALID_TOKEN = [
  Buffer.from(BOT_ID, "utf8").toString("base64url"),
  "Round3P2Ts",
  "SyntheticDiscordRound3P2Token012",
].join(".");
const OWNER_ID = "222333444555666777";
const DM_CHANNEL_ID = "888777666555444333";

function silentLogger() {
  return createJsonLogger({
    service: "channels-discord-r3-p2",
    level: "off",
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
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

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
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

  bootReady(): void {
    this.readyState = 1;
    this.onopen?.({});
    this.onmessage?.({
      data: JSON.stringify({
        op: DISCORD_GATEWAY_OP.HELLO,
        d: { heartbeat_interval: 60_000 },
      }),
    });
    this.onmessage?.({
      data: JSON.stringify({
        op: DISCORD_GATEWAY_OP.DISPATCH,
        s: 1,
        t: "READY",
        d: {
          session_id: "sess_r3_p2",
          resume_gateway_url: "wss://gateway.discord.gg",
          user: { id: BOT_ID, bot: true },
        },
      }),
    });
  }
}

function makeDiscordBinding(
  overrides: Partial<InternalIMChannelBinding> = {},
): InternalIMChannelBinding {
  return {
    id: "imc_dc_r3_p2",
    tenant_id: "ten_1",
    account_id: "acc_1",
    another_me_actor_id: "act_am",
    another_me_room_id: "room_r3_q",
    human_actor_id: "act_h",
    provider: "discord",
    enabled: true,
    runtime_status: "connected",
    credentials: { bot_token: VALID_TOKEN },
    config: { bot_id: BOT_ID, remote_user_id: OWNER_ID },
    outbound_room_id: "room_r3_q",
    outbound_room_epoch: 1,
    outbound_room_seq: 1,
    adapter_state: { dm_channel_id: DM_CHANNEL_ID },
    ...overrides,
  };
}

function assertMarkdownChunkInvariants(
  chunks: readonly string[],
  limit = DISCORD_MAX_TEXT_CHARS,
): void {
  expect(chunks.length).toBeGreaterThan(0);
  for (const chunk of chunks) {
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk.length).toBeLessThanOrEqual(limit);
    const lines = chunk.split("\n");
    let openTicks: number | undefined;
    let bodyLines: string[] = [];
    for (const line of lines) {
      if (openTicks === undefined) {
        const opened = /^[ \t]*(`{3,})([^\n`]*)$/.exec(line);
        if (opened?.[1]) {
          openTicks = opened[1].length;
          bodyLines = [];
        }
      } else {
        const closed = /^[ \t]*(`{3,})[ \t]*$/.exec(line);
        if (closed?.[1] && closed[1].length >= openTicks) {
          expect(bodyLines.join("\n").trim().length).toBeGreaterThan(0);
          openTicks = undefined;
          bodyLines = [];
        } else {
          bodyLines.push(line);
        }
      }
    }
    expect(openTicks).toBeUndefined();
  }
}

describe("Discord Wave 1B-1 Round 3 P2 invariant closure (R3-P2-1..4)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R3-P2-1: swallows trailing whitespace before closing fence (exact Codex repro + 1975..2010 boundary property sweep)", () => {
    const exactRepro = "```ts\n\n" + "x".repeat(1989) + " \n```";
    const exactChunks = splitDiscordText(exactRepro);
    assertMarkdownChunkInvariants(exactChunks);
    expect(exactChunks).toHaveLength(1);
    expect(exactChunks[0]).toContain("x".repeat(1989));

    const variants: Array<(n: number) => string> = [
      (n) => "```ts\n\n" + "x".repeat(n) + " \n```",
      (n) => "```ts\n" + "x".repeat(n) + "   \n  \n```",
      (n) => "```ts\n\n" + "x".repeat(n) + "\t \n   ```",
      (n) => "```ts\n\n" + "x".repeat(n) + " \n```\nFollowing paragraph",
      (n) => "Intro line\n```json\n\n" + "y".repeat(n) + " \n```",
    ];
    for (let len = 1975; len <= 2010; len += 1) {
      for (const build of variants) {
        const input = build(len);
        const chunks = splitDiscordText(input);
        assertMarkdownChunkInvariants(chunks);
        const combinedNonWs = chunks
          .join("\n")
          .replace(/```[^\n]*/g, "")
          .replace(/\s+/g, "");
        const expectedNonWs = input
          .replace(/```[^\n]*/g, "")
          .replace(/\s+/g, "");
        expect(combinedNonWs).toBe(expectedNonWs);
      }
    }

    const multiBlankTrailing =
      "```ts\n\n" + "x".repeat(1989) + "   \n  \t \n```";
    const multiBlankChunks = splitDiscordText(multiBlankTrailing);
    assertMarkdownChunkInvariants(multiBlankChunks);
    expect(multiBlankChunks).toHaveLength(1);

    const blankFence = "```ts\n" + " ".repeat(2010) + "\n```\nAfter blank";
    const blankChunks = splitDiscordText(blankFence);
    assertMarkdownChunkInvariants(blankChunks);
    expect(blankChunks).toEqual(["After blank"]);
  });

  it("R3-P2-2: classifies EVERY post-2xx response read error on Discord text, card, and media POST as non-retryable ambiguousDelivery", async () => {
    const scenarios: Array<{
      readonly name: string;
      readonly makeResponse: (signal?: AbortSignal | null) => Response;
      readonly abortDuringRead?: boolean;
    }> = [
      {
        name: "stream_disconnect_mid_2xx_body",
        makeResponse: () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"id":"123'));
                controller.error(new Error("socket hang up"));
              },
            }),
            { status: 200 },
          ),
      },
      {
        name: "body_exceeds_size_limit_2xx",
        makeResponse: () =>
          new Response(
            new Uint8Array(DISCORD_MAX_API_RESPONSE_BYTES + 64).fill(0x61),
            { status: 200 },
          ),
      },
      {
        name: "invalid_json_2xx",
        makeResponse: () => new Response("<html>ok</html>", { status: 200 }),
      },
      {
        name: "empty_body_2xx",
        makeResponse: () => new Response("", { status: 200 }),
      },
      {
        name: "abort_during_2xx_body_read",
        abortDuringRead: true,
        makeResponse: (signal) =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                signal?.addEventListener("abort", () => {
                  controller.error(new DOMException("Aborted", "AbortError"));
                });
              },
            }),
            { status: 200 },
          ),
      },
    ];

    for (const sc of scenarios) {
      for (const kind of ["text", "card", "media"] as const) {
        let postCalls = 0;
        const ac = new AbortController();
        const adapter = new DiscordBotAdapter({
          bindingId: `imc_p2_2_${sc.name}_${kind}`,
          botToken: VALID_TOKEN,
          botId: BOT_ID,
          remoteUserId: OWNER_ID,
          initialState: { dm_channel_id: DM_CHANNEL_ID },
          logger: silentLogger(),
          fetchImpl: vi.fn(async (_input, init) => {
            postCalls += 1;
            const res = sc.makeResponse(init?.signal);
            if (sc.abortDuringRead) {
              queueMicrotask(() => ac.abort());
            }
            return res;
          }),
          sleepImpl: async () => undefined,
        });

        const runner: OutboundRunnerState = {
          bindingId: `imc_p2_2_${sc.name}_${kind}`,
          roomId: "room_p2_2",
          anotherMeActorId: "act_am",
          humanActorId: "act_h",
          pendingCard: undefined,
          outboundSeq: 0,
          signal: ac.signal,
          adapter,
        };

        const outcome =
          kind === "text"
            ? await sendTextWithRetry(runner, "Hello world", 1, "m_1")
            : kind === "card"
              ? await sendCardWithRetry(runner, {
                  text: "Approve?",
                  state: {
                    kind: "approval",
                    decisionId: "dec_p2_2",
                    version: 1,
                    title: "Approve?",
                    decisionKind: "runtime_permission",
                  },
                  roomSeq: 1,
                })
              : await sendMediaWithRetry(runner, {
                  filename: "note.txt",
                  mediaType: "text/plain",
                  bytes: new TextEncoder().encode("abc"),
                  roomSeq: 1,
                });

        expect(outcome.ok, `${sc.name}/${kind}`).toBe(false);
        if (!outcome.ok) {
          expect(outcome.ambiguousDelivery, `${sc.name}/${kind}`).toBe(true);
          expect(outcome.retryable, `${sc.name}/${kind}`).toBe(false);
          expect(outcome.errorCode, `${sc.name}/${kind}`).toBe(
            "DISCORD_AMBIGUOUS_DELIVERY",
          );
        }
        expect(postCalls, `${sc.name}/${kind}`).toBe(1);
      }
    }
  });

  it("R3-P2-3: persists Write-Ahead inFlightIntent before POST, retries ONLY status write-back on failed ambiguous commit, and never re-POSTs across polls or restart", async () => {
    let dbAdapterState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
    };
    let dbRuntimeStatus = "connected";
    let dbErrorCode: string | undefined;
    let postCalls = 0;
    let failNextReportStatus = false;
    const eventsOrder: string[] = [];

    const makeAdapter = () =>
      new DiscordBotAdapter({
        bindingId: "imc_r3_p2_3",
        botToken: VALID_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: dbAdapterState,
        logger: silentLogger(),
        fetchImpl: vi.fn(async () => {
          postCalls += 1;
          eventsOrder.push(`discord_post_${String(postCalls)}`);
          return new Response(JSON.stringify({ content: "missing id" }), {
            status: 200,
          });
        }),
        sleepImpl: async () => undefined,
      });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [],
      reportStatus: async (_id, report) => {
        if (failNextReportStatus) {
          failNextReportStatus = false;
          eventsOrder.push("report_failed");
          return false;
        }
        if (report.runtime_status) dbRuntimeStatus = report.runtime_status;
        if (report.runtime_error_code) dbErrorCode = report.runtime_error_code;
        if (report.adapter_state_patch) {
          dbAdapterState = { ...dbAdapterState, ...report.adapter_state_patch };
          const prog = report.adapter_state_patch.outbound_progress as
            | { inFlightIntent?: unknown; ambiguousDelivery?: unknown }
            | undefined;
          if (prog?.inFlightIntent) eventsOrder.push("wal_in_flight_intent");
          if (prog?.ambiguousDelivery) eventsOrder.push("wal_ambiguous_saved");
        }
        return true;
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async () => undefined,
    };

    const event = {
      room_seq: 1,
      event_type: "message_created" as const,
      message_id: "msg_r3_p2_3",
      author_actor_id: "act_am",
      author_kind: "agent" as const,
      message_kind: "conversation" as const,
      raw_message: "Important billing message",
    };

    const runner1: OutboundRunnerState = {
      bindingId: "imc_r3_p2_3",
      roomId: "room_p2_3",
      anotherMeActorId: "act_am",
      humanActorId: "act_h",
      pendingCard: undefined,
      persistedOutboundRoomId: "room_p2_3",
      outboundRoomEpoch: 2,
      outboundRoomEpochConfirmed: true,
      outboundSeq: 0,
      adapter: makeAdapter(),
    };

    let sawPreSendWal = false;
    const teamHubPoll1: ChannelsTeamHubClient = {
      ...teamHub,
      reportStatus: async (id, report) => {
        if (
          sawPreSendWal &&
          report.runtime_error_code === "DISCORD_AMBIGUOUS_DELIVERY"
        ) {
          failNextReportStatus = true;
        }
        const ok = await teamHub.reportStatus(id, report);
        if (
          (
            report.adapter_state_patch?.outbound_progress as
              | { inFlightIntent?: unknown }
              | undefined
          )?.inFlightIntent
        ) {
          sawPreSendWal = true;
        }
        return ok;
      },
    };
    const deliveryCtx1 = {
      teamHub: teamHubPoll1,
      logger: silentLogger(),
      setTypingBestEffort: () => undefined,
    };
    const r1 = await deliverChannelEvent(
      runner1,
      event,
      deliveryCtx1,
      "room_p2_3",
    );
    expect(r1).toBe(false);
    expect(postCalls).toBe(1);
    expect(eventsOrder).toEqual([
      "wal_in_flight_intent",
      "discord_post_1",
      "report_failed",
    ]);
    const dbSnapshotAfterCrash = structuredClone(dbAdapterState);
    expect(
      parseOutboundEventProgress(dbSnapshotAfterCrash.outbound_progress)
        ?.inFlightIntent,
    ).toEqual({
      intentId: expect.any(String),
      stage: "chunk",
      index: 0,
      messageId: "msg_r3_p2_3",
      roomId: "room_p2_3",
      roomSeq: 1,
      roomEpoch: 2,
    });

    const r2 = await deliverChannelEvent(
      runner1,
      event,
      { teamHub, logger: silentLogger(), setTypingBestEffort: () => undefined },
      "room_p2_3",
    );
    expect(r2).toBe(false);
    expect(postCalls).toBe(1);
    expect(dbRuntimeStatus).toBe("error");
    expect(dbErrorCode).toBe("DISCORD_AMBIGUOUS_DELIVERY");
    expect(eventsOrder).toContain("wal_ambiguous_saved");

    dbAdapterState = dbSnapshotAfterCrash;
    dbRuntimeStatus = "connected";
    dbErrorCode = undefined;
    const restartedRunner: OutboundRunnerState = {
      bindingId: "imc_r3_p2_3",
      roomId: "room_p2_3",
      anotherMeActorId: "act_am",
      humanActorId: "act_h",
      pendingCard: undefined,
      persistedOutboundRoomId: "room_p2_3",
      outboundRoomEpoch: 2,
      outboundRoomEpochConfirmed: true,
      outboundSeq: 0,
      outboundProgress: parseOutboundEventProgress(
        dbAdapterState.outbound_progress,
      ),
      adapter: makeAdapter(),
    };
    const rRestart = await deliverChannelEvent(
      restartedRunner,
      event,
      { teamHub, logger: silentLogger(), setTypingBestEffort: () => undefined },
      "room_p2_3",
    );
    expect(rRestart).toBe(false);
    expect(postCalls).toBe(1);
    expect(dbRuntimeStatus).toBe("error");
    expect(dbErrorCode).toBe("DISCORD_AMBIGUOUS_DELIVERY");

    let activeMode: "error" | "active" = "error";
    let pre503Posts = 0;
    let pre503DbState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
    };
    const runnerPre503: OutboundRunnerState = {
      bindingId: "imc_r3_p2_3_pre503",
      roomId: "room_p2_3",
      anotherMeActorId: "act_am",
      humanActorId: "act_h",
      pendingCard: undefined,
      persistedOutboundRoomId: "room_p2_3",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      outboundSeq: 0,
      adapter: new DiscordBotAdapter({
        bindingId: "imc_r3_p2_3_pre503",
        botToken: VALID_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: pre503DbState,
        logger: silentLogger(),
        fetchImpl: vi.fn(async () => {
          pre503Posts += 1;
          return new Response(JSON.stringify({ id: "msg_after_503" }), {
            status: 200,
          });
        }),
        sleepImpl: async () => undefined,
      }),
    };
    const pre503Ctx = {
      teamHub: {
        listEnabledBindings: async () => [],
        reportStatus: async (
          _id: string,
          report: InternalIMChannelStatusReport,
        ) => {
          if (report.adapter_state_patch) {
            pre503DbState = { ...pre503DbState, ...report.adapter_state_patch };
          }
          return true;
        },
        ingestInbound: async () => ({
          ok: true as const,
          value: { accepted: true, kind: "message" as const },
        }),
        listOutbound: async () => undefined,
        verifyBindingActive: async () => activeMode,
      },
      logger: silentLogger(),
      setTypingBestEffort: () => undefined,
    };
    expect(
      await deliverChannelEvent(runnerPre503, event, pre503Ctx, "room_p2_3"),
    ).toBe(false);
    expect(pre503Posts).toBe(0);
    expect(
      parseOutboundEventProgress(pre503DbState.outbound_progress)
        ?.inFlightIntent,
    ).toBeUndefined();
    activeMode = "active";
    expect(
      await deliverChannelEvent(runnerPre503, event, pre503Ctx, "room_p2_3"),
    ).toBe(true);
    expect(pre503Posts).toBe(1);
  });

  it("R3-P2-4: delayed READY clear cannot overwrite a concurrent 429 locally or on TeamHub, and stale T1 clear rejects against concurrent T2", async () => {
    let nowMs = Date.parse("2026-12-16T04:00:00.000Z");
    const dbState: {
      runtimeStatus: string;
      errorCode?: string;
      cooldownUntil?: string;
    } = { runtimeStatus: "starting" };
    const statusReports: InternalIMChannelStatusReport[] = [];

    let releaseReadyStatus!: () => void;
    const readyStatusGate = new Promise<void>((r) => {
      releaseReadyStatus = r;
    });
    let readyReportStarted!: () => void;
    const readyStartedGate = new Promise<void>((r) => {
      readyReportStarted = r;
    });
    let blockedFirstReady = false;

    const applyConditionalDbStatus = (
      report: InternalIMChannelStatusReport,
    ): void => {
      statusReports.push(report);
      if (report.conditional_runtime_clear) {
        const statusMatches =
          !report.expected_runtime_status ||
          dbState.runtimeStatus === report.expected_runtime_status;
        const codeMatches =
          !report.expected_runtime_error_code ||
          dbState.errorCode === report.expected_runtime_error_code;
        const cooldownMatches = report.expected_cooldown_absent
          ? dbState.cooldownUntil === undefined &&
            dbState.runtimeStatus !== "cooldown"
          : !report.expected_cooldown_until ||
            dbState.cooldownUntil === report.expected_cooldown_until;
        if (statusMatches && codeMatches && cooldownMatches) {
          if (report.runtime_status) {
            dbState.runtimeStatus = report.runtime_status;
          }
          if (report.clear_error_code) dbState.errorCode = undefined;
          if (report.clear_cooldown) dbState.cooldownUntil = undefined;
        }
        return;
      }
      if (report.runtime_status) dbState.runtimeStatus = report.runtime_status;
      if (report.clear_error_code) {
        dbState.errorCode = undefined;
      } else if (report.runtime_error_code !== undefined) {
        dbState.errorCode = report.runtime_error_code;
      }
      if (report.clear_cooldown) {
        dbState.cooldownUntil = undefined;
      } else if (report.cooldown_until !== undefined) {
        dbState.cooldownUntil = report.cooldown_until;
      }
    };

    let outboundAttempt = 0;
    const socket = new ControlledSocket();
    let createdAdapter!: DiscordBotAdapter;

    const sup = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeDiscordBinding({
            id: "imc_r3_p2_4",
            outbound_room_seq: 0,
            runtime_status: "starting",
          }),
        ],
        reportStatus: async (_id, report) => {
          applyConditionalDbStatus(report);
          return true;
        },
        reportStatusDetailed: async (_id, report) => {
          if (report.conditional_runtime_clear && !blockedFirstReady) {
            blockedFirstReady = true;
            readyReportStarted();
            await readyStatusGate;
          }
          applyConditionalDbStatus(report);
          return { ok: true };
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => ({
          room_id: "room_r3_q",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items:
            outboundAttempt === 0
              ? [
                  {
                    room_seq: 1,
                    event_type: "message_created",
                    message_id: "m_r3_p2_4",
                    author_actor_id: "act_am",
                    author_kind: "agent",
                    message_kind: "conversation",
                    raw_message: "Trigger 429 while READY is in flight",
                  },
                ]
              : [],
        }),
      },
      logger: silentLogger(),
      createAdapter: (binding) => {
        createdAdapter = new DiscordBotAdapter({
          bindingId: binding.id,
          botToken: VALID_TOKEN,
          botId: BOT_ID,
          remoteUserId: OWNER_ID,
          initialState: binding.adapter_state,
          logger: silentLogger(),
          nowMs: () => nowMs,
          fetchImpl: vi.fn(async (input, init) => {
            const url = requestUrl(input);
            if (url.endsWith("/gateway/bot")) {
              return new Response(
                JSON.stringify({ url: "wss://gateway.discord.gg" }),
                { status: 200 },
              );
            }
            if (
              url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`) &&
              init?.method === "POST"
            ) {
              outboundAttempt += 1;
              await readyStartedGate;
              return new Response(JSON.stringify({ retry_after: 30 }), {
                status: 429,
                headers: { "retry-after": "30" },
              });
            }
            return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
          }),
          webSocketFactory: () => socket,
          sleepImpl: async () => undefined,
        });
        return createdAdapter;
      },
    });

    await sup.reconcile();
    await vi.waitFor(() => expect(socket.onmessage).not.toBeNull());
    socket.bootReady();
    await readyStartedGate;

    await vi.waitFor(() => {
      expect(dbState.runtimeStatus).toBe("cooldown");
      expect(dbState.errorCode).toBe("DISCORD_RATE_LIMITED");
      expect(dbState.cooldownUntil).toBe("2026-12-16T04:00:30.000Z");
    });

    releaseReadyStatus();
    await new Promise((r) => setTimeout(r, 40));

    const readyClearReport = statusReports.find(
      (r) => r.conditional_runtime_clear === true,
    );
    expect(readyClearReport).toMatchObject({
      runtime_status: "connected",
      clear_error_code: true,
      clear_cooldown: true,
      conditional_runtime_clear: true,
      expected_cooldown_absent: true,
    });
    expect(dbState.runtimeStatus).toBe("cooldown");
    expect(dbState.errorCode).toBe("DISCORD_RATE_LIMITED");
    expect(dbState.cooldownUntil).toBe("2026-12-16T04:00:30.000Z");
    expect(createdAdapter.canSend().ok).toBe(false);

    await sup.stop();

    const t1 = "2026-12-16T04:00:05.000Z";
    const t2 = "2026-12-16T04:05:00.000Z";
    nowMs = Date.parse("2026-12-16T04:00:10.000Z");
    dbState.runtimeStatus = "cooldown";
    dbState.errorCode = "DISCORD_RATE_LIMITED";
    dbState.cooldownUntil = t1;

    const adapterB = new DiscordBotAdapter({
      bindingId: "imc_r3_p2_4b",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      initialCooldownUntilMs: Date.parse(t1),
      logger: silentLogger(),
      nowMs: () => nowMs,
      fetchImpl: vi.fn(
        async () =>
          new Response(JSON.stringify({ id: "msg_b1" }), { status: 200 }),
      ),
      sleepImpl: async () => undefined,
    });

    const runnerB: OutboundRunnerState = {
      bindingId: "imc_r3_p2_4b",
      roomId: "room_p2_4b",
      anotherMeActorId: "act_am",
      humanActorId: "act_h",
      pendingCard: undefined,
      persistedOutboundRoomId: "room_p2_4b",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      outboundSeq: 0,
      activeOutboundRateLimitErrorCode: "DISCORD_RATE_LIMITED",
      activeOutboundRateLimitCooldownUntil: t1,
      outboundRateLimitGeneration: 1,
      adapter: adapterB,
    };

    const reportsB: InternalIMChannelStatusReport[] = [];
    const okB = await deliverChannelEvent(
      runnerB,
      {
        room_seq: 1,
        event_type: "message_created",
        message_id: "m_p2_4b",
        author_actor_id: "act_am",
        author_kind: "agent",
        message_kind: "conversation",
        raw_message: "Clear T1 while T2 landed concurrently",
      },
      {
        teamHub: {
          listEnabledBindings: async () => [],
          reportStatus: async (_id, report) => {
            reportsB.push(report);
            if (report.conditional_runtime_clear) {
              dbState.runtimeStatus = "cooldown";
              dbState.errorCode = "DISCORD_RATE_LIMITED";
              dbState.cooldownUntil = t2;
            }
            applyConditionalDbStatus(report);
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
      "room_p2_4b",
    );
    expect(okB).toBe(true);
    const conditionalClearB = reportsB.find(
      (r) => r.conditional_runtime_clear === true,
    );
    expect(conditionalClearB).toMatchObject({
      conditional_runtime_clear: true,
      expected_runtime_status: "cooldown",
      expected_runtime_error_code: "DISCORD_RATE_LIMITED",
      expected_cooldown_until: t1,
    });
    expect(dbState.runtimeStatus).toBe("cooldown");
    expect(dbState.errorCode).toBe("DISCORD_RATE_LIMITED");
    expect(dbState.cooldownUntil).toBe(t2);
  });
});
