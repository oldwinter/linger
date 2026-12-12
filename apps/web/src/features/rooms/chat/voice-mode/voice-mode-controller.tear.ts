import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import {
  VoiceModeController,
  VoiceModeReopen,
  type VoiceModeConnection,
  type VoiceModeEvent,
} from "./voice-mode-controller";

type Act =
  | { op: "start" }
  | { op: "pause" }
  | { op: "commit" }
  | { op: "retry" }
  | { op: "setMuted"; muted: boolean }
  | { op: "resolveOpen"; openId: number }
  | { op: "rejectOpen"; openId: number; recoverable: boolean }
  | { op: "resolveClose"; connId: number }
  | { op: "rejectClose"; connId: number }
  | { op: "emitTurn"; connId: number; text: string; endOffsetMs: number }
  | { op: "emitSpeech"; connId: number; text: string; endOffsetMs: number }
  | { op: "emitPartial"; connId: number; text: string; endOffsetMs: number }
  | { op: "connFail"; connId: number; recoverable: boolean }
  | { op: "resolveSend"; sendId: number }
  | { op: "rejectSend"; sendId: number }
  | { op: "advance"; ms: number };

interface Reply {
  op: string;
  detail?: string;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingOpen {
  readonly id: number;
  readonly receive: (ev: VoiceModeEvent) => void;
  readonly fail: (err: unknown) => void;
  readonly deferred: Deferred<VoiceModeConnection>;
  settled: boolean;
}

interface FakeConn {
  readonly id: number;
  readonly receive: (ev: VoiceModeEvent) => void;
  readonly fail: (err: unknown) => void;
  closeCalled: boolean;
  closeFinished: boolean;
  pendingClose?: Deferred<void>;
  readonly api: VoiceModeConnection;
}

interface PendingSend {
  readonly id: number;
  readonly turnId: string;
  readonly text: string;
  readonly deferred: Deferred<void>;
  settled: boolean;
}
interface Snap {
  readonly status: string;
  readonly hasError: boolean;
  readonly sending: boolean;
  readonly flushing: boolean;
  readonly pendingOpens: number;
  readonly pendingCloses: number;
  readonly pendingSends: number;
  readonly unclosedConns: number;
  readonly openCalls: number;
  readonly maxConcurrentSends: number;
  readonly duplicateSucceededTurnSend: boolean;
  readonly deliveredCount: number;
  readonly heardCount: number;
}

class VoiceModeHarness {
  readonly controller: VoiceModeController;
  nextOpenId = 1;
  nextConnId = 1;
  nextSendId = 1;
  nextTurnSeq = 1;
  readonly opens: PendingOpen[] = [];
  readonly conns: FakeConn[] = [];
  readonly sends: PendingSend[] = [];
  activeSendCount = 0;
  maxConcurrentSends = 0;
  readonly succeededTurnIds = new Set<string>();
  duplicateSucceededTurnSend = false;

