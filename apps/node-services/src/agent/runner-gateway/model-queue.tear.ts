import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";

import {
  INTERACTIVE_PRIORITY,
  RunPriority,
  type ModelLease,
} from "../../model-tasks.js";
import type { ConcurrencyRange, ModelSignal } from "./adaptive-limit.js";
import { ModelQueue, type ModelEndpoint } from "./model-queue.js";

type WorkKind = "chat" | "task" | "memory";
type BatchKey = "b1" | "b2";
type ChainId = "c1" | "c2";
type Mode = "latency" | "batch_tps" | "pinned" | "passthrough";

type Act =
  | {
      op: "acquire";
      kind: WorkKind;
      batchKey?: BatchKey;
      chainId?: ChainId;
      dynamicPriority?: boolean;
    }
  | { op: "release"; id: number; outcome: "completed" | "failed" | "cancelled" }
  | { op: "suspend"; id: number }
  | { op: "resume"; id: number }
  | { op: "abortResume"; id: number }
  | { op: "borrow"; id: number }
  | { op: "releaseBorrow"; borrowId: number }
  | { op: "abortWaiter"; id: number }
  | { op: "abortChain"; chainId: ChainId }
  | { op: "raisePriority"; id: number }
  | {
      op: "observeLatency";
      source: "call" | "run";
      latencyMs: number;
      outputTokens: number;
      batchKey?: BatchKey;
      deferDrain: boolean;
    }
  | { op: "observeOverload"; reason: "transient" | "rate_limit" }
  | { op: "switchMode"; mode: Mode; quietMs: number }
  | { op: "rejectWaiters" }
  | { op: "advance"; ms: number };

type Reply =
  | { op: "acquire"; id: number; status: "admitted" | "waiting" | "rejected" }
  | { op: "release"; ok: boolean }
  | { op: "suspend"; ok: boolean }
  | { op: "resume"; status: "resumed" | "waiting" | "rejected" | "noop" }
  | { op: "abortResume"; ok: boolean }
  | { op: "borrow"; borrowId?: number }
  | { op: "releaseBorrow"; ok: boolean }
  | { op: "abortWaiter"; ok: boolean }
  | { op: "abortChain"; ok: boolean }
  | { op: "raisePriority"; ok: boolean }
  | { op: "observeLatency" }
  | { op: "observeOverload" }
  | { op: "switchMode"; mode: Mode; quietMs: number }
  | { op: "rejectWaiters" }
  | { op: "advance" };

interface TrackedWork {
  readonly id: number;
  readonly kind: WorkKind;
  readonly controller: AbortController;
  readonly priorityObj?: RunPriority;
  readonly chainId?: ChainId;
  state: "waiting" | "active" | "suspended" | "released" | "rejected";
  lease?: ModelLease;
  resumeController?: AbortController;
  resumeWaiting: boolean;
  releaseRequested: boolean;
  activeBorrows: number;
}

interface TrackedBorrow {
  readonly borrowId: number;
  readonly workId: number;
  readonly handle: Pick<ModelLease, "release">;
  released: boolean;
}

interface Snap {
  readonly activeTracked: number;
  readonly suspendedTracked: number;
  readonly waitingTracked: number;
  readonly resumeWaitingTracked: number;
  readonly liveBorrows: number;
  readonly leaseSuspendedMismatch: boolean;
  readonly abortedWaiterAdmitted: boolean;
  readonly passthroughWaitViolation: boolean;
  readonly protectedCapViolation: boolean;
  readonly mode: Mode;
  readonly quietMs: number;
  readonly interactiveWaitCallbacks: number;
}

const ENDPOINT: ModelEndpoint = { computerId: "comp-1", runtimeType: "pi" };

const RANGES: Record<Mode, ConcurrencyRange> = {
  latency: { initial: 1, max: 3 },
  batch_tps: { initial: 1, max: 3, strategy: "batch_tps" },
  pinned: { initial: 2, max: 2, pinned: true },
  passthrough: { initial: 0, max: 0, passthrough: true },
};

