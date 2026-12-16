import { parseOutboundEventProgress } from "../../src/channels/outbound-delivery.js";
import { DiscordBotAdapter } from "../../src/channels/providers/discord/index.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
  StatusReportOutcome,
} from "../../src/channels/teamhub-client.js";
import {
  BOT_ID,
  ControlledSocket,
  DM_CHANNEL_ID,
  OWNER_ID,
  VALID_DISCORD_TOKEN,
  requestUrl,
  silentLogger,
} from "./discord-round6-helpers.js";

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface StrictCardCasDb {
  adapterState: Record<string, unknown>;
  roomId: string;
  roomSeq: number;
  roomEpoch: number;
  pendingCard: Record<string, unknown> | undefined;
  closedDecisionIds: Set<string>;
  runtimeStatus: InternalIMChannelBinding["runtime_status"];
  runtimeErrorCode: string | undefined;
  cooldownUntil: string | undefined;
  config: Record<string, unknown>;
}

export function createStrictDb(
  overrides: Partial<StrictCardCasDb> = {},
): StrictCardCasDb {
  return {
    adapterState: { dm_channel_id: DM_CHANNEL_ID },
    roomId: "room_R1",
    roomSeq: 0,
    roomEpoch: 1,
    pendingCard: undefined,
    closedDecisionIds: new Set<string>(),
    runtimeStatus: "connected",
    runtimeErrorCode: undefined,
    cooldownUntil: undefined,
    config: { bot_id: BOT_ID, remote_user_id: OWNER_ID },
    ...overrides,
  };
}

export function makeBindingFromDb(
  id: string,
  db: StrictCardCasDb,
): InternalIMChannelBinding {
  return {
    id,
    tenant_id: "ten_1",
    account_id: "acc_1",
    human_actor_id: "human_1",
    provider: "discord",
    enabled: true,
    credentials: { bot_token: VALID_DISCORD_TOKEN },
    config: structuredClone(db.config),
    adapter_state: structuredClone(db.adapterState),
    another_me_actor_id: "bot_1",
    another_me_room_id: db.roomId,
    outbound_room_id: db.roomId,
    outbound_room_seq: db.roomSeq,
    outbound_room_epoch: db.roomEpoch,
    ...(db.pendingCard
      ? { pending_card: structuredClone(db.pendingCard) }
      : {}),
    runtime_status: db.runtimeStatus,
    ...(db.runtimeErrorCode ? { runtime_error_code: db.runtimeErrorCode } : {}),
    ...(db.cooldownUntil ? { cooldown_until: db.cooldownUntil } : {}),
  };
}

