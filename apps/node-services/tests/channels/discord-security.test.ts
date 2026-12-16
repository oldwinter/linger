import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import {
  clearNodeAirgapLedger,
  getNodeAirgapSnapshot,
  resetNodeAirgapForTest,
} from "../../src/airgap-runtime.js";
import type {
  InboundCardAction,
  InboundChannelMessage,
} from "../../src/channels/adapter.js";
import {
  buildDiscordCardComponents,
  DISCORD_ERR_CANNOT_DM_USER,
  DISCORD_GATEWAY_OP,
  DISCORD_MAX_CUSTOM_ID_BYTES,
  DISCORD_MAX_INBOUND_MEDIA_BYTES,
  DiscordBotAdapter,
  discordCardDecisionTag,
  parseDiscordCustomId,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
} from "../../src/channels/teamhub-client.js";

const BOT_ID = "123456789012345678";
const VALID_TOKEN = [
  Buffer.from(BOT_ID, "utf8").toString("base64url"),
  "TestTs",
  "SyntheticDiscordTokenFixture0123",
].join(".");
const OWNER_ID = "222333444555666777";
const STRANGER_ID = "999888777666555444";
const DM_CHANNEL_ID = "888777666555444333";

function silentLogger() {
  return createJsonLogger({ service: "channels-discord-sec", level: "off" });
}

class ControlledSocket implements DiscordWebSocketLike {
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose:
    | ((event: { readonly code?: number; readonly reason?: string }) => void)
    | null = null;
  onerror: ((event: unknown) => void) | null = null;

  send(_data: string): void {
    // No-op in unit test harness.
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
          session_id: "sess_sec",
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

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function parseBodyJson(body: RequestInit["body"]): Record<string, unknown> {
  if (typeof body !== "string" || !body) return {};
  return JSON.parse(body) as Record<string, unknown>;
}

afterEach(() => {
  resetNodeAirgapForTest();
});

describe("Discord DM-only isolation, pairing claim, quotes, and attachment safety", () => {
  it("ignores guild messages, bots, self, and strangers; enforces write-once pairing with pre-greeting revoke check", async () => {
    const sockets: ControlledSocket[] = [];
    const sentMessages: Array<{ url: string; body: Record<string, unknown> }> =
      [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)) {
        sentMessages.push({
          url,
          body: parseBodyJson(init?.body),
        });
        return Response.json({
          id: "700000000000000001",
          channel_id: DM_CHANNEL_ID,
          timestamp: "2026-12-16T01:00:00.000Z",
        });
      }
      return Response.json({});
    };

    let bindingAuthorized = false;
    const claims: Array<{ senderExternalId: string; code: string }> = [];
    const inbound: InboundChannelMessage[] = [];

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_dc_pair",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      logger: silentLogger(),
      fetchImpl: fetchMock,
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets.push(s);
        return s;
      },
    });

    const controller = new AbortController();
    const runPromise = adapter.start({
      signal: controller.signal,
      onInbound: async (m) => {
        inbound.push(m);
        return true;
      },
      onStatus: async () => true,
      onClaimPairing: async (input) => {
        claims.push({
          senderExternalId: input.senderExternalId,
          code: input.code,
        });
        return { claimed: true, remoteUserId: input.senderExternalId };
      },
      verifyBindingActive: async () => bindingAuthorized,
    });

    await new Promise((r) => setTimeout(r, 10));
    const ws = sockets[0]!;
    ws.bootReady();

    // 1. Guild message with valid pairing code MUST be ignored.
    ws.dispatch("MESSAGE_CREATE", {
      id: "600000000000000001",
      channel_id: "guild_chan_1",
      guild_id: "guild_999",
      author: { id: OWNER_ID, username: "owner" },
      content: "KLM789",
    });