class QueueHarness {
  readonly queue: ModelQueue;
  readonly nowFn: () => number;
  mode: Mode = "batch_tps";
  quietMs = 0;
  nextWorkId = 1;
  nextBorrowId = 1;
  interactiveWaitCallbacks = 0;
  abortedWaiterAdmitted = false;
  passthroughWaitViolation = false;
  protectedCapViolation = false;
  readonly works: TrackedWork[] = [];
  readonly borrows: TrackedBorrow[] = [];
  readonly chains = new Map<ChainId, AbortController>();

  constructor(nowFn: () => number) {
    this.nowFn = nowFn;
    this.queue = new ModelQueue(
      () => RANGES[this.mode],
      nowFn,
      () => {
        this.interactiveWaitCallbacks += 1;
      },
      undefined,
      () => true,
      () => this.quietMs,
      undefined,
      3,
    );
  }

  private getChain(chainId: ChainId): AbortController {
    let ac = this.chains.get(chainId);
    if (!ac || ac.signal.aborted) {
      ac = new AbortController();
      this.chains.set(chainId, ac);
    }
    return ac;
  }

  private async settleMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "acquire": {
        const id = this.nextWorkId++;
        const controller = new AbortController();
        const basePriority =
          a.kind === "chat" ? 10 : a.kind === "task" ? 12 : 30;
        const priorityObj = a.dynamicPriority
          ? new RunPriority(basePriority)
          : undefined;
        const chainAc = a.chainId ? this.getChain(a.chainId) : undefined;
        const work: TrackedWork = {
          id,
          kind: a.kind,
          controller,
          priorityObj,
          chainId: a.chainId,
          state: "waiting",
          resumeWaiting: false,
          releaseRequested: false,
          activeBorrows: 0,
        };
        this.works.push(work);

        const acquiredInPassthrough = this.mode === "passthrough";
        const activeBefore = this.works.filter(
          (item) => item.state === "active",
        ).length;
        const promise = this.queue.acquire(
          ENDPOINT,
          {
            priority: priorityObj ?? basePriority,
            kind: a.kind,
            key: `work-${id}`,
            botId: "bot-tear",
            ...(a.batchKey ? { batchKey: a.batchKey } : {}),
            ...(chainAc ? { chain: chainAc.signal } : {}),
          },
          controller.signal,
          (ahead) => {
            if (acquiredInPassthrough && ahead > 0) {
              this.passthroughWaitViolation = true;
            }
          },
        );

        void promise.then(
          (lease) => {
            if (controller.signal.aborted) {
              this.abortedWaiterAdmitted = true;
            }
            if (acquiredInPassthrough && (lease.queuedMs ?? 0) > 0) {
              this.passthroughWaitViolation = true;
            }
            work.lease = lease;
            work.state = lease.suspended ? "suspended" : "active";
          },
          () => {
            work.state = "rejected";
          },
        );

        await this.settleMicrotasks();
        const status =
          work.state === "active"
            ? "admitted"
            : work.state === "rejected"
              ? "rejected"
              : "waiting";
        if (
          acquiredInPassthrough &&
          !controller.signal.aborted &&
          !chainAc?.signal.aborted &&
          status !== "admitted"
        ) {
          this.passthroughWaitViolation = true;
        }
        if (
          !acquiredInPassthrough &&
          status === "admitted" &&
          activeBefore >= RANGES[this.mode].max + 2
        ) {
          this.protectedCapViolation = true;
        }
        return { op: "acquire", id, status };
      }

      case "release": {
        const w = this.works.find(
          (item) =>
            item.id === a.id &&
            item.lease &&
            !item.releaseRequested &&
            (item.state === "active" || item.state === "suspended"),
        );
        if (!w || !w.lease) return { op: "release", ok: false };
        w.releaseRequested = true;
        w.resumeWaiting = false;
        w.lease.release({ outcome: a.outcome });
        if (w.activeBorrows === 0) {
          w.state = "released";
        }
        await this.settleMicrotasks();
        return { op: "release", ok: true };
      }