export function applyStrictCardIntentCas(
  db: StrictCardCasDb,
  report: InternalIMChannelStatusReport,
): StatusReportOutcome {
  if (
    report.expected_outbound_room_id !== undefined &&
    report.expected_outbound_room_id !== db.roomId
  ) {
    return { ok: false, reason: "conflict", status: 409 };
  }
  if (
    report.expected_outbound_room_epoch !== undefined &&
    report.expected_outbound_room_epoch !== db.roomEpoch
  ) {
    return { ok: false, reason: "conflict", status: 409 };
  }
  if (report.expected_outbound_intent_id !== undefined) {
    const curProg = parseOutboundEventProgress(
      db.adapterState.outbound_progress,
    );
    if (
      !curProg ||
      curProg.ambiguousDelivery ||
      curProg.inFlightIntent?.intentId !== report.expected_outbound_intent_id
    ) {
      return { ok: false, reason: "conflict", status: 409 };
    }
  } else if (
    report.adapter_state_patch &&
    Object.prototype.hasOwnProperty.call(
      report.adapter_state_patch,
      "outbound_progress",
    ) &&
    (!report.outbound_room_id || report.outbound_room_id === db.roomId)
  ) {
    const curProg = parseOutboundEventProgress(
      db.adapterState.outbound_progress,
    );
    if (curProg?.inFlightIntent && !curProg.ambiguousDelivery) {
      return { ok: false, reason: "conflict", status: 409 };
    }
    const incomingProg = report.adapter_state_patch.outbound_progress;
    const incomingIsObj = Boolean(
      incomingProg &&
      typeof incomingProg === "object" &&
      !Array.isArray(incomingProg),
    );
    if (!incomingIsObj) {
      if (
        curProg &&
        curProg.roomId === db.roomId &&
        curProg.roomSeq > db.roomSeq &&
        (report.outbound_room_seq === undefined ||
          report.outbound_room_seq < curProg.roomSeq)
      ) {
        return { ok: false, reason: "conflict", status: 409 };
      }
    } else {
      const parsedIncoming = parseOutboundEventProgress(incomingProg);
      if (
        !parsedIncoming ||
        parsedIncoming.roomId !== db.roomId ||
        parsedIncoming.roomSeq <= db.roomSeq
      ) {
        return { ok: false, reason: "conflict", status: 409 };
      }
      const armingNewIntent = Boolean(parsedIncoming.inFlightIntent);
      if (armingNewIntent && curProg?.ambiguousDelivery) {
        return { ok: false, reason: "conflict", status: 409 };
      }
      if (
        curProg &&
        curProg.roomId === db.roomId &&
        curProg.roomSeq > db.roomSeq
      ) {
        if (parsedIncoming.roomSeq < curProg.roomSeq) {
          return { ok: false, reason: "conflict", status: 409 };
        }
        if (
          parsedIncoming.roomSeq > curProg.roomSeq &&
          curProg.ambiguousDelivery
        ) {
          return { ok: false, reason: "conflict", status: 409 };
        }
        if (parsedIncoming.roomSeq === curProg.roomSeq) {
          const regressed =
            (curProg.ambiguousDelivery !== undefined &&
              parsedIncoming.ambiguousDelivery === undefined) ||
            parsedIncoming.sentChunks < curProg.sentChunks ||
            (curProg.cardSent && !parsedIncoming.cardSent) ||
            (curProg.cardPersisted && !parsedIncoming.cardPersisted) ||
            parsedIncoming.sentHtmlAttachments < curProg.sentHtmlAttachments ||
            parsedIncoming.sentDocuments < curProg.sentDocuments;
          if (regressed) {
            return { ok: false, reason: "conflict", status: 409 };
          }
        }
      }
      if (armingNewIntent) {
        const intent = parsedIncoming.inFlightIntent!;
        if (
          intent.roomId !== db.roomId ||
          intent.roomSeq !== parsedIncoming.roomSeq
        ) {
          return { ok: false, reason: "conflict", status: 409 };
        }
        if (
          curProg &&
          curProg.roomId === db.roomId &&
          curProg.roomSeq > db.roomSeq &&
          curProg.roomSeq === parsedIncoming.roomSeq
        ) {
          const stepAlreadyCompleted =
            (intent.stage === "chunk" && intent.index < curProg.sentChunks) ||
            (intent.stage === "card" && curProg.cardSent) ||
            ((intent.stage === "html_attachment" ||
              intent.stage === "html_fallback") &&
              intent.index < curProg.sentHtmlAttachments) ||
            ((intent.stage === "document" ||
              intent.stage === "document_fallback") &&
              intent.index < curProg.sentDocuments);
          if (stepAlreadyCompleted) {
            return { ok: false, reason: "conflict", status: 409 };
          }
        }
      }
    }
  }
  if (!report.clear_pending_card && report.pending_card) {
    const decId =
      typeof report.pending_card.decisionId === "string"
        ? report.pending_card.decisionId.trim()
        : "";
    if (decId && db.closedDecisionIds.has(decId)) {
      return { ok: false, reason: "conflict", status: 409 };
    }
  }
  const incomingRef = report.adapter_state_patch?.active_card_ref;
  if (
    !report.clear_pending_card &&
    incomingRef &&
    typeof incomingRef === "object"
  ) {
    const refDecId =
      typeof (incomingRef as Record<string, unknown>).decisionId === "string"
        ? ((incomingRef as Record<string, unknown>).decisionId as string).trim()
        : "";
    if (refDecId && db.closedDecisionIds.has(refDecId)) {
      return { ok: false, reason: "conflict", status: 409 };
    }
  }

  if (
    report.outbound_room_seq !== undefined &&
    report.outbound_room_seq > db.roomSeq
  ) {
    db.roomSeq = report.outbound_room_seq;
  }
  const curDecId =
    typeof db.pendingCard?.decisionId === "string"
      ? db.pendingCard.decisionId.trim()
      : "";
  const curRefObj =
    db.adapterState.active_card_ref &&
    typeof db.adapterState.active_card_ref === "object"
      ? (db.adapterState.active_card_ref as Record<string, unknown>)
      : undefined;
  const curRefDecId =
    typeof curRefObj?.decisionId === "string"
      ? curRefObj.decisionId.trim()
      : "";
  const targetDecId = report.clear_pending_card_decision_id?.trim();
  const ignoreActiveCardRefClear = Boolean(
    report.clear_pending_card &&
    targetDecId &&
    ((curDecId && curDecId !== targetDecId) ||
      (curRefDecId && curRefDecId !== targetDecId)),
  );
  if (report.clear_pending_card) {
    if (!targetDecId || curDecId === targetDecId) {
      db.pendingCard = undefined;
    }
  } else if (report.pending_card) {
    db.pendingCard = structuredClone(report.pending_card);
  }
  if (report.runtime_status) {
    db.runtimeStatus = report.runtime_status;
  }
  if (report.clear_error_code) {
    db.runtimeErrorCode = undefined;
  } else if (report.runtime_error_code !== undefined) {
    db.runtimeErrorCode = report.runtime_error_code;
  }
  if (report.clear_cooldown) {
    db.cooldownUntil = undefined;
  } else if (report.cooldown_until !== undefined) {
    db.cooldownUntil = report.cooldown_until;
  }
  if (report.adapter_state_patch) {
    const nextState = { ...db.adapterState };
    for (const [k, v] of Object.entries(report.adapter_state_patch)) {
      if (k === "active_card_ref" && v === null && ignoreActiveCardRefClear) {
        continue;
      }
      if (v === null) {
        delete nextState[k];
      } else {
        nextState[k] = structuredClone(v);
      }
    }
    db.adapterState = nextState;
  }
  const finalRef =
    db.adapterState.active_card_ref &&
    typeof db.adapterState.active_card_ref === "object" &&
    !Array.isArray(db.adapterState.active_card_ref)
      ? structuredClone(
          db.adapterState.active_card_ref as Record<string, unknown>,
        )
      : undefined;
  return {
    ok: true,
    cardStateAuthoritative: true,
    ...(db.pendingCard ? { pendingCard: structuredClone(db.pendingCard) } : {}),
    ...(finalRef ? { activeCardRef: finalRef } : {}),
  };
}

