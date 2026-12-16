import type { PendingQuestionCardState } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type {
  AdapterStateReadResult,
  AdapterStatusWriteOutcome,
  InboundCardAction,
} from "../../src/channels/adapter.js";
import { deliverChannelEvent } from "../../src/channels/outbound-delivery.js";
import type { OutboundDeliveryContext } from "../../src/channels/outbound-delivery-helpers.js";
import {
  parsePendingQuestionDeliveryProgress,
  type PendingQuestionDeliveryProgress,
} from "../../src/channels/pending-card-codec.js";
import { handlePendingCardReply } from "../../src/channels/pending-card-reply.js";
import {
  resumePendingQuestionDelivery,
  type PendingCardReplyContext,
  type PendingCardReplyRunner,
} from "../../src/channels/pending-question-wal.js";
import {
  DISCORD_MAX_TEXT_CHARS,
  DiscordBotAdapter,
  buildDiscordCardComponents,
  discordCardDecisionTag,
  parseDiscordCustomId,
  splitDiscordText,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";
import {
  hasResumableDispatchingQuestionWal,
  hydrateInitialRunnerRoomState,
} from "../../src/channels/supervisor-room-state.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelOutboundEvent,
  StatusReportOutcome,
} from "../../src/channels/teamhub-client.js";

const VALID_TOKEN = [
  Buffer.from("123456789012345678", "utf8").toString("base64url"),
  "TestTs",
  "SyntheticDiscordTokenFixtureR4P1",
].join(".");
const BOT_ID = "123456789012345678";
const OWNER_ID = "222333444555666777";
const DM_CHANNEL_ID = "888777666555444333";

function silentLogger() {
  return createJsonLogger({
    service: "discord-round4-test",
    write: () => {},
  });
}