      case "suspend": {
        const w = this.works.find(
          (item) =>
            item.id === a.id &&
            item.lease &&
            !item.releaseRequested &&
            (item.state === "active" || item.state === "suspended"),
        );
        if (!w || !w.lease) return { op: "suspend", ok: false };
        w.lease.suspend();
        w.state = w.lease.suspended ? "suspended" : "active";
        w.resumeWaiting = false;
        await this.settleMicrotasks();
        return { op: "suspend", ok: true };
      }

      case "resume": {
        const w = this.works.find(
          (item) =>
            item.id === a.id &&
            item.lease &&
            !item.releaseRequested &&
            item.state === "suspended",
        );
        if (!w || !w.lease) return { op: "resume", status: "noop" };
        const ac = new AbortController();
        w.resumeController = ac;
        w.resumeWaiting = true;
        let settled: "resumed" | "rejected" | null = null;
        void w.lease.resume(ac.signal).then(
          () => {
            w.resumeWaiting = false;
            if (!w.releaseRequested) {
              w.state = w.lease!.suspended ? "suspended" : "active";
            }
            settled = "resumed";
          },
          () => {
            w.resumeWaiting = false;
            settled = "rejected";
          },
        );
        await this.settleMicrotasks();
        return { op: "resume", status: settled ?? "waiting" };
      }

      case "abortResume": {
        const w = this.works.find(
          (item) =>
            item.id === a.id && item.resumeWaiting && item.resumeController,
        );
        if (!w || !w.resumeController) return { op: "abortResume", ok: false };
        w.resumeController.abort(new Error("resume aborted"));
        await this.settleMicrotasks();
        return { op: "abortResume", ok: true };
      }

      case "borrow": {
        const w = this.works.find(
          (item) =>
            item.id === a.id &&
            item.lease &&
            !item.releaseRequested &&
            (item.state === "active" || item.state === "suspended"),
        );
        if (!w || !w.lease) return { op: "borrow" };
        const handle = w.lease.borrow();
        const borrowId = this.nextBorrowId++;
        w.activeBorrows += 1;
        this.borrows.push({
          borrowId,
          workId: w.id,
          handle,
          released: false,
        });
        return { op: "borrow", borrowId };
      }

      case "releaseBorrow": {
        const b = this.borrows.find(
          (item) => item.borrowId === a.borrowId && !item.released,
        );
        if (!b) return { op: "releaseBorrow", ok: false };
        b.released = true;
        const w = this.works.find((item) => item.id === b.workId);
        if (w) {
          w.activeBorrows -= 1;
          if (w.releaseRequested && w.activeBorrows === 0) {
            w.state = "released";
          }
        }
        b.handle.release({ outcome: "completed" });
        if (
          w &&
          w.lease &&
          !w.releaseRequested &&
          w.state === "active" &&
          w.lease.suspended
        ) {
          w.state = "suspended";
        }
        await this.settleMicrotasks();
        return { op: "releaseBorrow", ok: true };
      }

      case "abortWaiter": {
        const w = this.works.find(
          (item) => item.id === a.id && item.state === "waiting",
        );
        if (!w) return { op: "abortWaiter", ok: false };
        w.controller.abort(new Error("waiter aborted"));
        await this.settleMicrotasks();
        return { op: "abortWaiter", ok: true };
      }

      case "abortChain": {
        const ac = this.chains.get(a.chainId);
        if (!ac || ac.signal.aborted) return { op: "abortChain", ok: false };
        ac.abort(new Error("chain ended"));
        await this.settleMicrotasks();
        return { op: "abortChain", ok: true };
      }

      case "raisePriority": {
        const w = this.works.find(
          (item) =>
            item.id === a.id &&
            item.priorityObj &&
            (item.state === "waiting" || item.resumeWaiting),
        );
        if (!w || !w.priorityObj) return { op: "raisePriority", ok: false };
        w.priorityObj.raise(INTERACTIVE_PRIORITY - 1);
        await this.settleMicrotasks();
        return { op: "raisePriority", ok: true };
      }