  constructor() {
    this.controller = new VoiceModeController({
      open: (receive, fail) => {
        const deferred = createDeferred<VoiceModeConnection>();
        this.opens.push({
          id: this.nextOpenId++,
          receive,
          fail,
          deferred,
          settled: false,
        });
        return deferred.promise;
      },
      send: (turn) => {
        if (this.succeededTurnIds.has(turn.id)) {
          this.duplicateSucceededTurnSend = true;
        }
        const deferred = createDeferred<void>();
        const pending: PendingSend = {
          id: this.nextSendId++,
          turnId: turn.id,
          text: turn.text,
          deferred,
          settled: false,
        };
        this.sends.push(pending);
        this.activeSendCount += 1;
        if (this.activeSendCount > this.maxConcurrentSends) {
          this.maxConcurrentSends = this.activeSendCount;
        }
        return deferred.promise.finally(() => {
          this.activeSendCount -= 1;
        });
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
      case "start": {
        void this.controller.start();
        await this.settle();
        return { op: "start", detail: this.controller.getState().status };
      }
      case "pause": {
        void this.controller.pause();
        await this.settle();
        return { op: "pause", detail: this.controller.getState().status };
      }
      case "commit": {
        void this.controller.commit();
        await this.settle();
        return { op: "commit" };
      }
      case "retry": {
        void this.controller.retry();
        await this.settle();
        return { op: "retry" };
      }
      case "setMuted": {
        void this.controller.setMuted(a.muted).catch(() => undefined);
        await this.settle();
        return { op: "setMuted" };
      }
      case "resolveOpen": {
        const item = this.opens.find((o) => o.id === a.openId && !o.settled);
        if (!item) return { op: "resolveOpen", detail: "missing" };
        item.settled = true;
        const connId = this.nextConnId++;
        const conn: FakeConn = {
          id: connId,
          receive: item.receive,
          fail: item.fail,
          closeCalled: false,
          closeFinished: false,
          api: {
            commit: async () => undefined,
            close: () => {
              conn.closeCalled = true;
              if (!conn.pendingClose) {
                conn.pendingClose = createDeferred<void>();
              }
              return conn.pendingClose.promise;
            },
            setMuted: async () => undefined,
          },
        };
        this.conns.push(conn);
        item.deferred.resolve(conn.api);
        await this.settle();
        return { op: "resolveOpen", detail: `conn-${connId}` };
      }
      case "rejectOpen": {
        const item = this.opens.find((o) => o.id === a.openId && !o.settled);
        if (!item) return { op: "rejectOpen", detail: "missing" };
        item.settled = true;
        item.deferred.reject(
          a.recoverable
            ? new VoiceModeReopen("reopen")
            : new Error("fatal open"),
        );
        await this.settle();
        return { op: "rejectOpen" };
      }
      case "resolveClose": {
        const conn = this.conns.find(
          (c) => c.id === a.connId && c.pendingClose && !c.closeFinished,
        );
        if (!conn || !conn.pendingClose) {
          return { op: "resolveClose", detail: "missing" };
        }
        conn.closeFinished = true;
        conn.pendingClose.resolve();
        await this.settle();
        return { op: "resolveClose" };
      }
      case "rejectClose": {
        const conn = this.conns.find(
          (c) => c.id === a.connId && c.pendingClose && !c.closeFinished,
        );
        if (!conn || !conn.pendingClose) {
          return { op: "rejectClose", detail: "missing" };
        }
        conn.closeFinished = true;
        conn.pendingClose.reject(new Error("close failed"));
        await this.settle();
        return { op: "rejectClose" };
      }
      case "emitTurn": {
        const conn = this.conns.find((c) => c.id === a.connId);
        if (conn) {
          const id = `t-${this.nextTurnSeq++}`;
          conn.receive({
            kind: "turn",
            id,
            text: a.text,
            endOffsetMs: a.endOffsetMs,
          });
        }
        await this.settle();
        return { op: "emitTurn" };
      }
      case "emitSpeech": {
        const conn = this.conns.find((c) => c.id === a.connId);
        if (conn) {
          const id = `s-${this.nextTurnSeq++}`;
          conn.receive({
            kind: "speech",
            id,
            text: a.text,
            endOffsetMs: a.endOffsetMs,
          });
        }
        await this.settle();
        return { op: "emitSpeech" };
      }
      case "emitPartial": {
        const conn = this.conns.find((c) => c.id === a.connId);
        if (conn) {
          conn.receive({
            kind: "partial",
            text: a.text,
            endOffsetMs: a.endOffsetMs,
          });
        }
        await this.settle();
        return { op: "emitPartial" };
      }
      case "connFail": {
        const conn = this.conns.find((c) => c.id === a.connId);
        if (conn) {
          conn.fail(
            a.recoverable
              ? new VoiceModeReopen("reopen")
              : new Error("fatal conn"),
          );
        }
        await this.settle();
        return { op: "connFail" };
      }
      case "resolveSend": {
        const item = this.sends.find((s) => s.id === a.sendId && !s.settled);
        if (!item) return { op: "resolveSend", detail: "missing" };
        item.settled = true;
        this.succeededTurnIds.add(item.turnId);
        item.deferred.resolve();
        await this.settle();
        return { op: "resolveSend" };
      }
      case "rejectSend": {
        const item = this.sends.find((s) => s.id === a.sendId && !s.settled);
        if (!item) return { op: "rejectSend", detail: "missing" };
        item.settled = true;
        item.deferred.reject(new Error("send failed"));
        await this.settle();
        return { op: "rejectSend" };
      }
      case "advance": {
        return { op: "advance" };
      }
    }
  }

  observe(): Snap {
    const st = this.controller.getState();
    return {
      status: st.status,
      hasError: Boolean(st.error),
      sending: st.sending,
      flushing: st.flushing,
      pendingOpens: this.opens.filter((o) => !o.settled).length,
      pendingCloses: this.conns.filter(
        (c) => c.pendingClose && !c.closeFinished,
      ).length,
      pendingSends: this.sends.filter((s) => !s.settled).length,
      unclosedConns: this.conns.filter((c) => !c.closeCalled).length,
      openCalls: this.opens.length,
      maxConcurrentSends: this.maxConcurrentSends,
      duplicateSucceededTurnSend: this.duplicateSucceededTurnSend,
      deliveredCount: this.succeededTurnIds.size,
      heardCount: st.heardTurns?.length ?? 0,
    };
  }

  close(): void {
    for (const o of this.opens) {
      if (!o.settled) {
        o.settled = true;
        o.deferred.reject(new Error("teardown"));
      }
    }
    for (const c of this.conns) {
      if (c.pendingClose && !c.closeFinished) {
        c.closeFinished = true;
        c.pendingClose.resolve();
      }
    }
    for (const s of this.sends) {
      if (!s.settled) {
        s.settled = true;
        s.deferred.resolve();
      }
    }
  }
}

const vmHost = host<VoiceModeHarness, Act, Reply, Snap>({
  clock: "virtual",
  open: () => new VoiceModeHarness(),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

interface State {
  desired: "idle" | "listening" | "paused";
}

export default test<Act, State, { vm: typeof vmHost }>({
  id: "voice-mode-controller",
  maxSteps: 14,
  hosts: { vm: vmHost },
  state: () => ({ desired: "idle" }),
  choices(w): Choice<Act>[] {
    const app = w.apps.vm;
    const out: Choice<Act>[] = [
      choice({ op: "start" }, 3),
      choice({ op: "pause" }, 3),
      choice({ op: "commit" }),
      choice({ op: "retry" }),
      choice({ op: "setMuted", muted: true }),
      choice({ op: "advance", ms: 200 }, 2),
    ];
    for (const o of app.opens) {
      if (!o.settled) {
        out.push(choice({ op: "resolveOpen", openId: o.id }, 3));
        out.push(choice({ op: "rejectOpen", openId: o.id, recoverable: true }));
        out.push(
          choice({ op: "rejectOpen", openId: o.id, recoverable: false }),
        );
      }
    }
    for (const c of app.conns) {
      if (c.pendingClose && !c.closeFinished) {
        out.push(choice({ op: "resolveClose", connId: c.id }, 3));
        out.push(choice({ op: "rejectClose", connId: c.id }));
      }
      if (!c.closeFinished) {
        out.push(
          choice(
            { op: "emitTurn", connId: c.id, text: "hello", endOffsetMs: 100 },
            2,
          ),
        );
        out.push(
          choice({
            op: "emitSpeech",
            connId: c.id,
            text: "hi",
            endOffsetMs: 50,
          }),
        );
        out.push(choice({ op: "connFail", connId: c.id, recoverable: true }));
      }
    }
    for (const s of app.sends) {
      if (!s.settled) {
        out.push(choice({ op: "resolveSend", sendId: s.id }, 3));
        out.push(choice({ op: "rejectSend", sendId: s.id }));
      }
    }
    return out;
  },
  act(w, a) {
    if (a.op === "advance") {
      w.env.advance(a.ms);
      return;
    }
    if (a.op === "start") w.state.desired = "listening";
    if (a.op === "pause") w.state.desired = "paused";
    w.hosts.vm.send(a);
  },
  check(w) {
    const s = w.snapshots.vm;
    assert(
      s.maxConcurrentSends <= 1,
      "single-concurrent-send",
      `maxConcurrentSends=${s.maxConcurrentSends}`,
    );
    assert(!s.duplicateSucceededTurnSend, "no-duplicate-turn-send");
    if (
      s.status === "paused" &&
      s.pendingOpens === 0 &&
      s.pendingCloses === 0
    ) {
      expect(s.unclosedConns, "no-leaked-connection-when-paused").toEqual(0);
      assert(
        w.state.desired !== "listening",
        "start-after-pause-not-lost",
        "status settled to paused even though start() was called after pause()",
      );
    }
    if (s.status === "error" && s.pendingOpens === 0 && s.pendingCloses === 0) {
      expect(s.unclosedConns, "no-leaked-connection-on-error").toEqual(0);
    }
  },
});
