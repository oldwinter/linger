import type { PendingQuestionCardState } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type {
  InboundCardAction,
  InboundChannelMessage,
} from "../../src/channels/adapter.js";
import { deliverChannelEvent } from "../../src/channels/outbound-delivery.js";
import {
  parseOutboundEventProgress,
  recordRunnerSendFailureRateLimitState,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery-helpers.js";
import { attachPendingCardOriginMeta } from "../../src/channels/pending-card-codec.js";
import {
  DISCORD_GATEWAY_OP,
  DISCORD_MAX_INBOUND_MEDIA_BYTES,
  DISCORD_MAX_TEXT_CHARS,
  DiscordBotAdapter,
  discordCardDecisionTag,
  splitDiscordText,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

const BOT_ID = "123456789012345678";
const VALID_TOKEN = [
  Buffer.from(BOT_ID, "utf8").toString("base64url"),
  "Round2Ts",
  "SyntheticDiscordRound2Token01234",
].join(".");
const OWNER_ID = "222333444555666777";
const DM_CHANNEL_ID = "888777666555444333";

function silentLogger() {
  return createJsonLogger({
    service: "channels-discord-r2-p2",
    level: "off",
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function parseBodyJson(body: RequestInit["body"]): Record<string, unknown> {
  if (typeof body !== "string" || !body) return {};
  return JSON.parse(body) as Record<string, unknown>;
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
          session_id: "sess_r2_p2",
          user: { id: BOT_ID, username: "lingerx_bot" },
        },
      }),
    });
  }

  dispatch(t: string, d: Record<string, unknown>, s = 2): void {
    this.onmessage?.({
      data: JSON.stringify({ op: DISCORD_GATEWAY_OP.DISPATCH, s, t, d }),
    });
  }
}

function makeDiscordBinding(
  id: string,
  adapterState: Record<string, unknown>,
  pendingCard?: Record<string, unknown>,
  roomId = "room_dc_r2_p2",
): InternalIMChannelBinding {
  return {
    id,
    tenant_id: "ten_1",
    account_id: "acc_1",
    human_actor_id: "act_h",
    provider: "discord",
    enabled: true,
    credentials: { bot_token: VALID_TOKEN },
    config: { bot_id: BOT_ID, remote_user_id: OWNER_ID },
    adapter_state: structuredClone(adapterState),
    another_me_actor_id: "act_am",
    another_me_room_id: roomId,
    outbound_room_id: roomId,
    outbound_room_seq: 1,
    outbound_room_epoch: 1,
    ...(pendingCard ? { pending_card: structuredClone(pendingCard) } : {}),
    runtime_status: "connected",
  };
}

