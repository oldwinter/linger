import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import type { EventSourceLike } from "./event-stream";
import {
  createTeamHubEventTransport,
  type RoomRealtimeStatus,
  type TeamHubEventSignal,
  type TeamHubEventTransport,
} from "./event-transport";

type RoomId = "r1" | "r2";

type Act =
  | { op: "subscribeRoom"; roomId: RoomId; initialCursor: number }
  | { op: "unsubscribeRoom"; subId: number }
  | { op: "subscribeSignal" }
  | { op: "unsubscribeSignal"; sigId: number }
  | { op: "serverPublish"; roomId: RoomId }
  | { op: "streamDeliverNext"; sourceId: number; roomId: RoomId }
  | { op: "streamResync"; sourceId: number }
  | { op: "streamError"; sourceId: number }
  | { op: "setOnline"; online: boolean }
  | { op: "advance"; ms: number };

interface Reply {
  op: string;
  detail?: string;
}

interface FakeEventSource extends EventSourceLike {
  readonly id: number;
  readonly url: string;
  readonly cursors: Map<string, number>;
  readonly sentSeq: Map<string, number>;
  readonly listeners: Map<string, Array<(ev: MessageEvent) => void>>;
  closed: boolean;
  resynced: boolean;
  emit(type: string, data?: string): void;
}

interface RoomSub {
  readonly id: number;
  readonly roomId: RoomId;
  lastApplied: number;
  status?: RoomRealtimeStatus;
  unsubscribed: boolean;
  readonly unsubscribe: () => void;
}

interface SigSub {
  readonly id: number;
  unsubscribed: boolean;
  readonly unsubscribe: () => void;
}

interface Snap {
  readonly activeRoomSubs: number;
  readonly activeSigSubs: number;
  readonly openSources: number;
  readonly sequenceGapError: string | null;
  readonly outOfOrderApply: boolean;
  readonly connectedWhileBehindServer: boolean;
  readonly maxOpenSources: number;
}

class EventTransportHarness {
  readonly transport: TeamHubEventTransport;
  readonly sources: FakeEventSource[] = [];
  readonly roomSubs: RoomSub[] = [];
  readonly sigSubs: SigSub[] = [];
  readonly signals: TeamHubEventSignal[] = [];
  readonly serverSeq = new Map<RoomId, number>([
    ["r1", 2],
    ["r2", 2],
  ]);
  nextSourceId = 1;
  nextSubId = 1;
  nextSigId = 1;
  online = true;
  readonly onlineListeners = new Set<() => void>();
  sequenceGapError: string | null = null;
  outOfOrderApply = false;
  connectedWhileBehindServer = false;
  maxOpenSources = 0;

