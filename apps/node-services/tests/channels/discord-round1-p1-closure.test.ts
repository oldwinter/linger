import type {
  PendingCardState,
  PendingQuestionCardState,
} from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../../src/airgap-runtime.js";
import type {
  InboundCardAction,
  InboundChannelMessage,
} from "../../src/channels/adapter.js";
import { deliverChannelEvent } from "../../src/channels/outbound-delivery.js";
import type { OutboundRunnerState } from "../../src/channels/outbound-delivery-helpers.js";
import { attachPendingCardOriginMeta } from "../../src/channels/pending-card-codec.js";
import {
  DISCORD_GATEWAY_OP,
  DiscordBotAdapter,
  discordCardDecisionTag,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";
import { TelegramBotAdapter } from "../../src/channels/providers/telegram/index.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
} from "../../src/channels/teamhub-client.js";

const BOT_ID = "123456789012345678";
const VALID_TOKEN = [
  Buffer.from(BOT_ID, "utf8").toString("base64url"),
  "Round1Ts",
  "SyntheticDiscordRound1Token01234",
].join(".");
const OWNER_ID = "222333444555666777";
const STRANGER_ID = "999888777666555444";
const DM_CHANNEL_ID = "888777666555444333";
const TG_TOKEN = "987654321:AAH_round1_tg_parity_token_ABCDEFGHIJ";

