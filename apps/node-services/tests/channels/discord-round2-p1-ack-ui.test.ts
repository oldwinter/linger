import type { PendingQuestionCardState } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type { InboundCardAction } from "../../src/channels/adapter.js";
import {
  DISCORD_GATEWAY_OP,
  DISCORD_INTERACTION_ACK_DEADLINE_MS,
  DISCORD_INTERACTION_MAX_ACK_DEADLINE_MS,
  DiscordBotAdapter,
  discordCardDecisionTag,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";
import { postDiscordInteractionCallback } from "../../src/channels/providers/discord/rest.js";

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
    service: "channels-discord-r2-p1-ack-ui",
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
          session_id: "sess_r2_p1_4",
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

afterEach(() => {
  resetNodeAirgapForTest();
});

describe("PR #1603 Codex Round 2 Closure — R2-P1-4: strict <=3s ACK deadline and UI-confirmed checkbox Submit", () => {
  it("enforces strict <=3s interaction ACK deadline and aborts state writes when ACK times out", async () => {
    expect(DISCORD_INTERACTION_ACK_DEADLINE_MS).toBeLessThanOrEqual(
      DISCORD_INTERACTION_MAX_ACK_DEADLINE_MS,
    );
    expect(DISCORD_INTERACTION_MAX_ACK_DEADLINE_MS).toBeLessThanOrEqual(3_000);

    // Direct REST helper clamps timeoutMs <= 3000ms (never 8s) and aborts slow callback!
    let abortedByDeadline = false;
    await expect(
      postDiscordInteractionCallback({
        baseOrigin: "https://discord.com",
        botToken: VALID_TOKEN,
        interactionId: "ix_slow",
        interactionToken: "tok_slow",
        payload: { type: 6 },
        timeoutMs: 25,
        fetchImpl: async (_input, init) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                abortedByDeadline = true;
                rej(new DOMException("Timeout", "TimeoutError"));
              },
              { once: true },
            );
          }),
      }),
    ).rejects.toThrow();
    expect(abortedByDeadline).toBe(true);

    // Adapter-level test: ACK timeout exceeding interactionAckDeadlineMs aborts and persists ZERO state!
    const sockets: ControlledSocket[] = [];
    const statusWrites: Array<Record<string, unknown>> = [];
    const actions: InboundCardAction[] = [];
    const card: PendingQuestionCardState = {
      kind: "question",
      decisionId: "dec_r2_p1_4_ack",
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
    const cardMsgId = "840000000000000001";

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r2_p1_4_ack",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      logger: silentLogger(),
      interactionAckDeadlineMs: 30,
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          return Response.json({ url: "wss://gateway.discord.gg" });
        }
        if (
          init?.method === "POST" &&
          url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
        ) {
          return Response.json({ id: cardMsgId, channel_id: DM_CHANNEL_ID });
        }
        if (url.includes("/interactions/") && url.endsWith("/callback")) {
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener(
              "abort",
              () => rej(new DOMException("Aborted", "TimeoutError")),
              { once: true },
            );
          });
        }
        return Response.json({});
      },
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets.push(s);
        return s;
      },
    });
    await adapter.sendCard({ text: "Pick flags", state: card, roomSeq: 1 });

    const ctrl = new AbortController();
    const run = adapter.start({
      signal: ctrl.signal,
      onInbound: async () => true,
      onStatus: async (u) => {
        if (u.adapterStatePatch) statusWrites.push(u.adapterStatePatch);
        return true;
      },
      onCardAction: async (a) => {
        actions.push(a);
        return "submitted";
      },
    });
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]!.bootReady();

    sockets[0]!.dispatch("INTERACTION_CREATE", {
      id: "ix_ack_timeout",
      token: "tok_timeout",
      type: 3,
      channel_id: DM_CHANNEL_ID,
      user: { id: OWNER_ID },
      message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
      data: { custom_id: `qt:${tag}:1:0:0`, component_type: 2 },
    });
    await new Promise((r) => setTimeout(r, 80));

    expect(statusWrites).toHaveLength(0);
    expect(actions).toHaveLength(0);

    ctrl.abort();
    await run;
  });

  it("refuses to commit checkbox selection on PATCH 429 and blocks Submit until UI reconciles after ambiguous PATCH or restart", async () => {
    const card: PendingQuestionCardState = {
      kind: "question",
      decisionId: "dec_r2_p1_4_ui",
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
    const cardMsgId = "841000000000000001";

    const persistedState: Record<string, unknown> = {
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
    };
    const actions: InboundCardAction[] = [];
    const followups: Array<Record<string, unknown>> = [];
    const patches: Array<Record<string, unknown>> = [];
    let patchMode: "429" | "500" | "ok" = "429";

    const makeFetch = (): typeof fetch => async (input, init) => {
      const url = requestUrl(input);
      const body = parseBodyJson(init?.body);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/webhooks/")) {
        followups.push(body);
        return Response.json({ id: "841000000000000999" });
      }
      if (init?.method === "PATCH" && url.includes(`/messages/${cardMsgId}`)) {
        patches.push(body);
        if (patchMode === "429") {
          return Response.json(
            { message: "Rate limited", retry_after: 5 },
            { status: 429 },
          );
        }
        if (patchMode === "500") {
          return Response.json({ message: "Internal error" }, { status: 500 });
        }
        return Response.json({ id: cardMsgId });
      }
      return Response.json({});
    };

    const sockets1: ControlledSocket[] = [];
    const adapter1 = new DiscordBotAdapter({
      bindingId: "imc_r2_p1_4_ui",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: structuredClone(persistedState),
      initialPendingCard: card,
      logger: silentLogger(),
      fetchImpl: makeFetch(),
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets1.push(s);
        return s;
      },
    });
    const ctrl1 = new AbortController();
    const run1 = adapter1.start({
      signal: ctrl1.signal,
      onInbound: async () => true,
      onStatus: async (u) => {
        if (u.adapterStatePatch) {
          for (const [k, v] of Object.entries(u.adapterStatePatch)) {
            if (v === null) delete persistedState[k];
            else persistedState[k] = structuredClone(v);
          }
        }
        return true;
      },
      onCardAction: async (a) => {
        actions.push(a);
        return "submitted";
      },
    });
    await vi.waitFor(() => expect(sockets1.length).toBe(1));
    const ws1 = sockets1[0]!;
    ws1.bootReady();

    // 1. Toggle option 0 while PATCH returns 429 -> active_card_ref MUST remain []!
    ws1.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_toggle_429",
        token: "tok_t429",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qt:${tag}:1:0:0`, component_type: 2 },
      },
      2,
    );
    await vi.waitFor(() => expect(followups).toHaveLength(1));
    expect(
      (persistedState.active_card_ref as { selectedCheckboxes?: number[] })
        ?.selectedCheckboxes,
    ).toEqual([]);
    expect(persistedState.checkbox_ui_sync).toBeUndefined();

    // 2. Immediate Submit after PATCH 429 MUST NOT submit option 0 (unrendered on UI)!
    ws1.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_submit_after_429",
        token: "tok_s429",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qs:${tag}:1:0`, component_type: 2 },
      },
      3,
    );
    await vi.waitFor(() => expect(followups).toHaveLength(2));
    expect(actions).toHaveLength(0);
    expect(String(followups[1]?.content)).toContain(
      "Select at least one option",
    );

    // 3. Toggle option 0 with PATCH 200 OK -> confirmed in both Discord UI and DB!
    patchMode = "ok";
    ws1.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_toggle_ok",
        token: "tok_tok",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qt:${tag}:1:0:0`, component_type: 2 },
      },
      4,
    );
    await vi.waitFor(() =>
      expect(
        (persistedState.active_card_ref as { selectedCheckboxes?: number[] })
          ?.selectedCheckboxes,
      ).toEqual([0]),
    );

    // 4. Toggle option 1 with ambiguous PATCH 500 -> checkbox_ui_sync persists!
    patchMode = "500";
    ws1.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_toggle_500",
        token: "tok_t500",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qt:${tag}:1:0:1`, component_type: 2 },
      },
      5,
    );
    await vi.waitFor(() => expect(followups).toHaveLength(3));
    expect(persistedState.checkbox_ui_sync).toMatchObject({
      decisionId: card.decisionId,
      confirmedCheckboxes: [0],
      targetCheckboxes: [0, 1],
    });
    ctrl1.abort();
    await run1;

    // 5. Simulate process restart with persisted `checkbox_ui_sync` ->
    //    first Submit MUST block, re-sync UI to confirmed [0], clear checkbox_ui_sync, and prompt review!
    patchMode = "ok";
    const patchesBeforeRestart = patches.length;
    const sockets2: ControlledSocket[] = [];
    const adapter2 = new DiscordBotAdapter({
      bindingId: "imc_r2_p1_4_ui",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: structuredClone(persistedState),
      initialPendingCard: card,
      logger: silentLogger(),
      fetchImpl: makeFetch(),
      webSocketFactory: () => {
        const s = new ControlledSocket();
        sockets2.push(s);
        return s;
      },
    });
    const ctrl2 = new AbortController();
    const run2 = adapter2.start({
      signal: ctrl2.signal,
      onInbound: async () => true,
      onStatus: async (u) => {
        if (u.adapterStatePatch) {
          for (const [k, v] of Object.entries(u.adapterStatePatch)) {
            if (v === null) delete persistedState[k];
            else persistedState[k] = structuredClone(v);
          }
        }
        return true;
      },
      onCardAction: async (a) => {
        actions.push(a);
        return "submitted";
      },
    });
    await vi.waitFor(() => expect(sockets2.length).toBe(1));
    const ws2 = sockets2[0]!;
    ws2.bootReady();

    ws2.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_submit_after_restart_unsynced",
        token: "tok_sr1",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qs:${tag}:1:0`, component_type: 2 },
      },
      2,
    );
    await vi.waitFor(() => expect(followups).toHaveLength(4));
    expect(actions).toHaveLength(0);
    expect(patches.length).toBe(patchesBeforeRestart + 1);
    expect(JSON.stringify(patches.at(-1))).toContain("✓ 1. Flag 1");
    expect(JSON.stringify(patches.at(-1))).not.toContain("✓ 2. Flag 2");
    expect(persistedState.checkbox_ui_sync).toBeUndefined();

    // 6. After UI reconciliation confirmed, user's next Submit succeeds with confirmed "1"!
    ws2.dispatch(
      "INTERACTION_CREATE",
      {
        id: "ix_submit_after_reconcile",
        token: "tok_sr2",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: cardMsgId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `qs:${tag}:1:0`, component_type: 2 },
      },
      3,
    );
    await vi.waitFor(() => expect(actions).toHaveLength(1));
    expect(actions[0]?.answerText).toBe("1");

    ctrl2.abort();
    await run2;
  });
});
