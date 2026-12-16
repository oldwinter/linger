import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";

import type {
  AdapterRunContext,
  ChannelAdapter,
  OutboundChannelCard,
  OutboundChannelMessage,
} from "./adapter.js";
import { attachPendingCardOriginMeta } from "./pending-card-codec.js";
import { ChannelSupervisor } from "./supervisor.js";
import type {
  ChannelsTeamHubClient,
  DecisionSubmitOutcome,
  InternalIMChannelBinding,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
} from "./teamhub-client.js";

type RoomId = `room-${number}`;

type Action =
  | { readonly op: "postText" }
  | { readonly op: "postCard" }
  | { readonly op: "postQuestionCard" }
  | { readonly op: "resolveCardInLinger" }
  | { readonly op: "inboundReply"; readonly text: "1" | "2" | "hello" }
  | { readonly op: "recreateAnotherMe" }
  | { readonly op: "reconcile" }
  | { readonly op: "wakeActiveRoom" }
  | { readonly op: "restart" }
  | { readonly op: "simulateC2WalRestart" };

interface ActionReply {
  readonly ok: boolean;
  readonly error?: string;
}

interface DecisionRecord {
  readonly id: string;
  readonly roomId: RoomId;
  readonly roomSeq: number;
  readonly messageId: string;
  status: "pending" | "approved" | "rejected";
}

interface RoomState {
  seq: number;
  readonly events: InternalIMChannelOutboundEvent[];
}

interface Snapshot {
  readonly activeRoomId: RoomId;
  readonly persistedOutboundRoomId: string | undefined;
  readonly persistedOutboundSeq: number;
  readonly latestCardSeqAtOrBeforeWatermark: number | undefined;
  readonly persistedPendingCardDecisionId: string | undefined;
  readonly persistedPendingCardRoomId: RoomId | undefined;
  readonly persistedPendingCardSeq: number | undefined;
  readonly persistedPendingCardClosed: boolean;
  readonly persistedActiveCardRefDecisionId: string | undefined;
  readonly persistedActiveCardRefRoomId: RoomId | undefined;
  readonly persistedActiveCardRefSeq: number | undefined;
  readonly persistedQuestionWalDecisionId: string | undefined;
  readonly persistedQuestionWalRoomSeq: number | undefined;
  readonly c1GhostClickAcceptedCount: number;
  readonly duplicateDeliveries: readonly string[];
  readonly activeCount: number;
}

interface SupervisorApp {
  readonly supervisor: ChannelSupervisor;
  readonly rooms: Map<RoomId, RoomState>;
  readonly decisions: Map<string, DecisionRecord>;
  readonly deliveredCounts: Map<string, number>;
  readonly inFlight: Set<Promise<unknown>>;
  activeRoomId: RoomId;
  nextRoomNum: number;
  persistedOutboundRoomId: string | undefined;
  persistedOutboundSeq: number;
  persistedOutboundRoomEpoch: number;
  persistedPendingCard: Record<string, unknown> | undefined;
  persistedAdapterState: Record<string, unknown>;
  nextDecisionSeq: number;
  nextInboundSeq: number;
  nextCardMessageId: number;
  c1GhostClickAcceptedCount: number;
  adapterCtx: AdapterRunContext | undefined;
  stopAdapter: (() => void) | undefined;
}

function silentLogger() {
  return createJsonLogger({ service: "channels", level: "off" });
}

function trackAsync<T>(app: SupervisorApp, fn: () => Promise<T>): Promise<T> {
  const p = fn();
  app.inFlight.add(p);
  void p.finally(() => {
    app.inFlight.delete(p);
  });
  return p;
}

async function hop(ticks = 2): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

async function settleAll(app: SupervisorApp): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    if (app.inFlight.size === 0) {
      await Promise.resolve();
      if (app.inFlight.size === 0) return;
    }
    await Promise.allSettled([...app.inFlight]);
    await Promise.resolve();
  }
}