function silentLogger() {
  return createJsonLogger({
    service: "channels-discord-r1-p1",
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
          session_id: "sess_r1_p1",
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
    another_me_room_id: "room_dc_r1",
    outbound_room_id: "room_dc_r1",
    outbound_room_seq: 1,
    outbound_room_epoch: 1,
    ...(pendingCard ? { pending_card: structuredClone(pendingCard) } : {}),
    runtime_status: "connected",
  };
}

function makeTwoStepQuestionCard(
  decisionId: string,
  roomId = "room_dc_r1",
  roomSeq = 1,
): PendingQuestionCardState {
  return attachPendingCardOriginMeta(
    {
      kind: "question",
      decisionId,
      messageId: `msg_${decisionId}`,
      version: 1,
      title: "Deploy Wizard",
      currentIndex: 0,
      questions: [
        {
          id: "q1",
          prompt: "Choose target",
          input: "radio",
          options: [
            { id: "staging", label: "Staging" },
            { id: "prod", label: "Prod" },
          ],
        },
        {
          id: "q2",
          prompt: "Confirm rollout?",
          input: "radio",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      ],
      answers: {},
      promptedAtMs: Date.parse("2026-12-16T01:00:00.000Z"),
    },
    { roomId, roomSeq },
  ) as PendingQuestionCardState;
}

function makeEmptyOutbound() {
  return {
    room_id: "room_dc_r1",
    another_me_actor_id: "act_am",
    human_actor_id: "act_h",
    latest_room_seq: 1,
    has_more: false,
    items: [],
  };
}

afterEach(() => {
  vi.useRealTimers();
  resetNodeAirgapForTest();
});

describe("PR #1603 Codex Round 1 Closure — P1-1: multi-step questionnaire WAL recovery", () => {
  it("recovers Q2 from pre-written WAL after Q1 final commit failure on Discord without deleting Q2 buttons or losing Q1 answer", async () => {
    const decisionId = "dec_r1_p1_1_btn";
    const tag = discordCardDecisionTag(decisionId);
    const q1MsgId = "770000000000000001";
    const q2MsgId = "770000000000000002";
    const initialQ1 = makeTwoStepQuestionCard(decisionId);

    let persistedPendingCard: Record<string, unknown> | undefined =
      structuredClone(initialQ1) as unknown as Record<string, unknown>;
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
    let failQ2FinalCommit = true;
    let q2SendCount = 0;
    const submitted: Array<{
      decisionId: string;
      answers?: Record<string, unknown>;
    }> = [];
    const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
    const followups: Array<Record<string, unknown>> = [];

    let resolveFinalFail!: () => void;
    const finalFailGate = new Promise<void>((r) => {
      resolveFinalFail = r;
    });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        makeDiscordBinding(
          "imc_dc_p1_1_btn",
          persistedAdapterState,
          persistedPendingCard,
        ),
      ],
      reportStatus: async (_id, report) => {
        const pending = report.pending_card as
          | { currentIndex?: number }
          | undefined;
        if (failQ2FinalCommit && pending?.currentIndex === 1) {
          resolveFinalFail();
          return false;
        }
        if (report.adapter_state_patch) {
          for (const [k, v] of Object.entries(report.adapter_state_patch)) {
            if (v === null) delete persistedAdapterState[k];
            else persistedAdapterState[k] = structuredClone(v);
          }
        }
        if (report.clear_pending_card) persistedPendingCard = undefined;
        else if (report.pending_card) {
          persistedPendingCard = structuredClone(report.pending_card);
        }
        return true;
      },
      checkDecisionOpen: async () => "open",
      decideCard: async (_id, id, req) => {
        submitted.push({
          decisionId: id,
          ...(req.answers ? { answers: req.answers } : {}),
        });
        return "ok";
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message", room_id: "room_dc_r1" },
      }),
      listOutbound: async () => makeEmptyOutbound(),
    };

    const sockets: ControlledSocket[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      const body = parseBodyJson(init?.body);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (
        init?.method === "POST" &&
        url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
      ) {
        q2SendCount += 1;
        return Response.json({
          id: q2MsgId,
          channel_id: DM_CHANNEL_ID,
          timestamp: "2026-12-16T01:01:00.000Z",
        });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/webhooks/")) {
        followups.push(body);
        return Response.json({ id: "770000000000000999" });
      }
      if (init?.method === "PATCH" && url.includes("/messages/")) {
        patches.push({ url, body });
        return Response.json({ id: q2MsgId });
      }
      return Response.json({});
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      createAdapter: (b) =>
        new DiscordBotAdapter({
          bindingId: b.id,
          botToken: VALID_TOKEN,
          botId: BOT_ID,
          remoteUserId: OWNER_ID,
          initialState: b.adapter_state,
          initialPendingCard: initialQ1,
          logger: silentLogger(),
          fetchImpl: fetchMock,
          webSocketFactory: () => {
            const s = new ControlledSocket();
            sockets.push(s);
            return s;
          },
          deferredInteractionRetryDelayMs: 10,
          deferredInteractionMaxRetries: 4,
        }),
    });

    await supervisor.reconcile();
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    const ws = sockets[0]!;
    ws.bootReady();

    // 1. User clicks Q1 option 0 ("staging"). Q2 is physically sent, receipt WAL is persisted with nextState,
    //    then final Q2 pending_card commit FAILS.
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_q1_pick",
      token: "tok_q1",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q1MsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tag}:1:0:0`, component_type: 2 },
    });
    await finalFailGate;
    await new Promise((r) => setTimeout(r, 25));

    expect(q2SendCount).toBe(1);
    expect(persistedAdapterState.pending_question_delivery).toMatchObject({
      phase: "sent_question",
      stepIndex: 1,
      nextState: { currentIndex: 1, answers: { q1: "staging" } },
    });

    // 2. While final commit is STILL failing, user clicks Q2 button -> MUST defer and NEVER delete Q2 buttons!
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_q2_while_failing",
      token: "tok_q2_fail",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q2MsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tag}:1:1:1`, component_type: 2 },
    });
    await new Promise((r) => setTimeout(r, 80));

    expect(patches.some((p) => p.url.includes(`/messages/${q2MsgId}`))).toBe(
      false,
    );
    expect(followups).toHaveLength(0);
    expect(submitted).toHaveLength(0);

    // 3. TeamHub recovers! User clicks Q2 option 1 ("no") WITHOUT Q1 ever being replayed.
    failQ2FinalCommit = false;
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_q2_recover",
      token: "tok_q2_ok",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q2MsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tag}:1:1:1`, component_type: 2 },
    });

    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    expect(q2SendCount).toBe(1);
    expect(submitted).toEqual([
      { decisionId, answers: { q1: "staging", q2: "no" } },
    ]);
    expect(persistedAdapterState.pending_question_delivery).toBeUndefined();

    await supervisor.stop();
  });

  it("commits WAL nextState before evaluating new plain-text '2' on both Discord and Telegram after final write failure and restart", async () => {
    for (const provider of ["discord", "telegram"] as const) {
      const decisionId = `dec_r1_p1_1_txt_${provider}`;
      const tag = discordCardDecisionTag(decisionId);
      const q1MsgId = provider === "discord" ? "771000000000000001" : 500;
      const q2MsgId = provider === "discord" ? "771000000000000002" : 501;
      const initialQ1 = makeTwoStepQuestionCard(decisionId);

      let persistedPendingCard: Record<string, unknown> | undefined =
        structuredClone(initialQ1) as unknown as Record<string, unknown>;
      const persistedAdapterState: Record<string, unknown> = {
        ...(provider === "discord"
          ? { dm_channel_id: DM_CHANNEL_ID }
          : { chat_id: "777" }),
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

      let failQ2Commit = true;
      let q2SendCount = 0;
      const submitted: Array<{
        decisionId: string;
        answers?: Record<string, unknown>;
      }> = [];
      let resolveCommitFailed!: () => void;
      const commitFailedGate = new Promise<void>((r) => {
        resolveCommitFailed = r;
      });

      const makeTeamHub = (): ChannelsTeamHubClient => ({
        listEnabledBindings: async () => [
          {
            ...makeDiscordBinding(
              `imc_${provider}_p1_1_txt`,
              persistedAdapterState,
              persistedPendingCard,
            ),
            provider,
            credentials: {
              bot_token: provider === "discord" ? VALID_TOKEN : TG_TOKEN,
            },
            config:
              provider === "discord"
                ? { bot_id: BOT_ID, remote_user_id: OWNER_ID }
                : { bot_id: "987654321", remote_user_id: "777" },
          },
        ],
        reportStatus: async (_id, report) => {
          const pending = report.pending_card as
            | { currentIndex?: number }
            | undefined;
          if (failQ2Commit && pending?.currentIndex === 1) {
            resolveCommitFailed();
            return false;
          }
          if (report.adapter_state_patch) {
            for (const [k, v] of Object.entries(report.adapter_state_patch)) {
              if (v === null) delete persistedAdapterState[k];
              else persistedAdapterState[k] = structuredClone(v);
            }
          }
          if (report.clear_pending_card) persistedPendingCard = undefined;
          else if (report.pending_card) {
            persistedPendingCard = structuredClone(report.pending_card);
          }
          return true;
        },
        checkDecisionOpen: async () => "open",
        decideCard: async (_id, id, req) => {
          submitted.push({
            decisionId: id,
            ...(req.answers ? { answers: req.answers } : {}),
          });
          return "ok";
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_dc_r1" },
        }),
        listOutbound: async () => makeEmptyOutbound(),
      });

      if (provider === "discord") {
        const fetch1: typeof fetch = async (input, init) => {
          const url = requestUrl(input);
          if (url.endsWith("/gateway/bot")) {
            return Response.json({ url: "wss://gateway.discord.gg" });
          }
          if (
            init?.method === "POST" &&
            url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
          ) {
            q2SendCount += 1;
            return Response.json({
              id: q2MsgId,
              channel_id: DM_CHANNEL_ID,
              timestamp: "2026-12-16T01:02:00.000Z",
            });
          }
          if (url.includes("/interactions/") && url.endsWith("/callback")) {
            return new Response(null, { status: 204 });
          }
          return Response.json({});
        };

        const runDiscordInstance = () => {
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
                  | PendingCardState
                  | undefined,
                logger: silentLogger(),
                fetchImpl: fetch1,
                webSocketFactory: () => {
                  const s = new ControlledSocket();
                  sockets.push(s);
                  return s;
                },
              }),
          });
          return { sup, sockets };
        };

        const p1 = runDiscordInstance();
        await p1.sup.reconcile();
        await vi.waitFor(() => expect(p1.sockets.length).toBe(1));
        p1.sockets[0]!.bootReady();
        p1.sockets[0]!.dispatch("INTERACTION_CREATE", {
          id: "ix_q1_restart",
          token: "tok_q1_restart",
          type: 3,
          channel_id: DM_CHANNEL_ID,
          user: { id: OWNER_ID },
          message: { id: q1MsgId, channel_id: DM_CHANNEL_ID },
          data: { custom_id: `qr:${tag}:1:0:0`, component_type: 2 },
        });
        await commitFailedGate;
        await p1.sup.stop();

        // Process 2 starts after TeamHub recovers. User sends plain text "2" (for Q2, NOT Q1!).
        failQ2Commit = false;
        const p2 = runDiscordInstance();
        await p2.sup.reconcile();
        await vi.waitFor(() => expect(p2.sockets.length).toBe(1));
        p2.sockets[0]!.bootReady();
        p2.sockets[0]!.dispatch("MESSAGE_CREATE", {
          id: "771000000000000099",
          channel_id: DM_CHANNEL_ID,
          author: { id: OWNER_ID },
          content: "2",
          timestamp: "2026-12-16T01:02:10.000Z",
        });

        await vi.waitFor(() => expect(submitted).toHaveLength(1));
        expect(q2SendCount).toBe(1);
        expect(submitted).toEqual([
          { decisionId, answers: { q1: "staging", q2: "no" } },
        ]);
        await p2.sup.stop();
      } else {
        const makeTgFetch = (
          firstPollUpdates: unknown[],
          sendMsgId: number,
        ): typeof fetch => {
          let polls = 0;
          return async (input, init) => {
            const method = requestUrl(input).split("/").pop() ?? "";
            if (method === "getUpdates") {
              polls += 1;
              if (polls === 1) {
                return Response.json({ ok: true, result: firstPollUpdates });
              }
              return new Promise<Response>((_res, rej) => {
                init?.signal?.addEventListener(
                  "abort",
                  () => rej(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              });
            }
            if (method === "sendMessage") {
              q2SendCount += 1;
              return Response.json({
                ok: true,
                result: { message_id: sendMsgId, date: 1735008100 },
              });
            }
            return Response.json({ ok: true, result: true });
          };
        };

        const makeTgSup = (fetchImpl: typeof fetch) =>
          new ChannelSupervisor({
            teamHub: makeTeamHub(),
            logger: silentLogger(),
            createAdapter: (b) =>
              new TelegramBotAdapter({
                bindingId: b.id,
                botToken: TG_TOKEN,
                botId: "987654321",
                remoteUserId: "777",
                initialState: b.adapter_state,
                initialPendingCard: b.pending_card as
                  | PendingCardState
                  | undefined,
                logger: silentLogger(),
                fetchImpl,
                sleepImpl: async () => undefined,
              }),
          });

        const sup1 = makeTgSup(
          makeTgFetch(
            [
              {
                update_id: 9001,
                callback_query: {
                  id: "cb_q1_tg",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: q1MsgId,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qr:${tag}:1:0:0`,
                },
              },
            ],
            q2MsgId as number,
          ),
        );
        await sup1.reconcile();
        await commitFailedGate;
        await sup1.stop();

        failQ2Commit = false;
        const sup2 = makeTgSup(
          makeTgFetch(
            [
              {
                update_id: 9002,
                message: {
                  message_id: 502,
                  date: 1735008110,
                  chat: { id: 777, type: "private" },
                  from: { id: 777, first_name: "Alice" },
                  text: "2",
                },
              },
            ],
            503,
          ),
        );
        await sup2.reconcile();
        await vi.waitFor(() => expect(submitted).toHaveLength(1));
        expect(q2SendCount).toBe(1);
        expect(submitted).toEqual([
          { decisionId, answers: { q1: "staging", q2: "no" } },
        ]);
        await sup2.stop();
      }
    }
  });
});