function parseJsonBody(body: unknown): Record<string, unknown> {
  if (typeof body !== "string" || body.length === 0) return {};
  return JSON.parse(body) as Record<string, unknown>;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

class ControlledSocket implements DiscordWebSocketLike {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose:
    | ((event: { readonly code?: number; readonly reason?: string }) => void)
    | null = null;
  readonly sent: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  emit(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  bootReady(): void {
    this.onopen?.();
    this.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
    this.emit({
      op: 0,
      s: 1,
      t: "READY",
      d: {
        session_id: "sess_r4",
        resume_gateway_url: "wss://gateway.discord.gg",
        user: { id: BOT_ID },
      },
    });
  }

  dispatchInteraction(
    seq: number,
    id: string,
    customId: string,
    messageId: string,
  ): void {
    this.emit({
      op: 0,
      s: seq,
      t: "INTERACTION_CREATE",
      d: {
        id,
        token: `tok_${id}`,
        application_id: BOT_ID,
        type: 3,
        channel_id: DM_CHANNEL_ID,
        channel: { id: DM_CHANNEL_ID, type: 1 },
        user: { id: OWNER_ID },
        message: { id: messageId, channel_id: DM_CHANNEL_ID },
        data: { component_type: 2, custom_id: customId },
      },
    });
  }
}

function makeCheckboxCard(decisionId: string): PendingQuestionCardState {
  return {
    kind: "question",
    decisionId,
    messageId: `msg_${decisionId}`,
    version: 1,
    title: "Select flags",
    currentIndex: 0,
    answers: {},
    questions: [
      {
        id: "flags",
        prompt: "Choose flags",
        input: "checkbox",
        options: [
          { id: "opt_a", label: "Alpha" },
          { id: "opt_b", label: "Beta" },
          { id: "opt_c", label: "Gamma" },
        ],
      },
    ],
  };
}

function makeTwoStepLongQuestionCard(
  decisionId: string,
  roomId = "room_r4",
  roomSeq = 1,
): PendingQuestionCardState {
  return {
    kind: "question",
    decisionId,
    messageId: `msg_${decisionId}`,
    version: 1,
    title: "Multi-chunk Q2 wizard",
    currentIndex: 0,
    answers: {},
    roomId,
    roomSeq,
    questions: [
      {
        id: "q1",
        prompt: "Step 1?",
        input: "radio",
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
      },
      {
        id: "q2",
        prompt: `Step 2 detailed instructions:\n\n${"Paragraph detail for step 2. ".repeat(120)}`,
        input: "radio",
        options: [
          { id: "prod", label: "Production" },
          { id: "stage", label: "Staging" },
        ],
      },
    ],
  } as PendingQuestionCardState;
}

function extractCheckboxButtonState(components: unknown): {
  readonly selected: number[];
  readonly submitCustomId: string | undefined;
} {
  const rows = Array.isArray(components) ? components : [];
  const selected: number[] = [];
  let submitCustomId: string | undefined;
  for (const row of rows) {
    const items =
      row &&
      typeof row === "object" &&
      Array.isArray((row as { components?: unknown }).components)
        ? (row as { components: Array<Record<string, unknown>> }).components
        : [];
    for (const btn of items) {
      const customId = typeof btn.custom_id === "string" ? btn.custom_id : "";
      const parsed = parseDiscordCustomId(customId);
      if (parsed?.kind === "checkbox_toggle" && btn.style === 1) {
        selected.push(parsed.optionIndex);
      } else if (parsed?.kind === "checkbox_submit") {
        submitCustomId = customId;
      }
    }
  }
  return {
    selected: selected.sort((a, b) => a - b),
    submitCustomId,
  };
}

function assertValidDiscordMarkdownChunks(chunks: readonly string[]): void {
  expect(chunks.length).toBeGreaterThanOrEqual(1);
  for (const chunk of chunks) {
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
    const lines = chunk.split("\n");
    let openTicks: number | undefined;
    let bodyHasNonWs = false;
    for (const line of lines) {
      if (openTicks !== undefined) {
        const close = /^[ \t]{0,3}(`{3,})[ \t]*$/.exec(line)?.[1];
        if (close && close.length >= openTicks) {
          expect(bodyHasNonWs).toBe(true);
          openTicks = undefined;
          bodyHasNonWs = false;
        } else if (line.trim().length > 0) {
          bodyHasNonWs = true;
        }
      } else {
        const open = /^[ \t]{0,3}(`{3,})([^`\n]*)$/.exec(line)?.[1];
        if (open) {
          openTicks = open.length;
          bodyHasNonWs = false;
        }
      }
    }
    expect(openTicks).toBeUndefined();
  }
}

describe("PR #1603 Codex Round 4 — Complete 8-item invariant closure (5 P1 + 3 P2)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R4-P1-1: double-clicking Submit while A+B reconcile is pending reconciles to A on click 1 and rejects queued click 2 via selectionRevision without silently submitting A", async () => {
    const card = makeCheckboxCard("dec_r4_p1_1");
    const tag = discordCardDecisionTag(card.decisionId);
    const msgId = "940001";

    const dbState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
      active_card_ref: {
        tag,
        decisionId: card.decisionId,
        kind: "question",
        version: 1,
        stepIndex: 0,
        messageId: msgId,
        selectedCheckboxes: [0],
        selectionRevision: 1,
      },
      checkbox_ui_sync: {
        tag,
        decisionId: card.decisionId,
        version: 1,
        stepIndex: 0,
        messageId: msgId,
        confirmedCheckboxes: [0],
        targetCheckboxes: [0, 1],
        confirmedRevision: 1,
        targetRevision: 2,
      },
    };

    const socket = new ControlledSocket();
    const submittedActions: InboundCardAction[] = [];
    const followups: string[] = [];
    let latestSubmitCustomId = `qs:${tag}:1:0:2`;
    let latestSelected = [0, 1];
    let releaseFirstPatch!: () => void;
    const firstPatchStarted = new Promise<void>((resolve) => {
      releaseFirstPatch = resolve;
    });
    let allowFirstPatchFinish!: () => void;
    const firstPatchGate = new Promise<void>((resolve) => {
      allowFirstPatchFinish = resolve;
    });
    let patchCount = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/webhooks/")) {
        const body = parseJsonBody(init?.body);
        if (typeof body.content === "string") followups.push(body.content);
        return Response.json({ id: `f_${String(followups.length)}` });
      }
      if (init?.method === "PATCH" && url.includes(`/messages/${msgId}`)) {
        patchCount += 1;
        const body = parseJsonBody(init.body);
        if (patchCount === 1) {
          releaseFirstPatch();
          await firstPatchGate;
        }
        const extracted = extractCheckboxButtonState(body.components);
        latestSelected = extracted.selected;
        if (extracted.submitCustomId) {
          latestSubmitCustomId = extracted.submitCustomId;
        }
        return Response.json({ id: msgId });
      }
      return Response.json({});
    };

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r4_p1_1",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: structuredClone(dbState),
      initialPendingCard: card,
      logger: silentLogger(),
      fetchImpl,
      webSocketFactory: () => socket,
    });

    const ac = new AbortController();
    const runPromise = adapter.start({
      signal: ac.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: async (update): Promise<AdapterStatusWriteOutcome> => {
        if (update.adapterStatePatch) {
          Object.assign(dbState, structuredClone(update.adapterStatePatch));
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

    await vi.waitFor(() => expect(socket.onmessage).not.toBeNull());
    socket.bootReady();

    // User sees stale A+B UI (selectionRevision=2) and rapidly double-clicks Submit!
    socket.dispatchInteraction(2, "ix_sub_1", `qs:${tag}:1:0:2`, msgId);
    await firstPatchStarted;
    socket.dispatchInteraction(3, "ix_sub_2", `qs:${tag}:1:0:2`, msgId);
    allowFirstPatchFinish();

    // Wait for both clicks to settle (2 followups: click 1 refreshed UI, click 2 rejected stale).
    await vi.waitFor(() => expect(followups).toHaveLength(2));
    expect(patchCount).toBe(1);
    expect(latestSelected).toEqual([0]);
    expect(submittedActions).toHaveLength(0);
    expect(dbState.checkbox_ui_sync).toBeNull();
    // Reconcile strictly bumped selectionRevision beyond both 1 and 2 (to 3).
    const parsedLatestSubmit = parseDiscordCustomId(latestSubmitCustomId);
    expect(parsedLatestSubmit).toMatchObject({
      kind: "checkbox_submit",
      selectionRevision: 3,
    });
    const renderedRev3 = buildDiscordCardComponents(card, new Set([0]), 3);
    expect(extractCheckboxButtonState(renderedRev3)).toEqual({
      selected: [0],
      submitCustomId: `qs:${tag}:1:0:3`,
    });

    // Even a late stale click arriving AFTER reconcile with old rev 2 MUST be rejected!
    socket.dispatchInteraction(4, "ix_sub_stale", `qs:${tag}:1:0:2`, msgId);
    await vi.waitFor(() => expect(followups).toHaveLength(3));
    expect(submittedActions).toHaveLength(0);

    // Only a fresh click on the updated Submit button (rev 3) commits A ("1")!
    socket.dispatchInteraction(5, "ix_sub_fresh", latestSubmitCustomId, msgId);
    await vi.waitFor(() => expect(submittedActions).toHaveLength(1));
    expect(submittedActions[0]?.answerText).toBe("1");

    ac.abort();
    await runPromise;
  });

  it("R4-P1-2: unchecking last item commits empty [] with dropped response, read-back #1 fails, read-back #2 sees [] + PATCH 429, and next round preserves [] instead of restoring old ref A", async () => {
    const card = makeCheckboxCard("dec_r4_p1_2");
    const tag = discordCardDecisionTag(card.decisionId);
    const msgId = "940002";

    const dbState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
      active_card_ref: {
        tag,
        decisionId: card.decisionId,
        kind: "question",
        version: 1,
        stepIndex: 0,
        messageId: msgId,
        selectedCheckboxes: [0],
        selectionRevision: 1,
      },
    };

    const socket = new ControlledSocket();
    const patchHistory: number[][] = [];
    const followups: string[] = [];
    let failPhase3UncertainOnce = true;
    let failReadBackOnce = true;
    let rateLimitReconcilePatchOnce = true;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (url.includes("/interactions/") && url.endsWith("/callback")) {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/webhooks/")) {
        const body = parseJsonBody(init?.body);
        if (typeof body.content === "string") followups.push(body.content);
        return Response.json({ id: `f_${String(followups.length)}` });
      }
      if (init?.method === "PATCH" && url.includes(`/messages/${msgId}`)) {
        const body = parseJsonBody(init.body);
        const extracted = extractCheckboxButtonState(body.components);
        // 1st PATCH is the toggle (to []); 2nd PATCH is reconcile (hit 429!); 3rd PATCH succeeds.
        if (patchHistory.length === 1 && rateLimitReconcilePatchOnce) {
          rateLimitReconcilePatchOnce = false;
          patchHistory.push(extracted.selected);
          return Response.json(
            { message: "You are being rate limited.", retry_after: 5 },
            { status: 429 },
          );
        }
        patchHistory.push(extracted.selected);
        return Response.json({ id: msgId });
      }
      return Response.json({});
    };

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r4_p1_2",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: structuredClone(dbState),
      initialPendingCard: card,
      logger: silentLogger(),
      fetchImpl,
      webSocketFactory: () => socket,
    });

    const ac = new AbortController();
    const runPromise = adapter.start({
      signal: ac.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: async (update): Promise<AdapterStatusWriteOutcome> => {
        if (update.adapterStatePatch) {
          const patch = structuredClone(update.adapterStatePatch);
          Object.assign(dbState, patch);
          if (
            failPhase3UncertainOnce &&
            patch.active_card_ref &&
            patch.checkbox_ui_sync === null
          ) {
            failPhase3UncertainOnce = false;
            // DB ACTUALLY committed empty [] + checkbox_ui_sync=null, but response dropped!
            return { ok: false, reason: "uncertain", status: 0 };
          }
        }
        return { ok: true };
      },
      readAdapterState: async (): Promise<AdapterStateReadResult> => {
        if (failReadBackOnce) {
          failReadBackOnce = false;
          return { status: "error" };
        }
        return { status: "ok", adapterState: structuredClone(dbState) };
      },
      onCardAction: async () => "submitted",
    });

    await vi.waitFor(() => expect(socket.onmessage).not.toBeNull());
    socket.bootReady();

    // 1. Uncheck last item (option 0): DB commits [] + response drops; read-back #1 fails.
    socket.dispatchInteraction(
      2,
      "ix_uncheck_last",
      `qt:${tag}:1:0:0:1`,
      msgId,
    );
    await vi.waitFor(() => expect(followups).toHaveLength(1));
    expect(patchHistory).toEqual([[]]);

    // 2. User taps Submit: read-back #2 sees authoritative [], persists authoritativeSelection=[],
    //    then reconcile PATCH hits 429!
    socket.dispatchInteraction(3, "ix_reconcile_429", `qs:${tag}:1:0:2`, msgId);
    await vi.waitFor(() => expect(followups).toHaveLength(2));
    expect(patchHistory).toEqual([[], []]);
    expect(dbState.checkbox_ui_sync).toMatchObject({
      authoritativeSelection: {
        hasAuthoritativeSelection: true,
        selected: [],
      },
    });

    // 3. Next round after 429 MUST keep authoritative empty [] and NEVER fall back to old ref [0]!
    socket.dispatchInteraction(4, "ix_reconcile_ok", `qs:${tag}:1:0:2`, msgId);
    await vi.waitFor(() => expect(followups).toHaveLength(3));
    expect(patchHistory).toEqual([[], [], []]);
    expect(
      (dbState.active_card_ref as { selectedCheckboxes?: number[] })
        .selectedCheckboxes,
    ).toEqual([]);
    expect(dbState.checkbox_ui_sync).toBeNull();

    ac.abort();
    await runPromise;
  });

  it("R4-P1-3: multi-chunk Q2 persists clean resumePending checkpoint (inFlightChunk=undefined) after prefix confirmation so cold restart resumes ONLY final card, while mid-flight crash (inFlightChunk=1) fails closed", async () => {
    const card = makeTwoStepLongQuestionCard("dec_r4_p1_3");
    const sentTexts: string[] = [];
    const sentCards: string[] = [];
    const savedWals: PendingQuestionDeliveryProgress[] = [];

    const dbAdapterState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
    };
    let dbPendingCard: Record<string, unknown> | undefined = structuredClone(
      card,
    ) as unknown as Record<string, unknown>;
    let crashBeforeFinalCardArm = true;

    const makeAdapter = () => ({
      provider: "discord" as const,
      capabilities: {
        maxTextChars: 2000,
        supportsTyping: false,
        commitWatermarkAfterDelivery: true,
        persistInFlightIntentBeforeSend: true,
      },
      start: async () => {},
      splitPlainText: (text: string) => splitDiscordText(text, 2000),
      sendText: async (msg: { readonly text: string }) => {
        sentTexts.push(msg.text);
        return {
          ok: true as const,
          sentMessageId: `chunk_${String(sentTexts.length)}`,
          sentAtMs: 1735008010000,
        };
      },
      sendCard: async (c: { readonly text: string }) => {
        sentCards.push(c.text);
        return {
          ok: true as const,
          sentMessageId: "final_card_msg_1",
          sentAtMs: 1735008020000,
        };
      },
    });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [],
      reportStatus: async () => true,
      reportStatusDetailed: async (
        _id,
        report,
      ): Promise<StatusReportOutcome> => {
        const rawWal = report.adapter_state_patch?.pending_question_delivery;
        if (rawWal && typeof rawWal === "object") {
          const parsed = parsePendingQuestionDeliveryProgress(rawWal);
          if (parsed) {
            // Simulate cold crash right AFTER clean checkpoint (sentChunks=1, inFlightChunk=undefined, resumePending=true)
            // persisted, BEFORE Phase B arms inFlightChunk=1!
            if (
              crashBeforeFinalCardArm &&
              parsed.sentChunks === 1 &&
              parsed.inFlightChunk === 1
            ) {
              crashBeforeFinalCardArm = false;
              return { ok: false, reason: "uncertain", status: 0 };
            }
            savedWals.push(parsed);
          }
        }
        if (report.adapter_state_patch) {
          for (const [k, v] of Object.entries(report.adapter_state_patch)) {
            if (v === null) delete dbAdapterState[k];
            else dbAdapterState[k] = structuredClone(v);
          }
        }
        if (report.pending_card) {
          dbPendingCard = structuredClone(report.pending_card);
        }
        return { ok: true };
      },
      checkDecisionOpen: async () => "open",
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message", room_id: "room_r4" },
      }),
      listOutbound: async () => ({
        room_id: "room_r4",
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: [],
      }),
    };

    const runner1: PendingCardReplyRunner = {
      bindingId: "imc_r4_p1_3",
      adapter: makeAdapter(),
      roomId: "room_r4",
      persistedOutboundRoomId: "room_r4",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: card,
      pendingQuestionDelivery: undefined,
      ownerExternalId: OWNER_ID,
    };

    const ctx: PendingCardReplyContext = {
      teamHub,
      logger: silentLogger(),
      enforceOwnerMatch: true,
      rememberHandledCard: () => {},
      sendNotice: async () => {},
      setTypingBestEffort: () => {},
      onBindingRevoked: () => {},
    };

    // Process 1 sends leading chunk 0, persists clean resumable checkpoint (sentChunks=1, inFlightChunk=undefined, resumePending=true),
    // then crashes before arming final card chunk 1!
    await expect(
      handlePendingCardReply(
        runner1,
        ctx,
        "ix:bot:q1_click",
        OWNER_ID,
        "1",
        undefined,
        true,
      ),
    ).rejects.toThrow("in-flight barrier");

    expect(sentTexts).toHaveLength(1);
    expect(sentCards).toHaveLength(0);
    // Verify clean checkpoint persisted in DB:
    expect(dbAdapterState.pending_question_delivery).toMatchObject({
      phase: "dispatching_question",
      sentChunks: 1,
      resumePending: true,
      cardSent: false,
    });
    expect(
      (dbAdapterState.pending_question_delivery as Record<string, unknown>)
        .inFlightChunk,
    ).toBeUndefined();

    // Process 2 cold-restarts from DB state: MUST NOT be marked uncertainRestart and MUST auto-resume ONLY final card!
    const bindingAfterRestart: InternalIMChannelBinding = {
      id: "imc_r4_p1_3",
      tenant_id: "ten_1",
      account_id: "acc_1",
      human_actor_id: "human_1",
      provider: "discord",
      enabled: true,
      credentials: {},
      config: {},
      adapter_state: structuredClone(dbAdapterState),
      another_me_actor_id: "bot_1",
      another_me_room_id: "room_r4",
      outbound_room_id: "room_r4",
      outbound_room_seq: 1,
      outbound_room_epoch: 1,
      pending_card: structuredClone(dbPendingCard),
      runtime_status: "connected",
    };
    const hydratedClean = hydrateInitialRunnerRoomState(bindingAfterRestart);
    expect(
      hydratedClean.pendingQuestionDelivery?.uncertainRestart,
    ).toBeUndefined();
    expect(hydratedClean.pendingQuestionDelivery?.resumePending).toBe(true);
    expect(
      hydratedClean.pendingQuestionDelivery?.inFlightChunk,
    ).toBeUndefined();

    const runner2: PendingCardReplyRunner = {
      bindingId: "imc_r4_p1_3",
      adapter: makeAdapter(),
      roomId: hydratedClean.roomId,
      persistedOutboundRoomId: "room_r4",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: hydratedClean.outboundSeq,
      pendingCard: hydratedClean.pendingCard,
      pendingQuestionDelivery: hydratedClean.pendingQuestionDelivery,
      ownerExternalId: OWNER_ID,
    };
    expect(hasResumableDispatchingQuestionWal(runner2)).toBe(true);

    const resumed = await resumePendingQuestionDelivery(runner2, ctx);
    expect(resumed).toBe("committed");
    // Chunk 0 was NEVER duplicated; ONLY final card sent!
    expect(sentTexts).toHaveLength(1);
    expect(sentCards).toHaveLength(1);
    expect((dbPendingCard as { currentIndex?: number })?.currentIndex).toBe(1);
    expect(dbAdapterState.pending_question_delivery).toBeUndefined();

    // Contrast: crash WHILE chunk 1 was in-flight (`inFlightChunk: 1`) MUST mark uncertainRestart!
    const inFlightBinding: InternalIMChannelBinding = {
      ...bindingAfterRestart,
      adapter_state: {
        pending_question_delivery: {
          ...savedWals[0],
          sentChunks: 1,
          inFlightChunk: 1,
          resumePending: undefined,
        },
      },
    };
    const hydratedInFlight = hydrateInitialRunnerRoomState(inFlightBinding);
    expect(hydratedInFlight.pendingQuestionDelivery?.uncertainRestart).toBe(
      true,
    );
    expect(
      hasResumableDispatchingQuestionWal({
        ...runner2,
        pendingQuestionDelivery: hydratedInFlight.pendingQuestionDelivery,
      }),
    ).toBe(false);
  });

  it("R4-P1-4: same-room new Card B clearing WAL causes SQL WAL-identity CAS 409 to reject late Card A resume commit (Discord & Telegram shared) with zero DB/local split-brain", async () => {
    for (const provider of ["discord", "telegram"] as const) {
      const cardA = makeTwoStepLongQuestionCard(
        `dec_r4_A_${provider}`,
        "room_r4_cas",
        1,
      );
      const cardBEvent: InternalIMChannelOutboundEvent = {
        room_seq: 2,
        event_type: "message_created",
        message_id: `msg_B_${provider}`,
        author_actor_id: "bot_1",
        author_kind: "agent",
        message_kind: "conversation",
        card: {
          card_type: "personal_notice",
          intent: "decision_requested",
          decision_id: `dec_r4_B_${provider}`,
          version: 1,
          kind: "runtime_permission",
          title: "New Card B Approval",
          status: "pending",
          decision_owner: { id: "human_1", kind: "human", display_name: "U" },
        },
      };

      const walA: PendingQuestionDeliveryProgress = {
        phase: "dispatching_question",
        decisionId: cardA.decisionId,
        version: 1,
        stepIndex: 1,
        questionIndex: 1,
        sourceExternalId: `ext_A_${provider}`,
        sentChunks: 1,
        cardSent: false,
        roomId: "room_r4_cas",
        roomSeq: 1,
        resumePending: true,
        nextPrompt: cardA.questions[1]!.prompt,
        nextState: {
          ...cardA,
          currentIndex: 1,
          answers: { q1: "yes" },
        },
      };

      let dbPendingCard: Record<string, unknown> | undefined = structuredClone(
        cardA,
      ) as unknown as Record<string, unknown>;
      const dbAdapterState: Record<string, unknown> = {
        pending_question_delivery: structuredClone(walA),
      };
      let rejectedWalCas409 = 0;

      // Strict CAS fake TeamHub mirroring SQL UpdateIMChannelRuntimeState WAL-identity guard.
      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [],
        reportStatus: async (id, report) =>
          (await teamHub.reportStatusDetailed!(id, report)).ok,
        reportStatusDetailed: async (
          _id,
          report,
        ): Promise<StatusReportOutcome> => {
          if (
            report.expected_question_wal_decision_id !== undefined ||
            report.expected_question_wal_source_external_id !== undefined ||
            report.expected_question_wal_step_index !== undefined
          ) {
            const curWal = dbAdapterState.pending_question_delivery as
              | Record<string, unknown>
              | undefined;
            if (
              !curWal ||
              typeof curWal !== "object" ||
              (report.expected_question_wal_decision_id !== undefined &&
                curWal.decisionId !==
                  report.expected_question_wal_decision_id) ||
              (report.expected_question_wal_source_external_id !== undefined &&
                curWal.sourceExternalId !==
                  report.expected_question_wal_source_external_id) ||
              (report.expected_question_wal_step_index !== undefined &&
                curWal.stepIndex !== report.expected_question_wal_step_index)
            ) {
              rejectedWalCas409 += 1;
              return { ok: false, reason: "conflict", status: 409 };
            }
          }
          if (report.adapter_state_patch) {
            for (const [k, v] of Object.entries(report.adapter_state_patch)) {
              if (v === null) delete dbAdapterState[k];
              else dbAdapterState[k] = structuredClone(v);
            }
          }
          if (report.clear_pending_card) {
            dbPendingCard = undefined;
          } else if (report.pending_card) {
            dbPendingCard = structuredClone(report.pending_card);
          }
          return { ok: true };
        },
        checkDecisionOpen: async () => "open",
        verifyBindingActive: async () => "active",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r4_cas" },
        }),
        listOutbound: async () => ({
          room_id: "room_r4_cas",
          another_me_actor_id: "bot_1",
          human_actor_id: "human_1",
          latest_room_seq: 2,
          has_more: false,
          items: [],
        }),
      };

      let markCardASendStarted!: () => void;
      const cardASendStarted = new Promise<void>((resolve) => {
        markCardASendStarted = resolve;
      });
      let releaseCardASend!: () => void;
      const cardASendGate = new Promise<void>((resolve) => {
        releaseCardASend = resolve;
      });

      const runner: PendingCardReplyRunner = {
        bindingId: `imc_r4_p1_4_${provider}`,
        adapter: {
          provider,
          capabilities: {
            maxTextChars: 2000,
            supportsTyping: false,
            commitWatermarkAfterDelivery: true,
          },
          start: async () => {},
          sendText: async () => ({ ok: true, sentMessageId: "m_txt" }),
          sendCard: async (c) => {
            if (c.state.decisionId === cardA.decisionId) {
              markCardASendStarted();
              await cardASendGate;
              return {
                ok: true,
                sentMessageId: "m_A_q2",
                sentAtMs: 1735008020000,
              };
            }
            return {
              ok: true,
              sentMessageId: "m_B_card",
              sentAtMs: 1735008030000,
              adapterStatePatch: {
                active_card_ref: {
                  tag: discordCardDecisionTag(c.state.decisionId),
                  decisionId: c.state.decisionId,
                  kind: "approval",
                  version: 1,
                  messageId: "m_B_card",
                },
              },
            };
          },
        },
        roomId: "room_r4_cas",
        persistedOutboundRoomId: "room_r4_cas",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "bot_1",
        humanActorId: "human_1",
        outboundSeq: 1,
        pendingCard: cardA,
        pendingQuestionDelivery: walA,
        initialOutboundSynced: true,
        ownerExternalId: OWNER_ID,
      };

      const replyCtx: PendingCardReplyContext = {
        teamHub,
        logger: silentLogger(),
        rememberHandledCard: () => {},
        sendNotice: async () => {},
        setTypingBestEffort: () => {},
        onBindingRevoked: () => {},
      };
      const deliveryCtx: OutboundDeliveryContext = {
        teamHub,
        logger: silentLogger(),
        setTypingBestEffort: () => {},
        onBindingRevoked: () => {},
      };

      // 1. Start Card A resume -> suspends in-flight inside sendCard for A Q2.
      const resumePromise = resumePendingQuestionDelivery(runner, replyCtx);
      await cardASendStarted;

      // 2. Concurrently deliver same-room Card B (seq 2): clears WAL A in DB + local, installs Card B.
      const deliveredB = await deliverChannelEvent(
        runner,
        cardBEvent,
        deliveryCtx,
        "room_r4_cas",
      );
      expect(deliveredB).toBe(true);
      expect(dbPendingCard?.decisionId).toBe(`dec_r4_B_${provider}`);
      expect(dbAdapterState.pending_question_delivery).toBeUndefined();
      expect(runner.pendingCard?.decisionId).toBe(`dec_r4_B_${provider}`);

      // 3. Release Card A's late sendCard response -> MUST abort cleanly without overwriting DB B!
      releaseCardASend();
      const resumeResult = await resumePromise;
      expect(resumeResult).toBe("noop");
      expect(dbPendingCard?.decisionId).toBe(`dec_r4_B_${provider}`);
      expect(runner.pendingCard?.decisionId).toBe(`dec_r4_B_${provider}`);
      expect(dbAdapterState.pending_question_delivery).toBeUndefined();

      // 4. End-to-end DB-side WAL replacement while Card A resume is in flight
      // (simulating stale local runner state where DB WAL was already cleared by Card B):
      // resumePendingQuestionDelivery MUST hit SQL WAL-identity CAS 409 and abort without
      // overwriting DB Card B OR mutating local runner.pendingCard!
      const staleRunner: PendingCardReplyRunner = {
        ...runner,
        pendingCard: cardA,
        pendingQuestionDelivery: structuredClone(walA),
        adapter: {
          ...runner.adapter,
          sendCard: async () => {
            // Simulate concurrent DB-only replacement by Card B right before A finishes sending:
            delete dbAdapterState.pending_question_delivery;
            dbPendingCard = {
              kind: "approval",
              decisionId: `dec_r4_B_${provider}`,
              messageId: `msg_B_${provider}`,
              version: 1,
              title: "New Card B Approval",
            };
            return {
              ok: true,
              sentMessageId: "m_A_q2_late",
              sentAtMs: 1735008040000,
            };
          },
        },
      };
      // Re-seed WAL A in DB before arming A, then sendCard deletes it in DB mid-flight.
      dbAdapterState.pending_question_delivery = structuredClone(walA);
      const cas409Before = rejectedWalCas409;
      const staleResumeRes = await resumePendingQuestionDelivery(
        staleRunner,
        replyCtx,
      );
      expect(staleResumeRes).toBe("noop");
      expect(rejectedWalCas409).toBeGreaterThan(cas409Before);
      expect(dbPendingCard?.decisionId).toBe(`dec_r4_B_${provider}`);
      expect(staleRunner.pendingCard?.decisionId).toBe(cardA.decisionId);
      expect(dbAdapterState.pending_question_delivery).toBeUndefined();

      // 5. Directly verify SQL WAL-identity CAS rejects a stale A write when DB WAL is null.
      const directStaleRes = await teamHub.reportStatusDetailed!(
        runner.bindingId,
        {
          outbound_room_id: "room_r4_cas",
          expected_outbound_room_id: "room_r4_cas",
          expected_outbound_room_epoch: 1,
          expected_question_wal_decision_id: cardA.decisionId,
          expected_question_wal_source_external_id: walA.sourceExternalId,
          expected_question_wal_step_index: 1,
          pending_card: walA.nextState as unknown as Record<string, unknown>,
          adapter_state_patch: { pending_question_delivery: null },
        },
      );
      expect(directStaleRes).toMatchObject({
        ok: false,
        reason: "conflict",
        status: 409,
      });
      expect(rejectedWalCas409).toBeGreaterThanOrEqual(1);
      expect(dbPendingCard?.decisionId).toBe(`dec_r4_B_${provider}`);
    }
  });

  it("R4-P1-5: splitDiscordText strictly terminates with balanced non-empty <=2000-char chunks on oversized leading whitespace inside fences", () => {
    const cases: Array<{ readonly name: string; readonly input: string }> = [
      {
        name: "exact Codex repro: ```ts\\n + 1990 spaces + x\\n```",
        input: `\`\`\`ts\n${" ".repeat(1990)}x\n\`\`\``,
      },
      {
        name: "fenced 2500 leading spaces + x",
        input: `\`\`\`ts\n${" ".repeat(2500)}x\n\`\`\``,
      },
      {
        name: "fenced 1995 leading newlines + x",
        input: `\`\`\`ts\n${"\n".repeat(1995)}x\n\`\`\``,
      },
      {
        name: "fenced 1989 spaces + surrogate-pair emoji",
        input: `\`\`\`ts\n${" ".repeat(1989)}😀\n\`\`\``,
      },
      {
        name: "plain 2500 leading spaces + x",
        input: `${" ".repeat(2500)}x`,
      },
      {
        name: "plain 1995 leading newlines + x",
        input: `${"\n".repeat(1995)}x`,
      },
      {
        name: "prefixed plain 2500 spaces + x",
        input: `lead\n${" ".repeat(2500)}x`,
      },
      {
        name: "prefixed plain 1995 newlines + x",
        input: `lead\n${"\n".repeat(1995)}x`,
      },
    ];

    for (const tc of cases) {
      const chunks = splitDiscordText(tc.input, DISCORD_MAX_TEXT_CHARS);
      assertValidDiscordMarkdownChunks(chunks);
      const joined = chunks.join("\n");
      if (tc.input.includes("😀")) {
        expect(joined, tc.name).toContain("😀");
      } else {
        expect(joined, tc.name).toContain("x");
      }
    }
  });
});