function createFakeTeamHub(app: SupervisorApp): ChannelsTeamHubClient {
  return {
    listEnabledBindings() {
      return trackAsync(app, async () => {
        await hop(1);
        const binding: InternalIMChannelBinding = {
          id: "binding-1",
          tenant_id: "tenant-1",
          account_id: "account-1",
          human_actor_id: "human-1",
          provider: "wechat",
          enabled: true,
          credentials: { bot_token: "tok-1" },
          config: {},
          adapter_state: structuredClone(app.persistedAdapterState),
          another_me_actor_id: "bot-1",
          another_me_room_id: app.activeRoomId,
          ...(app.persistedOutboundRoomId !== undefined
            ? { outbound_room_id: app.persistedOutboundRoomId }
            : {}),
          outbound_room_seq: app.persistedOutboundSeq,
          outbound_room_epoch: app.persistedOutboundRoomEpoch,
          ...(app.persistedPendingCard !== undefined
            ? { pending_card: structuredClone(app.persistedPendingCard) }
            : {}),
          runtime_status: "connected",
        };
        return [binding];
      });
    },

    reportStatus(_bindingId: string, report: InternalIMChannelStatusReport) {
      return trackAsync(app, async () => {
        await hop();
        // Mirrors TeamHub's SQL UpdateIMChannelRuntimeState strict WAL-identity
        // and cross-room CAS.
        if (
          report.expected_question_wal_decision_id !== undefined ||
          report.expected_question_wal_source_external_id !== undefined ||
          report.expected_question_wal_step_index !== undefined
        ) {
          const curWal = app.persistedAdapterState.pending_question_delivery;
          if (!curWal || typeof curWal !== "object" || Array.isArray(curWal)) {
            return false;
          }
          const walRec = curWal as Record<string, unknown>;
          if (
            report.expected_question_wal_decision_id !== undefined &&
            walRec.decisionId !== report.expected_question_wal_decision_id
          ) {
            return false;
          }
          if (
            report.expected_question_wal_source_external_id !== undefined &&
            walRec.sourceExternalId !==
              report.expected_question_wal_source_external_id
          ) {
            return false;
          }
          if (
            report.expected_question_wal_step_index !== undefined &&
            (walRec.stepIndex ?? walRec.questionIndex) !==
              report.expected_question_wal_step_index
          ) {
            return false;
          }
        }
        if (report.expected_outbound_intent_id !== undefined) {
          const curProg = app.persistedAdapterState.outbound_progress;
          if (
            !curProg ||
            typeof curProg !== "object" ||
            Array.isArray(curProg)
          ) {
            return false;
          }
          const progRec = curProg as Record<string, unknown>;
          if (
            progRec.ambiguousDelivery &&
            typeof progRec.ambiguousDelivery === "object"
          ) {
            return false;
          }
          const intentRec = progRec.inFlightIntent;
          if (
            !intentRec ||
            typeof intentRec !== "object" ||
            Array.isArray(intentRec) ||
            (intentRec as Record<string, unknown>).intentId !==
              report.expected_outbound_intent_id
          ) {
            return false;
          }
        }
        const currentRoom = app.persistedOutboundRoomId ?? "";
        if (
          report.expected_outbound_room_id !== undefined &&
          report.expected_outbound_room_id !== currentRoom
        ) {
          return false;
        }
        if (
          report.expected_outbound_room_epoch !== undefined &&
          report.expected_outbound_room_epoch !== app.persistedOutboundRoomEpoch
        ) {
          return false;
        }
        const roomTransitioned =
          report.outbound_room_id !== undefined &&
          report.outbound_room_id !== currentRoom;
        if (
          roomTransitioned &&
          (report.expected_outbound_room_id !== currentRoom ||
            report.expected_outbound_room_epoch !==
              app.persistedOutboundRoomEpoch)
        ) {
          return false;
        }
        const roomChanged = currentRoom !== "" && roomTransitioned;
        if (roomChanged && report.clear_pending_card_decision_id) {
          return false;
        }
        if (
          report.expected_outbound_intent_id === undefined &&
          !roomChanged &&
          report.adapter_state_patch &&
          Object.prototype.hasOwnProperty.call(
            report.adapter_state_patch,
            "outbound_progress",
          )
        ) {
          const curProg = app.persistedAdapterState.outbound_progress;
          const curRec =
            curProg && typeof curProg === "object" && !Array.isArray(curProg)
              ? (curProg as Record<string, unknown>)
              : undefined;
          const curHasIntent = Boolean(
            curRec?.inFlightIntent &&
            typeof curRec.inFlightIntent === "object" &&
            !Array.isArray(curRec.inFlightIntent),
          );
          const curHasAmbig = Boolean(
            curRec?.ambiguousDelivery &&
            typeof curRec.ambiguousDelivery === "object" &&
            !Array.isArray(curRec.ambiguousDelivery),
          );
          if (curHasIntent && !curHasAmbig) {
            return false;
          }
          const incomingProg = report.adapter_state_patch.outbound_progress;
          const incomingRec =
            incomingProg &&
            typeof incomingProg === "object" &&
            !Array.isArray(incomingProg)
              ? (incomingProg as Record<string, unknown>)
              : undefined;
          const curProgSeq =
            typeof curRec?.roomSeq === "number" ? curRec.roomSeq : 0;
          const curProgRoom =
            typeof curRec?.roomId === "string" ? curRec.roomId : "";
          const curProgActiveSameRoom = Boolean(
            curRec &&
            (currentRoom === "" || curProgRoom === currentRoom) &&
            curProgSeq > app.persistedOutboundSeq,
          );
          if (!incomingRec) {
            if (
              curProgActiveSameRoom &&
              (report.outbound_room_seq === undefined ||
                report.outbound_room_seq < curProgSeq)
            ) {
              return false;
            }
          } else {
            const inProgSeq =
              typeof incomingRec.roomSeq === "number"
                ? incomingRec.roomSeq
                : -1;
            const inProgRoom =
              typeof incomingRec.roomId === "string" ? incomingRec.roomId : "";
            if (
              inProgSeq <= app.persistedOutboundSeq ||
              (currentRoom !== "" && inProgRoom !== currentRoom)
            ) {
              return false;
            }
            const inHasIntent = Boolean(
              incomingRec.inFlightIntent &&
              typeof incomingRec.inFlightIntent === "object" &&
              !Array.isArray(incomingRec.inFlightIntent),
            );
            if (curHasAmbig && inHasIntent) {
              return false;
            }
            if (curProgActiveSameRoom && curProgRoom === inProgRoom) {
              if (inProgSeq < curProgSeq) {
                return false;
              }
              if (inProgSeq > curProgSeq && curHasAmbig) {
                return false;
              }
              if (inProgSeq === curProgSeq) {
                const inHasAmbig = Boolean(
                  incomingRec.ambiguousDelivery &&
                  typeof incomingRec.ambiguousDelivery === "object" &&
                  !Array.isArray(incomingRec.ambiguousDelivery),
                );
                if (curHasAmbig && !inHasAmbig) {
                  return false;
                }
                const curChunks =
                  typeof curRec?.sentChunks === "number"
                    ? curRec.sentChunks
                    : 0;
                const inChunks =
                  typeof incomingRec.sentChunks === "number"
                    ? incomingRec.sentChunks
                    : 0;
                const curHtml =
                  typeof curRec?.sentHtmlAttachments === "number"
                    ? curRec.sentHtmlAttachments
                    : 0;
                const inHtml =
                  typeof incomingRec.sentHtmlAttachments === "number"
                    ? incomingRec.sentHtmlAttachments
                    : 0;
                const curDocs =
                  typeof curRec?.sentDocuments === "number"
                    ? curRec.sentDocuments
                    : 0;
                const inDocs =
                  typeof incomingRec.sentDocuments === "number"
                    ? incomingRec.sentDocuments
                    : 0;
                if (
                  inChunks < curChunks ||
                  (curRec?.cardSent === true &&
                    incomingRec.cardSent !== true) ||
                  (curRec?.cardPersisted === true &&
                    incomingRec.cardPersisted !== true) ||
                  inHtml < curHtml ||
                  inDocs < curDocs
                ) {
                  return false;
                }
              }
            }
          }
        }
        if (roomChanged) {
          delete app.persistedAdapterState.active_card_ref;
          for (const key of [
            "outbound_progress",
            "pending_card_transition",
            "pending_question_delivery",
          ] as const) {
            const entry = app.persistedAdapterState[key] as
              | Record<string, unknown>
              | undefined;
            if (!entry || entry.roomId !== report.outbound_room_id) {
              delete app.persistedAdapterState[key];
            }
          }
        }
        const curCardId =
          typeof app.persistedPendingCard?.decisionId === "string"
            ? app.persistedPendingCard.decisionId
            : undefined;
        const curRefObj =
          app.persistedAdapterState.active_card_ref &&
          typeof app.persistedAdapterState.active_card_ref === "object"
            ? (app.persistedAdapterState.active_card_ref as Record<
                string,
                unknown
              >)
            : undefined;
        const curRefId =
          typeof curRefObj?.decisionId === "string"
            ? curRefObj.decisionId
            : undefined;
        const ignoreActiveCardRefClear = Boolean(
          !roomChanged &&
          report.clear_pending_card &&
          report.clear_pending_card_decision_id &&
          ((curCardId && curCardId !== report.clear_pending_card_decision_id) ||
            (curRefId && curRefId !== report.clear_pending_card_decision_id)),
        );
        if (report.adapter_state_patch) {
          for (const [key, value] of Object.entries(
            report.adapter_state_patch,
          )) {
            if (
              key === "active_card_ref" &&
              value === null &&
              ignoreActiveCardRefClear
            ) {
              continue;
            }
            if (value === null) {
              delete app.persistedAdapterState[key];
            } else {
              app.persistedAdapterState[key] = structuredClone(value);
            }
          }
        }
        if (report.outbound_room_id !== undefined) {
          app.persistedOutboundRoomId = report.outbound_room_id;
        }
        if (roomTransitioned) {
          app.persistedOutboundRoomEpoch += 1;
        }
        if (roomChanged) {
          app.persistedOutboundSeq = report.outbound_room_seq ?? 0;
          app.persistedPendingCard = report.clear_pending_card
            ? undefined
            : report.pending_card
              ? structuredClone(report.pending_card)
              : undefined;
        } else {
          if (
            report.outbound_room_seq !== undefined &&
            report.outbound_room_seq > app.persistedOutboundSeq
          ) {
            app.persistedOutboundSeq = report.outbound_room_seq;
          }
          if (report.clear_pending_card) {
            const targetId = report.clear_pending_card_decision_id;
            if (!targetId || curCardId === targetId) {
              app.persistedPendingCard = undefined;
            }
          } else if (report.pending_card !== undefined) {
            app.persistedPendingCard = structuredClone(report.pending_card);
          }
        }
        return true;
      });
    },

    ingestInbound(_bindingId, request) {
      return trackAsync(app, async () => {
        await hop(3);
        return {
          ok: true as const,
          value: {
            accepted: true,
            kind: "message" as const,
            room_id: app.activeRoomId,
            message_id: `in-${request.external_id}`,
          },
        };
      });
    },

    checkDecisionOpen(_bindingId, decisionId) {
      return trackAsync(app, async () => {
        await hop();
        const rec = app.decisions.get(decisionId);
        return rec && rec.status === "pending" ? "open" : "closed";
      });
    },

    decideCard(_bindingId, decisionId, request) {
      return trackAsync<DecisionSubmitOutcome>(app, async () => {
        await hop();
        const rec = app.decisions.get(decisionId);
        if (!rec) return "not_found";
        if (rec.status !== "pending") return "conflict";
        rec.status = request.decision === "approve" ? "approved" : "rejected";
        return "ok";
      });
    },

    listOutbound(_bindingId, afterSeq, limit = 50) {
      return trackAsync(app, async () => {
        // Snapshot the active room and items on request receipt, then return
        // after an async network hop (realistic HTTP round-trip).
        const roomId = app.activeRoomId;
        const room = app.rooms.get(roomId)!;
        const items = room.events
          .filter((ev) => ev.room_seq > afterSeq)
          .slice(0, limit)
          .map((ev) => structuredClone(ev));
        const latestSeq = room.seq;
        const hasMore = room.events.some(
          (ev) => ev.room_seq > (items[items.length - 1]?.room_seq ?? afterSeq),
        );
        await hop(3);
        return {
          room_id: roomId,
          another_me_actor_id: "bot-1",
          human_actor_id: "human-1",
          latest_room_seq: latestSeq,
          has_more: hasMore,
          items,
        };
      });
    },
  };
}