export function replaceDbIntentId(
  db: StrictCardCasDb,
  nextIntentId: string,
): void {
  const cur = parseOutboundEventProgress(db.adapterState.outbound_progress)!;
  db.adapterState = {
    ...db.adapterState,
    outbound_progress: {
      ...cur,
      inFlightIntent: {
        ...cur.inFlightIntent!,
        intentId: nextIntentId,
      },
    },
  };
}

export const acceptInbound: ChannelsTeamHubClient["ingestInbound"] =
  async () => ({
    ok: true,
    value: { accepted: true, kind: "message" },
  });

export function makeApprovalCardEvent(
  roomSeq: number,
  decisionId: string,
  extraRawMessage?: string,
): InternalIMChannelOutboundEvent {
  return {
    room_seq: roomSeq,
    event_type: "message_created",
    message_id: `msg_${decisionId}`,
    author_actor_id: "bot_1",
    author_kind: "agent",
    message_kind: "conversation",
    ...(extraRawMessage ? { raw_message: extraRawMessage } : {}),
    card: {
      decision_id: decisionId,
      version: 1,
      kind: "runtime_permission",
      title: "Deploy release?",
      status: "pending",
      decision_owner: { id: "human_1", kind: "human", display_name: "U" },
    },
  };
}

export function makeDiscordAdapterForBinding(
  binding: InternalIMChannelBinding,
  handlers: {
    readonly onPost?: (
      content: string,
      body: Record<string, unknown>,
      init: RequestInit | undefined,
    ) => Promise<Response>;
    readonly onPatch?: (
      url: string,
      body: Record<string, unknown>,
    ) => Promise<Response>;
    readonly onFollowup?: (body: Record<string, unknown>) => Promise<Response>;
    readonly onSocket?: (sock: ControlledSocket) => void;
  },
  extraOptions: Partial<
    ConstructorParameters<typeof DiscordBotAdapter>[0]
  > = {},
): DiscordBotAdapter {
  const sock = new ControlledSocket();
  handlers.onSocket?.(sock);
  return new DiscordBotAdapter({
    bindingId: binding.id,
    botToken: VALID_DISCORD_TOKEN,
    botId: BOT_ID,
    remoteUserId: OWNER_ID,
    initialState: binding.adapter_state,
    logger: silentLogger(),
    sleepImpl: async () => undefined,
    fetchImpl: async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (
        init?.method === "POST" &&
        url.includes("/interactions/") &&
        url.endsWith("/callback")
      ) {
        return new Response(null, { status: 204 });
      }
      if (init?.method === "POST" && url.includes("/webhooks/")) {
        const parsed = JSON.parse(
          typeof init.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
        if (handlers.onFollowup) {
          return handlers.onFollowup(parsed);
        }
        return Response.json({ id: "dc_followup" });
      }
      if (init?.method === "PATCH" && url.includes("/messages/")) {
        const parsed = JSON.parse(
          typeof init.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
        if (handlers.onPatch) {
          return handlers.onPatch(url, parsed);
        }
        return Response.json({ id: "dc_patched" });
      }
      if (
        init?.method === "POST" &&
        url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
      ) {
        const parsed =
          typeof init.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        if (handlers.onPost) {
          return handlers.onPost(
            typeof parsed.content === "string" ? parsed.content : "",
            parsed,
            init,
          );
        }
      }
      return Response.json({ id: "dc_unused" });
    },
    webSocketFactory: () => {
      queueMicrotask(() => sock.bootReady(`sess_${binding.id}`));
      return sock;
    },
    ...extraOptions,
  });
}