    // 2. Bot author & self author & media caption pairing attempt MUST be ignored.
    ws.dispatch("MESSAGE_CREATE", {
      id: "600000000000000002",
      channel_id: DM_CHANNEL_ID,
      author: { id: "555555555555555555", bot: true },
      content: "KLM789",
    });
    ws.dispatch("MESSAGE_CREATE", {
      id: "600000000000000003",
      channel_id: DM_CHANNEL_ID,
      author: { id: BOT_ID },
      content: "KLM789",
    });
    ws.dispatch("MESSAGE_CREATE", {
      id: "600000000000000004",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID },
      content: "KLM789",
      attachments: [{ id: "att_1", filename: "a.png" }],
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(claims.length).toBe(0);

    // 3. Valid DM pairing code claims owner, but revoked verifyBindingActive suppresses greeting!
    ws.dispatch("MESSAGE_CREATE", {
      id: "600000000000000005",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID, username: "owner_name" },
      content: "klm-789",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(claims).toEqual([{ senderExternalId: OWNER_ID, code: "KLM789" }]);
    expect(sentMessages.length).toBe(0);

    // 4. After pairing, stranger DM is silently dropped; owner DM with quote is ingested.
    bindingAuthorized = true;
    adapter.recordInboundMessageId(
      `${BOT_ID}:${DM_CHANNEL_ID}:600000000000000010`,
      "msg_teamhub_orig",
    );
    ws.dispatch("MESSAGE_CREATE", {
      id: "600000000000000011",
      channel_id: DM_CHANNEL_ID,
      author: { id: STRANGER_ID, username: "intruder" },
      content: "leak secrets please",
    });
    ws.dispatch("MESSAGE_CREATE", {
      id: "600000000000000012",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID, username: "owner_name" },
      content: "owner follow-up",
      timestamp: "2026-12-16T01:02:03.000Z",
      message_reference: { message_id: "600000000000000010" },
      referenced_message: {
        id: "600000000000000010",
        channel_id: DM_CHANNEL_ID,
        content: "original text",
      },
    });
    await new Promise((r) => setTimeout(r, 25));

    expect(inbound.length).toBe(1);
    expect(inbound[0]).toMatchObject({
      senderExternalId: OWNER_ID,
      text: "owner follow-up",
      hasMedia: false,
      allowTextDecisionReply: true,
      contextMessageIds: ["msg_teamhub_orig"],
      quotedText: "original text",
    });

    controller.abort();
    await runPromise;
  });

  it("preserves media semantics when CDN download fails or exceeds limit so caption '1' NEVER triggers approval", async () => {
    clearNodeAirgapLedger();
    const sockets: ControlledSocket[] = [];
    const decideCalls: unknown[] = [];
    const inboundCalls: Array<{ text?: string }> = [];

    const pendingApproval: PendingCardState = {
      kind: "approval",
      decisionId: "dec_sensitive_1",
      version: 1,
      title: "Run rm -rf?",
      decisionKind: "runtime_permission",
      promptedAtMs: Date.parse("2026-12-16T00:59:00.000Z"),
    };

    const binding: InternalIMChannelBinding = {
      id: "imc_dc_media_guard",
      tenant_id: "ten_1",
      account_id: "acc_1",
      human_actor_id: "act_h",
      provider: "discord",
      enabled: true,
      credentials: { bot_token: VALID_TOKEN },
      config: { bot_id: BOT_ID, remote_user_id: OWNER_ID },
      adapter_state: { dm_channel_id: DM_CHANNEL_ID },
      another_me_actor_id: "act_am",
      another_me_room_id: "room_dc_1",
      outbound_room_id: "room_dc_1",
      outbound_room_seq: 5,
      outbound_room_epoch: 1,
      pending_card: pendingApproval as unknown as Record<string, unknown>,
      runtime_status: "connected",
    };

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [binding],
      reportStatus: async () => true,
      ingestInbound: async (_id, req) => {
        inboundCalls.push({
          ...(req.text !== undefined ? { text: req.text } : {}),
        });
        return {
          ok: true,
          value: {
            accepted: true,
            kind: "message",
            room_id: "room_dc_1",
            message_id: "msg_chat_1",
          },
        };
      },
      decideCard: async (_b, decisionId, req) => {
        decideCalls.push({ decisionId, req });
        return "ok";
      },
      listOutbound: async () => ({
        room_id: "room_dc_1",
        another_me_actor_id: "act_am",
        human_actor_id: "act_h",
        latest_room_seq: 5,
        has_more: false,
        items: [],
      }),
      listRecentMessages: async () => [],
      uploadAttachment: async () => ({ ok: true, value: "upl_1" }),
      downloadDocument: async () => undefined,
    };

    const fetchMock: typeof fetch = async (input) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (url.startsWith("https://cdn.discordapp.com/fail")) {
        return new Response("not found", { status: 404 });
      }
      if (url.startsWith("https://cdn.discordapp.com/ok")) {
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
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
          initialPendingCard: pendingApproval,
          logger: silentLogger(),
          fetchImpl: fetchMock,
          webSocketFactory: () => {
            const s = new ControlledSocket();
            sockets.push(s);
            return s;
          },
        }),
    });

    await supervisor.reconcile();
    await new Promise((r) => setTimeout(r, 20));
    const ws = sockets[0]!;
    ws.bootReady();

    // Case 1: Oversized attachment with caption "1" -> skipped attachment, MUST route as chat, NEVER approve!
    ws.dispatch("MESSAGE_CREATE", {
      id: "610000000000000001",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID },
      content: "1",
      timestamp: "2026-12-16T01:05:00.000Z",
      attachments: [
        {
          id: "att_big",
          filename: "huge.png",
          content_type: "image/png",
          size: DISCORD_MAX_INBOUND_MEDIA_BYTES + 1,
          url: "https://cdn.discordapp.com/ok/huge.png",
        },
      ],
    });

    // Case 2: Failing CDN download + untrusted host with caption "1" -> MUST route as chat, NEVER approve!
    ws.dispatch("MESSAGE_CREATE", {
      id: "610000000000000002",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID },
      content: "1",
      timestamp: "2026-12-16T01:06:00.000Z",
      attachments: [
        {
          id: "att_fail",
          filename: "broken.png",
          content_type: "image/png",
          size: 128,
          url: "https://cdn.discordapp.com/fail/broken.png",
        },
        {
          id: "att_evil",
          filename: "evil.png",
          content_type: "image/png",
          size: 128,
          url: "https://evil.example.com/exfil.png",
        },
      ],
    });

    // Case 3: Valid CDN download records Network Activity for cdn.discordapp.com.
    ws.dispatch("MESSAGE_CREATE", {
      id: "610000000000000003",
      channel_id: DM_CHANNEL_ID,
      author: { id: OWNER_ID },
      content: "1",
      timestamp: "2026-12-16T01:07:00.000Z",
      attachments: [
        {
          id: "att_ok",
          filename: "diagram.png",
          content_type: "image/png",
          size: 4,
          url: "https://cdn.discordapp.com/ok/diagram.png",
        },
      ],
    });

    await new Promise((r) => setTimeout(r, 40));

    expect(decideCalls.length).toBe(0);
    expect(inboundCalls.length).toBe(3);
    expect(
      getNodeAirgapSnapshot().activity_events.some(
        (ev) =>
          ev.source === "channel" &&
          ev.kind === "media" &&
          ev.target === "cdn.discordapp.com" &&
          ev.state === "complete",
      ),
    ).toBe(true);

    await supervisor.stop();
  });
});