function countOpenFences(chunk: string): { opens: number; openAtEnd: boolean } {
  let openTicks: string | undefined;
  let opens = 0;
  for (const line of chunk.split("\n")) {
    if (openTicks) {
      const m = /^[ \t]{0,3}(`{3,})[ \t]*$/.exec(line);
      if (m?.[1] && m[1].length >= openTicks.length) {
        openTicks = undefined;
      }
    } else {
      const m = /^[ \t]{0,3}(`{3,})([^`\n]*)$/.exec(line);
      if (m?.[1]) {
        openTicks = m[1];
        opens += 1;
      }
    }
  }
  return { opens, openAtEnd: openTicks !== undefined };
}

afterEach(() => {
  vi.useRealTimers();
  resetNodeAirgapForTest();
});

describe("PR #1603 Codex Round 2 Closure — R2-P2-1: Markdown 2000-char fence splitting after blank line", () => {
  it("handles exact Codex repro (1988*'p' + '\\n```ts\\n\\n' + 2500*'x' + '\\n```') with balanced <=2000-char chunks", () => {
    const exactRepro = `${"p".repeat(1988)}\n\`\`\`ts\n\n${"x".repeat(2500)}\n\`\`\``;
    const chunks = splitDiscordText(exactRepro, DISCORD_MAX_TEXT_CHARS);

    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks[0]).toBe("p".repeat(1988));
    let reconstructedX = "";
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
      const balance = countOpenFences(chunk);
      expect(balance.openAtEnd).toBe(false);
    }
    for (const codeChunk of chunks.slice(1)) {
      expect(codeChunk.startsWith("```ts\n")).toBe(true);
      expect(codeChunk.endsWith("\n```")).toBe(true);
      const body = codeChunk.slice("```ts\n".length, -"\n```".length);
      expect(body.trim().length).toBeGreaterThan(0);
      reconstructedX += body.replace(/\n/g, "");
    }
    expect(reconstructedX).toBe("x".repeat(2500));

    // Spaces/tabs on blank line inside fence near limit.
    const spacedBlank = `${"p".repeat(1984)}\n\`\`\`ts\n   \t \n${"y".repeat(2500)}\n\`\`\``;
    const spacedChunks = splitDiscordText(spacedBlank, DISCORD_MAX_TEXT_CHARS);
    expect(spacedChunks[0]).toBe("p".repeat(1984));
    for (const chunk of spacedChunks) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
      expect(countOpenFences(chunk).openAtEnd).toBe(false);
    }

    // Surrogate-pair emoji crossing maxBodyLen boundary right after blank line.
    const emojiBoundary = `${"p".repeat(1987)}\n\`\`\`ts\n\n${"😀".repeat(1200)}\n\`\`\``;
    const emojiChunks = splitDiscordText(emojiBoundary, DISCORD_MAX_TEXT_CHARS);
    expect(emojiChunks[0]).toBe("p".repeat(1987));
    for (const chunk of emojiChunks) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
      expect(countOpenFences(chunk).openAtEnd).toBe(false);
    }

    // Chunk-leading fence with >2000 blank lines before code content.
    const hugeBlankLead = `\`\`\`ts\n${"\n".repeat(2200)}const ok = 1;\n\`\`\``;
    const hugeBlankChunks = splitDiscordText(
      hugeBlankLead,
      DISCORD_MAX_TEXT_CHARS,
    );
    expect(hugeBlankChunks.length).toBeGreaterThanOrEqual(1);
    for (const chunk of hugeBlankChunks) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
      expect(countOpenFences(chunk).openAtEnd).toBe(false);
    }
    expect(hugeBlankChunks.join("\n")).toContain("const ok = 1;");
  });
});

