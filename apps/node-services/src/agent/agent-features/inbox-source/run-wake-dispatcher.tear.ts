import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import { encodeExecutionContextRef } from "../../executor/context-ref.js";
import { RunWakeDispatcher } from "./run-wake-dispatcher.js";
import type { RunWakeKind, RunWakeTargetHandle } from "./types.js";

type Act =
  | { op: "wake"; ctx: "c1" | "c2"; kind: RunWakeKind }
  | { op: "register"; ctx: "c1" | "c2" }
  | { op: "unregister"; ctx: "c1" | "c2" }
  | { op: "advance"; ms: number }
  | { op: "scanNow" };

interface Reply {
  op: string;
  detail?: string;
}

interface Snap {
  readonly freshWakeDropped: boolean;
  readonly deliveredC1: number;
  readonly deliveredC2: number;
  readonly activeTargets: number;
}
const REFS = {
  c1: { kind: "meta" as const, agentId: "a1", roomId: "r1" },
  c2: { kind: "meta" as const, agentId: "a2", roomId: "r2" },
};
const KEYS = {
  c1: encodeExecutionContextRef(REFS.c1),
  c2: encodeExecutionContextRef(REFS.c2),
};

class WakeHarness {
  readonly dispatcher: RunWakeDispatcher;
  nowMs = 1_000;
  readonly handles = new Map<"c1" | "c2", RunWakeTargetHandle>();
  readonly delivered: Record<"c1" | "c2", RunWakeKind[]> = { c1: [], c2: [] };
  // Minimal non-shadow tracking: timestamp of the MOST RECENT early wake per (ctx, kind)
  // while unregistered. If a wake arrived < 30_000ms ago, registering MUST deliver it!
  readonly recentEarlyWakeAt = new Map<string, number>();
  freshWakeDropped = false;

  constructor() {
    this.dispatcher = new RunWakeDispatcher({
      claimContext: async () => undefined,
      listWaitingContexts: async () => [],
      logger: { log: () => undefined } as never,
      now: () => this.nowMs,
      random: () => 0,
    });
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "wake": {
        const key = KEYS[a.ctx];
        if (!this.handles.has(a.ctx)) {
          this.recentEarlyWakeAt.set(`${a.ctx}:${a.kind}`, this.nowMs);
        }
        this.dispatcher.wake(key, a.kind);
        await Promise.resolve();
        return { op: "wake", detail: `${a.ctx}:${a.kind}` };
      }
      case "register": {
        if (this.handles.has(a.ctx)) {
          return { op: "register", detail: "already-registered" };
        }
        const receivedNow: RunWakeKind[] = [];
        const handle = this.dispatcher.registerTarget({
          ref: REFS[a.ctx],
          wake: (kind) => {
            receivedNow.push(kind);
            this.delivered[a.ctx].push(kind);
          },
        });
        this.handles.set(a.ctx, handle);
        for (const kind of ["queued", "steered"] as const) {
          const sentAt = this.recentEarlyWakeAt.get(`${a.ctx}:${kind}`);
          if (
            sentAt !== undefined &&
            this.nowMs - sentAt < 30_000 &&
            !receivedNow.includes(kind)
          ) {
            this.freshWakeDropped = true;
          }
          this.recentEarlyWakeAt.delete(`${a.ctx}:${kind}`);
        }
        return {
          op: "register",
          detail: `${a.ctx}:got=${receivedNow.join(",")}`,
        };
      }
      case "unregister": {
        const h = this.handles.get(a.ctx);
        if (!h) return { op: "unregister", detail: "none" };
        h.stop();
        this.handles.delete(a.ctx);
        return { op: "unregister", detail: a.ctx };
      }
      case "advance": {
        this.nowMs += a.ms;
        return { op: "advance", detail: `+${a.ms}` };
      }
      case "scanNow": {
        await this.dispatcher.scanNow();
        return { op: "scanNow" };
      }
    }
  }

  observe(): Snap {
    return {
      freshWakeDropped: this.freshWakeDropped,
      deliveredC1: this.delivered.c1.length,
      deliveredC2: this.delivered.c2.length,
      activeTargets: this.handles.size,
    };
  }

  close(): void {
    this.dispatcher.close();
  }
}

const wakeHost = host<WakeHarness, Act, Reply, Snap>({
  open: () => new WakeHarness(),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { wd: typeof wakeHost }>({
  id: "run-wake-dispatcher",
  maxSteps: 10,
  hosts: { wd: wakeHost },
  choices(): Choice<Act>[] {
    return [
      choice({ op: "wake", ctx: "c1", kind: "queued" }, 3),
      choice({ op: "wake", ctx: "c1", kind: "steered" }, 3),
      choice({ op: "wake", ctx: "c2", kind: "queued" }),
      choice({ op: "register", ctx: "c1" }, 3),
      choice({ op: "unregister", ctx: "c1" }, 2),
      choice({ op: "advance", ms: 20_000 }, 3),
      choice({ op: "scanNow" }),
    ];
  },
  act(w, a) {
    w.hosts.wd.send(a);
  },
  check(w) {
    const s = w.snapshots.wd;
    assert(
      !s.freshWakeDropped,
      "fresh-early-wake-not-dropped-within-ttl",
      "an early wake received < 30s ago was silently purged before registerTarget()",
    );
    expect(s.activeTargets >= 0, "targets-non-negative").toEqual(true);
  },
});