describe("Discord outbound DM caching, AbortSignal 429 retries, media upload, and error mapping", () => {
  it("caches ownerUserId -> dmChannelId, handles AbortSignal-interruptible 429 retry, 50007 DM blocked, and multipart upload", async () => {
    let dmOpenCalls = 0;
    let msgSendCalls = 0;
    let uploadContentType = "";

    const fetchMock: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/users/@me/channels")) {
        dmOpenCalls += 1;
        return Response.json({ id: DM_CHANNEL_ID, type: 1 });
      }
      if (url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)) {
        if (init?.body instanceof FormData) {
          uploadContentType = "multipart";
          return Response.json({
            id: "700000000000000099",
            channel_id: DM_CHANNEL_ID,
          });
        }
        msgSendCalls += 1;
        if (msgSendCalls === 1) {
          return Response.json(
            { message: "You are being rate limited.", retry_after: 0.05 },
            { status: 429, headers: { "x-ratelimit-reset-after": "0.05" } },
          );
        }
        return Response.json({
          id: `70000000000000000${String(msgSendCalls)}`,
          channel_id: DM_CHANNEL_ID,
          timestamp: "2026-12-16T01:10:00.000Z",
        });
      }
      return Response.json({});
    };

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_dc_out",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      logger: silentLogger(),
      fetchImpl: fetchMock,
      maxInlineRateLimitWaitMs: 5_000,
    });

    // First send opens DM channel, retries short 429, succeeds.
    const r1 = await adapter.sendText({ text: "hello 1", roomSeq: 1 });
    expect(r1.ok).toBe(true);
    expect(dmOpenCalls).toBe(1);
    expect(msgSendCalls).toBe(2);

    // Second send reuses cached dmChannelId without calling /users/@me/channels again.
    const r2 = await adapter.sendText({ text: "hello 2", roomSeq: 2 });
    expect(r2.ok).toBe(true);
    expect(dmOpenCalls).toBe(1);

    // Multipart upload uses cached dmChannelId and FormData.
    const mediaRes = await adapter.sendMedia({
      filename: "report.pdf",
      mediaType: "application/pdf",
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      roomSeq: 3,
      teamHubMessageId: "msg_doc_1",
    });
    expect(mediaRes.ok).toBe(true);
    expect(uploadContentType).toBe("multipart");

    // AbortSignal interrupts an in-flight 429 wait immediately!
    const abortCtrl = new AbortController();
    const abortAdapter = new DiscordBotAdapter({
      bindingId: "imc_dc_429_abort",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      maxInlineRateLimitWaitMs: 10_000,
      fetchImpl: async () => Response.json({ retry_after: 5 }, { status: 429 }),
      sleepImpl: (_ms, sig) =>
        new Promise((_resolve, reject) => {
          sig?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    });
    const sendPending = abortAdapter.sendText({
      text: "wait",
      roomSeq: 4,
      signal: abortCtrl.signal,
    });
    await new Promise((r) => setTimeout(r, 15));
    abortCtrl.abort();
    const abortedOutcome = await sendPending;
    expect(abortedOutcome).toMatchObject({
      ok: false,
      retryable: false,
      errorCode: "CHANNEL_ABORTED",
    });

    // Discord 50007 (Cannot DM user / blocked) maps to permanent DISCORD_DM_BLOCKED.
    const blockedAdapter = new DiscordBotAdapter({
      bindingId: "imc_dc_50007",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      fetchImpl: async () =>
        Response.json(
          {
            code: DISCORD_ERR_CANNOT_DM_USER,
            message: "Cannot send messages to this user",
          },
          { status: 403 },
        ),
    });
    const dmBlocked = await blockedAdapter.sendText({ text: "hi", roomSeq: 5 });
    expect(dmBlocked).toMatchObject({
      ok: false,
      retryable: false,
      permanentRejection: true,
      errorCode: "DISCORD_DM_BLOCKED",
      runtimeStatus: "error",
    });
  });
});

