import type { PendingQuestionCardState } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type {
  AdapterStateReadResult,
  AdapterStatusUpdate,
  AdapterStatusWriteOutcome,
  InboundCardAction,
} from "../../src/channels/adapter.js";
import { attachPendingCardOriginMeta } from "../../src/channels/pending-card-codec.js";
import {
  cleanupZeroSendQuestionWal,
  handlePendingCardReply,
  type PendingCardReplyContext,
  type PendingCardReplyRunner,
} from "../../src/channels/pending-card-reply.js";
import {
  DISCORD_GATEWAY_OP,
  DISCORD_MAX_TEXT_CHARS,
  DiscordBotAdapter,
  discordCardDecisionTag,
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
  "Round3Ts",
  "SyntheticDiscordRound3Token01234",
].join(".");
const OWNER_ID = "222333444555666777";
const DM_CHANNEL_ID = "888777666555444333";

function silentLogger() {
  return createJsonLogger({
    service: "channels-discord-r3",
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
          session_id: "sess_r3",
          resume_gateway_url: "wss://gateway.discord.gg",
          user: { id: BOT_ID, bot: true },
        },
      }),
    });
  }

  dispatchInteraction(
    seq: number,
    id: string,
    customId: string,
    messageId: string,
  ): void {
    this.onmessage?.({
      data: JSON.stringify({
        op: DISCORD_GATEWAY_OP.DISPATCH,
        s: seq,
        t: "INTERACTION_CREATE",
        d: {
          id,
          type: 3,
          application_id: BOT_ID,
          token: `tok_${id}`,
          channel_id: DM_CHANNEL_ID,
          user: { id: OWNER_ID, username: "alice" },
          message: { id: messageId, channel_id: DM_CHANNEL_ID },
          data: { component_type: 2, custom_id: customId },
        },
      }),
    });
  }
}

function makeCheckboxQuestionCard(
  decisionId = "dec_r3_chk",
): PendingQuestionCardState {
  return {
    kind: "question",
    decisionId,
    version: 1,
    title: "Select targets",
    currentIndex: 0,
    questions: [
      {
        id: "q1",
        prompt: "Choose targets",
        input: "checkbox",
        options: [
          { id: "a", label: "Alpha" },
          { id: "b", label: "Beta" },
          { id: "c", label: "Gamma" },
        ],
      },
    ],
    answers: {},
  };
}

function makeTwoStepQuestionCard(
  decisionId: string,
  q2Prompt: string,
): PendingQuestionCardState {
  return attachPendingCardOriginMeta(
    {
      kind: "question",
      decisionId,
      version: 1,
      title: "Two-step wizard",
      currentIndex: 0,
      questions: [
        {
          id: "q1",
          prompt: "Step 1",
          input: "radio",
          options: [
            { id: "yes", label: "Continue" },
            { id: "no", label: "Cancel" },
          ],
        },
        {
          id: "q2",
          prompt: q2Prompt,
          input: "radio",
          options: [
            { id: "ok", label: "Confirm" },
            { id: "back", label: "Back" },
          ],
        },
      ],
      answers: {},
    },
    { roomId: "room_r3_q", roomSeq: 1 },
  ) as PendingQuestionCardState;
}