  constructor(private readonly advanceClock: (ms: number) => void) {
    this.transport = createTeamHubEventTransport({
      baseUrl: "http://teamhub.test",
      random: () => 0,
      reconnectDelayMs: 100,
      maximumReconnectDelayMs: 400,
      network: {
        isOnline: () => this.online,
        subscribeOnline: (listener) => {
          this.onlineListeners.add(listener);
          return () => this.onlineListeners.delete(listener);
        },
      },
      eventSourceFactory: (url) => {
        const parsed = new URL(url);
        const cursors = new Map<string, number>();
        const sentSeq = new Map<string, number>();
        for (const raw of parsed.searchParams.getAll("room")) {
          const [roomId, seqText] = raw.split(":");
          const seq = Number(seqText);
          if (roomId && Number.isFinite(seq)) {
            cursors.set(roomId, seq);
            sentSeq.set(roomId, seq);
          }
        }
        const listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
        const source: FakeEventSource = {
          id: this.nextSourceId++,
          url,
          cursors,
          sentSeq,
          listeners,
          closed: false,
          resynced: false,
          addEventListener(type, listener) {
            const list = listeners.get(type) ?? [];
            list.push(listener);
            listeners.set(type, list);
          },
          close() {
            source.closed = true;
          },
          emit(type, data) {
            if (source.closed) return;
            for (const fn of [...(listeners.get(type) ?? [])]) {
              fn({ data } as MessageEvent);
            }
          },
        };
        this.sources.push(source);
        const openNow = this.sources.filter((s) => !s.closed).length;
        if (openNow > this.maxOpenSources) this.maxOpenSources = openNow;
        return source;
      },
    });
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "subscribeRoom": {
        const id = this.nextSubId++;
        const sub: RoomSub = {
          id,
          roomId: a.roomId,
          lastApplied: a.initialCursor,
          unsubscribed: false,
          unsubscribe: () => undefined,
        };
        const unsub = this.transport.subscribeRoom({
          roomId: a.roomId,
          getLastAppliedRoomSeq: () => sub.lastApplied,
          applyEvent: (ev) => {
            if (ev.room_seq !== sub.lastApplied + 1) {
              this.outOfOrderApply = true;
            }
            sub.lastApplied = ev.room_seq;
          },
          onRoomInvalidated: () => undefined,
          onStatusChange: (status) => {
            sub.status = status;
            const head = this.serverSeq.get(a.roomId) ?? 0;
            if (status === "connected" && sub.lastApplied < head) {
              this.connectedWhileBehindServer = true;
            }
          },
          onError: (err) => {
            if (err.message.includes("sequence gap")) {
              this.sequenceGapError = err.message;
            }
          },
        });
        (sub as { unsubscribe: () => void }).unsubscribe = unsub;
        this.roomSubs.push(sub);
        await this.settle();
        return { op: "subscribeRoom", detail: `sub-${id}` };
      }

      case "unsubscribeRoom": {
        const sub = this.roomSubs.find(
          (s) => s.id === a.subId && !s.unsubscribed,
        );
        if (!sub) return { op: "unsubscribeRoom", detail: "missing" };
        sub.unsubscribed = true;
        sub.unsubscribe();
        await this.settle();
        return { op: "unsubscribeRoom" };
      }

      case "subscribeSignal": {
        const id = this.nextSigId++;
        const unsub = this.transport.subscribeSignals((sig) => {
          this.signals.push(sig);
        });
        this.sigSubs.push({ id, unsubscribed: false, unsubscribe: unsub });
        await this.settle();
        return { op: "subscribeSignal", detail: `sig-${id}` };
      }

      case "unsubscribeSignal": {
        const sub = this.sigSubs.find(
          (s) => s.id === a.sigId && !s.unsubscribed,
        );
        if (!sub) return { op: "unsubscribeSignal", detail: "missing" };
        sub.unsubscribed = true;
        sub.unsubscribe();
        await this.settle();
        return { op: "unsubscribeSignal" };
      }

      case "serverPublish": {
        const next = (this.serverSeq.get(a.roomId) ?? 0) + 1;
        this.serverSeq.set(a.roomId, next);
        return { op: "serverPublish", detail: `${a.roomId}@${next}` };
      }

      case "streamDeliverNext": {
        const src = this.sources.find((s) => s.id === a.sourceId && !s.closed);
        if (!src || !src.cursors.has(a.roomId)) {
          return { op: "streamDeliverNext", detail: "skip" };
        }
        const cur = src.sentSeq.get(a.roomId) ?? 0;
        const head = this.serverSeq.get(a.roomId) ?? 0;
        if (cur >= head)
          return { op: "streamDeliverNext", detail: "caught-up" };
        const nextSeq = cur + 1;
        src.sentSeq.set(a.roomId, nextSeq);
        src.emit(
          "room.event",
          JSON.stringify({
            id: `ev-${a.roomId}-${nextSeq}`,
            room_id: a.roomId,
            room_seq: nextSeq,
            type: "message.created",
            payload: {},
            created_at: "2026-06-10T00:00:00Z",
          }),
        );
        await this.settle();
        return { op: "streamDeliverNext", detail: `${a.roomId}:${nextSeq}` };
      }

      case "streamResync": {
        const src = this.sources.find((s) => s.id === a.sourceId && !s.closed);
        if (!src) return { op: "streamResync", detail: "skip" };
        // An honest TeamHub server replays all events up to current head BEFORE
        // sending stream.resync.
        for (const [roomId, cur] of src.sentSeq.entries()) {
          const head = this.serverSeq.get(roomId as RoomId) ?? 0;
          for (let seq = cur + 1; seq <= head; seq += 1) {
            src.sentSeq.set(roomId, seq);
            src.emit(
              "room.event",
              JSON.stringify({
                id: `ev-${roomId}-${seq}`,
                room_id: roomId,
                room_seq: seq,
                type: "message.created",
                payload: {},
                created_at: "2026-06-10T00:00:00Z",
              }),
            );
          }
        }
        src.resynced = true;
        src.emit("stream.resync", JSON.stringify({}));
        await this.settle();
        return { op: "streamResync" };
      }

      case "streamError": {
        const src = this.sources.find((s) => s.id === a.sourceId && !s.closed);
        if (!src) return { op: "streamError", detail: "skip" };
        src.emit("error");
        await this.settle();
        return { op: "streamError" };
      }

      case "setOnline": {
        this.online = a.online;
        if (a.online) {
          for (const fn of [...this.onlineListeners]) fn();
        }
        await this.settle();
        return { op: "setOnline", detail: String(a.online) };
      }

      case "advance": {
        this.advanceClock(a.ms);
        await this.settle();
        return { op: "advance" };
      }
    }
  }

  observe(): Snap {
    return {
      activeRoomSubs: this.roomSubs.filter((s) => !s.unsubscribed).length,
      activeSigSubs: this.sigSubs.filter((s) => !s.unsubscribed).length,
      openSources: this.sources.filter((s) => !s.closed).length,
      sequenceGapError: this.sequenceGapError,
      outOfOrderApply: this.outOfOrderApply,
      connectedWhileBehindServer: this.connectedWhileBehindServer,
      maxOpenSources: this.maxOpenSources,
    };
  }

  close(): void {
    for (const s of this.roomSubs) {
      if (!s.unsubscribed) {
        s.unsubscribed = true;
        s.unsubscribe();
      }
    }
    for (const s of this.sigSubs) {
      if (!s.unsubscribed) {
        s.unsubscribed = true;
        s.unsubscribe();
      }
    }
  }
}