function cardStepKey(card: PendingCardState): string {
  const stepIndex = card.kind === "question" ? card.currentIndex : -1;
  return `${card.decisionId}:${card.kind}:${String(card.version)}:${String(stepIndex)}`;
}

function makeCardRef(
  card: PendingCardState,
  messageId: number,
): Record<string, unknown> {
  return {
    decisionId: card.decisionId,
    kind: card.kind,
    version: card.version,
    ...(card.kind === "question" ? { stepIndex: card.currentIndex } : {}),
    messageId,
  };
}

function createFakeAdapter(
  app: SupervisorApp,
  commitWatermarkAfterDelivery = false,
): ChannelAdapter {
  const sentRefByStep = new Map<string, Record<string, unknown>>();
  const initialRef = app.persistedAdapterState.active_card_ref;
  let activeCardRef: Record<string, unknown> | undefined =
    initialRef && typeof initialRef === "object"
      ? structuredClone(initialRef as Record<string, unknown>)
      : undefined;

  return {
    provider: "wechat",
    capabilities: {
      maxTextChars: 1000,
      supportsTyping: false,
      commitWatermarkAfterDelivery,
    },
    start(ctx) {
      app.adapterCtx = ctx;
      return new Promise<void>((resolve) => {
        const done = () => {
          resolve();
        };
        app.stopAdapter = done;
        ctx.signal.addEventListener("abort", done, { once: true });
      });
    },
    syncPendingCard(card: PendingCardState | undefined) {
      if (!card) {
        activeCardRef = undefined;
        return;
      }
      const cached = sentRefByStep.get(cardStepKey(card));
      if (cached) {
        activeCardRef = structuredClone(cached);
        return;
      }
      if (
        activeCardRef &&
        activeCardRef.decisionId === card.decisionId &&
        activeCardRef.kind === card.kind &&
        activeCardRef.version === card.version &&
        (card.kind !== "question" ||
          activeCardRef.stepIndex === card.currentIndex)
      ) {
        return;
      }
      activeCardRef = undefined;
    },
    getPendingCardStatePatch(card: PendingCardState) {
      const candidate =
        activeCardRef &&
        activeCardRef.decisionId === card.decisionId &&
        activeCardRef.kind === card.kind &&
        activeCardRef.version === card.version &&
        (card.kind !== "question" ||
          activeCardRef.stepIndex === card.currentIndex)
          ? activeCardRef
          : sentRefByStep.get(cardStepKey(card));
      return candidate
        ? { active_card_ref: structuredClone(candidate) }
        : undefined;
    },
    sendText(message: OutboundChannelMessage) {
      return trackAsync(app, async () => {
        await hop();
        if (message.teamHubMessageId) {
          const key = message.teamHubMessageId;
          app.deliveredCounts.set(key, (app.deliveredCounts.get(key) ?? 0) + 1);
        }
        return { ok: true as const };
      });
    },
    sendCard(card: OutboundChannelCard) {
      return trackAsync(app, async () => {
        await hop();
        if (card.teamHubMessageId) {
          const key = card.teamHubMessageId;
          app.deliveredCounts.set(key, (app.deliveredCounts.get(key) ?? 0) + 1);
        }
        app.nextCardMessageId += 1;
        const msgId = app.nextCardMessageId;
        const ref = makeCardRef(card.state, msgId);
        sentRefByStep.set(cardStepKey(card.state), ref);
        if (!card.deferActivation) {
          activeCardRef = ref;
        }
        return {
          ok: true as const,
          sentMessageId: msgId,
          sentAtMs: 1_735_008_000_000 + msgId * 1_000,
          adapterStatePatch: { active_card_ref: ref },
        };
      });
    },
  };
}