function makeDiscordBinding(
  overrides: Partial<InternalIMChannelBinding> = {},
): InternalIMChannelBinding {
  return {
    id: "imc_dc_r3",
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

function extractCheckboxSelectionsFromComponents(
  components: unknown,
): number[] {
  const rows = Array.isArray(components) ? components : [];
  const selected: number[] = [];
  for (const row of rows) {
    const items =
      row &&
      typeof row === "object" &&
      Array.isArray((row as { components?: unknown }).components)
        ? (row as { components: Array<Record<string, unknown>> }).components
        : [];
    for (const btn of items) {
      const customId = typeof btn.custom_id === "string" ? btn.custom_id : "";
      if (customId.startsWith("qt:") && btn.style === 1) {
        const idx = Number(customId.split(":").at(-1));
        if (Number.isInteger(idx)) selected.push(idx);
      }
    }
  }
  return selected.sort((a, b) => a - b);
}

describe("Discord Wave 1B-1 Round 3 P1 invariant closure (R3-P1-1..3)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R3-P1-1: checkbox toggle and Submit share one pending-reconcile gate so a 429 toggle never clears unresolved UI drift", async () => {
    const card = makeCheckboxQuestionCard("dec_r3_p1_1");
    const tag = discordCardDecisionTag(card.decisionId);
    const msgId = "900001";

    let dbState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
      active_card_ref: {
        tag,
        decisionId: card.decisionId,
        kind: "question",
        version: 1,
        stepIndex: 0,
        messageId: msgId,
        selectedCheckboxes: [0],
      },
    };
    let remoteUiSelections: number[] = [0];
    let patchCall = 0;
    const submittedActions: InboundCardAction[] = [];

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return new Response(
          JSON.stringify({ url: "wss://gateway.discord.gg" }),
          { status: 200 },
        );
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/webhooks/")) {
        return new Response(JSON.stringify({ id: "fu_1" }), { status: 200 });
      }
      if (url.includes(`/messages/${msgId}`) && init?.method === "PATCH") {
        patchCall += 1;
        const body = parseBodyJson(init.body);
        const nextUi = extractCheckboxSelectionsFromComponents(body.components);
        if (patchCall === 1) {
          // Toggle B mutates Discord UI to A+B, then response is dropped (HTTP 500 -> ambiguous!).
          remoteUiSelections = nextUi;
          return new Response("upstream error", { status: 500 });
        }
        if (patchCall === 2) {
          // Second toggle hits HTTP 429 during reconcile gate -> MUST NOT clear checkbox_ui_sync!
          return new Response(JSON.stringify({ retry_after: 1 }), {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }
        if (patchCall === 3) {
          // First Submit hits HTTP 429 during reconcile gate -> MUST stay blocked!
          return new Response(JSON.stringify({ retry_after: 1 }), {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }
        // Patch 4 (reconcile on Submit retry) succeeds and refreshes UI back to A ([0]).
        // Patch 5 clears buttons after final Submit succeeds.
        remoteUiSelections = nextUi;
        return new Response(JSON.stringify({ id: msgId }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
    });

    const socket = new ControlledSocket();
    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r3_p1_1",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: dbState,
      initialPendingCard: card,
      logger: silentLogger(),
      fetchImpl,
      webSocketFactory: () => socket,
      sleepImpl: async () => undefined,
    });

    const ac = new AbortController();
    const runPromise = adapter.start({
      signal: ac.signal,
      onInbound: async () => true,
      onStatus: async (u) => {
        if (u.adapterStatePatch) {
          dbState = { ...dbState, ...u.adapterStatePatch };
        }
        return true;
      },
      onStatusDetailed: async (u): Promise<AdapterStatusWriteOutcome> => {
        if (u.adapterStatePatch) {
          dbState = { ...dbState, ...u.adapterStatePatch };
        }
        return { ok: true };
      },
      readAdapterState: async (): Promise<AdapterStateReadResult> => ({
        status: "ok",
        adapterState: structuredClone(dbState),
      }),
      onCardAction: async (action) => {
        submittedActions.push(action);
        return "submitted";
      },
    });

    await vi.waitFor(() => {
      expect(socket.onmessage).not.toBeNull();
    });
    socket.bootReady();

    // 1. Toggle option B (index 1): remote UI becomes [0, 1], but response drops (500).
    socket.dispatchInteraction(2, "ix_t1", `qt:${tag}:1:0:1`, msgId);
    await vi.waitFor(() => expect(patchCall).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(remoteUiSelections).toEqual([0, 1]);
    expect(dbState.checkbox_ui_sync).toBeTruthy();

    // 2. Toggle option B again while reconcile is pending -> PATCH hits 429!
    // MUST NOT clear or overwrite `checkbox_ui_sync`.
    socket.dispatchInteraction(3, "ix_t2", `qt:${tag}:1:0:1`, msgId);
    await vi.waitFor(() => expect(patchCall).toBe(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(dbState.checkbox_ui_sync).toBeTruthy();
    expect(
      (dbState.active_card_ref as { selectedCheckboxes?: number[] })
        .selectedCheckboxes,
    ).toEqual([0]);

    // 3. Submit while reconcile is pending -> reconcile PATCH hits 429 -> Submit MUST be blocked!
    socket.dispatchInteraction(4, "ix_s1", `qs:${tag}:1:0`, msgId);
    await vi.waitFor(() => expect(patchCall).toBe(3));
    await new Promise((r) => setTimeout(r, 20));
    expect(submittedActions).toHaveLength(0);
    expect(dbState.checkbox_ui_sync).toBeTruthy();

    // 4. Submit again -> reconcile PATCH succeeds (UI refreshed back to A=[0]) & clears marker,
    //    asks user to review refreshed UI without submitting stale A+B yet.
    socket.dispatchInteraction(5, "ix_s2", `qs:${tag}:1:0`, msgId);
    await vi.waitFor(() => expect(patchCall).toBe(4));
    await vi.waitFor(() => expect(dbState.checkbox_ui_sync).toBeNull());
    expect(remoteUiSelections).toEqual([0]);
    expect(submittedActions).toHaveLength(0);

    // 5. Submit once more -> UI and authoritative state both match A ([0]) -> submits "1"!
    socket.dispatchInteraction(6, "ix_s3", `qs:${tag}:1:0`, msgId);
    await vi.waitFor(() => expect(submittedActions).toHaveLength(1));
    expect(submittedActions[0]?.answerText).toBe("1");

    ac.abort();
    await runPromise;
  });

  it("R3-P1-2: uncertain Phase-3 DB commit reads back TeamHub authoritative state instead of blindly rolling back UI", async () => {
    const card = makeCheckboxQuestionCard("dec_r3_p1_2");
    const tag = discordCardDecisionTag(card.decisionId);
    const msgId = "900002";

    // Subcase A: Phase-3 actually committed A+B ([0, 1]) in DB, then response dropped (`uncertain`).
    // Read-back proves DB has [0, 1] -> zero UI rollback PATCH, Submit sends "1, 2" (A+B)!
    {
      let dbState: Record<string, unknown> = {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: {
          tag,
          decisionId: card.decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: msgId,
          selectedCheckboxes: [0],
        },
      };
      const patchedUiStates: number[][] = [];
      let statusWrites = 0;
      const submitted: InboundCardAction[] = [];

      const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          return new Response(
            JSON.stringify({ url: "wss://gateway.discord.gg" }),
            { status: 200 },
          );
        }
        if (url.includes("/interactions/") && url.endsWith("/callback")) {
          return new Response(null, { status: 204 });
        }
        if (url.includes("/webhooks/")) {
          return new Response(JSON.stringify({ id: "fu" }), { status: 200 });
        }
        if (url.includes(`/messages/${msgId}`) && init?.method === "PATCH") {
          const body = parseBodyJson(init.body);
          patchedUiStates.push(
            extractCheckboxSelectionsFromComponents(body.components),
          );
          return new Response(JSON.stringify({ id: msgId }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
      });

      const socket = new ControlledSocket();
      const adapter = new DiscordBotAdapter({
        bindingId: "imc_r3_p1_2a",
        botToken: VALID_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: dbState,
        initialPendingCard: card,
        logger: silentLogger(),
        fetchImpl,
        webSocketFactory: () => socket,
        sleepImpl: async () => undefined,
      });

      const ac = new AbortController();
      const runPromise = adapter.start({
        signal: ac.signal,
        onInbound: async () => true,
        onStatus: async () => true,
        onStatusDetailed: async (
          u: AdapterStatusUpdate,
        ): Promise<AdapterStatusWriteOutcome> => {
          statusWrites += 1;
          if (u.adapterStatePatch) {
            dbState = { ...dbState, ...u.adapterStatePatch };
          }
          // Phase-3 write (has active_card_ref) commits to DB, then drops HTTP response!
          if (u.adapterStatePatch && "active_card_ref" in u.adapterStatePatch) {
            return { ok: false, reason: "uncertain", status: 0 };
          }
          return { ok: true };
        },
        readAdapterState: async (): Promise<AdapterStateReadResult> => ({
          status: "ok",
          adapterState: structuredClone(dbState),
        }),
        onCardAction: async (action) => {
          submitted.push(action);
          return "submitted";
        },
      });

      await vi.waitFor(() => expect(socket.onmessage).not.toBeNull());
      socket.bootReady();

      socket.dispatchInteraction(2, "ix_2a_t", `qt:${tag}:1:0:1`, msgId);
      await vi.waitFor(() => expect(patchedUiStates).toHaveLength(1));
      await vi.waitFor(() => expect(statusWrites).toBeGreaterThanOrEqual(2));
      await new Promise((r) => setTimeout(r, 20));
      // Zero rollback PATCH happened; only the single A+B PATCH occurred!
      expect(patchedUiStates).toEqual([[0, 1]]);
      expect(dbState.checkbox_ui_sync).toBeNull();

      socket.dispatchInteraction(3, "ix_2a_s", `qs:${tag}:1:0`, msgId);
      await vi.waitFor(() => expect(submitted).toHaveLength(1));
      expect(submitted[0]?.answerText).toBe("1,2");

      ac.abort();
      await runPromise;
    }

    // Subcase B: Phase-3 uncertain AND read-back fails -> zero rollback, gate stays closed until read-back recovers.
    // Subcase C: Phase-3 uncertain AND read-back proves DB still at A ([0]) -> persists rollback marker BEFORE PATCHing UI back to A, then atomically restores ref + clears marker!
    {
      let dbState: Record<string, unknown> = {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: {
          tag,
          decisionId: card.decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: msgId,
          selectedCheckboxes: [0],
        },
      };
      const timeline: string[] = [];
      let failReadBack = true;
      let failPhase3Once = true;
      const submitted: InboundCardAction[] = [];

      const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          return new Response(
            JSON.stringify({ url: "wss://gateway.discord.gg" }),
            { status: 200 },
          );
        }
        if (url.includes("/interactions/") && url.endsWith("/callback")) {
          return new Response(null, { status: 204 });
        }
        if (url.includes("/webhooks/")) {
          return new Response(JSON.stringify({ id: "fu" }), { status: 200 });
        }
        if (url.includes(`/messages/${msgId}`) && init?.method === "PATCH") {
          const body = parseBodyJson(init.body);
          const sels = extractCheckboxSelectionsFromComponents(body.components);
          timeline.push(`patch:${sels.join(",")}`);
          return new Response(JSON.stringify({ id: msgId }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
      });

      const socket = new ControlledSocket();
      const adapter = new DiscordBotAdapter({
        bindingId: "imc_r3_p1_2bc",
        botToken: VALID_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: dbState,
        initialPendingCard: card,
        logger: silentLogger(),
        fetchImpl,
        webSocketFactory: () => socket,
        sleepImpl: async () => undefined,
      });

      const ac = new AbortController();
      const runPromise = adapter.start({
        signal: ac.signal,
        onInbound: async () => true,
        onStatus: async () => true,
        onStatusDetailed: async (
          u: AdapterStatusUpdate,
        ): Promise<AdapterStatusWriteOutcome> => {
          const patch = u.adapterStatePatch;
          if (patch && "active_card_ref" in patch && failPhase3Once) {
            failPhase3Once = false;
            // DB did NOT commit B; response is uncertain!
            timeline.push("db:phase3_uncertain_not_saved");
            return { ok: false, reason: "uncertain", status: 0 };
          }
          if (patch) {
            dbState = { ...dbState, ...patch };
            if ("active_card_ref" in patch && patch.checkbox_ui_sync === null) {
              const refSel = (
                patch.active_card_ref as { selectedCheckboxes?: number[] }
              ).selectedCheckboxes;
              timeline.push(`db:restore:${(refSel ?? []).join(",")}`);
            } else if (patch.checkbox_ui_sync) {
              timeline.push("db:sync_marker");
            }
          }
          return { ok: true };
        },
        readAdapterState: async (): Promise<AdapterStateReadResult> => {
          if (failReadBack) {
            timeline.push("read:error");
            return { status: "error" };
          }
          timeline.push("read:ok");
          return { status: "ok", adapterState: structuredClone(dbState) };
        },
        onCardAction: async (action) => {
          submitted.push(action);
          return "submitted";
        },
      });

      await vi.waitFor(() => expect(socket.onmessage).not.toBeNull());
      socket.bootReady();

      // Toggle B: Phase-3 uncertain + read-back fails -> MUST NOT roll back UI or clear marker!
      socket.dispatchInteraction(2, "ix_2b_t", `qt:${tag}:1:0:1`, msgId);
      await vi.waitFor(() => expect(timeline).toContain("read:error"));
      await new Promise((r) => setTimeout(r, 20));
      expect(timeline.filter((e) => e.startsWith("patch:"))).toEqual([
        "patch:0,1",
      ]);
      expect(dbState.checkbox_ui_sync).toBeTruthy();

      // Submit while read-back still fails -> blocked!
      socket.dispatchInteraction(3, "ix_2b_s1", `qs:${tag}:1:0`, msgId);
      await vi.waitFor(() =>
        expect(timeline.filter((e) => e === "read:error")).toHaveLength(2),
      );
      expect(submitted).toHaveLength(0);

      // Now read-back succeeds (proving DB is still at A=[0]) -> reconcile refreshes UI to [0]
      // and atomically commits active_card_ref=[0] + checkbox_ui_sync=null.
      failReadBack = false;
      socket.dispatchInteraction(4, "ix_2b_s2", `qs:${tag}:1:0`, msgId);
      await vi.waitFor(() => expect(timeline).toContain("db:restore:0"));
      expect(timeline.indexOf("read:ok")).toBeLessThan(
        timeline.indexOf("patch:0"),
      );
      expect(timeline.indexOf("patch:0")).toBeLessThan(
        timeline.indexOf("db:restore:0"),
      );
      expect(dbState.checkbox_ui_sync).toBeNull();
      expect(submitted).toHaveLength(0);

      // Next Submit submits A ("1") matching both DB and Discord UI!
      socket.dispatchInteraction(5, "ix_2b_s3", `qs:${tag}:1:0`, msgId);
      await vi.waitFor(() => expect(submitted).toHaveLength(1));
      expect(submitted[0]?.answerText).toBe("1");

      ac.abort();
      await runPromise;
    }

    // Subcase D: Direct rollback path on Phase-3 uncertain when read-back immediately confirms DB=[0]:
    // verifies rollback marker persisted BEFORE rollback PATCH, then atomic ref+clear AFTER PATCH.
    {
      let dbState: Record<string, unknown> = {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: {
          tag,
          decisionId: card.decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: msgId,
          selectedCheckboxes: [0],
        },
      };
      const order: string[] = [];
      let failPhase3Once = true;

      const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          return new Response(
            JSON.stringify({ url: "wss://gateway.discord.gg" }),
            { status: 200 },
          );
        }
        if (url.includes("/interactions/") && url.endsWith("/callback")) {
          return new Response(null, { status: 204 });
        }
        if (url.includes("/webhooks/")) {
          return new Response(JSON.stringify({ id: "fu" }), { status: 200 });
        }
        if (url.includes(`/messages/${msgId}`) && init?.method === "PATCH") {
          const sels = extractCheckboxSelectionsFromComponents(
            parseBodyJson(init.body).components,
          );
          order.push(`patch:${sels.join(",")}`);
          return new Response(JSON.stringify({ id: msgId }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
      });

      const socket = new ControlledSocket();
      const adapter = new DiscordBotAdapter({
        bindingId: "imc_r3_p1_2d",
        botToken: VALID_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: dbState,
        initialPendingCard: card,
        logger: silentLogger(),
        fetchImpl,
        webSocketFactory: () => socket,
        sleepImpl: async () => undefined,
      });

      const ac = new AbortController();
      const runPromise = adapter.start({
        signal: ac.signal,
        onInbound: async () => true,
        onStatus: async () => true,
        onStatusDetailed: async (
          u: AdapterStatusUpdate,
        ): Promise<AdapterStatusWriteOutcome> => {
          const patch = u.adapterStatePatch;
          if (patch && "active_card_ref" in patch && failPhase3Once) {
            failPhase3Once = false;
            order.push("phase3:uncertain");
            return { ok: false, reason: "uncertain", status: 0 };
          }
          if (patch) {
            dbState = { ...dbState, ...patch };
            if ("active_card_ref" in patch && patch.checkbox_ui_sync === null) {
              order.push("db:atomic_restore_and_clear");
            } else if (patch.checkbox_ui_sync) {
              order.push("db:persist_sync_marker");
            }
          }
          return { ok: true };
        },
        readAdapterState: async (): Promise<AdapterStateReadResult> => {
          order.push("db:read_back");
          return { status: "ok", adapterState: structuredClone(dbState) };
        },
        onCardAction: async () => "submitted",
      });

      await vi.waitFor(() => expect(socket.onmessage).not.toBeNull());
      socket.bootReady();

      socket.dispatchInteraction(2, "ix_2d_t", `qt:${tag}:1:0:1`, msgId);
      await vi.waitFor(() =>
        expect(order).toContain("db:atomic_restore_and_clear"),
      );
      expect(order).toEqual([
        "db:persist_sync_marker",
        "patch:0,1",
        "phase3:uncertain",
        "db:read_back",
        "db:persist_sync_marker",
        "patch:0",
        "db:atomic_restore_and_clear",
      ]);

      ac.abort();
      await runPromise;
    }
  });

  it("R3-P1-3: clears zero-send WAL on pre-send /active 503 and automatically resumes unsent multi-chunk Q2 suffix after 429 without duplicating sent prefix", async () => {
    // Part A: Zero-send dispatching_question WAL + pre-send verifyBindingActive 503 -> CAS-cleared,
    // so a brand-new interaction ID succeeds without deadlock.
    {
      const card = makeTwoStepQuestionCard("dec_r3_p1_3a", "Short Q2 prompt");
      let activeState: "active" | "error" = "error";
      const reports: InternalIMChannelStatusReport[] = [];
      let sendCardCalls = 0;

      const runner: PendingCardReplyRunner = {
        bindingId: "imc_r3_p1_3a",
        roomId: "room_r3_q",
        anotherMeActorId: "act_am",
        humanActorId: "act_h",
        persistedOutboundRoomId: "room_r3_q",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        outboundSeq: 1,
        ownerExternalId: OWNER_ID,
        pendingCard: card,
        pendingQuestionDelivery: undefined,
        adapter: {
          provider: "discord",
          capabilities: {
            maxTextChars: DISCORD_MAX_TEXT_CHARS,
            supportsTyping: false,
            commitWatermarkAfterDelivery: true,
          },
          start: async () => undefined,
          sendText: async () => ({ ok: true }),
          sendCard: async () => {
            sendCardCalls += 1;
            return { ok: true, sentMessageId: "q2_msg_1", sentAtMs: 1_700_000 };
          },
        },
      };

      const ctx: PendingCardReplyContext = {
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
          verifyBindingActive: async () => activeState,
          checkDecisionOpen: async () => "open",
        },
        logger: silentLogger(),
        enforceOwnerMatch: true,
        rememberHandledCard: () => undefined,
        sendNotice: async () => undefined,
        setTypingBestEffort: () => undefined,
        onBindingRevoked: () => undefined,
      };

      await expect(
        handlePendingCardReply(
          runner,
          ctx,
          "ix_first_click_503",
          OWNER_ID,
          "1",
          undefined,
          true,
          {
            decisionId: card.decisionId,
            version: 1,
            cardKind: "question",
            stepIndex: 0,
          },
        ),
      ).rejects.toThrow(/no longer authorized/i);

      // Zero physical sends occurred AND the zero-send WAL was immediately CAS-cleared!
      expect(sendCardCalls).toBe(0);
      expect(runner.pendingQuestionDelivery).toBeUndefined();
      expect(
        reports.at(-1)?.adapter_state_patch?.pending_question_delivery,
      ).toBeNull();

      // Now /active recovers -> a NEW interaction ID succeeds cleanly!
      activeState = "active";
      const second = await handlePendingCardReply(
        runner,
        ctx,
        "ix_second_click_ok",
        OWNER_ID,
        "1",
        undefined,
        true,
        {
          decisionId: card.decisionId,
          version: 1,
          cardKind: "question",
          stepIndex: 0,
        },
      );
      expect(second.handled).toBe(true);
      expect(second.outcomeKind).toBe("next_question");
      expect(sendCardCalls).toBe(1);
      expect(
        runner.pendingCard?.kind === "question"
          ? runner.pendingCard.currentIndex
          : -1,
      ).toBe(1);

      // Also verify cleanupZeroSendQuestionWal handles transient DB cleanup failure cleanly.
      runner.pendingQuestionDelivery = {
        phase: "dispatching_question",
        decisionId: card.decisionId,
        version: 1,
        stepIndex: 1,
        questionIndex: 1,
        sourceExternalId: "ix_transient",
        sentChunks: 0,
        cardSent: false,
        confirmedNotSent: true,
        roomId: "room_r3_q",
        roomSeq: 1,
      };
      const cleaned = await cleanupZeroSendQuestionWal(runner, ctx);
      expect(cleaned).toBe("committed");
      expect(runner.pendingQuestionDelivery).toBeUndefined();
    }

    // Part B + C: Multi-chunk Q2 (>2000 chars): leading chunk 0 succeeds, final Q2 card hits 429
    // -> WAL persists `sentChunks: 1, resumePending: true, nextPrompt` -> automatic background resume
    //    delivers ONLY the final card (0 duplicate chunk 0 POSTs!) both live AND across cold restart!
    {
      const longQ2Prompt = `${"A".repeat(1900)}\n\n${"B".repeat(500)}`;
      const card = makeTwoStepQuestionCard("dec_r3_p1_3b", longQ2Prompt);
      const tag = discordCardDecisionTag(card.decisionId);
      const q1MsgId = "910001";

      let dbPendingCard: Record<string, unknown> | undefined = structuredClone(
        card as unknown as Record<string, unknown>,
      );
      let dbAdapterState: Record<string, unknown> = {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: {
          tag,
          decisionId: card.decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: q1MsgId,
          selectedCheckboxes: [],
        },
      };
      const postedContents: Array<{ content: string; hasComponents: boolean }> =
        [];
      let card429Remaining = 2;

      const makeFetch = (): typeof fetch =>
        vi.fn(async (input, init) => {
          const url = requestUrl(input);
          if (url.endsWith("/gateway/bot")) {
            return new Response(
              JSON.stringify({ url: "wss://gateway.discord.gg" }),
              { status: 200 },
            );
          }
          if (url.includes("/interactions/") && url.endsWith("/callback")) {
            return new Response(null, { status: 204 });
          }
          if (url.includes("/webhooks/")) {
            return new Response(JSON.stringify({ id: "fu" }), { status: 200 });
          }
          if (
            url.includes(`/messages/${q1MsgId}`) &&
            init?.method === "PATCH"
          ) {
            return new Response(JSON.stringify({ id: q1MsgId }), {
              status: 200,
            });
          }
          if (
            url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`) &&
            init?.method === "POST"
          ) {
            const body = parseBodyJson(init.body);
            const hasComponents =
              Array.isArray(body.components) && body.components.length > 0;
            if (hasComponents && card429Remaining > 0) {
              card429Remaining -= 1;
              return new Response(JSON.stringify({ retry_after: 0.2 }), {
                status: 429,
                headers: { "retry-after": "0.2" },
              });
            }
            postedContents.push({
              content: typeof body.content === "string" ? body.content : "",
              hasComponents,
            });
            return new Response(
              JSON.stringify({
                id: `q2_sent_${String(postedContents.length)}`,
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
        });

      let capturedResumableWal: Record<string, unknown> | undefined;
      const recordWalSnapshot = (report: InternalIMChannelStatusReport) => {
        const wal = report.adapter_state_patch?.pending_question_delivery as
          | Record<string, unknown>
          | null
          | undefined;
        if (wal && wal.sentChunks === 1 && wal.resumePending === true) {
          capturedResumableWal = structuredClone(wal);
        }
      };

      const makeTeamHub = (): ChannelsTeamHubClient => ({
        listEnabledBindings: async () => [
          makeDiscordBinding({
            id: "imc_r3_p1_3b",
            pending_card: structuredClone(dbPendingCard),
            adapter_state: structuredClone(dbAdapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          recordWalSnapshot(report);
          if (report.adapter_state_patch) {
            dbAdapterState = {
              ...dbAdapterState,
              ...report.adapter_state_patch,
            };
          }
          if (report.clear_pending_card) {
            dbPendingCard = undefined;
          } else if (report.pending_card) {
            dbPendingCard = structuredClone(report.pending_card);
          }
          return true;
        },
        reportStatusDetailed: async (_id, report) => {
          recordWalSnapshot(report);
          if (report.adapter_state_patch) {
            dbAdapterState = {
              ...dbAdapterState,
              ...report.adapter_state_patch,
            };
          }
          if (report.clear_pending_card) {
            dbPendingCard = undefined;
          } else if (report.pending_card) {
            dbPendingCard = structuredClone(report.pending_card);
          }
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
          items: [],
        }),
        verifyBindingActive: async () => "active",
        checkDecisionOpen: async () => "open",
      });

      const socket1 = new ControlledSocket();
      const sup1 = new ChannelSupervisor({
        teamHub: makeTeamHub(),
        logger: silentLogger(),
        createAdapter: (binding) =>
          new DiscordBotAdapter({
            bindingId: binding.id,
            botToken: VALID_TOKEN,
            botId: BOT_ID,
            remoteUserId: OWNER_ID,
            initialState: binding.adapter_state,
            initialPendingCard: binding.pending_card as never,
            logger: silentLogger(),
            fetchImpl: makeFetch(),
            webSocketFactory: () => socket1,
            sleepImpl: async () => undefined,
          }),
      });

      await sup1.reconcile();
      await vi.waitFor(() => expect(socket1.onmessage).not.toBeNull());
      socket1.bootReady();

      // Click Q1 option 0 ONCE -> leading chunk 0 succeeds, final Q2 card hits 429 -> WAL saved!
      socket1.dispatchInteraction(2, "ix_q1_click", `qr:${tag}:1:0:0`, q1MsgId);

      await vi.waitFor(() => {
        expect(postedContents).toHaveLength(1);
        expect(capturedResumableWal).toMatchObject({
          phase: "dispatching_question",
          sentChunks: 1,
          resumePending: true,
        });
      });

      // Without ANY second user click or Discord replay, background timer resumes ONLY the final Q2 card!
      await vi.waitFor(
        () => {
          expect(
            (dbPendingCard as { currentIndex?: number } | undefined)
              ?.currentIndex,
          ).toBe(1);
        },
        { timeout: 4000 },
      );
      expect(dbAdapterState.pending_question_delivery).toBeNull();
      // Leading chunk posted EXACTLY ONCE; final card posted EXACTLY ONCE!
      expect(postedContents.filter((p) => !p.hasComponents)).toHaveLength(1);
      expect(postedContents.filter((p) => p.hasComponents)).toHaveLength(1);
      await sup1.stop();

      // Now also prove cold-restart hydration from that exact persisted resumable WAL resumes ONLY final card!
      const restartPosts: Array<{ hasComponents: boolean }> = [];
      let restartPendingCard: Record<string, unknown> | undefined =
        structuredClone(card as unknown as Record<string, unknown>);
      let restartAdapterState: Record<string, unknown> = {
        dm_channel_id: DM_CHANNEL_ID,
        pending_question_delivery: capturedResumableWal!,
      };
      const socket2 = new ControlledSocket();
      const sup2 = new ChannelSupervisor({
        teamHub: {
          listEnabledBindings: async () => [
            makeDiscordBinding({
              id: "imc_r3_p1_3c",
              pending_card: structuredClone(restartPendingCard),
              adapter_state: structuredClone(restartAdapterState),
            }),
          ],
          reportStatus: async (_id, report) => {
            if (report.adapter_state_patch) {
              restartAdapterState = {
                ...restartAdapterState,
                ...report.adapter_state_patch,
              };
            }
            if (report.pending_card) {
              restartPendingCard = structuredClone(report.pending_card);
            }
            return true;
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
            items: [],
          }),
          verifyBindingActive: async () => "active",
          checkDecisionOpen: async () => "open",
        },
        logger: silentLogger(),
        createAdapter: (binding) =>
          new DiscordBotAdapter({
            bindingId: binding.id,
            botToken: VALID_TOKEN,
            botId: BOT_ID,
            remoteUserId: OWNER_ID,
            initialState: binding.adapter_state,
            initialPendingCard: binding.pending_card as never,
            logger: silentLogger(),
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
                const body = parseBodyJson(init.body);
                restartPosts.push({
                  hasComponents:
                    Array.isArray(body.components) &&
                    body.components.length > 0,
                });
                return new Response(JSON.stringify({ id: "q2_restart_card" }), {
                  status: 200,
                });
              }
              return new Response(JSON.stringify({ id: "ok" }), {
                status: 200,
              });
            }),
            webSocketFactory: () => socket2,
            sleepImpl: async () => undefined,
          }),
      });

      await sup2.reconcile();
      await vi.waitFor(() => {
        expect(
          (restartPendingCard as { currentIndex?: number } | undefined)
            ?.currentIndex,
        ).toBe(1);
      });
      // Cold restart sent ZERO leading prefix chunks and EXACTLY ONE final Q2 card!
      expect(restartPosts).toEqual([{ hasComponents: true }]);
      expect(restartAdapterState.pending_question_delivery).toBeNull();
      await sup2.stop();
    }
  });
});