      case "observeLatency": {
        const signal: ModelSignal = {
          type: "latency",
          source: a.source,
          latencyMs: a.latencyMs,
          endedMsAgo: 0,
          workTokens: 2_000,
          inputTokens: 500,
          outputTokens: a.outputTokens,
          ...(a.batchKey ? { batchKey: a.batchKey } : {}),
        };
        this.queue.observe(ENDPOINT, signal, { deferDrain: a.deferDrain });
        await this.settleMicrotasks();
        return { op: "observeLatency" };
      }

      case "observeOverload": {
        this.queue.observe(ENDPOINT, { type: "overload", reason: a.reason });
        await this.settleMicrotasks();
        return { op: "observeOverload" };
      }

      case "switchMode": {
        this.mode = a.mode;
        this.quietMs = a.quietMs;
        this.queue.refreshEndpoint(ENDPOINT);
        await this.settleMicrotasks();
        return { op: "switchMode", mode: a.mode, quietMs: a.quietMs };
      }

      case "rejectWaiters": {
        this.queue.rejectWaiters(
          ENDPOINT.computerId,
          new Error("disconnected"),
        );
        await this.settleMicrotasks();
        return { op: "rejectWaiters" };
      }

      case "advance": {
        return { op: "advance" };
      }
    }
  }

  observe(): Snap {
    let activeTracked = 0;
    let suspendedTracked = 0;
    let waitingTracked = 0;
    let resumeWaitingTracked = 0;
    let leaseSuspendedMismatch = false;

    for (const w of this.works) {
      if (w.state === "active") {
        activeTracked += 1;
        if (w.lease && w.lease.suspended) leaseSuspendedMismatch = true;
      } else if (w.state === "suspended") {
        suspendedTracked += 1;
        if (w.lease && !w.lease.suspended) leaseSuspendedMismatch = true;
        if (w.resumeWaiting && !w.resumeController?.signal.aborted) {
          resumeWaitingTracked += 1;
        }
      } else if (w.state === "waiting" && !w.controller.signal.aborted) {
        const chainAc = w.chainId ? this.chains.get(w.chainId) : undefined;
        if (!chainAc?.signal.aborted) {
          waitingTracked += 1;
        }
      }
    }

    const liveBorrows = this.borrows.filter((b) => !b.released).length;

    return {
      activeTracked,
      suspendedTracked,
      waitingTracked,
      resumeWaitingTracked,
      liveBorrows,
      leaseSuspendedMismatch,
      abortedWaiterAdmitted: this.abortedWaiterAdmitted,
      passthroughWaitViolation: this.passthroughWaitViolation,
      protectedCapViolation: this.protectedCapViolation,
      mode: this.mode,
      quietMs: this.quietMs,
      interactiveWaitCallbacks: this.interactiveWaitCallbacks,
    };
  }

  close(): void {
    for (const b of this.borrows) {
      if (!b.released) b.handle.release({ outcome: "cancelled" });
    }
    for (const w of this.works) {
      if (w.lease && !w.releaseRequested) {
        w.lease.release({ outcome: "cancelled" });
      }
      if (w.state === "waiting") {
        w.controller.abort();
      }
    }
    this.queue.rejectWaiters(ENDPOINT.computerId, new Error("close"));
  }
}

