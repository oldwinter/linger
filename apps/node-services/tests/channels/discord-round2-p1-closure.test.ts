import type {
  PendingCardState,
  PendingQuestionCardState,
} from "@linger/service-kit/channel-bridge";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type { InboundChannelMessage } from "../../src/channels/adapter.js";
import { attachPendingCardOriginMeta } from "../../src/channels/pending-card-codec.js";
import {
  DISCORD_GATEWAY_OP,
  DiscordBotAdapter,
  discordCardDecisionTag,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";
import { attachPendingApprovalReactionMeta } from "../../src/channels/reaction-approval-lingerx.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelDecisionRequest,
} from "../../src/channels/teamhub-client.js";

const BOT_ID = "123456789012345678";
const VALID_TOKEN = [
  Buffer.from(BOT_ID, "utf8").toString("base64url"),
  "Round2Ts",
  "SyntheticDiscordRound2Token01234",
].join(".");
const OWNER_ID = "222333444555666777";
const DM_CHANNEL_ID = "888777666555444333";
const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

function silentLogger() {
  return createJsonLogger({
    service: "channels-discord-r2-p1",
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
          session_id: "sess_r2_p1",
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
  roomId = "room_dc_r2",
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

function makeTwoStepQuestionCard(
  decisionId: string,
  roomId = "room_dc_r2",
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

function makeApprovalCard(
  decisionId: string,
  digest: string,
  promptedAtMs: number,
  roomId = "room_dc_r2",
  roomSeq = 1,
): PendingCardState {
  return attachPendingCardOriginMeta(
    attachPendingApprovalReactionMeta(
      {
        kind: "approval",
        decisionId,
        version: 1,
        title: `Approve ${decisionId}`,
        decisionKind: "connector_write",
        promptedAtMs,
      },
      { payloadDigest: digest },
    ),
    { roomId, roomSeq },
  );
}

function makeEmptyOutbound(roomId = "room_dc_r2") {
  return {
    room_id: roomId,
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

describe("PR #1603 Codex Round 2 Closure — R2-P1-1: dispatching_question WAL never reuses failed A selection for B", () => {
  it("clears dispatching_question WAL on explicit 429 non-delivery so choosing B after cooldown commits B instead of reusing A", async () => {
    const decisionId = "dec_r2_p1_1_429";
    const tag = discordCardDecisionTag(decisionId);
    const q1MsgId = "810000000000000001";
    const q2MsgId = "810000000000000002";
    const initialQ1 = makeTwoStepQuestionCard(decisionId);

    let now = Date.parse("2026-12-16T02:00:00.000Z");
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
    let q2PostAttempts = 0;
    const submitted: Array<{
      decisionId: string;
      answers?: Record<string, unknown>;
    }> = [];

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        makeDiscordBinding(
          "imc_r2_p1_1",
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
        value: { accepted: true, kind: "message", room_id: "room_dc_r2" },
      }),
      listOutbound: async () => makeEmptyOutbound(),
    };

    const sockets: ControlledSocket[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (
        init?.method === "POST" &&
        url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
      ) {
        q2PostAttempts += 1;
        if (q2PostAttempts === 1) {
          return Response.json(
            { message: "You are being rate limited.", retry_after: 10 },
            { status: 429 },
          );
        }
        return Response.json({
          id: q2MsgId,
          channel_id: DM_CHANNEL_ID,
          timestamp: "2026-12-16T02:00:20.000Z",
        });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        return new Response(null, { status: 204 });
      }
      if (init?.method === "PATCH" && url.includes("/messages/")) {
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
          nowMs: () => now,
          maxInlineRateLimitWaitMs: 100,
          webSocketFactory: () => {
            const s = new ControlledSocket();
            sockets.push(s);
            return s;
          },
        }),
    });

    await supervisor.reconcile();
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    const ws = sockets[0]!;
    ws.bootReady();

    // 1. User clicks Q1 option 0 ("staging" / A) -> Discord returns HTTP 429 (confirmed NOT sent).
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_q1_pick_A",
      token: "tok_A",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q1MsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tag}:1:0:0`, component_type: 2 },
    });
    await vi.waitFor(() => expect(q2PostAttempts).toBe(1));
    await new Promise((r) => setTimeout(r, 30));

    // Stale dispatching_question WAL for A MUST be cleared cleanly after confirmed 429!
    expect(persistedAdapterState.pending_question_delivery).toBeUndefined();
    expect(
      (persistedPendingCard as { currentIndex?: number })?.currentIndex,
    ).toBe(0);

    // 2. Cooldown expires -> user changes mind and clicks Q1 option 1 ("prod" / B).
    now += 15_000;
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_q1_pick_B",
      token: "tok_B",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q1MsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tag}:1:0:1`, component_type: 2 },
    });
    await vi.waitFor(() =>
      expect(
        (persistedPendingCard as { currentIndex?: number })?.currentIndex,
      ).toBe(1),
    );
    expect(q2PostAttempts).toBe(2);
    expect(
      (persistedPendingCard as { answers?: Record<string, unknown> })?.answers,
    ).toEqual({ q1: "prod" });

    // 3. User clicks Q2 option 0 ("yes") -> final submission MUST carry B ("prod"), NEVER A ("staging")!
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_q2_pick_yes",
      token: "tok_q2",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q2MsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tag}:1:1:0`, component_type: 2 },
    });
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted).toEqual([
      { decisionId, answers: { q1: "prod", q2: "yes" } },
    ]);

    await supervisor.stop();
  });

  it("overwrites leftover dispatching_question WAL with B's sourceExternalId and nextState even when DB cleanup failed on A's 429", async () => {
    const decisionId = "dec_r2_p1_1_clear_fail";
    const tag = discordCardDecisionTag(decisionId);
    const q1MsgId = "811000000000000001";
    const q2MsgId = "811000000000000002";
    const initialQ1 = makeTwoStepQuestionCard(decisionId);

    let now = Date.parse("2026-12-16T02:05:00.000Z");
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
    let failWalClearOnce = true;
    let q2Posts = 0;

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        makeDiscordBinding(
          "imc_r2_p1_1_cf",
          persistedAdapterState,
          persistedPendingCard,
        ),
      ],
      reportStatus: async (_id, report) => {
        if (
          failWalClearOnce &&
          report.adapter_state_patch?.pending_question_delivery === null &&
          report.runtime_error_code === "DISCORD_RATE_LIMITED"
        ) {
          failWalClearOnce = false;
          return false;
        }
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
        value: { accepted: true, kind: "message", room_id: "room_dc_r2" },
      }),
      listOutbound: async () => makeEmptyOutbound(),
    };

    const sockets: ControlledSocket[] = [];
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
        if (q2Posts === 1) {
          return Response.json(
            { message: "Rate limited", retry_after: 5 },
            { status: 429 },
          );
        }
        return Response.json({
          id: q2MsgId,
          channel_id: DM_CHANNEL_ID,
          timestamp: "2026-12-16T02:05:10.000Z",
        });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        return new Response(null, { status: 204 });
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
          nowMs: () => now,
          maxInlineRateLimitWaitMs: 100,
          webSocketFactory: () => {
            const s = new ControlledSocket();
            sockets.push(s);
            return s;
          },
        }),
    });

    await supervisor.reconcile();
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    const ws = sockets[0]!;
    ws.bootReady();

    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_A_cf",
      token: "tok_A_cf",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q1MsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tag}:1:0:0`, component_type: 2 },
    });
    await vi.waitFor(() => expect(q2Posts).toBe(1));
    await new Promise((r) => setTimeout(r, 25));

    now += 10_000;
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_B_cf",
      token: "tok_B_cf",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q1MsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tag}:1:0:1`, component_type: 2 },
    });
    await vi.waitFor(() =>
      expect(
        (persistedPendingCard as { currentIndex?: number })?.currentIndex,
      ).toBe(1),
    );
    expect(
      (persistedPendingCard as { answers?: Record<string, unknown> })?.answers,
    ).toEqual({ q1: "prod" });

    await supervisor.stop();
  });

  it("commits A's already-sent Q2 without resending when B arrives during sent_question recovery, and blocks B when A hit an unconfirmed 500 error", async () => {
    // Subcase 1: Q2 already sent for A (sent_question) but final pending_card save failed;
    // B clicking Q1 must commit A's Q2 state with zero duplicate POST and reject B as stale.
    const decisionSent = "dec_r2_p1_1_sent_other";
    const tagSent = discordCardDecisionTag(decisionSent);
    const q1MsgSent = "1310000000000000141";
    const q2MsgSent = "1310000000000000142";
    const initialSent = makeTwoStepQuestionCard(decisionSent);

    let persistedPendingSent: Record<string, unknown> | undefined =
      structuredClone(initialSent) as unknown as Record<string, unknown>;
    const persistedStateSent: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
      active_card_ref: {
        tag: tagSent,
        decisionId: decisionSent,
        kind: "question",
        version: 1,
        stepIndex: 0,
        messageId: q1MsgSent,
        selectedCheckboxes: [],
      },
    };
    let q2PostsSent = 0;
    let failFinalCommitOnce = true;
    let acksSent = 0;
    const patchedMessagesSent: string[] = [];

    const teamHubSent: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        makeDiscordBinding(
          "imc_r2_p1_1_sent_other",
          persistedStateSent,
          persistedPendingSent,
        ),
      ],
      reportStatus: async (_id, report) => {
        if (
          failFinalCommitOnce &&
          report.pending_card &&
          (report.pending_card as { currentIndex?: number }).currentIndex === 1
        ) {
          failFinalCommitOnce = false;
          return false;
        }
        if (report.adapter_state_patch) {
          for (const [k, v] of Object.entries(report.adapter_state_patch)) {
            if (v === null) delete persistedStateSent[k];
            else persistedStateSent[k] = structuredClone(v);
          }
        }
        if (report.pending_card) {
          persistedPendingSent = structuredClone(report.pending_card);
        }
        return true;
      },
      checkDecisionOpen: async () => "open",
      decideCard: async () => "ok",
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message", room_id: "room_dc_r2" },
      }),
      listOutbound: async () => makeEmptyOutbound(),
    };

    const socketsSent: ControlledSocket[] = [];
    const fetchSent: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (
        init?.method === "POST" &&
        url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
      ) {
        q2PostsSent += 1;
        return Response.json({
          id: q2MsgSent,
          channel_id: DM_CHANNEL_ID,
          timestamp: "2026-12-16T02:06:10.000Z",
        });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        acksSent += 1;
        return new Response(null, { status: 204 });
      }
      if (init?.method === "PATCH" && url.includes("/messages/")) {
        patchedMessagesSent.push(url);
        return Response.json({});
      }
      return Response.json({});
    };

    const supSent = new ChannelSupervisor({
      teamHub: teamHubSent,
      logger: silentLogger(),
      createAdapter: (b) =>
        new DiscordBotAdapter({
          bindingId: b.id,
          botToken: VALID_TOKEN,
          botId: BOT_ID,
          remoteUserId: OWNER_ID,
          initialState: b.adapter_state,
          initialPendingCard: initialSent,
          logger: silentLogger(),
          fetchImpl: fetchSent,
          webSocketFactory: () => {
            const s = new ControlledSocket();
            socketsSent.push(s);
            return s;
          },
        }),
    });

    await supSent.reconcile();
    await vi.waitFor(() => expect(socketsSent.length).toBe(1));
    const wsSent = socketsSent[0]!;
    wsSent.bootReady();

    // A sends Q2 (POST #1), upgrades WAL to sent_question, then final commit fails once.
    wsSent.dispatch("INTERACTION_CREATE", {
      id: "ix_A_sent",
      token: "tok_A_sent",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q1MsgSent, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tagSent}:1:0:0`, component_type: 2 },
    });
    await vi.waitFor(() =>
      expect(
        (persistedStateSent.pending_question_delivery as { phase?: string })
          ?.phase,
      ).toBe("sent_question"),
    );
    await vi.waitFor(() => expect(failFinalCommitOnce).toBe(false));
    await new Promise((r) => setTimeout(r, 25));
    expect(q2PostsSent).toBe(1);
    expect(acksSent).toBe(1);

    // B clicks Q1 while A's sent_question WAL is still uncommitted.
    wsSent.dispatch("INTERACTION_CREATE", {
      id: "ix_B_sent",
      token: "tok_B_sent",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q1MsgSent, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tagSent}:1:0:1`, component_type: 2 },
    });
    await vi.waitFor(() =>
      expect(
        (persistedPendingSent as { currentIndex?: number })?.currentIndex,
      ).toBe(1),
    );
    await vi.waitFor(() =>
      expect(patchedMessagesSent.some((u) => u.includes(q1MsgSent))).toBe(true),
    );
    // Must NOT resend Q2; must commit A's answer ("staging"), not B's ("prod").
    expect(q2PostsSent).toBe(1);
    expect(
      (persistedPendingSent as { answers?: Record<string, unknown> })?.answers,
    ).toEqual({ q1: "staging" });
    expect(persistedStateSent.pending_question_delivery).toBeUndefined();
    await supSent.stop();

    // Subcase 2: Q1 pick A hits an unconfirmed HTTP 500 (confirmedNotSent=false);
    // B clicking Q1 must NOT reuse A's nextState or blindly resend Q2.
    const decision500 = "dec_r2_p1_1_500_other";
    const tag500 = discordCardDecisionTag(decision500);
    const q1Msg500 = "1310000000000000151";
    const initial500 = makeTwoStepQuestionCard(decision500);

    let persistedPending500: Record<string, unknown> | undefined =
      structuredClone(initial500) as unknown as Record<string, unknown>;
    const persistedState500: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
      active_card_ref: {
        tag: tag500,
        decisionId: decision500,
        kind: "question",
        version: 1,
        stepIndex: 0,
        messageId: q1Msg500,
        selectedCheckboxes: [],
      },
    };
    let q2Posts500 = 0;
    let acks500 = 0;
    let walReports500 = 0;
    const logs500: string[] = [];
    const logger500: JsonLogger = {
      log: (_level, event) => {
        logs500.push(event);
      },
      child: () => logger500,
    };

    const teamHub500: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        makeDiscordBinding(
          "imc_r2_p1_1_500_other",
          persistedState500,
          persistedPending500,
        ),
      ],
      reportStatus: async (_id, report) => {
        if (report.adapter_state_patch) {
          if ("pending_question_delivery" in report.adapter_state_patch) {
            walReports500 += 1;
          }
          for (const [k, v] of Object.entries(report.adapter_state_patch)) {
            if (v === null) delete persistedState500[k];
            else persistedState500[k] = structuredClone(v);
          }
        }
        if (report.pending_card) {
          persistedPending500 = structuredClone(report.pending_card);
        }
        return true;
      },
      checkDecisionOpen: async () => "open",
      decideCard: async () => "ok",
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message", room_id: "room_dc_r2" },
      }),
      listOutbound: async () => makeEmptyOutbound(),
    };

    const sockets500: ControlledSocket[] = [];
    const fetch500: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (
        init?.method === "POST" &&
        url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
      ) {
        q2Posts500 += 1;
        return new Response("upstream error", { status: 500 });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        acks500 += 1;
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    };

    const sup500 = new ChannelSupervisor({
      teamHub: teamHub500,
      logger: logger500,
      createAdapter: (b) =>
        new DiscordBotAdapter({
          bindingId: b.id,
          botToken: VALID_TOKEN,
          botId: BOT_ID,
          remoteUserId: OWNER_ID,
          initialState: b.adapter_state,
          initialPendingCard: initial500,
          logger: logger500,
          fetchImpl: fetch500,
          webSocketFactory: () => {
            const s = new ControlledSocket();
            sockets500.push(s);
            return s;
          },
        }),
    });

    await sup500.reconcile();
    await vi.waitFor(() => expect(sockets500.length).toBe(1));
    const ws500 = sockets500[0]!;
    ws500.bootReady();

    ws500.dispatch("INTERACTION_CREATE", {
      id: "ix_A_500",
      token: "tok_A_500",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q1Msg500, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tag500}:1:0:0`, component_type: 2 },
    });
    // Wait until A writes pre-send WAL (#1) AND post-failure WAL (#2).
    await vi.waitFor(() => expect(walReports500).toBeGreaterThanOrEqual(2), {
      timeout: 5_000,
    });
    const postsAfterA = q2Posts500;
    expect(postsAfterA).toBeGreaterThanOrEqual(1);
    expect(
      (
        persistedState500.pending_question_delivery as {
          sourceExternalId?: string;
        }
      )?.sourceExternalId,
    ).toBe(`ix:${BOT_ID}:ix_A_500`);

    // B clicks Q1 while A's unconfirmed dispatching_question WAL is active.
    ws500.dispatch("INTERACTION_CREATE", {
      id: "ix_B_500",
      token: "tok_B_500",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: q1Msg500, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qr:${tag500}:1:0:1`, component_type: 2 },
    });
    await vi.waitFor(() => expect(acks500).toBe(2));
    await vi.waitFor(() =>
      expect(logs500).toContain(
        "channels.next_question_wal_bound_to_other_event",
      ),
    );
    // Must NOT resend Q2 or advance pending_card using A's WAL!
    expect(q2Posts500).toBe(postsAfterA);
    expect(
      (persistedPending500 as { currentIndex?: number })?.currentIndex,
    ).toBe(0);
    expect(
      (
        persistedState500.pending_question_delivery as {
          sourceExternalId?: string;
        }
      )?.sourceExternalId,
    ).toBe(`ix:${BOT_ID}:ix_A_500`);

    await sup500.stop();
  });
});

describe("PR #1603 Codex Round 2 Closure — R2-P1-2: 👍 reaction WAL anchor & timestamp guard prevent card-B mis-approval", () => {
  it("persists reaction WAL anchor before decideCard and safely abandons retry when card A is replaced by card B", async () => {
    const cardA = makeApprovalCard(
      "dec_card_A",
      DIGEST_A,
      Date.parse("2026-12-16T02:10:00.000Z"),
      "room_dc_r2",
      1,
    );
    let persistedPendingCard: Record<string, unknown> | undefined =
      structuredClone(cardA) as unknown as Record<string, unknown>;
    const persistedAdapterState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
    };

    const decideCalls: Array<{
      decisionId: string;
      req: InternalIMChannelDecisionRequest;
      hadPersistedReactionWal: boolean;
    }> = [];
    const inboundTexts: string[] = [];
    let firstDecideFailed = false;
    let outboundCardBQueued = false;

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        makeDiscordBinding(
          "imc_r2_p1_2",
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
        if (report.clear_pending_card) {
          if (
            !report.clear_pending_card_decision_id ||
            persistedPendingCard?.decisionId ===
              report.clear_pending_card_decision_id
          ) {
            persistedPendingCard = undefined;
          }
        } else if (report.pending_card) {
          persistedPendingCard = structuredClone(report.pending_card);
        }
        return true;
      },
      decideCard: async (_id, decisionId, req) => {
        const intents = Array.isArray(persistedAdapterState.inbound_intents)
          ? (persistedAdapterState.inbound_intents as Array<{
              externalId?: string;
              intent?: Record<string, unknown>;
            }>)
          : [];
        const hasWal = intents.some(
          (entry) =>
            entry.intent?.kind === "reaction" &&
            entry.intent?.decisionId === decisionId &&
            entry.intent?.cardId === decisionId &&
            entry.intent?.version === 1 &&
            entry.intent?.digest === DIGEST_A &&
            entry.intent?.roomId === "room_dc_r2" &&
            entry.intent?.roomEpoch === 1,
        );
        decideCalls.push({ decisionId, req, hadPersistedReactionWal: hasWal });
        if (!firstDecideFailed && decisionId === "dec_card_A") {
          firstDecideFailed = true;
          return "error";
        }
        return "ok";
      },
      ingestInbound: async (_id, req) => {
        inboundTexts.push(req.text ?? "");
        return {
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_dc_r2" },
        };
      },
      listOutbound: async (_id, afterSeq) => {
        if (outboundCardBQueued && afterSeq < 2) {
          return {
            room_id: "room_dc_r2",
            another_me_actor_id: "act_am",
            human_actor_id: "act_h",
            latest_room_seq: 2,
            has_more: false,
            items: [
              {
                room_seq: 2,
                event_type: "message_created",
                message_id: "msg_card_B",
                author_actor_id: "act_am",
                author_kind: "agent",
                message_kind: "conversation",
                raw_message: "Approve dangerous Card B?",
                card: {
                  kind: "connector_write",
                  status: "pending",
                  title: "Approve dangerous Card B",
                  decision_id: "dec_card_B",
                  version: 1,
                  payload_digest: DIGEST_B,
                  decision_owner: { id: "act_h" },
                  connector_write: { title: "Approve dangerous Card B" },
                },
              },
            ],
          };
        }
        return makeEmptyOutbound();
      },
    };

    let releaseRetrySleep!: () => void;
    const retrySleepGate = new Promise<void>((r) => {
      releaseRetrySleep = r;
    });
    let sleepEntered!: () => void;
    const sleepEnteredGate = new Promise<void>((r) => {
      sleepEntered = r;
    });

    const sockets: ControlledSocket[] = [];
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
          id: "820000000000000002",
          channel_id: DM_CHANNEL_ID,
          timestamp: "2026-12-16T02:10:30.000Z",
        });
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
          initialPendingCard: cardA,
          logger: silentLogger(),
          fetchImpl: fetchMock,
          inboundMaxRetries: 3,
          inboundRetryBaseDelayMs: 5,
          sleepImpl: async () => {
            sleepEntered();
            await retrySleepGate;
          },
          webSocketFactory: () => {
            const s = new ControlledSocket();
            sockets.push(s);
            return s;
          },
        }),
    });

    await supervisor.reconcile();
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    const ws = sockets[0]!;
    ws.bootReady();

    // 1. Owner sends 👍 for Card A -> WAL is written BEFORE decideCard -> decideCard("dec_card_A") transiently fails!
    ws.dispatch("MESSAGE_CREATE", {
      id: "820000000000000010",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID },
      content: "👍",
      timestamp: "2026-12-16T02:10:05.000Z",
    });
    await sleepEnteredGate;

    expect(decideCalls).toHaveLength(1);
    expect(decideCalls[0]).toMatchObject({
      decisionId: "dec_card_A",
      hadPersistedReactionWal: true,
    });

    // 2. While retry is sleeping, Card B replaces Card A!
    outboundCardBQueued = true;
    supervisor.wakeRoom("room_dc_r2");
    await vi.waitFor(() =>
      expect(persistedPendingCard?.decisionId).toBe("dec_card_B"),
    );

    // 3. Release the retry sleep -> same externalId retries -> MUST abandon without touching Card B!
    releaseRetrySleep();
    await new Promise((r) => setTimeout(r, 40));

    expect(decideCalls).toHaveLength(1);
    expect(decideCalls.some((c) => c.decisionId === "dec_card_B")).toBe(false);
    expect(persistedPendingCard?.decisionId).toBe("dec_card_B");
    expect(inboundTexts).toHaveLength(0);

    // 4. An older 👍 predating Card B's promptedAtMs MUST also be rejected by timestamp guard!
    ws.dispatch("MESSAGE_CREATE", {
      id: "820000000000000011",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID },
      content: "👍",
      timestamp: "2026-12-16T02:10:25.000Z", // predates Card B's 02:10:30.000Z
    });
    await vi.waitFor(() => expect(inboundTexts).toEqual(["👍"]));
    expect(decideCalls.some((c) => c.decisionId === "dec_card_B")).toBe(false);
    expect(persistedPendingCard?.decisionId).toBe("dec_card_B");

    await supervisor.stop();

    // 5. Restart Process 2 hydrating persisted reaction WAL for Card A while Card B is active:
    //    replaying the same externalId MUST still reject without touching Card B!
    const sockets2: ControlledSocket[] = [];
    const sup2 = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      createAdapter: (b) =>
        new DiscordBotAdapter({
          bindingId: b.id,
          botToken: VALID_TOKEN,
          botId: BOT_ID,
          remoteUserId: OWNER_ID,
          initialState: b.adapter_state,
          initialPendingCard: b.pending_card as PendingCardState | undefined,
          logger: silentLogger(),
          fetchImpl: fetchMock,
          webSocketFactory: () => {
            const s = new ControlledSocket();
            sockets2.push(s);
            return s;
          },
        }),
    });
    await sup2.reconcile();
    await vi.waitFor(() => expect(sockets2.length).toBe(1));
    sockets2[0]!.bootReady();
    sockets2[0]!.dispatch("MESSAGE_CREATE", {
      id: "820000000000000010",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID },
      content: "👍",
      timestamp: "2026-12-16T02:10:05.000Z",
    });
    await new Promise((r) => setTimeout(r, 35));
    expect(decideCalls).toHaveLength(1);
    expect(decideCalls.some((c) => c.decisionId === "dec_card_B")).toBe(false);
    expect(persistedPendingCard?.decisionId).toBe("dec_card_B");
    await sup2.stop();
  });
});

describe("PR #1603 Codex Round 2 Closure — R2-P1-3: uncached message_reference blocks both '1' and '👍' approvals", () => {
  it("propagates hasQuoteReference and replyToExternalId on cache-miss null referenced_message and blocks numeric + emoji approval", async () => {
    const activeCard = makeApprovalCard(
      "dec_r2_p1_3",
      DIGEST_A,
      Date.parse("2026-12-16T02:20:00.000Z"),
    );
    const decideCalls: unknown[] = [];
    const ingested: Array<{ text?: string }> = [];

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        makeDiscordBinding(
          "imc_r2_p1_3",
          { dm_channel_id: DM_CHANNEL_ID },
          activeCard as unknown as Record<string, unknown>,
        ),
      ],
      reportStatus: async () => true,
      decideCard: async (_id, decisionId, req) => {
        decideCalls.push({ decisionId, req });
        return "ok";
      },
      ingestInbound: async (_id, req) => {
        ingested.push({
          ...(req.text !== undefined ? { text: req.text } : {}),
        });
        return {
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_dc_r2" },
        };
      },
      listOutbound: async () => makeEmptyOutbound(),
    };

    // Part A: Direct adapter unit assertion for explicit quote fields on cache miss + null referenced_message.
    const observedAdapterMsgs: InboundChannelMessage[] = [];
    const adapterSockets: ControlledSocket[] = [];
    const directAdapter = new DiscordBotAdapter({
      bindingId: "imc_r2_p1_3_direct",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        const s = new ControlledSocket();
        adapterSockets.push(s);
        return s;
      },
    });
    const ctrl = new AbortController();
    const directRun = directAdapter.start({
      signal: ctrl.signal,
      onStatus: async () => true,
      onInbound: async (msg) => {
        observedAdapterMsgs.push(msg);
        return true;
      },
    });
    await vi.waitFor(() => expect(adapterSockets.length).toBe(1));
    adapterSockets[0]!.bootReady();
    adapterSockets[0]!.dispatch("MESSAGE_CREATE", {
      id: "830000000000000001",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID },
      content: "1",
      timestamp: "2026-12-16T02:21:00.000Z",
      message_reference: {
        message_id: "700000000000000999",
        channel_id: DM_CHANNEL_ID,
      },
      referenced_message: null,
    });
    await vi.waitFor(() => expect(observedAdapterMsgs).toHaveLength(1));
    expect(observedAdapterMsgs[0]).toMatchObject({
      hasQuoteReference: true,
      replyToExternalId: `${BOT_ID}:${DM_CHANNEL_ID}:700000000000000999`,
    });
    expect(observedAdapterMsgs[0]?.contextMessageIds).toBeUndefined();
    expect(observedAdapterMsgs[0]?.quotedText).toBeUndefined();
    ctrl.abort();
    await directRun;

    // Part B: End-to-end through ChannelSupervisor: replying "1" and "👍" to an uncached old message
    // MUST NEVER approve the active pending approval card!
    const sockets: ControlledSocket[] = [];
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
          initialPendingCard: activeCard,
          logger: silentLogger(),
          fetchImpl: async () =>
            Response.json({ url: "wss://gateway.discord.gg" }),
          webSocketFactory: () => {
            const s = new ControlledSocket();
            sockets.push(s);
            return s;
          },
        }),
    });

    await supervisor.reconcile();
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    const ws = sockets[0]!;
    ws.bootReady();

    ws.dispatch(
      "MESSAGE_CREATE",
      {
        id: "830000000000000010",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "1",
        timestamp: "2026-12-16T02:21:05.000Z",
        message_reference: { message_id: "700000000000000111" },
        referenced_message: null,
      },
      2,
    );
    ws.dispatch(
      "MESSAGE_CREATE",
      {
        id: "830000000000000011",
        channel_id: DM_CHANNEL_ID,
        author: { id: OWNER_ID },
        content: "👍",
        timestamp: "2026-12-16T02:21:10.000Z",
        message_reference: { message_id: "700000000000000222" },
      },
      3,
    );

    await vi.waitFor(() => expect(ingested).toHaveLength(2));
    expect(decideCalls).toHaveLength(0);
    expect(ingested).toEqual([{ text: "1" }, { text: "👍" }]);

    await supervisor.stop();
  });
});
