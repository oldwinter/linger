import { createJsonLogger, serviceCredential } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getNodeAirgapGeneration,
  isNodeAirgapBlockingOutbound,
  isNodeAirgapEnabled,
  mountNodeAirgapRoutes,
  resetNodeAirgapForTest,
} from "../../src/airgap-runtime.js";
import {
  TelegramBotAdapter,
  type TelegramUpdate,
} from "../../src/channels/providers/telegram/index.js";
import { startChannelsService } from "../../src/channels/service.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import {
  HttpChannelsTeamHubClient,
  type ChannelsTeamHubClient,
  type InternalIMChannelBinding,
} from "../../src/channels/teamhub-client.js";
import { startHttpHost } from "../../src/http-host.js";

const TEST_BOT_TOKEN = "123456789:AAH_test_secret_token_ABCDEFGHIJKLMN";

function silentLogger() {
  return createJsonLogger({ service: "test", write: () => {} });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("TelegramBotAdapter + ChannelSupervisor Round-2 security regressions (P0-A, P0-2, P1-1)", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it('prevents timed-out old question reply "1" from approving a newly arrived permission card on replay (P0-A)', async () => {
    // Part 1: Question reply "1" times out on submit -> outbound switches active card
    // to a new permission approval card -> replay of old "1" MUST be rejected, never approve!
    const decisionsSubmitted: Array<{ decisionId: string; decision: string }> =
      [];
    const sentNotices: string[] = [];
    let persistedAdapterState: Record<string, unknown> = { chat_id: "777" };
    let pollRound = 0;
    let outboundRound = 0;
    let decideAttempt = 0;

    let releaseSecondPoll!: () => void;
    const secondPollGate = new Promise<void>((r) => {
      releaseSecondPoll = r;
    });
    let firstDecideFailed!: () => void;
    const firstDecideFailedGate = new Promise<void>((r) => {
      firstDecideFailed = r;
    });

    const oldReplyUpdate: TelegramUpdate = {
      update_id: 5001,
      message: {
        message_id: 101,
        date: 1735000100,
        chat: { id: 777, type: "private" },
        from: { id: 777, first_name: "Alice" },
        text: "1",
      },
    };
    const followUpChatUpdate: TelegramUpdate = {
      update_id: 5002,
      message: {
        message_id: 105,
        date: 1735000120,
        chat: { id: 777, type: "private" },
        from: { id: 777, first_name: "Alice" },
        text: "still alive",
      },
    };

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        pollRound += 1;
        const offset = typeof body.offset === "number" ? body.offset : 0;
        if (pollRound === 1) {
          return jsonResponse({ ok: true, result: [oldReplyUpdate] });
        }
        if (pollRound === 2) {
          await secondPollGate;
          const items: TelegramUpdate[] = [];
          if (offset <= 5001) items.push(oldReplyUpdate);
          if (offset <= 5002) items.push(followUpChatUpdate);
          return jsonResponse({ ok: true, result: items });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendMessage") {
        if (body.reply_markup) {
          // New permission approval card sent at Telegram timestamp 1735000110 (> 1735000100).
          return jsonResponse({
            ok: true,
            result: { message_id: 104, date: 1735000110 },
          });
        }
        sentNotices.push(typeof body.text === "string" ? body.text : "");
        return jsonResponse({
          ok: true,
          result: { message_id: 106, date: 1735000121 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const inbounds: string[] = [];
    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        {
          id: "imc_tg_p0a",
          tenant_id: "ten_1",
          account_id: "acc_1",
          human_actor_id: "act_h",
          provider: "telegram",
          enabled: true,
          credentials: { bot_token: TEST_BOT_TOKEN },
          config: { remote_user_id: "777", bot_id: "123456789" },
          adapter_state: persistedAdapterState,
          another_me_actor_id: "act_am",
          another_me_room_id: "room_tg",
          outbound_room_id: "room_tg",
          outbound_room_seq: 1,
          pending_card: {
            kind: "question",
            decisionId: "dec_old_question",
            version: 1,
            title: "Choose format",
            currentIndex: 0,
            questions: [
              {
                id: "q1",
                prompt: "Format?",
                input: "radio",
                options: [
                  { id: "md", label: "Markdown" },
                  { id: "pdf", label: "PDF" },
                ],
              },
            ],
            answers: {},
          },
          runtime_status: "connected",
        },
      ],
      reportStatus: async (_id, report) => {
        if (report.adapter_state_patch) {
          persistedAdapterState = {
            ...persistedAdapterState,
            ...report.adapter_state_patch,
          };
        }
        return true;
      },
      decideCard: async (_id, decisionId, req) => {
        decideAttempt += 1;
        if (decideAttempt === 1 && decisionId === "dec_old_question") {
          // Simulate timeout / transient 503 on submitting old question card.
          firstDecideFailed();
          return "error";
        }
        decisionsSubmitted.push({ decisionId, decision: req.decision });
        return "ok";
      },
      ingestInbound: async (_id, req) => {
        inbounds.push(req.text ?? "");
        return {
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_tg" },
        };
      },
      listOutbound: async (_id, afterSeq) => {
        outboundRound += 1;
        if (outboundRound === 1 || afterSeq >= 2) {
          return {
            room_id: "room_tg",
            another_me_actor_id: "act_am",
            human_actor_id: "act_h",
            latest_room_seq: Math.max(1, afterSeq),
            has_more: false,
            items: [],
          };
        }
        return {
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 2,
          has_more: false,
          items: [
            {
              room_seq: 2,
              event_type: "message_created",
              message_id: "m_perm_new",
              author_actor_id: "act_am",
              author_kind: "agent",
              message_kind: "conversation",
              card: {
                card_type: "personal_notice",
                intent: "decision_requested",
                decision_id: "dec_new_permission",
                version: 1,
                kind: "runtime_permission",
                title: "Delete production database?",
                status: "pending",
                decision_owner: {
                  id: "act_h",
                  kind: "human",
                  display_name: "Alice",
                },
              },
            },
          ],
        };
      },
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      createAdapter: (binding) =>
        new TelegramBotAdapter({
          bindingId: binding.id,
          botToken: TEST_BOT_TOKEN,
          botId: "123456789",
          remoteUserId: "777",
          initialState: binding.adapter_state,
          initialPendingCard: binding.pending_card as never,
          logger: silentLogger(),
          fetchImpl: fetchMock,
          sleepImpl: async () => undefined,
        }),
    });
    await supervisor.reconcile();
    await firstDecideFailedGate;

    // While old "1" is pending retry, outbound delivers the new permission approval card!
    supervisor.wakeRoom("room_tg");
    await vi.waitFor(() => {
      expect(outboundRound).toBeGreaterThanOrEqual(2);
    });
    await new Promise((r) => setTimeout(r, 20));
    releaseSecondPoll();

    await vi.waitFor(() => {
      expect(inbounds).toContain("still alive");
    });
    await supervisor.stop();

    // Critical security assertion: the new permission card MUST NOT have been approved!
    expect(decisionsSubmitted).toEqual([]);
    expect(
      sentNotices.some((n) => n.includes("already answered or changed")),
    ).toBe(true);
    // Persisted inbound_intents captured the original binding to dec_old_question.
    expect(Array.isArray(persistedAdapterState.inbound_intents)).toBe(true);

    // Part 2: Even on a cold restart without persisted inbound_intents, a message whose
    // Telegram server timestamp predates the active card's promptedAtMs MUST NOT approve it.
    const coldDecisions: string[] = [];
    const coldInbounds: string[] = [];
    let coldPoll = 0;
    const coldFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        coldPoll += 1;
        if (coldPoll === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 6001,
                message: {
                  message_id: 201,
                  date: 1735000100, // predates promptedAtMs (1735000200 * 1000)
                  chat: { id: 777, type: "private" },
                  from: { id: 777, first_name: "Alice" },
                  text: "1",
                },
              },
            ],
          });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const coldSup = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          {
            id: "imc_tg_p0a_ts",
            tenant_id: "ten_1",
            account_id: "acc_1",
            human_actor_id: "act_h",
            provider: "telegram",
            enabled: true,
            credentials: { bot_token: TEST_BOT_TOKEN },
            config: { remote_user_id: "777", bot_id: "123456789" },
            adapter_state: { chat_id: "777" },
            another_me_actor_id: "act_am",
            another_me_room_id: "room_tg",
            outbound_room_id: "room_tg",
            outbound_room_seq: 2,
            pending_card: {
              kind: "approval",
              decisionId: "dec_new_perm_ts",
              version: 1,
              title: "Dangerous action",
              decisionKind: "runtime_permission",
              promptedAtMs: 1735000200 * 1000,
            },
            runtime_status: "connected",
          },
        ],
        reportStatus: async () => true,
        decideCard: async (_id, decId) => {
          coldDecisions.push(decId);
          return "ok";
        },
        ingestInbound: async (_id, req) => {
          coldInbounds.push(req.text ?? "");
          return {
            ok: true,
            value: { accepted: true, kind: "message", room_id: "room_tg" },
          };
        },
        listOutbound: async () => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 2,
          has_more: false,
          items: [],
        }),
      },
      logger: silentLogger(),
      fetchImpl: coldFetch,
    });
    await coldSup.reconcile();
    await vi.waitFor(() => {
      expect(coldInbounds).toEqual(["1"]);
    });
    await coldSup.stop();
    expect(coldDecisions).toEqual([]);
  });

  it("stops prefetched outbound chunks via /v1/channels:revoke, verifies binding authorization before each chunk on delayed revoke, and rejects stale snapshots restarting revoked bindings (P0-2)", async () => {
    // Part A: Delayed/failed revoke notification -> pre-chunk verifyBindingActive returns "revoked"
    // so Chunk 2 is NEVER sent to the old owner even without /v1/channels:revoke arriving!
    const sentChunks: string[] = [];
    let bindingRevokedOnTeamHub = false;
    const fetchChunks: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendMessage") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
        };
        sentChunks.push(body.text ?? "");
        // Owner unbinds on TeamHub right after Chunk 1 is sent, BEFORE revoke arrives on Node!
        bindingRevokedOnTeamHub = true;
        return jsonResponse({
          ok: true,
          result: { message_id: 900 + sentChunks.length },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const staleBinding: InternalIMChannelBinding = {
      id: "imc_tg_revoked_1",
      tenant_id: "ten_1",
      account_id: "acc_1",
      human_actor_id: "act_h",
      provider: "telegram",
      enabled: true,
      credentials: { bot_token: TEST_BOT_TOKEN },
      config: { remote_user_id: "777", bot_id: "123456789" },
      adapter_state: { chat_id: "777" },
      another_me_actor_id: "act_am",
      another_me_room_id: "room_tg",
      outbound_room_id: "room_tg",
      outbound_room_seq: 0,
      runtime_status: "connected",
    };

    const twoChunkText = `${"A".repeat(3500)}\n\n${"B".repeat(3500)}`;
    let snapshotEpoch = 1;
    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [staleBinding],
      listEnabledBindingsSnapshot: async () => ({
        bindings: [staleBinding],
        epoch: snapshotEpoch,
      }),
      verifyBindingActive: async (bindingId) =>
        bindingId === staleBinding.id && !bindingRevokedOnTeamHub
          ? "active"
          : "revoked",
      reportStatus: async () => true,
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async () => ({
        room_id: "room_tg",
        another_me_actor_id: "act_am",
        human_actor_id: "act_h",
        latest_room_seq: 1,
        has_more: false,
        items: [
          {
            room_seq: 1,
            event_type: "message_created",
            message_id: "m_prefetched",
            author_actor_id: "act_am",
            author_kind: "agent",
            message_kind: "conversation",
            raw_message: twoChunkText,
          },
        ],
      }),
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      fetchImpl: fetchChunks,
    });
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(sentChunks).toHaveLength(1);
      expect(supervisor.isBindingRevoked(staleBinding.id)).toBe(true);
    });
    // Chunk 2 MUST NOT be sent because verifyBindingActive fenced it!
    expect(sentChunks).toHaveLength(1);

    // Part B: Even if a stale TeamHub snapshot still lists imc_tg_revoked_1,
    // supervisor MUST refuse to restart the revoked binding!
    snapshotEpoch = 2;
    expect(await supervisor.reconcile()).toBe(0);
    expect(supervisor.activeCount()).toBe(0);
    await supervisor.stop();

    // Part C: POST /v1/channels:revoke synchronously stops an active runner and blocks stale in-flight reconcile snapshots.
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const seed = "0123456789abcdef0123456789abcdef-revoke-seed";
    const mgmtToken = serviceCredential("node-services-internal", {
      LINGER_SECRET_SEED: seed,
    })!;

    let releaseStaleSnapshot!: () => void;
    const staleSnapshotGate = new Promise<void>((r) => {
      releaseStaleSnapshot = r;
    });
    let listCalls = 0;
    let runnerStarts = 0;

    const svc = await startChannelsService({
      http: httpHost,
      logger: silentLogger(),
      config: {
        teamHubBaseUrl: "http://127.0.0.1:1",
        teamHubCredential: "unused",
        managementCredential: mgmtToken,
      },
      requireAirgapSync: false,
      teamHub: {
        listEnabledBindings: async () => [],
        listEnabledBindingsSnapshot: async () => {
          listCalls += 1;
          if (listCalls === 1) {
            return { bindings: [staleBinding], epoch: 5 };
          }
          if (listCalls === 2) {
            // Simulate slow in-flight reconcile returning pre-revocation snapshot (epoch 5).
            await staleSnapshotGate;
            return { bindings: [staleBinding], epoch: 5 };
          }
          return { bindings: [], epoch: 6 };
        },
        reportStatus: async () => true,
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => undefined,
      },
      createAdapter: () => ({
        provider: "telegram",
        capabilities: { maxTextChars: 4096, supportsTyping: false },
        async start(ctx) {
          runnerStarts += 1;
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) resolve();
            else
              ctx.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
          });
        },
        async sendText() {
          return { ok: true };
        },
      }),
    });
    httpHost.finishStartup();
    try {
      // Initial reconcile starts imc_tg_revoked_1.
      const r1 = await fetch(`${httpHost.url}/v1/channels:reconcile`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mgmtToken}` },
      });
      expect(r1.status).toBe(200);
      expect(runnerStarts).toBe(1);

      // Kick off a slow reconcile, then revoke while it is in flight.
      const slowReconcile = fetch(`${httpHost.url}/v1/channels:reconcile`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mgmtToken}` },
      });
      await vi.waitFor(() => {
        expect(listCalls).toBe(2);
      });
      const revokeRes = await fetch(`${httpHost.url}/v1/channels:revoke`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mgmtToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          binding_id: staleBinding.id,
          reason: "disconnected",
        }),
      });
      expect(revokeRes.status).toBe(200);
      expect(await revokeRes.json()).toEqual({
        revoked: true,
        binding_id: staleBinding.id,
        stopped_runner: true,
      });

      // Release stale pre-revocation snapshot -> MUST NOT restart imc_tg_revoked_1!
      releaseStaleSnapshot();
      const r2 = await slowReconcile;
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ active_bindings: 0 });
      expect(runnerStarts).toBe(1);
    } finally {
      await svc.stop();
      await httpHost.close();
    }
  });

  it("rejects out-of-order Air-Gapped false responses, ignores headers on HTTP 500, and fails closed on sync failure (P1-1)", async () => {
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const seed = "0123456789abcdef0123456789abcdef-airgap-gen-seed";
    const env = { LINGER_SECRET_SEED: seed };
    const mgmtToken = serviceCredential("node-services-internal", env)!;
    const unmountAirgap = mountNodeAirgapRoutes({
      http: httpHost,
      logger: silentLogger(),
      environment: env,
    });
    httpHost.finishStartup();

    let releaseDelayedFalse!: () => void;
    const delayedFalseGate = new Promise<void>((r) => {
      releaseDelayedFalse = r;
    });
    let callIdx = 0;

    const client = new HttpChannelsTeamHubClient({
      baseUrl: "http://127.0.0.1:9999",
      credential: "internal-token",
      fetchImpl: vi.fn(async () => {
        callIdx += 1;
        if (callIdx === 1) {
          // Delayed GET started BEFORE PUT enabled airgap at generation 2.
          await delayedFalseGate;
          return new Response(JSON.stringify({ bindings: [] }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-linger-airgap-enabled": "false",
              "x-linger-airgap-generation": "1",
            },
          });
        }
        if (callIdx === 2) {
          // HTTP 500 carrying a bogus false header MUST NOT unlock airgap and MUST fail closed!
          return new Response("internal error", {
            status: 500,
            headers: {
              "x-linger-airgap-enabled": "false",
              "x-linger-airgap-generation": "99",
            },
          });
        }
        // Authoritative newer 200 response at generation 3 cleanly disables airgap.
        return new Response(JSON.stringify({ bindings: [] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-linger-airgap-enabled": "false",
            "x-linger-airgap-generation": "3",
          },
        });
      }),
    });

    try {
      // 1. Start GET (which will eventually return enabled=false, generation=1).
      const staleFetchPromise = client.listEnabledBindings();

      // 2. Newer PUT enables Air-Gapped Mode at generation=2.
      const putRes = await fetch(`${httpHost.url}/internal/v1/local/airgap`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${mgmtToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ enabled: true, source: "ui", generation: 2 }),
      });
      expect(putRes.status).toBe(200);
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(getNodeAirgapGeneration()).toBe(2);

      // 3. Delayed generation=1 false response arrives -> MUST NOT overwrite generation=2 true!
      releaseDelayedFalse();
      await staleFetchPromise;
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(isNodeAirgapBlockingOutbound()).toBe(true);
      expect(getNodeAirgapGeneration()).toBe(2);

      // 4. HTTP 500 with x-linger-airgap-enabled: false, generation=99 MUST be ignored
      // and leave Node fail-closed!
      expect(await client.fetchAirgapState()).toBeUndefined();
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(isNodeAirgapBlockingOutbound()).toBe(true);
      expect(getNodeAirgapGeneration()).toBe(2);

      // 5. Genuine 200 OK with generation=3 > 2 cleanly transitions airgap to false.
      expect(await client.fetchAirgapState()).toBe(false);
      expect(isNodeAirgapEnabled()).toBe(false);
      expect(isNodeAirgapBlockingOutbound()).toBe(false);
      expect(getNodeAirgapGeneration()).toBe(3);
    } finally {
      unmountAirgap();
      await httpHost.close();
    }
  });
});