describe("PR #1603 Codex Round 1 Closure — P1-2: Discord inbound FIFO retry & clean abort", () => {
  it("retries transient inbound failures in strict FIFO order with externalId dedup without stalling on permanent rejections or stranger spam", async () => {
    const sockets: ControlledSocket[] = [];
    const delivered: Array<{ externalId: string; text: string }> = [];
    let m1Attempts = 0;

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_dc_p1_2",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets.push(s);
        return s;
      },
      inboundMaxRetries: 4,
      inboundRetryBaseDelayMs: 5,
      inboundRetryMaxDelayMs: 20,
    });

    const controller = new AbortController();
    const runPromise = adapter.start({
      signal: controller.signal,
      onStatus: async () => true,
      onInbound: async (msg: InboundChannelMessage) => {
        if (msg.text === "first") {
          m1Attempts += 1;
          if (m1Attempts < 3) {
            throw new Error("TeamHub inbound ingest failed (HTTP 503)");
          }
        }
        if (msg.text === "permanent-4xx") return false;
        delivered.push({ externalId: msg.externalId, text: msg.text });
        return true;
      },
    });

    await vi.waitFor(() => expect(sockets.length).toBe(1));
    const ws = sockets[0]!;
    ws.bootReady();

    ws.dispatch(
      "MESSAGE_CREATE",
      {
        id: "780000000000000001",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "first",
      },
      2,
    );
    // Duplicate of M1 while queued, plus 80 stranger spam messages (must NOT fill the 64-slot queue!).
    ws.dispatch(
      "MESSAGE_CREATE",
      {
        id: "780000000000000001",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "first",
      },
      3,
    );
    for (let i = 0; i < 80; i += 1) {
      ws.dispatch(
        "MESSAGE_CREATE",
        {
          id: `789000000000000${String(i).padStart(3, "0")}`,
          channel_id: "999000000000000000",
          author: { id: STRANGER_ID },
          content: `spam-${String(i)}`,
        },
        4 + i,
      );
    }
    ws.dispatch(
      "MESSAGE_CREATE",
      {
        id: "780000000000000002",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "permanent-4xx",
      },
      85,
    );
    ws.dispatch(
      "MESSAGE_CREATE",
      {
        id: "780000000000000003",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "third",
      },
      86,
    );

    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(m1Attempts).toBe(3);
    expect(delivered).toEqual([
      {
        externalId: `${BOT_ID}:${DM_CHANNEL_ID}:780000000000000001`,
        text: "first",
      },
      {
        externalId: `${BOT_ID}:${DM_CHANNEL_ID}:780000000000000003`,
        text: "third",
      },
    ]);

    // Later duplicate of already-completed M1 is also deduplicated.
    ws.dispatch(
      "MESSAGE_CREATE",
      {
        id: "780000000000000001",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "first",
      },
      87,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(delivered).toHaveLength(2);

    controller.abort();
    await runPromise;
  });

  it("aborts in-flight inbound retry sleep immediately when Air-Gapped Mode turns ON", async () => {
    const sockets: ControlledSocket[] = [];
    let attempts = 0;
    let sleepAborted = false;

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_dc_p1_2_abort",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets.push(s);
        return s;
      },
      inboundMaxRetries: 5,
      inboundRetryBaseDelayMs: 10_000,
      sleepImpl: (_ms, sig) =>
        new Promise((_resolve, reject) => {
          if (sig?.aborted) {
            sleepAborted = true;
            reject(new Error("aborted"));
            return;
          }
          sig?.addEventListener(
            "abort",
            () => {
              sleepAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
    });

    const controller = new AbortController();
    const runPromise = adapter.start({
      signal: controller.signal,
      onStatus: async () => true,
      onInbound: async () => {
        attempts += 1;
        throw new Error("TeamHub unavailable (503)");
      },
    });

    await vi.waitFor(() => expect(sockets.length).toBe(1));
    const ws = sockets[0]!;
    ws.bootReady();
    ws.dispatch("MESSAGE_CREATE", {
      id: "781000000000000001",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID },
      content: "queued-during-outage",
    });

    await vi.waitFor(() => expect(attempts).toBe(1));
    setNodeAirgapEnabled(true, "test", false);
    await runPromise;

    expect(sleepAborted).toBe(true);
    expect(attempts).toBe(1);
  });
});

