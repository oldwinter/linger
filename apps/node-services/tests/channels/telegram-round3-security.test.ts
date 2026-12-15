import { createJsonLogger, serviceCredential } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getNodeAirgapGeneration,
  getNodeAirgapInstanceId,
  isNodeAirgapBlockingOutbound,
  isNodeAirgapEnabled,
  mountNodeAirgapRoutes,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
  syncNodeAirgapState,
} from "../../src/airgap-runtime.js";
import {
  TelegramBotAdapter,
  type TelegramUpdate,
} from "../../src/channels/providers/telegram/index.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import {
  HttpChannelsTeamHubClient,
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

function makeTelegramBinding(
  overrides: Partial<InternalIMChannelBinding> = {},
): InternalIMChannelBinding {
  return {
    id: "imc_tg_r3",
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
    outbound_room_seq: 1,
    runtime_status: "connected",
    ...overrides,
  };
}

describe("Telegram + Channels Round-3 security regressions (P0-A, P0-2, P1-1)", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("refuses to ignore inbound_intents persistence failures, re-verifies active card after await, and rejects same-second plain-text approvals (P0-A)", async () => {
    // Part A: inbound_intents reportStatus failure holds offset and blocks decideCard/ingestInbound until persistence succeeds.
    let failIntentPersistCount = 2;
    const decisions: string[] = [];
    const inbounds: string[] = [];
    const offsetsSeen: Array<number | undefined> = [];
    let pollRound = 0;

    const update1: TelegramUpdate = {
      update_id: 1001,
      message: {
        message_id: 10,
        date: 1735000305, // strictly later than promptedAtMs (1735000300 * 1000)
        chat: { id: 777, type: "private" },
        from: { id: 777, first_name: "Alice" },
        text: "1",
      },
    };

    const fetchPartA: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        pollRound += 1;
        const offset =
          typeof body.offset === "number" ? body.offset : undefined;
        offsetsSeen.push(offset);
        if (offset === undefined || offset <= 1001) {
          return jsonResponse({ ok: true, result: [update1] });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const supA = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p0a_persist",
            pending_card: {
              kind: "approval",
              decisionId: "dec_persist_intent",
              version: 1,
              title: "Deploy release",
              decisionKind: "runtime_permission",
              promptedAtMs: 1735000300 * 1000,
            },
          }),
        ],
        reportStatus: async (_id, report) => {
          const patch = report.adapter_state_patch as
            | { inbound_intents?: unknown }
            | undefined;
          if (patch?.inbound_intents && failIntentPersistCount > 0) {
            failIntentPersistCount -= 1;
            return false;
          }
          return true;
        },
        decideCard: async (_id, decId) => {
          decisions.push(decId);
          return "ok";
        },
        ingestInbound: async (_id, req) => {
          inbounds.push(req.text ?? "");
          return {
            ok: true,
            value: { accepted: true, kind: "message", room_id: "room_tg" },
          };
        },
        listOutbound: async () => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: [],
        }),
      },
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
          fetchImpl: fetchPartA,
          sleepImpl: async () => undefined,
        }),
    });

    await supA.reconcile();
    await vi.waitFor(() => {
      expect(decisions).toEqual(["dec_persist_intent"]);
    });
    await supA.stop();
    // Polls 1..3 all saw offset unset (not advanced past 1001 while intent persistence failed twice).
    expect(pollRound).toBeGreaterThanOrEqual(3);
    expect(offsetsSeen[1]).toBeUndefined();
    expect(offsetsSeen[2]).toBeUndefined();
    expect(inbounds).toEqual([]);

    // Part B: Concurrent card swap while awaiting inbound_intents persistence MUST NOT approve the newly arrived card!
    let releaseIntentWrite!: () => void;
    const intentWriteGate = new Promise<void>((r) => {
      releaseIntentWrite = r;
    });
    let intentWriteStarted!: () => void;
    const intentWriteStartedGate = new Promise<void>((r) => {
      intentWriteStarted = r;
    });
    const partBDecisions: string[] = [];
    const partBNotices: string[] = [];
    let partBPoll = 0;
    let partBOutbound = 0;

    const fetchPartB: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        partBPoll += 1;
        if (partBPoll === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 2001,
                message: {
                  message_id: 20,
                  date: 1735000405,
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
      if (method === "sendMessage") {
        if (body.reply_markup) {
          return jsonResponse({
            ok: true,
            result: { message_id: 25, date: 1735000406 },
          });
        }
        partBNotices.push(typeof body.text === "string" ? body.text : "");
        return jsonResponse({
          ok: true,
          result: { message_id: 26, date: 1735000407 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    let blockedFirstIntentWrite = false;
    const supB = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p0a_swap",
            pending_card: {
              kind: "question",
              decisionId: "dec_old_q",
              version: 1,
              title: "Old question",
              currentIndex: 0,
              questions: [
                {
                  id: "q1",
                  prompt: "Pick",
                  input: "radio",
                  options: [{ id: "a", label: "A" }],
                },
              ],
              answers: {},
              promptedAtMs: 1735000400 * 1000,
            },
          }),
        ],
        reportStatus: async (_id, report) => {
          const patch = report.adapter_state_patch as
            | { inbound_intents?: unknown }
            | undefined;
          if (!blockedFirstIntentWrite && patch?.inbound_intents) {
            blockedFirstIntentWrite = true;
            intentWriteStarted();
            await intentWriteGate;
          }
          return true;
        },
        decideCard: async (_id, decId) => {
          partBDecisions.push(decId);
          return "ok";
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_tg" },
        }),
        listOutbound: async (_id, afterSeq) => {
          partBOutbound += 1;
          if (partBOutbound === 1 || afterSeq >= 2) {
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
                message_id: "m_perm_swap",
                author_actor_id: "act_am",
                author_kind: "agent",
                message_kind: "conversation",
                card: {
                  card_type: "personal_notice",
                  intent: "decision_requested",
                  decision_id: "dec_new_perm_swap",
                  version: 1,
                  kind: "runtime_permission",
                  title: "Drop all tables?",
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
      },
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
          fetchImpl: fetchPartB,
          sleepImpl: async () => undefined,
        }),
    });

    await supB.reconcile();
    await intentWriteStartedGate;
    // Swap active card via outbound while inbound_intents persistence is still in flight!
    supB.wakeRoom("room_tg");
    await vi.waitFor(() => {
      expect(partBOutbound).toBeGreaterThanOrEqual(2);
    });
    await new Promise((r) => setTimeout(r, 20));
    releaseIntentWrite();

    await vi.waitFor(() => {
      expect(
        partBNotices.some((n) => n.includes("already answered or changed")),
      ).toBe(true);
    });
    await supB.stop();
    expect(partBDecisions).toEqual([]);

    // Part C: Same-second Telegram message (messageDateSec === Math.floor(promptedAtMs / 1000))
    // MUST NOT approve via plain text; strictly newer second (promptedAtSec + 1) DOES approve.
    const sameSecDecisions: string[] = [];
    const sameSecInbounds: string[] = [];
    let sameSecPoll = 0;

    const fetchSameSec: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        sameSecPoll += 1;
        if (sameSecPoll === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 3001,
                message: {
                  message_id: 31,
                  date: 1735000500, // EXACT SAME SECOND as promptedAtMs (1735000500_750)
                  chat: { id: 777, type: "private" },
                  from: { id: 777, first_name: "Alice" },
                  text: "1",
                },
              },
              {
                update_id: 3002,
                message: {
                  message_id: 32,
                  date: 1735000501, // strictly later second -> allowed to approve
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

    const supC = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p0a_same_sec",
            pending_card: {
              kind: "approval",
              decisionId: "dec_same_sec",
              version: 1,
              title: "Confirm action",
              decisionKind: "runtime_permission",
              promptedAtMs: 1735000500 * 1000 + 750,
            },
          }),
        ],
        reportStatus: async () => true,
        decideCard: async (_id, decId) => {
          sameSecDecisions.push(decId);
          return "ok";
        },
        ingestInbound: async (_id, req) => {
          sameSecInbounds.push(`${req.external_id}:${req.text ?? ""}`);
          return {
            ok: true,
            value: { accepted: true, kind: "message", room_id: "room_tg" },
          };
        },
        listOutbound: async () => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: [],
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchSameSec,
    });

    await supC.reconcile();
    await vi.waitFor(() => {
      expect(sameSecInbounds).toEqual(["123456789:777:31:1"]);
      expect(sameSecDecisions).toEqual(["dec_same_sec"]);
    });
    await supC.stop();
  });

  it("re-verifies binding authorization before every 5xx retry attempt and resyncs epoch cleanly on TeamHub instanceId restart without tight loops (P0-2)", async () => {
    // Part A: Text, card, and media each hit HTTP 502 on attempt 0; binding is revoked before attempt 1.
    // Attempt 1 MUST NOT fire physically because verifyBindingActive runs before EVERY attempt!
    const verifyCalls: string[] = [];
    const sendMessageCalls: string[] = [];
    let revokedAfterFirstSend = false;

    const fetch5xx: typeof fetch = vi.fn(async (input, init) => {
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
        sendMessageCalls.push(body.text ?? "");
        revokedAfterFirstSend = true;
        return jsonResponse(
          { ok: false, error_code: 502, description: "Bad Gateway" },
          502,
        );
      }
      return jsonResponse({ ok: true, result: true });
    });

    const binding5xx = makeTelegramBinding({
      id: "imc_tg_5xx_recheck",
      outbound_room_seq: 0,
    });
    const sup5xx = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [binding5xx],
        verifyBindingActive: async (bindingId) => {
          verifyCalls.push(bindingId);
          return revokedAfterFirstSend ? "revoked" : "active";
        },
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
              message_id: "m_5xx",
              author_actor_id: "act_am",
              author_kind: "agent",
              message_kind: "conversation",
              raw_message: "sensitive message",
            },
          ],
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetch5xx,
    });

    await sup5xx.reconcile();
    await vi.waitFor(() => {
      expect(sup5xx.isBindingRevoked(binding5xx.id)).toBe(true);
    });
    await sup5xx.stop();
    // verifyBindingActive was called TWICE (before attempt 0 AND before attempt 1),
    // and sendMessage was executed ONLY ONCE because attempt 1 was blocked!
    expect(verifyCalls).toEqual([binding5xx.id, binding5xx.id]);
    expect(sendMessageCalls).toEqual(["sensitive message"]);

    // Part A2: Card and media 5xx retries also re-check verifyBindingActive & AbortSignal before attempt 1.
    let cardSendAttempts = 0;
    let cardRevoked = false;
    let cardVerifyCalls = 0;
    const fetchCard5xx: typeof fetch = vi.fn(async (input, init) => {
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
        cardSendAttempts += 1;
        cardRevoked = true;
        return jsonResponse(
          { ok: false, error_code: 503, description: "Service Unavailable" },
          503,
        );
      }
      return jsonResponse({ ok: true, result: true });
    });
    const bindingCard5xx = makeTelegramBinding({
      id: "imc_tg_card_5xx_recheck",
      outbound_room_seq: 0,
    });
    const supCard5xx = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [bindingCard5xx],
        verifyBindingActive: async () => {
          cardVerifyCalls += 1;
          return cardRevoked ? "revoked" : "active";
        },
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
              message_id: "m_card_5xx",
              author_actor_id: "act_am",
              author_kind: "agent",
              message_kind: "conversation",
              card: {
                card_type: "personal_notice",
                intent: "decision_requested",
                decision_id: "dec_card_5xx",
                version: 1,
                kind: "runtime_permission",
                title: "Approve?",
                status: "pending",
                decision_owner: {
                  id: "act_h",
                  kind: "human",
                  display_name: "Alice",
                },
              },
            },
          ],
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchCard5xx,
    });
    await supCard5xx.reconcile();
    await vi.waitFor(() => {
      expect(supCard5xx.isBindingRevoked(bindingCard5xx.id)).toBe(true);
    });
    await supCard5xx.stop();
    expect(cardVerifyCalls).toBe(2);
    expect(cardSendAttempts).toBe(1);

    // Part B: TeamHub restart changes instanceId (epoch drops 8 -> 1) -> supervisor resets baseline
    // and accepts the new snapshot in 1 fetch; persistent stale epoch within same instance terminates
    // after bounded retries with backoff (never an infinite tight loop).
    const b1 = makeTelegramBinding({ id: "imc_boot_1" });
    const b2 = makeTelegramBinding({ id: "imc_boot_2" });
    const startedIds: string[] = [];
    let snapshotIndex = 0;
    const snapshots = [
      { instanceId: "imci_boot_1", epoch: 8, bindings: [b1] },
      // Same-instance out-of-order stale epoch -> retried once, then fresh epoch 8 accepted.
      { instanceId: "imci_boot_1", epoch: 3, bindings: [] },
      { instanceId: "imci_boot_1", epoch: 8, bindings: [b1] },
      // TeamHub restarted -> new instanceId with initial epoch 1 -> accepted immediately in 1 call!
      { instanceId: "imci_boot_2", epoch: 1, bindings: [b2] },
      // Persistent stale responses from retired imci_boot_1 -> MUST cap retries and return!
      { instanceId: "imci_boot_1", epoch: 99, bindings: [b1] },
      { instanceId: "imci_boot_1", epoch: 99, bindings: [b1] },
      { instanceId: "imci_boot_1", epoch: 99, bindings: [b1] },
      { instanceId: "imci_boot_1", epoch: 99, bindings: [b1] },
      { instanceId: "imci_boot_1", epoch: 99, bindings: [b1] },
    ];

    const supRestart = new ChannelSupervisor({
      reconcileRetryBaseMs: 5,
      teamHub: {
        listEnabledBindings: async () => [],
        listEnabledBindingsSnapshot: async () => {
          const next = snapshots[snapshotIndex];
          snapshotIndex += 1;
          return next;
        },
        reportStatus: async () => true,
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => undefined,
      },
      logger: silentLogger(),
      createAdapter: (binding) => ({
        provider: "telegram",
        capabilities: { maxTextChars: 4096, supportsTyping: false },
        async start(ctx) {
          startedIds.push(binding.id);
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

    // 1. Initial reconcile locks onto imci_boot_1 @ epoch 8.
    expect(await supRestart.reconcile()).toBe(1);
    expect(snapshotIndex).toBe(1);

    // 2. Same-instance stale epoch 3 retries once and recovers at epoch 8.
    expect(await supRestart.reconcile()).toBe(1);
    expect(snapshotIndex).toBe(3);

    // 3. TeamHub restart (imci_boot_2 @ epoch 1) resets baseline and starts b2 in 1 call!
    expect(await supRestart.reconcile()).toBe(1);
    expect(snapshotIndex).toBe(4);
    expect(startedIds).toEqual(["imc_boot_1", "imc_boot_2"]);

    // 4. Persistent stale responses from retired imci_boot_1 stop after bounded retries (no tight loop!).
    const beforeCap = snapshotIndex;
    expect(await supRestart.reconcile()).toBe(1);
    const capAttempts = snapshotIndex - beforeCap;
    expect(capAttempts).toBe(4); // 1 initial + 3 bounded retries
    await supRestart.stop();
  });

  it("resets Air-Gapped generation baseline safely across TeamHub restarts and rejects stale verifyBindingActive responses (P1-1)", async () => {
    // Part A: airgap-runtime instanceId cross-restart reset + retired instance rejection.
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const seed = "0123456789abcdef0123456789abcdef-r3-airgap-seed";
    const env = { LINGER_SECRET_SEED: seed };
    const mgmtToken = serviceCredential("node-services-internal", env)!;
    const unmount = mountNodeAirgapRoutes({
      http: httpHost,
      logger: silentLogger(),
      environment: env,
    });
    httpHost.finishStartup();

    try {
      // 1. Instance 1 pushes enabled=true at generation 5.
      const r1 = await fetch(`${httpHost.url}/internal/v1/local/airgap`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${mgmtToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          enabled: true,
          source: "ui",
          generation: 5,
          instance_id: "ag-inst-1",
        }),
      });
      expect(r1.status).toBe(200);
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(getNodeAirgapInstanceId()).toBe("ag-inst-1");
      expect(getNodeAirgapGeneration()).toBe(5);

      // 2. Same instance lower generation (2 < 5) is strictly rejected.
      expect(
        syncNodeAirgapState({
          enabled: false,
          instanceId: "ag-inst-1",
          generation: 2,
        }),
      ).toBe(false);
      expect(isNodeAirgapEnabled()).toBe(true);
      expect(getNodeAirgapGeneration()).toBe(5);

      // 3. TeamHub restarts with new instance_id="ag-inst-2", initial generation=1, enabled=false -> accepted!
      const r2 = await fetch(`${httpHost.url}/internal/v1/local/airgap`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${mgmtToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          enabled: false,
          source: "teamhub",
          generation: 1,
          instance_id: "ag-inst-2",
        }),
      });
      expect(r2.status).toBe(200);
      expect(isNodeAirgapEnabled()).toBe(false);
      expect(getNodeAirgapInstanceId()).toBe("ag-inst-2");
      expect(getNodeAirgapGeneration()).toBe(1);

      // 4. Delayed response from retired "ag-inst-1" (even with generation=99) MUST be rejected!
      expect(
        syncNodeAirgapState({
          enabled: true,
          instanceId: "ag-inst-1",
          generation: 99,
        }),
      ).toBe(false);
      expect(isNodeAirgapEnabled()).toBe(false);
      expect(getNodeAirgapInstanceId()).toBe("ag-inst-2");
      expect(getNodeAirgapGeneration()).toBe(1);
    } finally {
      unmount();
      await httpHost.close();
    }

    // Part B: HttpChannelsTeamHubClient.verifyBindingActive rejects stale airgap headers,
    // out-of-order responses, stale channels epoch, and retired channels instanceId.
    resetNodeAirgapForTest();
    setNodeAirgapEnabled(true, "ui", false, {
      instanceId: "ag-inst-2",
      generation: 2,
    });

    let releaseFirstActive!: () => void;
    const firstActiveGate = new Promise<void>((r) => {
      releaseFirstActive = r;
    });
    let call = 0;

    const client = new HttpChannelsTeamHubClient({
      baseUrl: "http://127.0.0.1:9999",
      credential: "internal-token",
      fetchImpl: vi.fn(async () => {
        call += 1;
        if (call === 1) {
          // Stale airgap generation 1 < 2 -> MUST NOT return "active"!
          return new Response(
            JSON.stringify({ active: true, binding_id: "imc_1", epoch: 5 }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-linger-airgap-enabled": "false",
                "x-linger-airgap-generation": "1",
                "x-linger-airgap-instance": "ag-inst-2",
                "x-linger-channels-epoch": "5",
                "x-linger-channels-instance": "imci_1",
              },
            },
          );
        }
        if (call === 2) {
          // Fresh restart clears airgap at ag-inst-3 gen 1 and establishes imci_1 epoch 5.
          return new Response(JSON.stringify({ bindings: [] }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-linger-airgap-enabled": "false",
              "x-linger-airgap-generation": "1",
              "x-linger-airgap-instance": "ag-inst-3",
              "x-linger-channels-epoch": "5",
              "x-linger-channels-instance": "imci_1",
            },
          });
        }
        if (call === 3) {
          // Stale channels epoch 3 < 5 within imci_1 -> MUST reject as "error"!
          return new Response(
            JSON.stringify({ active: true, binding_id: "imc_1", epoch: 3 }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-linger-airgap-enabled": "false",
                "x-linger-airgap-generation": "1",
                "x-linger-airgap-instance": "ag-inst-3",
                "x-linger-channels-epoch": "3",
                "x-linger-channels-instance": "imci_1",
              },
            },
          );
        }
        if (call === 4) {
          // Delayed older verifyBindingActive("imc_race") that started BEFORE call 5's 404 revoke!
          await firstActiveGate;
          return new Response(
            JSON.stringify({ active: true, binding_id: "imc_race", epoch: 5 }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-linger-airgap-enabled": "false",
                "x-linger-airgap-generation": "1",
                "x-linger-airgap-instance": "ag-inst-3",
                "x-linger-channels-epoch": "5",
                "x-linger-channels-instance": "imci_1",
              },
            },
          );
        }
        if (call === 5) {
          // Newer request sees binding revoked (404)!
          return new Response("not found", { status: 404 });
        }
        if (call === 6) {
          // Fresh TeamHub restart with imci_2 @ epoch 1 -> accepted as "active"!
          return new Response(
            JSON.stringify({ active: true, binding_id: "imc_new", epoch: 1 }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-linger-airgap-enabled": "false",
                "x-linger-airgap-generation": "1",
                "x-linger-airgap-instance": "ag-inst-3",
                "x-linger-channels-epoch": "1",
                "x-linger-channels-instance": "imci_2",
              },
            },
          );
        }
        // Call 7: Delayed response from retired imci_1 @ epoch 99 -> rejected as "error"!
        return new Response(
          JSON.stringify({ active: true, binding_id: "imc_new", epoch: 99 }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-linger-airgap-enabled": "false",
              "x-linger-airgap-generation": "1",
              "x-linger-airgap-instance": "ag-inst-3",
              "x-linger-channels-epoch": "99",
              "x-linger-channels-instance": "imci_1",
            },
          },
        );
      }),
    });

    // 1. Stale airgap header on /active MUST NOT return "active" and MUST leave airgap enabled!
    expect(await client.verifyBindingActive("imc_1")).toBe("error");
    expect(isNodeAirgapBlockingOutbound()).toBe(true);

    // 2. Restart to ag-inst-3 gen 1 unlocks airgap & sets imci_1 epoch 5.
    const snap = await client.listEnabledBindingsSnapshot();
    expect(snap?.epoch).toBe(5);
    expect(snap?.instanceId).toBe("imci_1");
    expect(isNodeAirgapBlockingOutbound()).toBe(false);

    // 3. Stale channels epoch (3 < 5) rejected!
    expect(await client.verifyBindingActive("imc_1")).toBe("error");

    // 4 & 5. Out-of-order delayed "active" response after newer 404 "revoked" is rejected!
    const delayedActivePromise = client.verifyBindingActive("imc_race");
    expect(await client.verifyBindingActive("imc_race")).toBe("revoked");
    releaseFirstActive();
    expect(await delayedActivePromise).toBe("error");

    // 6. Fresh TeamHub restart (imci_2 @ epoch 1) succeeds!
    expect(await client.verifyBindingActive("imc_new")).toBe("active");

    // 7. Delayed response from retired imci_1 is rejected!
    expect(await client.verifyBindingActive("imc_new")).toBe("error");
  });
});
