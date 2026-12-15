import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createJsonLogger, serviceCredential } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  initNodeAirgapFromEnvOrFile,
  isNodeAirgapBlockingOutbound,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../../src/airgap-runtime.js";
import type {
  AdapterRunContext,
  ChannelAdapter,
  OutboundChannelMessage,
  SendOutcome,
} from "../../src/channels/adapter.js";
import {
  buildTelegramCardReplyMarkup,
  splitTelegramText,
  TelegramBotAdapter,
  telegramCardDecisionTag,
  type TelegramUpdate,
} from "../../src/channels/providers/telegram/index.js";
import { startChannelsService } from "../../src/channels/service.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelOutboundPage,
  InternalIMChannelStatusReport,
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

describe("TelegramBotAdapter + ChannelSupervisor security and reliability regressions", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("never triggers pending permission approval from a media caption when attachment is oversized or fails download (P0-1)", async () => {
    const decisionsSubmitted: Array<{ decisionId: string; decision: string }> =
      [];
    const inbounds: Array<{ text?: string; externalId: string }> = [];
    let pollRound = 0;

    const updatesBatch: TelegramUpdate[] = [
      // 1. Oversized document (>20 MiB) with caption "1" MUST NOT approve the pending permission card.
      {
        update_id: 2001,
        message: {
          message_id: 31,
          date: 1735000001,
          chat: { id: 777, type: "private" },
          from: { id: 777, first_name: "Alice" },
          caption: "1",
          document: {
            file_id: "huge_file_id",
            file_name: "archive.zip",
            mime_type: "application/zip",
            file_size: 25 * 1024 * 1024,
          },
        },
      },
      // 2. Document whose getFile returns permanent 400 with caption "1" MUST NOT approve either.
      {
        update_id: 2002,
        message: {
          message_id: 32,
          date: 1735000002,
          chat: { id: 777, type: "private" },
          from: { id: 777, first_name: "Alice" },
          caption: "1",
          document: {
            file_id: "missing_file_id",
            file_name: "broken.pdf",
            mime_type: "application/pdf",
            file_size: 1024,
          },
        },
      },
      // 3. Explicit plain text "1" DOES approve the pending permission card.
      {
        update_id: 2003,
        message: {
          message_id: 33,
          date: 1735000003,
          chat: { id: 777, type: "private" },
          from: { id: 777, first_name: "Alice" },
          text: "1",
        },
      },
    ];

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        pollRound += 1;
        if (pollRound === 1) {
          return jsonResponse({ ok: true, result: updatesBatch });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "getFile") {
        return jsonResponse(
          {
            ok: false,
            error_code: 400,
            description: "Bad Request: file is too big",
          },
          400,
        );
      }
      return jsonResponse({ ok: true, result: true });
    });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        {
          id: "imc_tg_p01",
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
          outbound_room_seq: 5,
          pending_card: {
            kind: "approval",
            decisionId: "dec_shell_1",
            version: 1,
            title: "Run rm -rf",
            decisionKind: "runtime_permission",
          },
          runtime_status: "connected",
        },
      ],
      reportStatus: async () => true,
      ingestInbound: async (_bindingId, req) => {
        inbounds.push({
          ...(req.text !== undefined ? { text: req.text } : {}),
          externalId: req.external_id,
        });
        return {
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_tg" },
        };
      },
      decideCard: async (_bindingId, decisionId, req) => {
        decisionsSubmitted.push({ decisionId, decision: req.decision });
        return "ok";
      },
      listOutbound: async () => ({
        room_id: "room_tg",
        another_me_actor_id: "act_am",
        human_actor_id: "act_h",
        latest_room_seq: 5,
        has_more: false,
        items: [],
      }),
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      fetchImpl: fetchMock,
    });
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(decisionsSubmitted).toHaveLength(1);
    });
    await supervisor.stop();

    // Both media captions ("1") bypassed approval and went to normal chat ingest!
    expect(inbounds.map((m) => m.externalId)).toEqual([
      "123456789:777:31",
      "123456789:777:32",
    ]);
    expect(inbounds.map((m) => m.text)).toEqual(["1", "1"]);
    // Only the plain-text "1" message approved the pending permission card.
    expect(decisionsSubmitted).toEqual([
      { decisionId: "dec_shell_1", decision: "approve" },
    ]);
  });

  it("aborts in-flight outbound chunks on disconnect/rebind and aborts in-flight media upload when Air-Gapped Mode turns ON (P0-2)", async () => {
    // Part A: Disconnect mid-chunk stops remaining chunks immediately.
    let firstChunkSent!: () => void;
    const firstChunkGate = new Promise<void>((r) => {
      firstChunkSent = r;
    });
    let releaseFirstChunk!: () => void;
    const releaseFirstChunkPromise = new Promise<void>((r) => {
      releaseFirstChunk = r;
    });
    const sentTexts: string[] = [];
    let bindingEnabled = true;

    const fetchChunkMock: typeof fetch = vi.fn(async (input, init) => {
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
        sentTexts.push(body.text ?? "");
        if (sentTexts.length === 1) {
          firstChunkSent();
          await releaseFirstChunkPromise;
        }
        return jsonResponse({
          ok: true,
          result: { message_id: 100 + sentTexts.length },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const longBody = `${"A".repeat(3500)}\n\n${"B".repeat(3500)}`;
    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () =>
        bindingEnabled
          ? [
              {
                id: "imc_tg_p02",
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
              },
            ]
          : [],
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
            message_id: "m_long",
            author_actor_id: "act_am",
            author_kind: "agent",
            message_kind: "conversation",
            raw_message: longBody,
          },
        ],
      }),
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      fetchImpl: fetchChunkMock,
    });
    await supervisor.reconcile();
    await firstChunkGate;

    // Disconnect binding while chunk 1 is still in flight -> chunk 2 MUST NOT be sent.
    bindingEnabled = false;
    const reconcileDone = supervisor.reconcile();
    releaseFirstChunk();
    await reconcileDone;
    await supervisor.stop();

    expect(sentTexts).toHaveLength(1);

    // Part B: Turning Air-Gapped Mode ON aborts an in-flight media upload immediately.
    let uploadAborted = false;
    let uploadStarted!: () => void;
    const uploadStartedGate = new Promise<void>((r) => {
      uploadStarted = r;
    });
    const fetchUploadMock: typeof fetch = vi.fn(async (_input, init) => {
      uploadStarted();
      return await new Promise<Response>((_res, reject) => {
        if (init?.signal?.aborted) {
          uploadAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        init?.signal?.addEventListener("abort", () => {
          uploadAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const adapter = new TelegramBotAdapter({
      bindingId: "imc_tg_media_airgap",
      botToken: TEST_BOT_TOKEN,
      remoteUserId: "777",
      initialState: { chat_id: "777" },
      logger: silentLogger(),
      fetchImpl: fetchUploadMock,
    });
    const uploadPromise = adapter.sendMedia({
      filename: "report.pdf",
      mediaType: "application/pdf",
      bytes: new Uint8Array([1, 2, 3, 4]),
      roomSeq: 9,
    });
    await uploadStartedGate;
    setNodeAirgapEnabled(true, "test", false);
    const outcome = await uploadPromise;
    expect(uploadAborted).toBe(true);
    expect(outcome).toEqual({
      ok: false,
      retryable: false,
      errorCode: "AIRGAP_BLOCKED",
    });
  });

  it("fails closed on Node when Air-Gapped sync is pending or failed and unlocks only after explicit non-airgap sync (P1-1)", async () => {
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const seed = "0123456789abcdef0123456789abcdef-tg-sync-seed";
    const env = { LINGER_SECRET_SEED: seed };
    const mgmtToken = serviceCredential("node-services-internal", env)!;

    let syncState: boolean | undefined = undefined;
    let externalFetchCalls = 0;
    const fetchMock: typeof fetch = vi.fn(async () => {
      externalFetchCalls += 1;
      return jsonResponse({
        ok: true,
        result: { id: 123456789, username: "sync_bot", first_name: "Sync" },
      });
    });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [],
      fetchAirgapState: async () => syncState,
      reportStatus: async () => true,
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async () => undefined,
    };

    const service = await startChannelsService({
      http: httpHost,
      logger: silentLogger(),
      config: {
        teamHubBaseUrl: "http://127.0.0.1:1",
        teamHubCredential: "unused",
        managementCredential: mgmtToken,
      },
      teamHub,
      fetchImpl: fetchMock,
      requireAirgapSync: true,
      airgapSyncRetryMs: 50,
    });
    httpHost.finishStartup();
    service.started();

    try {
      // Sync fails (returns undefined) -> MUST stay fail-closed (403 AIRGAP_BLOCKED, 0 external calls).
      const blockedRes = await fetch(`${httpHost.url}/v1/channels/test`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mgmtToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: "telegram",
          credentials: { bot_token: TEST_BOT_TOKEN },
        }),
      });
      expect(blockedRes.status).toBe(403);
      expect(externalFetchCalls).toBe(0);
      expect(isNodeAirgapBlockingOutbound()).toBe(true);

      // Once TeamHub explicitly confirms non-airgap (false) -> test succeeds.
      syncState = false;
      const okRes = await fetch(`${httpHost.url}/v1/channels/test`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mgmtToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: "telegram",
          credentials: { bot_token: TEST_BOT_TOKEN },
        }),
      });
      expect(okRes.status).toBe(200);
      expect(externalFetchCalls).toBe(1);
      expect(isNodeAirgapBlockingOutbound()).toBe(false);
    } finally {
      await service.stop();
      await httpHost.close();
    }

    // Disk state file flipped to enabled=true by TeamHub is detected even without HTTP PUT.
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "linger-tg-disk-"));
    try {
      const stateFile = path.join(tmpHome, "airgap-state.json");
      fs.writeFileSync(
        stateFile,
        JSON.stringify({ version: 1, enabled: false, source: "teamhub" }),
      );
      initNodeAirgapFromEnvOrFile({ LINGER_HOME: tmpHome });
      expect(isNodeAirgapBlockingOutbound()).toBe(false);

      fs.writeFileSync(
        stateFile,
        JSON.stringify({ version: 1, enabled: true, source: "teamhub-flip" }),
      );
      expect(isNodeAirgapBlockingOutbound()).toBe(true);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("namespaces inbound message and attachment idempotency keys by bot_id when swapping bots on the same Room (P1-4)", async () => {
    const bot1Token = "111222333:AAH_bot_one_token_ABCDEFGHIJKLMN";
    const bot2Token = "444555666:AAH_bot_two_token_ABCDEFGHIJKLMN";
    const seenExternalIds: string[] = [];
    const seenUploadKeys: string[] = [];

    for (const [idx, token] of [bot1Token, bot2Token].entries()) {
      const botId = token.split(":")[0]!;
      let poll = 0;
      const fetchMock: typeof fetch = vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        if (method === "getUpdates") {
          poll += 1;
          if (poll === 1) {
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: 10 + idx,
                  message: {
                    message_id: 1,
                    date: 1735000010,
                    chat: { id: 777, type: "private" },
                    from: { id: 777, first_name: "Alice" },
                    caption: `hello ${botId}`,
                    document: {
                      file_id: `file_${botId}`,
                      file_name: "doc.txt",
                      mime_type: "text/plain",
                      file_size: 4,
                    },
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
        if (method === "getFile") {
          return jsonResponse({
            ok: true,
            result: {
              file_id: `file_${botId}`,
              file_path: "docs/doc.txt",
              file_size: 4,
            },
          });
        }
        if (url.includes("/file/bot")) {
          return new Response("data", { status: 200 });
        }
        return jsonResponse({ ok: true, result: true });
      });

      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [
          {
            id: `imc_swap_${String(idx)}`,
            tenant_id: "ten_1",
            account_id: "acc_1",
            human_actor_id: "act_h",
            provider: "telegram",
            enabled: true,
            credentials: { bot_token: token },
            config: { remote_user_id: "777", bot_id: botId },
            adapter_state: { chat_id: "777" },
            another_me_actor_id: "act_am",
            another_me_room_id: "room_tg",
            outbound_room_id: "room_tg",
            outbound_room_seq: 0,
            runtime_status: "connected",
          },
        ],
        reportStatus: async () => true,
        uploadAttachment: async (_bindingId, input) => {
          seenUploadKeys.push(input.idempotencyKey);
          return { ok: true, value: `up_${botId}` };
        },
        ingestInbound: async (_bindingId, req) => {
          seenExternalIds.push(req.external_id);
          return {
            ok: true,
            value: { accepted: true, kind: "message", room_id: "room_tg" },
          };
        },
        listOutbound: async () => undefined,
      };

      const sup = new ChannelSupervisor({
        teamHub,
        logger: silentLogger(),
        fetchImpl: fetchMock,
      });
      await sup.reconcile();
      await vi.waitFor(() => {
        expect(seenExternalIds).toHaveLength(idx + 1);
      });
      await sup.stop();
    }

    expect(seenExternalIds).toEqual(["111222333:777:1", "444555666:777:1"]);
    expect(seenUploadKeys).toHaveLength(2);
    expect(seenUploadKeys[0]).not.toBe(seenUploadKeys[1]);
  });

  it("restores pending_card checkbox selections across restarts and prevents stale buttons with same tag from deleting newer questions (P1-5)", async () => {
    const decisionId = "dec_multi_q_restart";
    const tag = telegramCardDecisionTag(decisionId);
    const questionCard = {
      kind: "question" as const,
      decisionId,
      version: 1,
      title: "Preferences",
      currentIndex: 0,
      questions: [
        {
          id: "q1",
          prompt: "Pick colors",
          input: "checkbox" as const,
          options: [
            { id: "opt_red", label: "Red" },
            { id: "opt_blue", label: "Blue" },
          ],
        },
        {
          id: "q2",
          prompt: "Pick size",
          input: "radio" as const,
          options: [
            { id: "opt_s", label: "Small" },
            { id: "opt_l", label: "Large" },
          ],
        },
      ],
      answers: {},
    };

    // Phase 1: Restart directly into Q1 with checkbox option 0 previously toggled and saved in adapter_state.
    let persistedAdapterState: Record<string, unknown> = {
      chat_id: "777",
      active_card_ref: {
        tag,
        decisionId,
        kind: "question",
        version: 1,
        stepIndex: 0,
        messageId: 500,
        selectedCheckboxes: [0],
      },
    };
    let persistedPendingCard: Record<string, unknown> | undefined =
      questionCard;
    const submittedDecisions: Array<{
      decisionId: string;
      answers?: Record<string, unknown>;
    }> = [];
    const editedMessages: number[] = [];
    let pollStep = 0;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        pollStep += 1;
        if (pollStep === 1) {
          // After restart: toggle option 1 (Blue) so [0, 1] are selected, then submit Q1 -> triggers Q2 (msg 501).
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 3001,
                callback_query: {
                  id: "cbq_toggle_1",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 500,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qt:${tag}:1:0:1`,
                },
              },
              {
                update_id: 3002,
                callback_query: {
                  id: "cbq_submit_q1",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 500,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qs:${tag}:1:0`,
                },
              },
            ],
          });
        }
        if (pollStep === 2) {
          // Now Q2 (msg 501, stepIndex 1) is active with SAME tag!
          // User clicks an OLD button on Q1 (msg 500, stepIndex 0), then clicks Q2 (msg 501, stepIndex 1, option 1).
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 3003,
                callback_query: {
                  id: "cbq_stale_q1",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 500,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qs:${tag}:1:0`,
                },
              },
              {
                update_id: 3004,
                callback_query: {
                  id: "cbq_answer_q2",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 501,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qr:${tag}:1:1:1`,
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
        // Sending Q2 card returns message_id 501.
        return jsonResponse({ ok: true, result: { message_id: 501 } });
      }
      if (method === "editMessageReplyMarkup") {
        editedMessages.push(Number(body.message_id));
        return jsonResponse({ ok: true, result: true });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        {
          id: "imc_tg_p15",
          tenant_id: "ten_1",
          account_id: "acc_1",
          human_actor_id: "act_h",
          provider: "telegram",
          enabled: true,
          credentials: { bot_token: TEST_BOT_TOKEN },
          config: { remote_user_id: "777", bot_id: "123456789" },
          adapter_state: persistedAdapterState,
          pending_card: persistedPendingCard,
          another_me_actor_id: "act_am",
          another_me_room_id: "room_tg",
          outbound_room_id: "room_tg",
          outbound_room_seq: 1,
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
        if (report.pending_card) {
          persistedPendingCard = report.pending_card;
        }
        if (report.clear_pending_card) {
          persistedPendingCard = undefined;
        }
        return true;
      },
      checkDecisionOpen: async () => "open",
      decideCard: async (_id, id, req) => {
        submittedDecisions.push({
          decisionId: id,
          ...(req.answers ? { answers: req.answers } : {}),
        });
        return "ok";
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async () => undefined,
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      fetchImpl: fetchMock,
    });
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(submittedDecisions).toHaveLength(1);
    });
    await supervisor.stop();

    // Both restored option 0 ("opt_red") + newly toggled option 1 ("opt_blue") AND Q2 ("opt_l") submitted!
    expect(submittedDecisions).toEqual([
      {
        decisionId,
        answers: {
          q1: ["opt_red", "opt_blue"],
          q2: "opt_l",
        },
      },
    ]);
    // Stale Q1 click only touched message 500 and NEVER wiped Q2 (message 501) before Q2 was answered.
    expect(editedMessages).toContain(500);
    expect(editedMessages).toContain(501);
  });

  it("does not advance Telegram offset on transient media/decision errors, retries cleanly, and skips permanent errors (P1-6)", async () => {
    const offsetsSent: Array<number | undefined> = [];
    let getFileAttempt = 0;
    let decideAttempt = 0;
    let pollCount = 0;
    const inboundTexts: string[] = [];
    const controller = new AbortController();

    const decisionId = "dec_retry_cbq";
    const tag = telegramCardDecisionTag(decisionId);

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        pollCount += 1;
        offsetsSent.push(
          typeof body.offset === "number" ? body.offset : undefined,
        );
        if (pollCount <= 2) {
          // Update 4001 has a document whose getFile returns 503 on attempt 1, 200 on attempt 2.
          // Update 4002 has a permanently blocked executable MIME type (must be skipped without blocking).
          const items: TelegramUpdate[] = [];
          const off = typeof body.offset === "number" ? body.offset : 0;
          if (off <= 4001) {
            items.push({
              update_id: 4001,
              message: {
                message_id: 61,
                date: 1735000020,
                chat: { id: 777, type: "private" },
                from: { id: 777, first_name: "Alice" },
                caption: "important doc",
                document: {
                  file_id: "flaky_doc",
                  file_name: "notes.txt",
                  mime_type: "text/plain",
                  file_size: 5,
                },
              },
            });
          }
          if (off <= 4002) {
            items.push({
              update_id: 4002,
              message: {
                message_id: 62,
                date: 1735000021,
                chat: { id: 777, type: "private" },
                from: { id: 777, first_name: "Alice" },
                document: {
                  file_id: "exe_doc",
                  file_name: "malware.exe",
                  mime_type: "application/x-msdownload",
                  file_size: 100,
                },
              },
            });
          }
          return jsonResponse({ ok: true, result: items });
        }
        if (pollCount <= 4) {
          // Update 4003 callback_query fails transiently on attempt 1 ("error"), succeeds on attempt 2 ("submitted").
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 4003,
                callback_query: {
                  id: "cbq_flaky",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 700,
                    chat: { id: 777, type: "private" },
                  },
                  data: `ap:${tag}:1:1`,
                },
              },
            ],
          });
        }
        controller.abort();
        return jsonResponse({ ok: true, result: [] });
      }
      if (method === "getFile") {
        getFileAttempt += 1;
        if (getFileAttempt === 1) {
          return jsonResponse(
            { ok: false, error_code: 503, description: "Service Unavailable" },
            503,
          );
        }
        return jsonResponse({
          ok: true,
          result: {
            file_id: "flaky_doc",
            file_path: "docs/notes.txt",
            file_size: 5,
          },
        });
      }
      if (url.includes("/file/bot")) {
        return new Response("hello", { status: 200 });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const adapter = new TelegramBotAdapter({
      bindingId: "imc_tg_p16",
      botToken: TEST_BOT_TOKEN,
      remoteUserId: "777",
      initialState: {
        chat_id: "777",
        active_card_ref: {
          tag,
          decisionId,
          kind: "approval",
          version: 1,
          messageId: 700,
        },
      },
      logger: silentLogger(),
      fetchImpl: fetchMock,
      sleepImpl: async () => undefined,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async (msg) => {
        inboundTexts.push(
          `${msg.text}:${String(msg.attachments?.length ?? 0)}`,
        );
        return true;
      },
      onCardAction: async () => {
        decideAttempt += 1;
        return decideAttempt === 1 ? "error" : "submitted";
      },
      onStatus: async () => true,
    });

    // Poll 1 failed transiently on 4001 -> Poll 2 MUST NOT advance offset!
    expect(offsetsSent[0]).toBeUndefined();
    expect(offsetsSent[1]).toBeUndefined();
    // Poll 2 succeeded on 4001 and skipped permanent-blocked 4002 -> Poll 3 asks for 4003!
    expect(offsetsSent[2]).toBe(4003);
    // Poll 3 failed transiently on 4003 callback -> Poll 4 retries 4003!
    expect(offsetsSent[3]).toBe(4003);
    // Poll 4 succeeded on 4003 -> Poll 5 advances to 4004!
    expect(offsetsSent[4]).toBe(4004);
    expect(inboundTexts).toEqual(["important doc:1"]);
    expect(decideAttempt).toBe(2);
  });

  it("defers outbound watermark on Telegram 429 and resumes remaining chunks and card after retry_after without duplicates (P1-7)", async () => {
    const sentPayloads: Array<{ text: string; hasKeyboard: boolean }> = [];
    const reports: InternalIMChannelStatusReport[] = [];
    let sendCalls = 0;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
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
        sendCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
          reply_markup?: unknown;
        };
        // Chunk 1 succeeds; Chunk 2 hits 429 retry_after=1; retries deliver Chunk 2 + Card!
        if (sendCalls === 2) {
          return jsonResponse(
            {
              ok: false,
              error_code: 429,
              description: "Too Many Requests: retry after 1",
              parameters: { retry_after: 1 },
            },
            429,
          );
        }
        sentPayloads.push({
          text: body.text ?? "",
          hasKeyboard: Boolean(body.reply_markup),
        });
        return jsonResponse({
          ok: true,
          result: { message_id: 800 + sendCalls },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const twoChunkText = `${"X".repeat(3500)}\n\n${"Y".repeat(3500)}`;
    const outboundPage: InternalIMChannelOutboundPage = {
      room_id: "room_tg",
      another_me_actor_id: "act_am",
      human_actor_id: "act_h",
      latest_room_seq: 1,
      has_more: false,
      items: [
        {
          room_seq: 1,
          event_type: "message_created",
          message_id: "m_429",
          author_actor_id: "act_am",
          author_kind: "agent",
          message_kind: "conversation",
          raw_message: twoChunkText,
          card: {
            card_type: "personal_notice",
            intent: "decision_requested",
            decision_id: "dec_after_429",
            version: 1,
            kind: "runtime_permission",
            title: "Approve deploy",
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

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        {
          id: "imc_tg_p17",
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
        },
      ],
      reportStatus: async (_id, report) => {
        reports.push(report);
        return true;
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (_id, afterSeq) => ({
        ...outboundPage,
        items: outboundPage.items.filter((ev) => ev.room_seq > afterSeq),
      }),
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      fetchImpl: fetchMock,
    });
    await supervisor.reconcile();

    // Right after 429 on chunk 2, cooldown is reported and outbound_room_seq is NOT committed yet!
    await vi.waitFor(() => {
      expect(
        reports.some((r) => r.runtime_error_code === "TELEGRAM_RATE_LIMITED"),
      ).toBe(true);
    });
    expect(reports.some((r) => r.outbound_room_seq === 1)).toBe(false);
    expect(sentPayloads).toHaveLength(1);

    // After retry_after=1s expires, automatic scheduled retry resumes chunk 2 + card without duplicating chunk 1!
    await vi.waitFor(
      () => {
        expect(reports.some((r) => r.outbound_room_seq === 1)).toBe(true);
      },
      { timeout: 3_000 },
    );
    await supervisor.stop();

    expect(sentPayloads).toHaveLength(3);
    expect(sentPayloads[0]?.text.startsWith("X")).toBe(true);
    expect(sentPayloads[1]?.text.startsWith("Y")).toBe(true);
    expect(sentPayloads[2]?.hasKeyboard).toBe(true);
  });

  it("awaits previous poller exit across pause/resume and deduplicates concurrent active bot_ids (P1-8)", async () => {
    const lifecycle: string[] = [];
    let releaseFirstExit!: () => void;
    const firstExitGate = new Promise<void>((r) => {
      releaseFirstExit = r;
    });
    let adapterSeq = 0;

    const createSlowAdapter = (
      binding: InternalIMChannelBinding,
    ): ChannelAdapter => {
      const idx = ++adapterSeq;
      return {
        provider: "telegram",
        capabilities: { maxTextChars: 4096, supportsTyping: true },
        async start(ctx: AdapterRunContext): Promise<void> {
          lifecycle.push(`start:${String(idx)}:${binding.id}`);
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) resolve();
            else
              ctx.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
          });
          if (idx === 1) {
            await firstExitGate;
          }
          lifecycle.push(`exit:${String(idx)}:${binding.id}`);
        },
        async sendText(_msg: OutboundChannelMessage): Promise<SendOutcome> {
          return { ok: true };
        },
      };
    };

    const teamHub: ChannelsTeamHubClient = {
      // Intentionally return TWO enabled bindings sharing the same Telegram bot_id!
      listEnabledBindings: async () => [
        {
          id: "imc_bot_dup_1",
          tenant_id: "ten_1",
          account_id: "acc_1",
          human_actor_id: "act_1",
          provider: "telegram",
          enabled: true,
          credentials: { bot_token: TEST_BOT_TOKEN },
          config: { remote_user_id: "777", bot_id: "123456789" },
          adapter_state: {},
          outbound_room_seq: 0,
          runtime_status: "connected",
        },
        {
          id: "imc_bot_dup_2",
          tenant_id: "ten_2",
          account_id: "acc_2",
          human_actor_id: "act_2",
          provider: "telegram",
          enabled: true,
          credentials: { bot_token: TEST_BOT_TOKEN },
          config: { remote_user_id: "888", bot_id: "123456789" },
          adapter_state: {},
          outbound_room_seq: 0,
          runtime_status: "connected",
        },
      ],
      reportStatus: async () => true,
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async () => undefined,
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      createAdapter: createSlowAdapter,
    });
    expect(await supervisor.reconcile()).toBe(1);
    expect(lifecycle).toEqual(["start:1:imc_bot_dup_1"]);

    // Pause then immediately resume while poller 1 is still shutting down -> poller 2 MUST wait for poller 1 to exit!
    supervisor.setPaused(true);
    supervisor.setPaused(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(lifecycle).toEqual(["start:1:imc_bot_dup_1"]);

    releaseFirstExit();
    await vi.waitFor(() => {
      expect(lifecycle).toEqual([
        "start:1:imc_bot_dup_1",
        "exit:1:imc_bot_dup_1",
        "start:2:imc_bot_dup_1",
      ]);
    });
    await supervisor.stop();
  });

  it("preserves balanced-parenthesis URLs and truncates emoji button labels without lone UTF-16 surrogates (P2-5, P2-2)", () => {
    const wikiUrl = "https://en.wikipedia.org/wiki/Rust_(programming_language)";
    const text = `Read ${"word ".repeat(12)}(see ${wikiUrl}) for details.`;
    const chunks = splitTelegramText(text, 85);
    expect(chunks.some((c) => c.includes(wikiUrl))).toBe(true);

    // Put a surrogate-pair emoji right across the 48-code-unit button label truncation boundary.
    const emojiLabel = `${"a".repeat(43)}🚀 trailing text`;
    const markup = buildTelegramCardReplyMarkup({
      kind: "question",
      decisionId: "dec_emoji_btn",
      version: 1,
      title: "Pick",
      currentIndex: 0,
      questions: [
        {
          id: "q1",
          prompt: "Choose",
          input: "radio",
          options: [{ id: "o1", label: emojiLabel }],
        },
      ],
      answers: {},
    });
    const btnText = markup?.inline_keyboard[0]?.[0]?.text ?? "";
    expect(btnText.endsWith("…")).toBe(true);
    // Verify zero lone high or low UTF-16 surrogates in the truncated button text
    // (lone surrogates round-trip as U+FFFD through UTF-8).
    expect(Buffer.from(btnText, "utf8").toString("utf8")).toBe(btnText);
    expect(btnText).not.toContain("\uFFFD");
  });
});
