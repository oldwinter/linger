import { createJsonLogger } from "@linger/service-kit/node";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";

import type {
  AdapterRunContext,
  ChannelAdapter,
  OutboundChannelMessage,
} from "./adapter.js";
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
  | { readonly op: "restart" };

interface ActionReply {
  readonly ok: boolean;
  readonly error?: string;
}

interface DecisionRecord {
  readonly id: string;
  readonly roomId: RoomId;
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
  readonly persistedPendingCardDecisionId: string | undefined;
  readonly persistedPendingCardRoomId: RoomId | undefined;
  readonly persistedPendingCardClosed: boolean;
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
  nextDecisionSeq: number;
  nextInboundSeq: number;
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
          adapter_state: {},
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
        // Mirrors TeamHub's SQL UpdateIMChannelRuntimeState strict cross-room CAS.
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
            const curId =
              typeof app.persistedPendingCard?.decisionId === "string"
                ? app.persistedPendingCard.decisionId
                : undefined;
            if (!targetId || curId === targetId) {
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

function createFakeAdapter(app: SupervisorApp): ChannelAdapter {
  return {
    provider: "wechat",
    capabilities: { maxTextChars: 1000, supportsTyping: false },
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
    nextDecisionSeq: 0,
    nextInboundSeq: 0,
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
    if (actions.some((a) => a.op === "restart")) {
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
    const duplicateDeliveries = [...app.deliveredCounts.entries()]
      .filter(([, count]) => count > 1)
      .map(([id, count]) => `${id}x${String(count)}`)
      .sort();
    return {
      activeRoomId: app.activeRoomId,
      persistedOutboundRoomId: app.persistedOutboundRoomId,
      persistedOutboundSeq: app.persistedOutboundSeq,
      persistedPendingCardDecisionId: pendingDecisionId,
      persistedPendingCardRoomId: pendingDecision?.roomId,
      persistedPendingCardClosed:
        pendingDecision !== undefined && pendingDecision.status !== "pending",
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

    assert(
      snap.persistedOutboundRoomId === snap.activeRoomId,
      "persisted-outbound-room-matches-active",
      `persisted outbound_room_id (${String(snap.persistedOutboundRoomId)}) did not converge to active room (${snap.activeRoomId})`,
    );
  },
});