describe("Discord ActionRow / Button interactive cards and cold-start deferral", () => {
  it("builds valid ActionRows within Discord limits and rejects oversized option sets gracefully", () => {
    const approval: PendingCardState = {
      kind: "approval",
      decisionId: "dec_approval_discord_1",
      version: 2,
      title: "Deploy release?",
      decisionKind: "connector_write",
    };
    const apRows = buildDiscordCardComponents(approval)!;
    expect(apRows.length).toBe(1);
    expect(apRows[0]!.components.length).toBe(2);
    for (const btn of apRows[0]!.components) {
      expect(Buffer.byteLength(btn.custom_id, "utf8")).toBeLessThanOrEqual(
        DISCORD_MAX_CUSTOM_ID_BYTES,
      );
      expect(parseDiscordCustomId(btn.custom_id)).toBeDefined();
    }

    const checkbox: PendingCardState = {
      kind: "question",
      decisionId: "dec_q_1",
      version: 1,
      title: "Pick environments",
      currentIndex: 0,
      answers: {},
      questions: [
        {
          id: "env",
          prompt: "Choose targets",
          input: "checkbox",
          options: Array.from({ length: 7 }, (_, i) => ({
            id: `opt_${String(i)}`,
            label: `${"LongOptionLabel".repeat(6)}_${String(i)}`,
          })),
        },
      ],
    };
    const cbRows = buildDiscordCardComponents(checkbox, new Set([1, 3]))!;
    // 7 options packed into 2 rows (5 + 2) + 1 submit row = 3 rows (<= 5).
    expect(cbRows.length).toBe(3);
    expect(cbRows[0]!.components.length).toBe(5);
    expect(cbRows[1]!.components.length).toBe(2);
    expect(cbRows[2]!.components[0]!.label).toBe("Submit (2 selected)");
    for (const row of cbRows) {
      for (const btn of row.components) {
        expect(btn.label.length).toBeLessThanOrEqual(80);
      }
    }

    // >25 radio options returns undefined so plain-text numbers remain authoritative.
    const hugeRadio: PendingCardState = {
      kind: "question",
      decisionId: "dec_huge",
      version: 1,
      title: "Too many options",
      currentIndex: 0,
      answers: {},
      questions: [
        {
          id: "q1",
          prompt: "Pick",
          input: "radio",
          options: Array.from({ length: 26 }, (_, i) => ({
            id: `o${String(i)}`,
            label: `Opt ${String(i)}`,
          })),
        },
      ],
    };
    expect(buildDiscordCardComponents(hugeRadio)).toBeUndefined();
  });

  it("handles owner button clicks with immediate callback ACK, clears buttons after completion, ignores non-owner/guild interactions, and defers safely during cold-start hydration", async () => {
    const sockets: ControlledSocket[] = [];
    const callbacks: Array<{ url: string; body: Record<string, unknown> }> = [];
    const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
    const actions: InboundCardAction[] = [];

    const card: PendingCardState = {
      kind: "approval",
      decisionId: "dec_cold_1",
      version: 1,
      title: "Approve action?",
      decisionKind: "runtime_permission",
    };
    const cardMsgId = "750000000000000001";
    const tag = discordCardDecisionTag(card.decisionId);

    const fetchMock: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      const body = parseBodyJson(init?.body);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        callbacks.push({ url, body });
        return new Response(null, { status: 204 });
      }
      if (init?.method === "PATCH" && url.includes("/messages/")) {
        patches.push({ url, body });
        return Response.json({ id: cardMsgId });
      }
      return Response.json({});
    };

    let hydrating = true;
    const adapter = new DiscordBotAdapter({
      bindingId: "imc_dc_cards",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: {
        dm_channel_id: DM_CHANNEL_ID,
        outbound_progress: {
          roomId: "room_dc_1",
          roomSeq: 10,
          sentChunks: 0,
          cardSent: true,
          cardPersisted: false,
          cardStatePatch: {
            active_card_ref: {
              tag,
              decisionId: card.decisionId,
              kind: "approval",
              version: 1,
              messageId: cardMsgId,
            },
          },
          sentHtmlAttachments: 0,
          sentDocuments: 0,
        },
      },
      logger: silentLogger(),
      fetchImpl: fetchMock,
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets.push(s);
        return s;
      },
      deferredInteractionRetryDelayMs: 15,
      deferredInteractionMaxRetries: 5,
    });

    const controller = new AbortController();
    const runPromise = adapter.start({
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      shouldDeferCardCallback: () => hydrating,
      onCardAction: async (action) => {
        actions.push(action);
        return "submitted";
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    const ws = sockets[0]!;
    ws.bootReady();

    // Non-owner and guild interactions MUST be ignored completely.
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_stranger",
      token: "tok_stranger",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: STRANGER_ID },
      message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `ap:${tag}:1:1`, component_type: 2 },
    });
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_guild",
      token: "tok_guild",
      type: 3,
      guild_id: "guild_1",
      channel_id: "guild_c_1",
      member: { user: { id: OWNER_ID } },
      message: { id: cardMsgId, channel_id: "guild_c_1" },
      data: { custom_id: `ap:${tag}:1:1`, component_type: 2 },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(callbacks.length).toBe(0);
    expect(actions.length).toBe(0);

    // Owner clicks Approve WHILE cold-start hydration is still in progress:
    // Must immediately ACK with type 6, MUST NOT clear buttons yet!
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_owner_1",
      token: "tok_owner_1",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `ap:${tag}:1:1`, component_type: 2 },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(callbacks.length).toBe(1);
    expect(callbacks[0]?.body).toEqual({ type: 6 });
    expect(patches.length).toBe(0);
    expect(actions.length).toBe(0);

    // Cold-start hydration finishes -> syncPendingCard activates card -> deferred interaction completes and clears buttons!
    adapter.syncPendingCard(card);
    hydrating = false;
    await new Promise((r) => setTimeout(r, 50));

    expect(actions.length).toBe(1);
    expect(actions[0]).toMatchObject({
      senderExternalId: OWNER_ID,
      decisionId: card.decisionId,
      expectedVersion: 1,
      answerText: "1",
    });
    expect(patches.length).toBe(1);
    expect(patches[0]?.body).toEqual({ components: [] });

    controller.abort();
    await runPromise;
  });

  it("handles checkbox toggle (immediate type 6 ACK + target message PATCH), checkbox submit, and stale card button cleanup with ephemeral follow-up", async () => {
    const sockets: ControlledSocket[] = [];
    const callbacks: Array<Record<string, unknown>> = [];
    const followups: Array<Record<string, unknown>> = [];
    const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
    const actions: InboundCardAction[] = [];

    const questionCard: PendingCardState = {
      kind: "question",
      decisionId: "dec_q_discord_cb",
      version: 1,
      title: "Select environments",
      currentIndex: 0,
      answers: {},
      questions: [
        {
          id: "q1",
          prompt: "Choose targets",
          input: "checkbox",
          options: [
            { id: "dev", label: "Dev" },
            { id: "prod", label: "Prod" },
          ],
        },
      ],
    };
    const tag = discordCardDecisionTag(questionCard.decisionId);
    const cardMsgId = "760000000000000001";

    const fetchMock: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      const body = parseBodyJson(init?.body);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)) {
        return Response.json({
          id: cardMsgId,
          channel_id: DM_CHANNEL_ID,
          timestamp: "2026-12-16T01:20:00.000Z",
        });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        callbacks.push(body);
        return new Response(null, { status: 204 });
      }
      if (url.includes("/webhooks/")) {
        followups.push(body);
        return Response.json({ id: "760000000000000500" });
      }
      if (init?.method === "PATCH" && url.includes("/messages/")) {
        patches.push({ url, body });
        return Response.json({ id: cardMsgId });
      }
      return Response.json({});
    };

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_dc_cb_q",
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

    const sendRes = await adapter.sendCard({
      text: "Select environments\n1. Dev\n2. Prod",
      state: questionCard,
      roomSeq: 12,
    });
    expect(sendRes.ok).toBe(true);

    const controller = new AbortController();
    const runPromise = adapter.start({
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onCardAction: async (a) => {
        actions.push(a);
        return "submitted";
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    const ws = sockets[0]!;
    ws.bootReady();

    // 1. Toggle option 1 (index 1 -> "Prod") -> immediate type 6 ACK, then PATCH target message with checkmark.
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_toggle_1",
      token: "tok_toggle_1",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qt:${tag}:1:0:1`, component_type: 2 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(callbacks[0]).toEqual({ type: 6 });
    expect(patches[0]?.url).toContain(`/messages/${cardMsgId}`);
    expect(JSON.stringify(patches[0]?.body)).toContain("✓ 2. Prod");
    expect(JSON.stringify(patches[0]?.body)).toContain("Submit (1 selected)");

    // 2. Submit checkbox -> sends type 6 ACK, calls onCardAction("2"), clears buttons!
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_submit_1",
      token: "tok_submit_1",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qs:${tag}:1:0`, component_type: 2 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(callbacks[1]).toEqual({ type: 6 });
    expect(actions).toHaveLength(1);
    expect(actions[0]?.answerText).toBe("2");
    expect(patches[1]?.body).toEqual({ components: [] });

    // 3. Clicking a stale button after completion returns type 6 ACK, clears components, and sends ephemeral follow-up.
    ws.dispatch("INTERACTION_CREATE", {
      id: "ix_stale_1",
      token: "tok_stale_1",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: "760000000000000099", channel_id: DM_CHANNEL_ID },
      data: { custom_id: `ap:${tag}:1:1`, component_type: 2 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(callbacks[2]).toEqual({ type: 6 });
    expect(patches[2]?.url).toContain("/messages/760000000000000099");
    expect(patches[2]?.body).toEqual({ components: [] });
    expect(followups[0]).toEqual({
      content: "This prompt is no longer active.",
      flags: 64,
    });

    controller.abort();
    await runPromise;
  });
});
