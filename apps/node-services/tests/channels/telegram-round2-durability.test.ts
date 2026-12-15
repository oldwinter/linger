import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import {
  TelegramBotAdapter,
  telegramCardDecisionTag,
} from "../../src/channels/providers/telegram/index.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  InternalIMChannelOutboundPage,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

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

describe("TelegramBotAdapter + ChannelSupervisor Round-2 durability regressions (P1-5, P1-6, P1-7)", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("rejects callbacks missing telegramMessageId or version, holds offset on checkbox persistence failure, and prevents adapter/supervisor step divergence when Q2 persistence fails (P1-5)", async () => {
    const decisionId = "dec_p15_strict";
    const tag = telegramCardDecisionTag(decisionId);
    const questionCard = {
      kind: "question" as const,
      decisionId,
      version: 2,
      title: "Strict Wizard",
      currentIndex: 0,
      questions: [
        {
          id: "q1",
          prompt: "Pick options",
          input: "checkbox" as const,
          options: [
            { id: "opt_a", label: "Alpha" },
            { id: "opt_b", label: "Beta" },
          ],
        },
        {
          id: "q2",
          prompt: "Confirm mode",
          input: "radio" as const,
          options: [
            { id: "fast", label: "Fast" },
            { id: "safe", label: "Safe" },
          ],
        },
      ],
      answers: {},
    };

    let failTogglePersistOnce = true;
    let failQ2PersistOnce = true;
    let q2SendCount = 0;
    const submitted: Array<{
      decisionId: string;
      answers?: Record<string, unknown>;
    }> = [];
    const offsetsSeen: Array<number | undefined> = [];
    let pollRound = 0;

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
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
        if (pollRound === 1) {
          // 1) Missing message_id -> MUST be rejected!
          // 2) Wrong question version (v1 instead of v2) -> MUST be rejected!
          // 3) Valid toggle on msg 500 v2 step 0 -> first attempt fails persistence so offset stays at 7003!
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 7001,
                callback_query: {
                  id: "cbq_missing_msgid",
                  from: { id: 777, first_name: "Alice" },
                  message: { chat: { id: 777, type: "private" } },
                  data: `qs:${tag}:2:0`,
                },
              },
              {
                update_id: 7002,
                callback_query: {
                  id: "cbq_wrong_ver",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 500,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qt:${tag}:1:0:0`,
                },
              },
              {
                update_id: 7003,
                callback_query: {
                  id: "cbq_toggle_opt0",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 500,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qt:${tag}:2:0:0`,
                },
              },
            ],
          });
        }
        if (pollRound === 2) {
          // Retry 7003 (now persists cleanly), then submit Q1 (7004) whose Q2 reportStatus fails once!
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 7003,
                callback_query: {
                  id: "cbq_toggle_opt0",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 500,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qt:${tag}:2:0:0`,
                },
              },
              {
                update_id: 7004,
                callback_query: {
                  id: "cbq_submit_q1",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 500,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qs:${tag}:2:0`,
                },
              },
            ],
          });
        }
        if (pollRound === 3) {
          // Retry 7004 (Q2 already sent -> MUST NOT resend Q2, only retry reportStatus & align adapter to msg 501),
          // then click Q2 button (msg 501, v2, step 1, option 1)!
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 7004,
                callback_query: {
                  id: "cbq_submit_q1",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 500,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qs:${tag}:2:0`,
                },
              },
              {
                update_id: 7005,
                callback_query: {
                  id: "cbq_answer_q2",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 501,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qr:${tag}:2:1:1`,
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
        q2SendCount += 1;
        return jsonResponse({ ok: true, result: { message_id: 501 } });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const supervisor = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          {
            id: "imc_tg_p15_strict",
            tenant_id: "ten_1",
            account_id: "acc_1",
            human_actor_id: "act_h",
            provider: "telegram",
            enabled: true,
            credentials: { bot_token: TEST_BOT_TOKEN },
            config: { remote_user_id: "777", bot_id: "123456789" },
            adapter_state: {
              chat_id: "777",
              active_card_ref: {
                tag,
                decisionId,
                kind: "question",
                version: 2,
                stepIndex: 0,
                messageId: 500,
                selectedCheckboxes: [],
              },
            },
            pending_card: questionCard,
            another_me_actor_id: "act_am",
            another_me_room_id: "room_tg",
            outbound_room_id: "room_tg",
            outbound_room_seq: 1,
            runtime_status: "connected",
          },
        ],
        reportStatus: async (_id, report) => {
          const patch = report.adapter_state_patch as
            | { active_card_ref?: { selectedCheckboxes?: number[] } }
            | undefined;
          if (
            failTogglePersistOnce &&
            Array.isArray(patch?.active_card_ref?.selectedCheckboxes) &&
            patch.active_card_ref.selectedCheckboxes.includes(0)
          ) {
            failTogglePersistOnce = false;
            return false;
          }
          if (
            failQ2PersistOnce &&
            (report.pending_card as { currentIndex?: number } | undefined)
              ?.currentIndex === 1
          ) {
            failQ2PersistOnce = false;
            return false;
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
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => undefined,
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
          fetchImpl: fetchMock,
          sleepImpl: async () => undefined,
        }),
    });

    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    await supervisor.stop();

    // Poll 2 resumed at offset 7003 (did NOT advance past failed toggle persist!).
    expect(offsetsSeen[1]).toBe(7003);
    // Poll 3 resumed at offset 7004 (did NOT advance past failed Q2 persist!).
    expect(offsetsSeen[2]).toBe(7004);
    // Q2 was sent EXACTLY ONCE despite persistence retry (no duplicate prompt, no step divergence)!
    expect(q2SendCount).toBe(1);
    // Both Q1 checkbox selection and Q2 radio answer submitted cleanly.
    expect(submitted).toEqual([
      { decisionId, answers: { q1: ["opt_a"], q2: "safe" } },
    ]);
  });

  it("terminates permanent HTTP 400 rejections without deadlocking inbound/outbound queues while retrying transient 5xx failures (P1-6)", async () => {
    // Part A: Outbound queue has seq 1 (permanent 400 Bad Request), seq 2 (transient 502 once then 200),
    // and seq 3 (200 OK). Seq 1 must be terminated & cursor advanced; seq 2 must retry and deliver; seq 3 delivers!
    const deliveredOutbound: string[] = [];
    const reports: InternalIMChannelStatusReport[] = [];
    let seq2Attempts = 0;

    const fetchOut: typeof fetch = vi.fn(async (input, init) => {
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
        if (body.text === "poison_400") {
          return jsonResponse(
            {
              ok: false,
              error_code: 400,
              description: "Bad Request: message text is invalid",
            },
            400,
          );
        }
        if (body.text === "flaky_502") {
          seq2Attempts += 1;
          if (seq2Attempts <= 2) {
            // Exhaust both immediate attempts in sendTextWithRetry to prove cursor stays paused for 5xx!
            return jsonResponse(
              { ok: false, error_code: 502, description: "Bad Gateway" },
              502,
            );
          }
        }
        deliveredOutbound.push(body.text ?? "");
        return jsonResponse({
          ok: true,
          result: { message_id: 800 + deliveredOutbound.length },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const events: InternalIMChannelOutboundPage["items"] = [
      {
        room_seq: 1,
        event_type: "message_created",
        message_id: "m_1",
        author_actor_id: "act_am",
        author_kind: "agent",
        message_kind: "conversation",
        raw_message: "poison_400",
      },
      {
        room_seq: 2,
        event_type: "message_created",
        message_id: "m_2",
        author_actor_id: "act_am",
        author_kind: "agent",
        message_kind: "conversation",
        raw_message: "flaky_502",
      },
      {
        room_seq: 3,
        event_type: "message_created",
        message_id: "m_3",
        author_actor_id: "act_am",
        author_kind: "agent",
        message_kind: "conversation",
        raw_message: "good_msg",
      },
    ];

    const supervisor = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          {
            id: "imc_tg_p16_out",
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
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 3,
          has_more: false,
          items: events.filter((ev) => ev.room_seq > afterSeq),
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchOut,
    });

    await supervisor.reconcile();
    // Seq 1 (400) was skipped & committed, then seq 2 paused on transient 502 (did NOT skip seq 2!).
    await vi.waitFor(() => {
      expect(reports.some((r) => r.outbound_room_seq === 1)).toBe(true);
      expect(seq2Attempts).toBe(2);
    });
    expect(reports.some((r) => r.outbound_room_seq === 2)).toBe(false);
    expect(deliveredOutbound).toEqual([]);

    // Trigger next outbound drain: seq 2 retries and succeeds, then seq 3 delivers!
    supervisor.wakeRoom("room_tg");
    await vi.waitFor(() => {
      expect(deliveredOutbound).toEqual(["flaky_502", "good_msg"]);
      expect(reports.some((r) => r.outbound_room_seq === 3)).toBe(true);
    });
    await supervisor.stop();

    // Part B: Inbound next_question permanent 400 MUST NOT deadlock Telegram update_offset!
    const inboundsAfter400: string[] = [];
    let inboundPoll = 0;
    const fetchIn: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        inboundPoll += 1;
        if (inboundPoll === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 8001,
                message: {
                  message_id: 41,
                  date: 1735000300,
                  chat: { id: 777, type: "private" },
                  from: { id: 777, first_name: "Alice" },
                  text: "1",
                },
              },
              {
                update_id: 8002,
                message: {
                  message_id: 42,
                  date: 1735000301,
                  chat: { id: 777, type: "private" },
                  from: { id: 777, first_name: "Alice" },
                  text: "after permanent 400",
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
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          reply_markup?: unknown;
        };
        if (body.reply_markup) {
          return jsonResponse(
            {
              ok: false,
              error_code: 400,
              description: "Bad Request: BUTTON_DATA_INVALID",
            },
            400,
          );
        }
        return jsonResponse({ ok: true, result: { message_id: 43 } });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const supIn = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          {
            id: "imc_tg_p16_in",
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
            pending_card: {
              kind: "question",
              decisionId: "dec_q_bad_btn",
              version: 1,
              title: "Wizard",
              currentIndex: 0,
              questions: [
                {
                  id: "q1",
                  prompt: "Step 1",
                  input: "radio",
                  options: [{ id: "a", label: "A" }],
                },
                {
                  id: "q2",
                  prompt: "Step 2",
                  input: "radio",
                  options: [{ id: "b", label: "B" }],
                },
              ],
              answers: {},
            },
            runtime_status: "connected",
          },
        ],
        reportStatus: async () => true,
        checkDecisionOpen: async () => "open",
        ingestInbound: async (_id, req) => {
          inboundsAfter400.push(req.text ?? "");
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
          fetchImpl: fetchIn,
          sleepImpl: async () => undefined,
        }),
    });
    await supIn.reconcile();
    await vi.waitFor(() => {
      expect(inboundsAfter400).toEqual(["after permanent 400"]);
    });
    await supIn.stop();
  });

  it("keeps advanced Q2 progress intact across trailing attachment 429 retries and accounts per-question long prompt chunks across 429 resume (P1-7)", async () => {
    const sentMessages: Array<{ text: string; hasKeyboard: boolean }> = [];
    const submittedDecisions: Array<{
      decisionId: string;
      answers?: Record<string, unknown>;
    }> = [];
    const reports: InternalIMChannelStatusReport[] = [];
    let docUploadAttempts = 0;
    let q2KeyboardAttempts = 0;
    let q1SentAndDoc429!: () => void;
    const q1SentAndDoc429Gate = new Promise<void>((r) => {
      q1SentAndDoc429 = r;
    });
    let docUploadedOk!: () => void;
    const docUploadedOkGate = new Promise<void>((r) => {
      docUploadedOk = r;
    });
    let pollRound = 0;
    let releaseQ2AnswerPoll!: () => void;
    const q2AnswerPollGate = new Promise<void>((r) => {
      releaseQ2AnswerPoll = r;
    });

    const longQ2Prompt = `${"Long Q2 context paragraph. ".repeat(140)}\n\n${"Final Q2 question body. ".repeat(60)}`;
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
          await q1SentAndDoc429Gate;
        }
        if (offset <= 9001) {
          // Return update 9001 until offset advances past it (matching real Telegram getUpdates).
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 9001,
                message: {
                  message_id: 91,
                  date: 1735000400,
                  chat: { id: 777, type: "private" },
                  from: { id: 777, first_name: "Alice" },
                  text: "1",
                },
              },
            ],
          });
        }
        if (offset <= 9002) {
          // Wait until trailing document retry completes -> verify Q2 was NOT reverted to Q1!
          await q2AnswerPollGate;
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 9002,
                message: {
                  message_id: 92,
                  date: 1735000410,
                  chat: { id: 777, type: "private" },
                  from: { id: 777, first_name: "Alice" },
                  text: "2",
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
      if (method === "sendDocument") {
        docUploadAttempts += 1;
        if (docUploadAttempts === 1) {
          q1SentAndDoc429();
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
        docUploadedOk();
        return jsonResponse({ ok: true, result: { message_id: 950 } });
      }
      if (method === "sendMessage") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
          reply_markup?: unknown;
        };
        const text = body.text ?? "";
        const hasKeyboard = Boolean(body.reply_markup);
        // On Q2's final keyboard chunk, return 429 once so we verify Q2's leading chunk
        // is independently accounted for and NOT duplicated on retry!
        if (hasKeyboard && text.includes("Final Q2 question body")) {
          q2KeyboardAttempts += 1;
          if (q2KeyboardAttempts === 1) {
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
        }
        sentMessages.push({ text, hasKeyboard });
        return jsonResponse({
          ok: true,
          result: { message_id: 900 + sentMessages.length },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const outboundItems: InternalIMChannelOutboundPage["items"] = [
      {
        room_seq: 1,
        event_type: "message_created",
        message_id: "m_card_and_doc",
        author_actor_id: "act_am",
        author_kind: "agent",
        message_kind: "conversation",
        card: {
          card_type: "personal_notice",
          intent: "decision_requested",
          decision_id: "dec_p17_multi_q",
          version: 1,
          kind: "question",
          title: "Long Survey",
          status: "pending",
          decision_owner: {
            id: "act_h",
            kind: "human",
            display_name: "Alice",
          },
          question: {
            questions: [
              {
                id: "q1",
                prompt: "First step?",
                input: "radio",
                options: [
                  { id: "q1_a", label: "Choice A" },
                  { id: "q1_b", label: "Choice B" },
                ],
              },
              {
                id: "q2",
                prompt: longQ2Prompt,
                input: "radio",
                options: [
                  { id: "q2_x", label: "Opt X" },
                  { id: "q2_y", label: "Opt Y" },
                ],
              },
            ],
          },
        },
        documents: [
          {
            document_id: "doc_trail_1",
            filename: "summary.txt",
            media_type: "text/plain",
          },
        ],
      },
    ];

    const supervisor = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          {
            id: "imc_tg_p17_multi",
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
        checkDecisionOpen: async () => "open",
        decideCard: async (_id, id, req) => {
          submittedDecisions.push({
            decisionId: id,
            ...(req.answers ? { answers: req.answers } : {}),
          });
          return "ok";
        },
        downloadDocument: async () => ({
          bytes: new Uint8Array([72, 105]),
          filename: "summary.txt",
          mediaType: "text/plain",
        }),
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: outboundItems.filter((ev) => ev.room_seq > afterSeq),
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
          logger: silentLogger(),
          fetchImpl: fetchMock,
          sleepImpl: async (ms, signal) => {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, Math.min(ms, 50));
              signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
          },
        }),
    });

    await supervisor.reconcile();
    // Wait until Q2 advanced AND trailing document retry completed!
    await vi.waitFor(
      () => {
        expect(
          reports.some(
            (r) =>
              (r.pending_card as { currentIndex?: number } | undefined)
                ?.currentIndex === 1,
          ),
        ).toBe(true);
      },
      { timeout: 6_000 },
    );
    await docUploadedOkGate;
    await vi.waitFor(
      () => {
        expect(reports.some((r) => r.outbound_room_seq === 1)).toBe(true);
      },
      { timeout: 6_000 },
    );

    // After trailing document retry finished, answer Q2 ("2" -> "q2_y").
    // If trailing retry had reverted pending_card back to Q1, this would advance Q1 again instead of submitting!
    releaseQ2AnswerPoll();
    await vi.waitFor(
      () => {
        expect(submittedDecisions).toHaveLength(1);
      },
      { timeout: 4_000 },
    );
    await supervisor.stop();

    expect(submittedDecisions).toEqual([
      {
        decisionId: "dec_p17_multi_q",
        answers: { q1: "q1_a", q2: "q2_y" },
      },
    ]);
    // Q2's leading chunk MUST have been sent EXACTLY ONCE despite 429 on Q2's final keyboard chunk!
    const q2LeadingChunks = sentMessages.filter(
      (m) => !m.hasKeyboard && m.text.includes("Long Q2 context paragraph"),
    );
    expect(q2LeadingChunks).toHaveLength(1);
    // Trailing document retry MUST NOT have persisted pending_card with currentIndex=0 after currentIndex=1!
    const q2ReportIdx = reports.findIndex(
      (r) =>
        (r.pending_card as { currentIndex?: number } | undefined)
          ?.currentIndex === 1,
    );
    const revertedAfterQ2 = reports
      .slice(q2ReportIdx + 1)
      .some(
        (r) =>
          (r.pending_card as { currentIndex?: number } | undefined)
            ?.currentIndex === 0,
      );
    expect(revertedAfterQ2).toBe(false);
  });
});