describe("PR #1603 Codex Round 1 Closure — P1-3 & P1-4: immediate independent ACK & 3-checkpoint cancel guard", () => {
  it("dispatches interaction ACK independently without waiting for slow prior work and refuses checkbox persistence when ACK fails", async () => {
    const sockets: ControlledSocket[] = [];
    const ackedIds: string[] = [];
    const statusPatches: Array<Record<string, unknown>> = [];
    let failNextAck = false;

    let releaseFirstAction!: () => void;
    const firstActionGate = new Promise<void>((r) => {
      releaseFirstAction = r;
    });
    let firstActionStarted!: () => void;
    const firstActionStartedGate = new Promise<void>((r) => {
      firstActionStarted = r;
    });

    const card: PendingQuestionCardState = {
      kind: "question",
      decisionId: "dec_r1_p1_3",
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
    const cardMsgId = "790000000000000001";

    const fetchMock: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (
        init?.method === "POST" &&
        url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
      ) {
        return Response.json({
          id: cardMsgId,
          channel_id: DM_CHANNEL_ID,
          timestamp: "2026-12-16T01:10:00.000Z",
        });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        const match = /\/interactions\/([^/]+)\//.exec(url);
        if (failNextAck) {
          return Response.json(
            { code: 10062, message: "Unknown interaction" },
            { status: 404 },
          );
        }
        if (match?.[1]) ackedIds.push(match[1]);
        return new Response(null, { status: 204 });
      }
      if (init?.method === "PATCH" && url.includes("/messages/")) {
        return Response.json({ id: cardMsgId });
      }
      return Response.json({});
    };

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_dc_p1_3",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      fetchImpl: fetchMock,
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets.push(s);
        return s;
      },
    });
    await adapter.sendCard({ text: "Pick flags", state: card, roomSeq: 1 });

    const actions: InboundCardAction[] = [];
    let toggleCallCount = 0;
    const controller = new AbortController();
    const runPromise = adapter.start({
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async (update) => {
        if (update.adapterStatePatch?.active_card_ref) {
          toggleCallCount += 1;
          statusPatches.push(update.adapterStatePatch);
          if (toggleCallCount === 1) {
            firstActionStarted();
            await firstActionGate;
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

    // 1. Dispatch checkbox toggle #1 whose DB persistence (onStatus) blocks.
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_slow_toggle_1",
      token: "tok_1",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qt:${tag}:1:0:0`, component_type: 2 },
    });
    await firstActionStartedGate;

    // 2. While toggle #1 is STILL blocked, toggle #2's ACK fires immediately!
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_fast_ack_2",
      token: "tok_2",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qt:${tag}:1:0:1`, component_type: 2 },
    });
    await vi.waitFor(() => {
      expect(ackedIds).toEqual(["ix_slow_toggle_1", "ix_fast_ack_2"]);
    });
    expect(statusPatches).toHaveLength(1);

    releaseFirstAction();
    await vi.waitFor(() => expect(statusPatches).toHaveLength(2));

    // 3. Expired/failed ACK MUST NOT persist any invisible checkbox selection!
    failNextAck = true;
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_expired_toggle_3",
      token: "tok_3",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qt:${tag}:1:0:0`, component_type: 2 },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(statusPatches).toHaveLength(2);

    // 4. Submit with succeeding ACK: selection is still [0, 1] ("1,2").
    failNextAck = false;
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_submit_after_failed_ack",
      token: "tok_4",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qs:${tag}:1:0`, component_type: 2 },
    });
    await vi.waitFor(() => expect(actions).toHaveLength(1));
    expect(actions[0]?.answerText).toBe("1,2");

    controller.abort();
    await runPromise;
  });

  it("blocks internal decideCard at all three checkpoints (post-ACK abort, queue-dequeue revoke, pre-submit auth) and forwards AbortSignal", async () => {
    const decisionId = "dec_r1_p1_4";
    const tag = discordCardDecisionTag(decisionId);
    const cardMsgId = "791000000000000001";
    const approvalCard = {
      kind: "approval" as const,
      decisionId,
      version: 1,
      title: "Run production deploy?",
      decisionKind: "runtime_permission",
    };
    const approvalAdapterState = {
      dm_channel_id: DM_CHANNEL_ID,
      active_card_ref: {
        tag,
        decisionId,
        kind: "approval",
        version: 1,
        messageId: cardMsgId,
      },
    };

    const makeApprovalSup = (opts: {
      bindingId: string;
      fetchImpl: typeof fetch;
      sockets: ControlledSocket[];
      verifyBindingActive?: ChannelsTeamHubClient["verifyBindingActive"];
      ingestInbound?: ChannelsTeamHubClient["ingestInbound"];
      decideCard: NonNullable<ChannelsTeamHubClient["decideCard"]>;
    }) =>
      new ChannelSupervisor({
        teamHub: {
          listEnabledBindings: async () => [
            makeDiscordBinding(
              opts.bindingId,
              approvalAdapterState,
              approvalCard,
            ),
          ],
          ...(opts.verifyBindingActive
            ? { verifyBindingActive: opts.verifyBindingActive }
            : {}),
          reportStatus: async () => true,
          decideCard: opts.decideCard,
          ingestInbound:
            opts.ingestInbound ??
            (async () => ({
              ok: true,
              value: { accepted: true, kind: "message" },
            })),
          listOutbound: async () => makeEmptyOutbound(),
        },
        logger: silentLogger(),
        createAdapter: (b) =>
          new DiscordBotAdapter({
            bindingId: b.id,
            botToken: VALID_TOKEN,
            botId: BOT_ID,
            remoteUserId: OWNER_ID,
            initialState: b.adapter_state,
            initialPendingCard: approvalCard,
            logger: silentLogger(),
            fetchImpl: opts.fetchImpl,
            webSocketFactory: () => {
              const s = new ControlledSocket();
              opts.sockets.push(s);
              return s;
            },
          }),
      });

    // Checkpoint 1: Abort during ACK -> zero decideCard calls.
    {
      const sockets: ControlledSocket[] = [];
      const decideCalls: unknown[] = [];
      let ackStarted!: () => void;
      const ackStartedGate = new Promise<void>((r) => {
        ackStarted = r;
      });
      const sup = makeApprovalSup({
        bindingId: "imc_dc_p1_4_c1",
        sockets,
        fetchImpl: async (input, init) => {
          const url = requestUrl(input);
          if (url.endsWith("/gateway/bot")) {
            return Response.json({ url: "wss://gateway.discord.gg" });
          }
          if (url.includes("/interactions/") && url.endsWith("/callback")) {
            ackStarted();
            return new Promise<Response>((_res, rej) => {
              init?.signal?.addEventListener(
                "abort",
                () => rej(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          }
          return Response.json({});
        },
        decideCard: async (_b, id) => {
          decideCalls.push(id);
          return "ok";
        },
      });
      await sup.reconcile();
      await vi.waitFor(() => expect(sockets.length).toBe(1));
      sockets[0]!.bootReady();
      sockets[0]!.dispatch("INTERACTION_CREATE", {
        id: "ix_abort_during_ack",
        token: "tok_abort_ack",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `ap:${tag}:1:1`, component_type: 2 },
      });
      await ackStartedGate;
      await sup.revokeBinding("imc_dc_p1_4_c1", "test_revoke_during_ack");
      expect(decideCalls).toHaveLength(0);
      await sup.stop();
    }

    const fetchOkAck: typeof fetch = async (input) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        return new Response(null, { status: 204 });
      }
      return Response.json({ id: cardMsgId });
    };

    // Checkpoint 2: ACK succeeds while a prior inbound message holds runner.inboundChain;
    // revokeBinding fires before the queued card action dequeues -> zero decideCard calls!
    {
      const sockets: ControlledSocket[] = [];
      const decideCalls: unknown[] = [];
      let ingestStarted!: () => void;
      const ingestStartedGate = new Promise<void>((r) => {
        ingestStarted = r;
      });
      let releaseIngest!: () => void;
      const releaseIngestGate = new Promise<void>((r) => {
        releaseIngest = r;
      });
      let ackDone!: () => void;
      const ackDoneGate = new Promise<void>((r) => {
        ackDone = r;
      });

      const sup = makeApprovalSup({
        bindingId: "imc_dc_p1_4_c2",
        sockets,
        fetchImpl: async (input) => {
          const res = await fetchOkAck(input);
          if (requestUrl(input).includes("/interactions/")) ackDone();
          return res;
        },
        ingestInbound: async () => {
          ingestStarted();
          await releaseIngestGate;
          return { ok: true, value: { accepted: true, kind: "message" } };
        },
        decideCard: async (_b, id) => {
          decideCalls.push(id);
          return "ok";
        },
      });
      await sup.reconcile();
      await vi.waitFor(() => expect(sockets.length).toBe(1));
      sockets[0]!.bootReady();

      // Hold runner.inboundChain with a normal chat message.
      sockets[0]!.dispatch("MESSAGE_CREATE", {
        id: "791000000000000099",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "hello blocking chain",
      });
      await ingestStartedGate;

      // Queue an acked approval interaction behind it.
      sockets[0]!.dispatch("INTERACTION_CREATE", {
        id: "ix_queued_behind_inbound",
        token: "tok_queued",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `ap:${tag}:1:1`, component_type: 2 },
      });
      await ackDoneGate;
      await new Promise((r) => setTimeout(r, 15));

      // Revoke binding BEFORE releasing the blocking inbound work.
      const revokePromise = sup.revokeBinding(
        "imc_dc_p1_4_c2",
        "test_revoke_before_dequeue",
      );
      releaseIngest();
      await revokePromise;
      expect(decideCalls).toHaveLength(0);
      await sup.stop();
    }

    // Checkpoint 3: Pre-submit verifyBindingActive revocation blocks decideCard;
    // when active, decideCard receives a live AbortSignal wired to runner stop.
    {
      const sockets: ControlledSocket[] = [];
      let receivedSignal: AbortSignal | undefined;
      let verifyState: "active" | "revoked" = "revoked";
      const decideCalls: unknown[] = [];
      let revokeChecked!: () => void;
      const revokeCheckedGate = new Promise<void>((r) => {
        revokeChecked = r;
      });

      const supRevoked = makeApprovalSup({
        bindingId: "imc_dc_p1_4_c3_revoked",
        sockets,
        fetchImpl: fetchOkAck,
        verifyBindingActive: async () => {
          revokeChecked();
          return verifyState;
        },
        decideCard: async (_b, id, _req, sig) => {
          receivedSignal = sig;
          decideCalls.push(id);
          return "ok";
        },
      });
      await supRevoked.reconcile();
      await vi.waitFor(() => expect(sockets.length).toBe(1));
      sockets[0]!.bootReady();
      sockets[0]!.dispatch("INTERACTION_CREATE", {
        id: "ix_pre_submit_revoked",
        token: "tok_revoked",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `ap:${tag}:1:1`, component_type: 2 },
      });
      await revokeCheckedGate;
      await new Promise((r) => setTimeout(r, 25));
      expect(decideCalls).toHaveLength(0);
      await supRevoked.stop();

      verifyState = "active";
      const supActive = makeApprovalSup({
        bindingId: "imc_dc_p1_4_c3_active",
        sockets,
        fetchImpl: fetchOkAck,
        verifyBindingActive: async () => verifyState,
        decideCard: async (_b, id, _req, sig) => {
          receivedSignal = sig;
          decideCalls.push(id);
          return "ok";
        },
      });
      await supActive.reconcile();
      await vi.waitFor(() => expect(sockets.length).toBe(2));
      sockets[1]!.bootReady();
      sockets[1]!.dispatch("INTERACTION_CREATE", {
        id: "ix_active_signal",
        token: "tok_active",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `ap:${tag}:1:1`, component_type: 2 },
      });
      await vi.waitFor(() => expect(decideCalls).toHaveLength(1));
      expect(receivedSignal).toBeInstanceOf(AbortSignal);
      await supActive.stop();
      expect(receivedSignal?.aborted).toBe(true);
    }
  });
});