const queueHost = host<QueueHarness, Act, Reply, Snap>({
  clock: "virtual",
  open: (ctx) => new QueueHarness(() => ctx.clock!.nowMs()),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, { longAdvanced: boolean }, { q: typeof queueHost }>({
  id: "model-queue",
  maxSteps: 18,
  hosts: { q: queueHost },
  state: () => ({ longAdvanced: false }),
  choices(w): Choice<Act>[] {
    const app = w.apps.q;
    const out: Choice<Act>[] = [
      choice(
        { op: "acquire", kind: "memory", batchKey: "b1", chainId: "c1" },
        3,
      ),
      choice(
        { op: "acquire", kind: "memory", batchKey: "b2", chainId: "c2" },
        2,
      ),
      choice({ op: "acquire", kind: "chat" }, 2),
      choice({ op: "acquire", kind: "task", dynamicPriority: true }, 2),
      choice(
        {
          op: "observeLatency",
          source: "call",
          latencyMs: 200,
          outputTokens: 64,
          batchKey: "b1",
          deferDrain: true,
        },
        2,
      ),
      choice({
        op: "observeLatency",
        source: "call",
        latencyMs: 900,
        outputTokens: 64,
        batchKey: "b1",
        deferDrain: false,
      }),
      choice({ op: "observeOverload", reason: "transient" }),
      choice({ op: "observeOverload", reason: "rate_limit" }),
      choice({ op: "switchMode", mode: "latency", quietMs: 20_000 }),
      choice({ op: "switchMode", mode: "batch_tps", quietMs: 0 }),
      choice({ op: "switchMode", mode: "pinned", quietMs: 0 }),
      choice({ op: "switchMode", mode: "passthrough", quietMs: 0 }),
      choice({ op: "rejectWaiters" }),
      choice({ op: "advance", ms: 6_000 }, 2),
      choice({ op: "advance", ms: 70_000 }, 2),
      choice({ op: "abortChain", chainId: "c1" }),
    ];

    for (const item of app.works) {
      if (item.state === "active" && !item.releaseRequested) {
        out.push(
          choice({ op: "release", id: item.id, outcome: "completed" }, 3),
        );
        out.push(choice({ op: "release", id: item.id, outcome: "cancelled" }));
        out.push(choice({ op: "suspend", id: item.id }, 2));
        out.push(choice({ op: "borrow", id: item.id }));
      }
      if (item.state === "suspended" && !item.releaseRequested) {
        out.push(choice({ op: "resume", id: item.id }, 2));
        out.push(choice({ op: "suspend", id: item.id }));
        out.push(choice({ op: "release", id: item.id, outcome: "completed" }));
      }
      if (item.resumeWaiting) {
        out.push(choice({ op: "abortResume", id: item.id }));
      }
      if (item.state === "waiting") {
        out.push(choice({ op: "abortWaiter", id: item.id }));
        if (item.priorityObj) {
          out.push(choice({ op: "raisePriority", id: item.id }));
        }
      }
    }
    for (const b of app.borrows) {
      if (!b.released) {
        out.push(choice({ op: "releaseBorrow", borrowId: b.borrowId }, 2));
      }
    }
    return out;
  },
  act(w, a) {
    if (a.op === "advance") {
      w.state.longAdvanced = a.ms >= 70_000;
      w.env.advance(a.ms);
      return;
    }
    w.state.longAdvanced = false;
    w.hosts.q.send(a);
  },
  check(w) {
    const s = w.snapshots.q;
    assert(!s.leaseSuspendedMismatch, "lease-suspended-matches-slot-state");
    assert(!s.abortedWaiterAdmitted, "aborted-waiter-never-admitted");
    assert(!s.passthroughWaitViolation, "passthrough-never-waits");
    assert(!s.protectedCapViolation, "protected-never-admits-above-cap");
    if (s.mode === "passthrough") {
      assert(
        s.waitingTracked === 0 && s.resumeWaitingTracked === 0,
        "passthrough-zero-waiters",
        `waiting=${s.waitingTracked} resumeWaiting=${s.resumeWaitingTracked}`,
      );
    }
    if (w.state.longAdvanced && s.activeTracked === 0) {
      assert(
        s.waitingTracked + s.resumeWaitingTracked === 0,
        "no-deadlock-after-cooldown",
        `active=0 after 70s advance but waiting=${s.waitingTracked}, resumeWaiting=${s.resumeWaitingTracked}`,
      );
    }
  },
});