const transportHost = host<EventTransportHarness, Act, Reply, Snap>({
  clock: "virtual",
  open: (ctx) =>
    new EventTransportHarness((ms) => {
      void ctx.clock!.advanceMs(ms);
    }),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { et: typeof transportHost }>({
  id: "teamhub-event-transport",
  maxSteps: 14,
  hosts: { et: transportHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.et;
    const out: Choice<Act>[] = [
      choice({ op: "subscribeRoom", roomId: "r1", initialCursor: 2 }, 3),
      choice({ op: "subscribeRoom", roomId: "r1", initialCursor: 0 }, 3),
      choice({ op: "subscribeRoom", roomId: "r2", initialCursor: 2 }, 2),
      choice({ op: "subscribeSignal" }),
      choice({ op: "serverPublish", roomId: "r1" }, 3),
      choice({ op: "serverPublish", roomId: "r2" }),
      choice({ op: "setOnline", online: false }),
      choice({ op: "setOnline", online: true }),
      choice({ op: "advance", ms: 200 }),
    ];
    for (const sub of app.roomSubs) {
      if (!sub.unsubscribed) {
        out.push(choice({ op: "unsubscribeRoom", subId: sub.id }, 2));
      }
    }
    for (const sig of app.sigSubs) {
      if (!sig.unsubscribed) {
        out.push(choice({ op: "unsubscribeSignal", sigId: sig.id }));
      }
    }
    for (const src of app.sources) {
      if (!src.closed) {
        if (src.cursors.has("r1")) {
          out.push(
            choice(
              { op: "streamDeliverNext", sourceId: src.id, roomId: "r1" },
              3,
            ),
          );
        }
        if (src.cursors.has("r2")) {
          out.push(
            choice(
              { op: "streamDeliverNext", sourceId: src.id, roomId: "r2" },
              2,
            ),
          );
        }
        out.push(choice({ op: "streamResync", sourceId: src.id }, 3));
        out.push(choice({ op: "streamError", sourceId: src.id }));
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.et.send(a);
  },
  check(w) {
    const s = w.snapshots.et;
    expect(s.sequenceGapError, "no-spurious-sequence-gap").toEqual(null);
    assert(!s.outOfOrderApply, "room-events-applied-in-order");
    assert(
      !s.connectedWhileBehindServer,
      "connected-status-only-when-caught-up",
      "subscriber was marked connected while its lastAppliedRoomSeq was still behind server head",
    );
    if (s.activeRoomSubs === 0 && s.activeSigSubs === 0) {
      expect(s.openSources, "no-open-sources-when-idle").toEqual(0);
    }
  },
});