describe("PR #1603 Codex Round 2 Closure — R2-P2-2: durable ambiguous-delivery pause across polls and Q1 retries", () => {
  it("persists outbound_progress.ambiguousDelivery on 2xx missing message id so subsequent polls and restarts do not re-POST", async () => {
    let postCount = 0;
    const persistedAdapterState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
    };

    const makeAdapter = () =>
      new DiscordBotAdapter({
        bindingId: "imc_r2_p2_2_out",
        botToken: VALID_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: structuredClone(persistedAdapterState),
        logger: silentLogger(),
        fetchImpl: async () => {
          postCount += 1;
          return Response.json({ channel_id: DM_CHANNEL_ID });
        },
      });

    const event = {
      room_seq: 1,
      event_type: "message_created" as const,
      message_id: "msg_ambig_1",
      author_actor_id: "act_am",
      message_kind: "conversation" as const,
      raw_message: "ambiguous outbound payload",
    };

    const deliveryCtx = {
      teamHub: {
        listEnabledBindings: async () => [],
        reportStatus: async (_id: string, r: InternalIMChannelStatusReport) => {
          if (r.adapter_state_patch) {
            for (const [k, v] of Object.entries(r.adapter_state_patch)) {
              if (v === null) delete persistedAdapterState[k];
              else persistedAdapterState[k] = structuredClone(v);
            }
          }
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

    const runner1: OutboundRunnerState = {
      bindingId: "imc_r2_p2_2_out",
      adapter: makeAdapter(),
      roomId: "room_ambig",
      persistedOutboundRoomId: "room_ambig",
      outboundRoomEpoch: 1,
      anotherMeActorId: "act_am",
      humanActorId: "act_h",
      outboundSeq: 0,
      pendingCard: undefined,
    };

    // Poll 1: POSTs once, gets 200 {} -> persists durable ambiguousDelivery marker!
    const first = await deliverChannelEvent(
      runner1,
      event,
      deliveryCtx,
      "room_ambig",
    );
    expect(first).toBe(false);
    expect(postCount).toBe(1);
    expect(persistedAdapterState.outbound_progress).toMatchObject({
      roomId: "room_ambig",
      roomSeq: 1,
      sentChunks: 0,
      ambiguousDelivery: {
        stage: "chunk",
        index: 0,
        errorCode: "DISCORD_AMBIGUOUS_DELIVERY",
      },
    });

    // Poll 2 on same runner: MUST pause immediately with ZERO additional POSTs!
    const second = await deliverChannelEvent(
      runner1,
      event,
      deliveryCtx,
      "room_ambig",
    );
    expect(second).toBe(false);
    expect(postCount).toBe(1);

    // Poll 3 after simulated restart hydrating outbound_progress from DB: still ZERO additional POSTs!
    const runner2: OutboundRunnerState = {
      ...runner1,
      adapter: makeAdapter(),
      outboundProgress: parseOutboundEventProgress(
        persistedAdapterState.outbound_progress,
      ),
    };
    const third = await deliverChannelEvent(
      runner2,
      event,
      deliveryCtx,
      "room_ambig",
    );
    expect(third).toBe(false);
    expect(postCount).toBe(1);
  });

  it("persists pending_question_delivery.ambiguousDelivery on 2xx missing message id so Q1 text/button retries never re-POST Q2", async () => {
    const decisionId = "dec_r2_p2_2_q";
    const tag = discordCardDecisionTag(decisionId);
    const q1MsgId = "850000000000000001";
    const initialQ1: PendingQuestionCardState = attachPendingCardOriginMeta(
      {
        kind: "question",
        decisionId,
        version: 1,
        title: "Wizard",
        currentIndex: 0,
        questions: [
          {
            id: "q1",
            prompt: "Step 1",
            input: "radio",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
          },
          {
            id: "q2",
            prompt: "Step 2",
            input: "radio",
            options: [
              { id: "x", label: "X" },
              { id: "y", label: "Y" },
            ],
          },
        ],
        answers: {},
        promptedAtMs: Date.parse("2026-12-16T03:00:00.000Z"),
      },
      { roomId: "room_dc_r2_p2", roomSeq: 1 },
    ) as PendingQuestionCardState;

    const persistedAdapterState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
      active_card_ref: {
        tag,
        decisionId,
        kind: "question",
        version: 1,
        stepIndex: 0,
        messageId: q1MsgId,
        selectedCheckboxes: [],
      },
    };
    let persistedPendingCard: Record<string, unknown> | undefined =
      structuredClone(initialQ1) as unknown as Record<string, unknown>;
    let q2Posts = 0;

    const makeTeamHub = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [
        makeDiscordBinding(
          "imc_r2_p2_2_q",
          persistedAdapterState,
          persistedPendingCard,
        ),
      ],
      reportStatus: async (_id, report) => {
        if (report.adapter_state_patch) {
          for (const [k, v] of Object.entries(report.adapter_state_patch)) {
            if (v === null) delete persistedAdapterState[k];
            else persistedAdapterState[k] = structuredClone(v);
          }
        }
        if (report.pending_card) {
          persistedPendingCard = structuredClone(report.pending_card);
        }
        return true;
      },
      checkDecisionOpen: async () => "open",
      decideCard: async () => "ok",
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message", room_id: "room_dc_r2_p2" },
      }),
      listOutbound: async () => ({
        room_id: "room_dc_r2_p2",
        another_me_actor_id: "act_am",
        human_actor_id: "act_h",
        latest_room_seq: 1,
        has_more: false,
        items: [],
      }),
    });

    const fetchMock: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (
        init?.method === "POST" &&
        url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
      ) {
        q2Posts += 1;
        return Response.json({ channel_id: DM_CHANNEL_ID }); // 200 missing id!
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    };

    const runInstance = () => {
      const sockets: ControlledSocket[] = [];
      const sup = new ChannelSupervisor({
        teamHub: makeTeamHub(),
        logger: silentLogger(),
        createAdapter: (b) =>
          new DiscordBotAdapter({
            bindingId: b.id,
            botToken: VALID_TOKEN,
            botId: BOT_ID,
            remoteUserId: OWNER_ID,
            initialState: b.adapter_state,
            initialPendingCard: b.pending_card as
              | PendingQuestionCardState
              | undefined,
            logger: silentLogger(),
            fetchImpl: fetchMock,
            inboundMaxRetries: 3,
            inboundRetryBaseDelayMs: 5,
            webSocketFactory: () => {
              const s = new ControlledSocket();
              sockets.push(s);
              return s;
            },
          }),
      });
      return { sup, sockets };
    };

    const p1 = runInstance();
    await p1.sup.reconcile();
    await vi.waitFor(() => expect(p1.sockets.length).toBe(1));
    p1.sockets[0]!.bootReady();

    // Plain-text "1" triggers Q2 POST -> 200 without id -> durable ambiguousDelivery=true!
    p1.sockets[0]!.dispatch(
      "MESSAGE_CREATE",
      {
        id: "850000000000000010",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "1",
        timestamp: "2026-12-16T03:01:00.000Z",
      },
      2,
    );
    await vi.waitFor(() => expect(q2Posts).toBe(1));
    await new Promise((r) => setTimeout(r, 40));

    expect(persistedAdapterState.pending_question_delivery).toMatchObject({
      phase: "dispatching_question",
      ambiguousDelivery: true,
      ambiguousErrorCode: "DISCORD_AMBIGUOUS_DELIVERY",
    });

    // Follow-up text "1" AND button click while ambiguous -> ZERO duplicate Q2 POSTs!
    p1.sockets[0]!.dispatch(
      "MESSAGE_CREATE",
      {
        id: "850000000000000011",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "1",
        timestamp: "2026-12-16T03:01:05.000Z",
      },
      3,
    );
    p1.sockets[0]!.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_retry_ambig",
        token: "tok_ambig",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: q1MsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qr:${tag}:1:0:1`, component_type: 2 },
      },
      4,
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(q2Posts).toBe(1);
    await p1.sup.stop();

    // Restart Process 2 and send another Q1 text "2" -> STILL zero duplicate Q2 POSTs!
    const p2 = runInstance();
    await p2.sup.reconcile();
    await vi.waitFor(() => expect(p2.sockets.length).toBe(1));
    p2.sockets[0]!.bootReady();
    p2.sockets[0]!.dispatch(
      "MESSAGE_CREATE",
      {
        id: "850000000000000012",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "2",
        timestamp: "2026-12-16T03:02:00.000Z",
      },
      2,
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(q2Posts).toBe(1);
    await p2.sup.stop();
  });
});

describe("PR #1603 Codex Round 2 Closure — R2-P2-3: older success never clears newer concurrent 429 rate-limit state", () => {
  it("preserves newer concurrent 429 cooldown in both DiscordBotAdapter and runner status reporting using monotonic generations", async () => {
    const now = Date.parse("2026-12-16T03:10:00.000Z");
    let releaseFirstPost!: () => void;
    const firstPostGate = new Promise<void>((r) => {
      releaseFirstPost = r;
    });
    let firstPostStarted!: () => void;
    const firstPostStartedGate = new Promise<void>((r) => {
      firstPostStarted = r;
    });

    let postSeq = 0;
    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r2_p2_3",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      nowMs: () => now,
      maxInlineRateLimitWaitMs: 100,
      fetchImpl: async () => {
        postSeq += 1;
        if (postSeq === 1) {
          firstPostStarted();
          await firstPostGate;
          return Response.json({
            id: "860000000000000001",
            channel_id: DM_CHANNEL_ID,
            timestamp: "2026-12-16T03:10:01.000Z",
          });
        }
        return Response.json(
          { message: "Rate limited", retry_after: 30 },
          { status: 429 },
        );
      },
    });

    const reports: InternalIMChannelStatusReport[] = [];
    const runner: OutboundRunnerState = {
      bindingId: "imc_r2_p2_3",
      adapter,
      roomId: "room_rl",
      persistedOutboundRoomId: "room_rl",
      outboundRoomEpoch: 1,
      anotherMeActorId: "act_am",
      humanActorId: "act_h",
      outboundSeq: 0,
      pendingCard: undefined,
      activeOutboundRateLimitErrorCode: "DISCORD_RATE_LIMITED",
      outboundRateLimitGeneration: 1,
    };

    // 1. Older outbound request R1 starts while runner has prior stale rate-limit code (gen 1).
    const r1Promise = deliverChannelEvent(
      runner,
      {
        room_seq: 1,
        event_type: "message_created",
        message_id: "msg_rl_1",
        author_actor_id: "act_am",
        message_kind: "conversation",
        raw_message: "older request R1",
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
      "room_rl",
    );
    await firstPostStartedGate;

    // 2. While R1 is in flight, concurrent request R2 hits a BRAND NEW HTTP 429 (30s cooldown)!
    const r2Outcome = await adapter.sendText({
      text: "concurrent request R2",
      roomSeq: 2,
    });
    expect(r2Outcome).toMatchObject({
      ok: false,
      errorCode: "DISCORD_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 30,
    });
    if (!r2Outcome.ok) {
      recordRunnerSendFailureRateLimitState(runner, r2Outcome);
    }
    expect(adapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "DISCORD_RATE_LIMITED",
    });

    // 3. Now older request R1 finishes with HTTP 200 OK!
    releaseFirstPost();
    const r1Delivered = await r1Promise;
    expect(r1Delivered).toBe(true);

    // Local adapter cooldown MUST STILL be active (R1 did NOT wipe R2's 429)!
    expect(adapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "DISCORD_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });
    // Runner rate-limit state MUST NOT be cleared, and TeamHub status report MUST NOT send clear_cooldown!
    expect(runner.activeOutboundRateLimitErrorCode).toBe(
      "DISCORD_RATE_LIMITED",
    );
    expect(reports.at(-1)?.clear_cooldown).toBeUndefined();
    expect(reports.at(-1)?.clear_error_code).toBeUndefined();
    expect(reports.at(-1)?.runtime_status).toBeUndefined();
  });

  it("re-asserts newer 429 cooldown if a concurrent 429 lands while an older clear_cooldown reportStatus is already in flight", async () => {
    const now = Date.parse("2026-12-16T03:15:00.000Z");
    let postCall = 0;
    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r2_p2_3_inflight",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      nowMs: () => now,
      maxInlineRateLimitWaitMs: 100,
      fetchImpl: async () => {
        postCall += 1;
        if (postCall === 1) {
          return Response.json({
            id: "861000000000000001",
            channel_id: DM_CHANNEL_ID,
            timestamp: "2026-12-16T03:15:01.000Z",
          });
        }
        return Response.json(
          { message: "Rate limited", retry_after: 25 },
          { status: 429 },
        );
      },
    });

    const reports: InternalIMChannelStatusReport[] = [];
    let releaseClearReport!: () => void;
    const clearReportGate = new Promise<void>((r) => {
      releaseClearReport = r;
    });
    let clearReportEntered!: () => void;
    const clearReportEnteredGate = new Promise<void>((r) => {
      clearReportEntered = r;
    });

    const runner: OutboundRunnerState = {
      bindingId: "imc_r2_p2_3_inflight",
      adapter,
      roomId: "room_rl_2",
      persistedOutboundRoomId: "room_rl_2",
      outboundRoomEpoch: 1,
      anotherMeActorId: "act_am",
      humanActorId: "act_h",
      outboundSeq: 0,
      pendingCard: undefined,
      activeOutboundRateLimitErrorCode: "DISCORD_RATE_LIMITED",
      outboundRateLimitGeneration: 1,
    };

    const r1 = deliverChannelEvent(
      runner,
      {
        room_seq: 1,
        event_type: "message_created",
        message_id: "msg_rl_if_1",
        author_actor_id: "act_am",
        message_kind: "conversation",
        raw_message: "in-flight clear test",
      },
      {
        teamHub: {
          listEnabledBindings: async () => [],
          reportStatus: async (_id, report) => {
            reports.push(report);
            if (report.clear_cooldown) {
              clearReportEntered();
              await clearReportGate;
            }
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
      "room_rl_2",
    );

    await clearReportEnteredGate;
    // Newer 429 hits while R1's clear_cooldown reportStatus is still in flight!
    const r2 = await adapter.sendText({ text: "r2", roomSeq: 2 });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      recordRunnerSendFailureRateLimitState(runner, r2);
    }
    releaseClearReport();
    await r1;

    expect(runner.activeOutboundRateLimitErrorCode).toBe(
      "DISCORD_RATE_LIMITED",
    );
    expect(reports.at(-1)).toMatchObject({
      runtime_status: "cooldown",
      runtime_error_code: "DISCORD_RATE_LIMITED",
    });
  });
});

describe("PR #1603 Codex Round 2 Closure — R2-P2-4: attachment-only CDN 503 retries cleanly while permanent failures preserve caption safety", () => {
  it("retries attachment-only CDN 503 in FIFO queue without marking completed as empty, and preserves caption '1' non-approval on permanent 404/oversized", async () => {
    const sockets: ControlledSocket[] = [];
    const delivered: InboundChannelMessage[] = [];
    let transient503Calls = 0;

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r2_p2_4",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      inboundMaxRetries: 4,
      inboundRetryBaseDelayMs: 5,
      inboundRetryMaxDelayMs: 15,
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          return Response.json({ url: "wss://gateway.discord.gg" });
        }
        if (url.startsWith("https://cdn.discordapp.com/transient/")) {
          transient503Calls += 1;
          if (transient503Calls < 3) {
            return new Response("Service Unavailable", { status: 503 });
          }
          return new Response(new Uint8Array([9, 8, 7, 6]), { status: 200 });
        }
        if (url.startsWith("https://cdn.discordapp.com/perm404/")) {
          return new Response("Not Found", { status: 404 });
        }
        return Response.json({});
      },
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets.push(s);
        return s;
      },
    });

    const ctrl = new AbortController();
    const run = adapter.start({
      signal: ctrl.signal,
      onStatus: async () => true,
      onInbound: async (msg) => {
        delivered.push(msg);
        return true;
      },
    });
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    const ws = sockets[0]!;
    ws.bootReady();

    // 1. Attachment-only message hits CDN 503 twice, then succeeds on attempt 3 with same externalId!
    ws.dispatch(
      "MESSAGE_CREATE",
      {
        id: "870000000000000001",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "",
        attachments: [
          {
            id: "att_503",
            filename: "invoice.pdf",
            content_type: "application/pdf",
            size: 4,
            url: "https://cdn.discordapp.com/transient/invoice.pdf",
          },
        ],
      },
      2,
    );

    // 2. Permanent 404 + oversized attachment with caption "1" MUST keep hasMedia: true & allowTextDecisionReply: false!
    ws.dispatch(
      "MESSAGE_CREATE",
      {
        id: "870000000000000002",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "1",
        attachments: [
          {
            id: "att_404",
            filename: "gone.png",
            content_type: "image/png",
            size: 128,
            url: "https://cdn.discordapp.com/perm404/gone.png",
          },
          {
            id: "att_oversized",
            filename: "huge.bin",
            content_type: "application/octet-stream",
            size: DISCORD_MAX_INBOUND_MEDIA_BYTES + 10,
            url: "https://cdn.discordapp.com/transient/huge.bin",
          },
        ],
      },
      3,
    );

    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(transient503Calls).toBe(3);
    expect(delivered[0]).toMatchObject({
      externalId: `${BOT_ID}:${DM_CHANNEL_ID}:870000000000000001`,
      text: "",
      hasMedia: true,
      allowTextDecisionReply: false,
    });
    expect(delivered[0]?.attachments).toHaveLength(1);
    expect(delivered[0]?.attachments?.[0]?.filename).toBe("invoice.pdf");

    expect(delivered[1]).toMatchObject({
      externalId: `${BOT_ID}:${DM_CHANNEL_ID}:870000000000000002`,
      text: "1",
      hasMedia: true,
      allowTextDecisionReply: false,
    });
    expect(delivered[1]?.attachments).toBeUndefined();

    ctrl.abort();
    await run;
  });

  it("does not mark an attachment-only message completed when CDN 503 exhausts all retries", async () => {
    const sockets: ControlledSocket[] = [];
    const delivered: InboundChannelMessage[] = [];
    let cdn503Mode = true;
    let cdnCalls = 0;

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r2_p2_4_exhaust",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      inboundMaxRetries: 1,
      inboundRetryBaseDelayMs: 5,
      inboundRetryMaxDelayMs: 10,
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          return Response.json({ url: "wss://gateway.discord.gg" });
        }
        if (url.startsWith("https://cdn.discordapp.com/outage/")) {
          cdnCalls += 1;
          if (cdn503Mode) {
            return new Response("Unavailable", { status: 503 });
          }
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }
        return Response.json({});
      },
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets.push(s);
        return s;
      },
    });

    const ctrl = new AbortController();
    const run = adapter.start({
      signal: ctrl.signal,
      onStatus: async () => true,
      onInbound: async (msg) => {
        delivered.push(msg);
        return true;
      },
    });
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    const ws = sockets[0]!;
    ws.bootReady();

    const msgPayload = {
      id: "871000000000000001",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID },
      content: "",
      attachments: [
        {
          id: "att_outage",
          filename: "photo.png",
          content_type: "image/png",
          size: 3,
          url: "https://cdn.discordapp.com/outage/photo.png",
        },
      ],
    };

    ws.dispatch("MESSAGE_CREATE", msgPayload, 2);
    await vi.waitFor(() => expect(cdnCalls).toBe(2));
    await new Promise((r) => setTimeout(r, 30));

    // Exhausted 503 MUST NOT deliver an empty message AND MUST NOT mark externalId completed!
    expect(delivered).toHaveLength(0);

    // After CDN recovers, redelivery of the same externalId is accepted (proving not marked completed)!
    cdn503Mode = false;
    ws.dispatch("MESSAGE_CREATE", msgPayload, 3);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]?.attachments).toHaveLength(1);

    ctrl.abort();
    await run;
  });
});

describe("PR #1603 Codex Round 2 Closure — R2-P2-5: bounded serial interaction queue rejects overflow and releases counters cleanly", () => {
  it("rejects overflowing clicks with Type 4 ephemeral feedback without unbounded growth and releases queue slots after success and errors", async () => {
    const sockets: ControlledSocket[] = [];
    const callbacks: Array<{ id: string; body: Record<string, unknown> }> = [];
    const actions: InboundCardAction[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let firstStarted!: () => void;
    const firstStartedGate = new Promise<void>((r) => {
      firstStarted = r;
    });

    const card: PendingQuestionCardState = {
      kind: "question",
      decisionId: "dec_r2_p2_5",
      version: 1,
      title: "Select flags",
      currentIndex: 0,
      answers: {},
      questions: [
        {
          id: "flags",
          prompt: "Pick flags",
          input: "checkbox",
          options: [
            { id: "f1", label: "Flag 1" },
            { id: "f2", label: "Flag 2" },
          ],
        },
      ],
    };
    const tag = discordCardDecisionTag(card.decisionId);
    const cardMsgId = "880000000000000001";

    let statusCall = 0;
    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r2_p2_5",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: {
          tag,
          decisionId: card.decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: cardMsgId,
          selectedCheckboxes: [],
        },
      },
      initialPendingCard: card,
      logger: silentLogger(),
      maxPendingInteractions: 2,
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        const body = parseBodyJson(init?.body);
        if (url.endsWith("/gateway/bot")) {
          return Response.json({ url: "wss://gateway.discord.gg" });
        }
        if (url.includes("/interactions/") && url.endsWith("/callback")) {
          const match = /\/interactions\/([^/]+)\//.exec(url);
          if (match?.[1]) callbacks.push({ id: match[1], body });
          return new Response(null, { status: 204 });
        }
        if (init?.method === "PATCH" && url.includes("/messages/")) {
          return Response.json({ id: cardMsgId });
        }
        return Response.json({});
      },
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets.push(s);
        return s;
      },
    });

    const ctrl = new AbortController();
    const run = adapter.start({
      signal: ctrl.signal,
      onInbound: async () => true,
      onStatus: async (u) => {
        if (u.adapterStatePatch?.checkbox_ui_sync) {
          statusCall += 1;
          if (statusCall === 1) {
            firstStarted();
            await firstGate;
          } else if (statusCall === 2) {
            throw new Error("Simulated transient status crash");
          }
        }
        return true;
      },
      onCardAction: async (a) => {
        actions.push(a);
        return "submitted";
      },
    });
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    const ws = sockets[0]!;
    ws.bootReady();

    // 1. Click #1 occupies slot 1 and blocks inside slow DB write.
    ws.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_q_1",
        token: "tok_1",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qt:${tag}:1:0:0`, component_type: 2 },
      },
      2,
    );
    await firstStartedGate;

    // 2. Click #2 occupies slot 2 (queued behind #1).
    ws.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_q_2",
        token: "tok_2",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qt:${tag}:1:0:1`, component_type: 2 },
      },
      3,
    );

    // 3. Clicks #3 and #4 overflow maxPendingInteractions=2 -> immediately rejected with Type 4 ephemeral notice!
    ws.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_q_overflow_3",
        token: "tok_3",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qs:${tag}:1:0`, component_type: 2 },
      },
      4,
    );
    ws.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_q_overflow_4",
        token: "tok_4",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qs:${tag}:1:0`, component_type: 2 },
      },
      5,
    );

    await vi.waitFor(() =>
      expect(
        callbacks.filter((c) => c.id.startsWith("ix_q_overflow_")),
      ).toHaveLength(2),
    );
    for (const cb of callbacks.filter((c) =>
      c.id.startsWith("ix_q_overflow_"),
    )) {
      expect(cb.body).toEqual({
        type: 4,
        data: {
          content:
            "Too many button clicks in progress. Please wait a moment and try again.",
          flags: 64,
        },
      });
    }
    expect(actions).toHaveLength(0);

    // 4. Release Click #1 (succeeds) and let Click #2 throw inside onStatus -> both slots MUST release cleanly!
    releaseFirst();
    await new Promise((r) => setTimeout(r, 40));

    // 5. Subsequent Submit click #5 MUST be accepted (proving zero slot leak after success + error)!
    ws.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_q_5_after_release",
        token: "tok_5",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qs:${tag}:1:0`, component_type: 2 },
      },
      6,
    );
    await vi.waitFor(() => expect(actions).toHaveLength(1));
    expect(actions[0]?.answerText).toBe("1");

    ctrl.abort();
    await run;
  });
});