describe("PR #1603 Codex Round 1 Closure — P1-5: 429 retry re-verifies binding authorization", () => {
  it("calls beforeAttempt after HTTP 429 sleep and blocks the retry with zero follow-up HTTP request when revoked", async () => {
    let discordPosts = 0;
    let verifyCalls = 0;
    let bindingState: "active" | "revoked" = "active";
    const revokedIds: string[] = [];

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_dc_p1_5",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      fetchImpl: async (input) => {
        if (requestUrl(input).endsWith(`/channels/${DM_CHANNEL_ID}/messages`)) {
          discordPosts += 1;
          return Response.json(
            { message: "Rate limited", retry_after: 0.02 },
            { status: 429 },
          );
        }
        return Response.json({});
      },
      maxInlineRateLimitWaitMs: 5_000,
      sleepImpl: async () => {
        // Binding is revoked while sleeping in HTTP 429 backoff!
        bindingState = "revoked";
      },
    });

    const controller = new AbortController();
    const runner: OutboundRunnerState = {
      bindingId: "imc_dc_p1_5",
      adapter,
      signal: controller.signal,
      roomId: "room_p1_5",
      persistedOutboundRoomId: "room_p1_5",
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
        message_id: "msg_p1_5",
        author_actor_id: "act_am",
        message_kind: "conversation",
        raw_message: "sensitive reply",
      },
      {
        teamHub: {
          listEnabledBindings: async () => [],
          reportStatus: async () => true,
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
          verifyBindingActive: async () => {
            verifyCalls += 1;
            return bindingState;
          },
        },
        logger: silentLogger(),
        setTypingBestEffort: () => undefined,
        onBindingRevoked: (id) => {
          revokedIds.push(id);
          controller.abort();
        },
      },
      "room_p1_5",
    );

    expect(delivered).toBe(false);
    expect(discordPosts).toBe(1);
    expect(verifyCalls).toBeGreaterThanOrEqual(2);
    expect(revokedIds).toEqual(["imc_dc_p1_5"]);
  });
});