async function openApp(): Promise<SupervisorApp> {
  const rooms = new Map<RoomId, RoomState>([
    ["room-1", { seq: 0, events: [] }],
  ]);
  const app: SupervisorApp = {
    supervisor: undefined as unknown as ChannelSupervisor,
    rooms,
    decisions: new Map(),
    deliveredCounts: new Map(),
    inFlight: new Set(),
    activeRoomId: "room-1",
    nextRoomNum: 1,
    persistedOutboundRoomId: "room-1",
    persistedOutboundSeq: 0,
    persistedOutboundRoomEpoch: 0,
    persistedPendingCard: undefined,
    persistedAdapterState: {},
    nextDecisionSeq: 0,
    nextInboundSeq: 0,
    nextCardMessageId: 1000,
    c1GhostClickAcceptedCount: 0,
    adapterCtx: undefined,
    stopAdapter: undefined,
  };
  const teamHub = createFakeTeamHub(app);
  const supervisor = new ChannelSupervisor({
    teamHub,
    logger: silentLogger(),
    createAdapter: () => createFakeAdapter(app),
  });
  (app as { supervisor: ChannelSupervisor }).supervisor = supervisor;
  await supervisor.reconcile();
  await settleAll(app);
  return app;
}

async function perform(
  app: SupervisorApp,
  action: Action,
): Promise<ActionReply> {
  try {
    switch (action.op) {
      case "postText": {
        const roomId = app.activeRoomId;
        const room = app.rooms.get(roomId)!;
        room.seq += 1;
        room.events.push({
          room_seq: room.seq,
          event_type: "message_created",
          message_id: `${roomId}-m-${String(room.seq)}`,
          author_actor_id: "bot-1",
          message_kind: "conversation",
          raw_message: `Hello ${roomId} #${String(room.seq)}`,
        });
        app.supervisor.wakeRoom(roomId);
        await hop(3);
        return { ok: true };
      }
      case "postCard": {
        const roomId = app.activeRoomId;
        const room = app.rooms.get(roomId)!;
        room.seq += 1;
        app.nextDecisionSeq += 1;
        const decisionId = `dec-${String(app.nextDecisionSeq)}`;
        const messageId = `${roomId}-card-${String(room.seq)}`;
        app.decisions.set(decisionId, {
          id: decisionId,
          roomId,
          roomSeq: room.seq,
          messageId,
          status: "pending",
        });
        room.events.push({
          room_seq: room.seq,
          event_type: "message_created",
          message_id: messageId,
          author_actor_id: "bot-1",
          message_kind: "conversation",
          card: {
            kind: "runtime_permission",
            decision_id: decisionId,
            status: "pending",
            version: 1,
            title: `Approve ${decisionId}`,
            summary: "Confirm action",
            decision_owner: { id: "human-1" },
          },
        });
        app.supervisor.wakeRoom(roomId);
        await hop(3);
        return { ok: true };
      }
      case "postQuestionCard": {
        const roomId = app.activeRoomId;
        const room = app.rooms.get(roomId)!;
        room.seq += 1;
        app.nextDecisionSeq += 1;
        const decisionId = `dec-${String(app.nextDecisionSeq)}`;
        const messageId = `${roomId}-qcard-${String(room.seq)}`;
        app.decisions.set(decisionId, {
          id: decisionId,
          roomId,
          roomSeq: room.seq,
          messageId,
          status: "pending",
        });
        room.events.push({
          room_seq: room.seq,
          event_type: "message_created",
          message_id: messageId,
          author_actor_id: "bot-1",
          message_kind: "conversation",
          card: {
            kind: "question",
            decision_id: decisionId,
            status: "pending",
            version: 1,
            title: `Questions ${decisionId}`,
            decision_owner: { id: "human-1" },
            question: {
              questions: [
                {
                  id: "q1",
                  prompt: "Pick one",
                  input: "radio",
                  options: [
                    { id: "o1", label: "Opt A" },
                    { id: "o2", label: "Opt B" },
                  ],
                },
                {
                  id: "q2",
                  prompt: "Pick two",
                  input: "radio",
                  options: [
                    { id: "o3", label: "Opt C" },
                    { id: "o4", label: "Opt D" },
                  ],
                },
              ],
            },
          },
        });
        app.supervisor.wakeRoom(roomId);
        await hop(1);
        return { ok: true };
      }
      case "resolveCardInLinger": {
        const roomId = app.activeRoomId;
        const open = [...app.decisions.values()]
          .reverse()
          .find((d) => d.roomId === roomId && d.status === "pending");
        if (!open) return { ok: false, error: "no-open-card" };
        open.status = "approved";
        const room = app.rooms.get(roomId)!;
        room.seq += 1;
        room.events.push({
          room_seq: room.seq,
          event_type: "card_changed",
          message_id: open.messageId,
          card: {
            kind: "runtime_permission",
            decision_id: open.id,
            status: "approved",
            version: 2,
          },
        });
        app.supervisor.wakeRoom(roomId);
        await hop(3);
        return { ok: true };
      }
      case "inboundReply": {
        if (!app.adapterCtx) return { ok: false, error: "no-adapter" };
        app.nextInboundSeq += 1;
        await app.adapterCtx.onInbound({
          externalId: `ext-${String(app.nextInboundSeq)}`,
          senderExternalId: "wx-user-1",
          text: action.text,
          receivedAtMs: app.nextInboundSeq * 1000,
        });
        return { ok: true };
      }
      case "recreateAnotherMe": {
        app.nextRoomNum += 1;
        const nextRoomId: RoomId = `room-${app.nextRoomNum}`;
        app.rooms.set(nextRoomId, { seq: 0, events: [] });
        app.activeRoomId = nextRoomId;
        await app.supervisor.reconcile();
        return { ok: true };
      }
      case "reconcile": {
        await app.supervisor.reconcile();
        return { ok: true };
      }
      case "wakeActiveRoom": {
        app.supervisor.wakeRoom(app.activeRoomId);
        await hop(1);
        return { ok: true };
      }
      case "restart": {
        await app.supervisor.stop();
        await settleAll(app);
        const nextSupervisor = new ChannelSupervisor({
          teamHub: createFakeTeamHub(app),
          logger: silentLogger(),
          createAdapter: () => createFakeAdapter(app),
        });
        (app as { supervisor: ChannelSupervisor }).supervisor = nextSupervisor;
        await nextSupervisor.reconcile();
        await settleAll(app);
        return { ok: true };
      }
      case "simulateC2WalRestart": {
        // Exercises the exact Round-9 double-cold-start recovery invariant:
        // stop the supervisor at a quiescent boundary, leave an older card C1
        // in persisted pending_card + active_card_ref, append a newer question
        // card C2 with outbound_progress(cardSent=true, cardPersisted=false)
        // and a sent_question WAL for C2 Q2, then perform two cold restarts
        // (boot #1 replays C2 and advances watermark; boot #2 verifies no ghost
        // C1 or stale active_card_ref survives).
        await app.supervisor.stop();
        await settleAll(app);
        const roomId = app.activeRoomId;
        const room = app.rooms.get(roomId)!;
        const c1Seq = room.seq + 1;
        room.seq = c1Seq;
        app.nextDecisionSeq += 1;
        const c1Id = `dec-${String(app.nextDecisionSeq)}`;
        const c1MsgId = `${roomId}-qcard-${String(c1Seq)}`;
        app.decisions.set(c1Id, {
          id: c1Id,
          roomId,
          roomSeq: c1Seq,
          messageId: c1MsgId,
          status: "pending",
        });
        room.events.push({
          room_seq: c1Seq,
          event_type: "message_created",
          message_id: c1MsgId,
          author_actor_id: "bot-1",
          message_kind: "conversation",
          card: {
            kind: "question",
            decision_id: c1Id,
            status: "pending",
            version: 1,
            title: `Questions ${c1Id}`,
            decision_owner: { id: "human-1" },
            question: {
              questions: [
                {
                  id: "q1",
                  prompt: "C1 Pick one",
                  input: "radio",
                  options: [
                    { id: "o1", label: "Opt A" },
                    { id: "o2", label: "Opt B" },
                  ],
                },
                {
                  id: "q2",
                  prompt: "C1 Pick two",
                  input: "radio",
                  options: [
                    { id: "o3", label: "Opt C" },
                    { id: "o4", label: "Opt D" },
                  ],
                },
              ],
            },
          },
        });
        const c2Seq = room.seq + 1;
        room.seq = c2Seq;
        app.nextDecisionSeq += 1;
        const c2Id = `dec-${String(app.nextDecisionSeq)}`;
        const c2MsgId = `${roomId}-qcard-${String(c2Seq)}`;
        app.decisions.set(c2Id, {
          id: c2Id,
          roomId,
          roomSeq: c2Seq,
          messageId: c2MsgId,
          status: "pending",
        });
        room.events.push({
          room_seq: c2Seq,
          event_type: "message_created",
          message_id: c2MsgId,
          author_actor_id: "bot-1",
          message_kind: "conversation",
          card: {
            kind: "question",
            decision_id: c2Id,
            status: "pending",
            version: 1,
            title: `Questions ${c2Id}`,
            decision_owner: { id: "human-1" },
            question: {
              questions: [
                {
                  id: "q1",
                  prompt: "C2 Pick one",
                  input: "radio",
                  options: [
                    { id: "o1", label: "Opt A" },
                    { id: "o2", label: "Opt B" },
                  ],
                },
                {
                  id: "q2",
                  prompt: "C2 Pick two",
                  input: "radio",
                  options: [
                    { id: "o3", label: "Opt C" },
                    { id: "o4", label: "Opt D" },
                  ],
                },
              ],
            },
          },
        });
        app.nextCardMessageId += 1;
        const c1CardMsgId = app.nextCardMessageId;
        app.nextCardMessageId += 1;
        const c2Q2MsgId = app.nextCardMessageId;
        const c1Pending = attachPendingCardOriginMeta(
          {
            kind: "question",
            decisionId: c1Id,
            messageId: c1MsgId,
            version: 1,
            title: `Questions ${c1Id}`,
            currentIndex: 0,
            questions: [
              {
                id: "q1",
                prompt: "C1 Pick one",
                input: "radio",
                options: [
                  { id: "o1", label: "Opt A" },
                  { id: "o2", label: "Opt B" },
                ],
              },
              {
                id: "q2",
                prompt: "C1 Pick two",
                input: "radio",
                options: [
                  { id: "o3", label: "Opt C" },
                  { id: "o4", label: "Opt D" },
                ],
              },
            ],
            answers: {},
          },
          { roomId, roomSeq: c1Seq },
        );
        app.persistedOutboundRoomId = roomId;
        app.persistedOutboundSeq = c1Seq;
        app.persistedPendingCard = structuredClone(
          c1Pending,
        ) as unknown as Record<string, unknown>;
        app.persistedAdapterState = {
          active_card_ref: makeCardRef(c1Pending, c1CardMsgId),
          outbound_progress: {
            roomId,
            roomSeq: c2Seq,
            sentChunks: 0,
            cardSent: true,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          pending_question_delivery: {
            phase: "sent_question",
            decisionId: c2Id,
            version: 1,
            stepIndex: 1,
            questionIndex: 1,
            sourceExternalId: `wal-${c2Id}`,
            sentChunks: 0,
            cardSent: true,
            roomId,
            roomSeq: c2Seq,
            sentMessageId: c2Q2MsgId,
          },
        };
        // Cold-start #1 (deferred watermark: replays C2 and advances watermark to c2Seq).
        const boot1 = new ChannelSupervisor({
          teamHub: createFakeTeamHub(app),
          logger: silentLogger(),
          createAdapter: () => createFakeAdapter(app, true),
        });
        (app as { supervisor: ChannelSupervisor }).supervisor = boot1;
        await boot1.reconcile();
        await settleAll(app);
        // Cold-start #2 (re-hydrates post-watermark state and attempts a late C1 click).
        await boot1.stop();
        await settleAll(app);
        const boot2 = new ChannelSupervisor({
          teamHub: createFakeTeamHub(app),
          logger: silentLogger(),
          createAdapter: () => createFakeAdapter(app, true),
        });
        (app as { supervisor: ChannelSupervisor }).supervisor = boot2;
        await boot2.reconcile();
        await settleAll(app);
        if (app.adapterCtx?.onCardAction) {
          const outcome = await app.adapterCtx.onCardAction({
            externalId: `ghost-c1-${c1Id}`,
            senderExternalId: "wx-user-1",
            decisionId: c1Id,
            expectedVersion: 1,
            stepIndex: 0,
            answerText: "1",
          });
          if (outcome !== "stale") {
            app.c1GhostClickAcceptedCount += 1;
          }
        }
        await boot2.stop();
        await settleAll(app);
        const steady = new ChannelSupervisor({
          teamHub: createFakeTeamHub(app),
          logger: silentLogger(),
          createAdapter: () => createFakeAdapter(app, false),
        });
        (app as { supervisor: ChannelSupervisor }).supervisor = steady;
        await steady.reconcile();
        await settleAll(app);
        return { ok: true };
      }
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const supervisorHost = host<SupervisorApp, Action, ActionReply, Snapshot>({
  open: () => openApp(),
  act: (app, action) => perform(app, action),
  round: async (app, actions) => {
    if (
      actions.some((a) => a.op === "restart" || a.op === "simulateC2WalRestart")
    ) {
      const replies: ActionReply[] = [];
      for (const a of actions) {
        replies.push(await perform(app, a));
      }
      return replies;
    }
    return Promise.all(actions.map((a) => perform(app, a)));
  },
  async observe(app) {
    await settleAll(app);
    const pendingDecisionId =
      typeof app.persistedPendingCard?.decisionId === "string"
        ? app.persistedPendingCard.decisionId
        : undefined;
    const pendingDecision = pendingDecisionId
      ? app.decisions.get(pendingDecisionId)
      : undefined;
    const activeCardRef = app.persistedAdapterState.active_card_ref as
      | Record<string, unknown>
      | undefined;
    const activeCardRefDecisionId =
      typeof activeCardRef?.decisionId === "string"
        ? activeCardRef.decisionId
        : undefined;
    const activeCardRefDecision = activeCardRefDecisionId
      ? app.decisions.get(activeCardRefDecisionId)
      : undefined;
    const questionWal = app.persistedAdapterState.pending_question_delivery as
      | Record<string, unknown>
      | undefined;
    const questionWalDecisionId =
      typeof questionWal?.decisionId === "string"
        ? questionWal.decisionId
        : undefined;
    const questionWalRoomSeq =
      typeof questionWal?.roomSeq === "number"
        ? questionWal.roomSeq
        : undefined;
    let latestCardSeqAtOrBeforeWatermark: number | undefined;
    for (const d of app.decisions.values()) {
      if (
        d.roomId === app.activeRoomId &&
        d.roomSeq <= app.persistedOutboundSeq
      ) {
        if (
          latestCardSeqAtOrBeforeWatermark === undefined ||
          d.roomSeq > latestCardSeqAtOrBeforeWatermark
        ) {
          latestCardSeqAtOrBeforeWatermark = d.roomSeq;
        }
      }
    }
    const duplicateDeliveries = [...app.deliveredCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([id, count]) => `${id}x${String(count)}`)
      .sort();
    return {
      activeRoomId: app.activeRoomId,
      persistedOutboundRoomId: app.persistedOutboundRoomId,
      persistedOutboundSeq: app.persistedOutboundSeq,
      latestCardSeqAtOrBeforeWatermark,
      persistedPendingCardDecisionId: pendingDecisionId,
      persistedPendingCardRoomId: pendingDecision?.roomId,
      persistedPendingCardSeq: pendingDecision?.roomSeq,
      persistedPendingCardClosed:
        pendingDecision !== undefined && pendingDecision.status !== "pending",
      persistedActiveCardRefDecisionId: activeCardRefDecisionId,
      persistedActiveCardRefRoomId: activeCardRefDecision?.roomId,
      persistedActiveCardRefSeq: activeCardRefDecision?.roomSeq,
      persistedQuestionWalDecisionId: questionWalDecisionId,
      persistedQuestionWalRoomSeq: questionWalRoomSeq,
      c1GhostClickAcceptedCount: app.c1GhostClickAcceptedCount,
      duplicateDeliveries,
      activeCount: app.supervisor.activeCount(),
    };
  },
  async close(app) {
    await app.supervisor.stop();
  },
});

export default test<Action, undefined, { supervisor: typeof supervisorHost }>({
  id: "channel-supervisor",
  description:
    "ChannelSupervisor at-most-once outbound delivery, room switching, and pending-card persistence invariants",
  maxSteps: 12,
  concurrency: 2,
  hosts: { supervisor: supervisorHost },
  choices(): Choice<Action>[] {
    return [
      choice<Action>({ op: "postText" }, 3),
      choice<Action>({ op: "postCard" }, 3),
      choice<Action>({ op: "postQuestionCard" }, 3),
      choice<Action>({ op: "resolveCardInLinger" }, 2),
      choice<Action>({ op: "inboundReply", text: "1" }, 3),
      choice<Action>({ op: "inboundReply", text: "hello" }, 1),
      choice<Action>({ op: "recreateAnotherMe" }, 2),
      choice<Action>({ op: "reconcile" }, 2),
      choice<Action>({ op: "wakeActiveRoom" }, 1),
      choice<Action>({ op: "restart" }, 1),
      choice<Action>({ op: "simulateC2WalRestart" }, 2),
    ];
  },
  act(w, action) {
    w.hosts.supervisor.send(action);
  },
  check(w) {
    const snap = w.snapshots.supervisor;

    assert(
      snap.duplicateDeliveries.length === 0,
      "no-duplicate-outbound-delivery",
      `at-most-once delivery violated; re-delivered messages: ${snap.duplicateDeliveries.join(", ")}`,
    );

    assert(
      !snap.persistedPendingCardClosed,
      "persisted-pending-card-not-closed",
      `persisted pending card ${String(snap.persistedPendingCardDecisionId)} is already closed in TeamHub`,
    );

    if (snap.persistedPendingCardRoomId !== undefined) {
      assert(
        snap.persistedPendingCardRoomId === snap.activeRoomId,
        "persisted-pending-card-matches-active-room",
        `persisted pending card ${String(snap.persistedPendingCardDecisionId)} belongs to ${snap.persistedPendingCardRoomId}, but active room is ${snap.activeRoomId}`,
      );
    }

    if (
      snap.persistedPendingCardSeq !== undefined &&
      snap.latestCardSeqAtOrBeforeWatermark !== undefined
    ) {
      assert(
        snap.persistedPendingCardSeq === snap.latestCardSeqAtOrBeforeWatermark,
        "no-superseded-pending-card-after-watermark",
        `superseded pending card ${String(snap.persistedPendingCardDecisionId)} (seq ${String(snap.persistedPendingCardSeq)}) remained after advancing past higher card seq ${String(snap.latestCardSeqAtOrBeforeWatermark)}`,
      );
    }

    if (snap.persistedActiveCardRefDecisionId !== undefined) {
      assert(
        snap.persistedActiveCardRefRoomId === snap.activeRoomId,
        "active-card-ref-matches-active-room",
        `persisted active_card_ref ${snap.persistedActiveCardRefDecisionId} belongs to ${String(snap.persistedActiveCardRefRoomId)}, but active room is ${snap.activeRoomId}`,
      );
      if (
        snap.persistedActiveCardRefSeq !== undefined &&
        snap.latestCardSeqAtOrBeforeWatermark !== undefined
      ) {
        assert(
          snap.persistedActiveCardRefSeq ===
            snap.latestCardSeqAtOrBeforeWatermark,
          "no-superseded-active-card-ref-after-watermark",
          `superseded active_card_ref ${snap.persistedActiveCardRefDecisionId} (seq ${String(snap.persistedActiveCardRefSeq)}) remained after advancing past higher card seq ${String(snap.latestCardSeqAtOrBeforeWatermark)}`,
        );
      }
      assert(
        snap.persistedPendingCardDecisionId ===
          snap.persistedActiveCardRefDecisionId,
        "active-card-ref-matches-pending-card",
        `persisted active_card_ref (${snap.persistedActiveCardRefDecisionId}) diverged from persisted pending_card (${String(snap.persistedPendingCardDecisionId)})`,
      );
    }

    if (
      snap.persistedQuestionWalDecisionId !== undefined &&
      snap.persistedQuestionWalRoomSeq !== undefined &&
      snap.persistedPendingCardDecisionId !== undefined &&
      snap.persistedPendingCardSeq !== undefined &&
      snap.persistedPendingCardDecisionId !==
        snap.persistedQuestionWalDecisionId
    ) {
      assert(
        snap.persistedPendingCardSeq >= snap.persistedQuestionWalRoomSeq,
        "no-stale-pending-card-behind-question-wal",
        `stale pending card ${snap.persistedPendingCardDecisionId} (seq ${String(snap.persistedPendingCardSeq)}) remained behind newer question WAL ${snap.persistedQuestionWalDecisionId} (seq ${String(snap.persistedQuestionWalRoomSeq)})`,
      );
    }

    assert(
      snap.c1GhostClickAcceptedCount === 0,
      "no-c1-ghost-click-after-double-cold-start",
      `stale C1 callback was accepted ${String(snap.c1GhostClickAcceptedCount)} time(s) after C2 WAL double cold start`,
    );

    assert(
      snap.persistedOutboundRoomId === snap.activeRoomId,
      "persisted-outbound-room-matches-active",
      `persisted outbound_room_id (${String(snap.persistedOutboundRoomId)}) did not converge to active room (${snap.activeRoomId})`,
    );
  },
});
