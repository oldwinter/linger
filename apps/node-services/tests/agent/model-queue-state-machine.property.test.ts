import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  ModelQueue,
  endpointConcurrency,
  type ModelEndpoint,
} from "../../src/agent/runner-gateway/model-queue.js";
import {
  admissionLimit,
  modelCallPolicies,
  runPriorities,
  type ModelLease,
} from "../../src/model-tasks.js";

const ENDPOINT: ModelEndpoint = {
  computerId: "runner-pbt",
  runtimeType: "codex",
};

interface TrackedUnit {
  readonly id: number;
  readonly kind: "chat" | "memory" | "wiki";
  readonly priority: number;
  readonly controller: AbortController;
  state:
    | "waiting"
    | "active"
    | "suspended"
    | "resuming"
    | "released"
    | "aborted";
  lease?: ModelLease;
  borrowHandle?: Pick<ModelLease, "release">;
}

interface QueueModel {
  readonly limit: number;
  readonly units: TrackedUnit[];
  readonly interactiveWaitEvents: Array<{
    readonly priority: number;
    readonly count: number;
  }>;
  nextId: number;
}

interface RealQueueHarness {
  readonly queue: ModelQueue;
  readonly interactiveWaitEvents: Array<{
    readonly priority: number;
    readonly count: number;
  }>;
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe("ModelQueue stateful model-checking invariants (57696b25e)", () => {
  it("preserves capacity, suspend/resume, borrow, cancel, idempotent release, and onInteractiveWait invariants under arbitrary schedules", async () => {
    class AcquireCommand implements fc.AsyncCommand<
      QueueModel,
      RealQueueHarness
    > {
      constructor(readonly kind: "chat" | "memory" | "wiki") {}
      check(model: Readonly<QueueModel>): boolean {
        return model.units.length < 18;
      }
      async run(model: QueueModel, real: RealQueueHarness): Promise<void> {
        const id = ++model.nextId;
        const priority =
          this.kind === "chat"
            ? runPriorities.chat
            : modelCallPolicies[this.kind].priority;
        const controller = new AbortController();
        const unit: TrackedUnit = {
          id,
          kind: this.kind,
          priority,
          controller,
          state: "waiting",
        };
        model.units.push(unit);

        const promise = real.queue.acquire(
          ENDPOINT,
          { priority, kind: this.kind, key: `${this.kind}-${String(id)}` },
          controller.signal,
        );
        void promise.then(
          (lease) => {
            unit.lease = lease;
            if (unit.state === "waiting") {
              unit.state = "active";
            }
          },
          () => {
            if (unit.state === "waiting") {
              unit.state = "aborted";
            }
          },
        );
        await flushMicrotasks();

        // Check active count never exceeds limit unless resumed over capacity (interactive suspend/resume).
        const activeCount = model.units.filter(
          (u) => u.state === "active",
        ).length;
        const cap = admissionLimit(model.limit, priority);
        // A waiting unit cannot be admitted if activeCount already exceeded cap without a resume.
        if (unit.state === "waiting") {
          expect(activeCount).toBeGreaterThanOrEqual(cap);
        }
      }
      toString(): string {
        return `acquire(${this.kind})`;
      }
    }

    class SuspendCommand implements fc.AsyncCommand<
      QueueModel,
      RealQueueHarness
    > {
      constructor(
        readonly pickIndex: number,
        readonly repeat: number,
      ) {}
      check(model: Readonly<QueueModel>): boolean {
        return model.units.some((u) => u.state === "active");
      }
      async run(model: QueueModel, _real: RealQueueHarness): Promise<void> {
        const actives = model.units.filter((u) => u.state === "active");
        const target = actives[this.pickIndex % actives.length]!;
        for (let i = 0; i < this.repeat; i += 1) {
          target.lease!.suspend();
        }
        target.state = "suspended";
        await flushMicrotasks();
      }
      toString(): string {
        return `suspend(${String(this.pickIndex)},x${String(this.repeat)})`;
      }
    }

    class ResumeCommand implements fc.AsyncCommand<
      QueueModel,
      RealQueueHarness
    > {
      constructor(readonly pickIndex: number) {}
      check(model: Readonly<QueueModel>): boolean {
        return model.units.some((u) => u.state === "suspended");
      }
      async run(model: QueueModel, real: RealQueueHarness): Promise<void> {
        const suspended = model.units.filter((u) => u.state === "suspended");
        const target = suspended[this.pickIndex % suspended.length]!;
        const eventsBefore = real.interactiveWaitEvents.length;
        const activeBefore = model.units.filter(
          (u) => u.state === "active",
        ).length;

        const resumePromise = target.lease!.resume();
        target.state = "resuming";
        void resumePromise.then(
          () => {
            if (target.state === "resuming") {
              target.state = "active";
            }
          },
          () => {
            if (target.state === "resuming") {
              target.state = "suspended";
            }
          },
        );
        await flushMicrotasks();

        // Resuming non-background work when at/above cap stays queued and fires onInteractiveWait.
        const cap = admissionLimit(model.limit, target.priority);
        if (target.kind === "chat" && activeBefore + 1 > cap) {
          expect(target.state).toBe("resuming");
          expect(real.interactiveWaitEvents.length).toBeGreaterThan(
            eventsBefore,
          );
          const last =
            real.interactiveWaitEvents[real.interactiveWaitEvents.length - 1]!;
          expect(last.priority).toBe(target.priority);
          expect(last.count).toBeGreaterThanOrEqual(1);
        }
      }
      toString(): string {
        return `resume(${String(this.pickIndex)})`;
      }
    }

    class BorrowAndReleaseCommand implements fc.AsyncCommand<
      QueueModel,
      RealQueueHarness
    > {
      constructor(readonly pickIndex: number) {}
      check(model: Readonly<QueueModel>): boolean {
        return model.units.some(
          (u) =>
            (u.state === "active" ||
              u.state === "suspended" ||
              u.state === "resuming") &&
            u.borrowHandle === undefined,
        );
      }
      async run(model: QueueModel, _real: RealQueueHarness): Promise<void> {
        const eligible = model.units.filter(
          (u) =>
            (u.state === "active" ||
              u.state === "suspended" ||
              u.state === "resuming") &&
            u.borrowHandle === undefined,
        );
        const target = eligible[this.pickIndex % eligible.length]!;
        const handle = target.lease!.borrow();
        target.borrowHandle = handle;
        handle.release({ outcome: "completed" });
        handle.release({ outcome: "completed" });
        target.borrowHandle = undefined;
        await flushMicrotasks();
      }
      toString(): string {
        return `borrowRelease(${String(this.pickIndex)})`;
      }
    }

    class ReleaseCommand implements fc.AsyncCommand<
      QueueModel,
      RealQueueHarness
    > {
      constructor(
        readonly pickIndex: number,
        readonly repeat: number,
      ) {}
      check(model: Readonly<QueueModel>): boolean {
        return model.units.some(
          (u) =>
            u.state === "active" ||
            u.state === "suspended" ||
            u.state === "resuming",
        );
      }
      async run(model: QueueModel, _real: RealQueueHarness): Promise<void> {
        const held = model.units.filter(
          (u) =>
            u.state === "active" ||
            u.state === "suspended" ||
            u.state === "resuming",
        );
        const target = held[this.pickIndex % held.length]!;
        for (let i = 0; i < this.repeat; i += 1) {
          target.lease!.release({ outcome: "completed" });
        }
        target.state = "released";
        await flushMicrotasks();
      }
      toString(): string {
        return `release(${String(this.pickIndex)},x${String(this.repeat)})`;
      }
    }

    class AbortWaiterCommand implements fc.AsyncCommand<
      QueueModel,
      RealQueueHarness
    > {
      constructor(readonly pickIndex: number) {}
      check(model: Readonly<QueueModel>): boolean {
        return model.units.some((u) => u.state === "waiting");
      }
      async run(model: QueueModel, _real: RealQueueHarness): Promise<void> {
        const waiting = model.units.filter((u) => u.state === "waiting");
        const target = waiting[this.pickIndex % waiting.length]!;
        target.controller.abort(new Error("waiter cancelled"));
        await flushMicrotasks();
        expect(target.state).toBe("aborted");
      }
      toString(): string {
        return `abortWaiter(${String(this.pickIndex)})`;
      }
    }

    const commandsArb = fc.commands(
      [
        fc
          .constantFrom<"chat" | "memory" | "wiki">("chat", "memory", "wiki")
          .map((k) => new AcquireCommand(k)),
        fc
          .tuple(fc.nat(10), fc.integer({ min: 1, max: 2 }))
          .map(([i, r]) => new SuspendCommand(i, r)),
        fc.nat(10).map((i) => new ResumeCommand(i)),
        fc.nat(10).map((i) => new BorrowAndReleaseCommand(i)),
        fc
          .tuple(fc.nat(10), fc.integer({ min: 1, max: 3 }))
          .map(([i, r]) => new ReleaseCommand(i, r)),
        fc.nat(10).map((i) => new AbortWaiterCommand(i)),
      ],
      { maxCommands: 35 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        commandsArb,
        async (limit, cmds) => {
          const interactiveWaitEvents: Array<{
            readonly priority: number;
            readonly count: number;
          }> = [];
          let clock = 1_000;
          const queue = new ModelQueue(
            () => ({ initial: limit, max: limit }),
            () => (clock += 10),
            (_ep, priority, count) => {
              interactiveWaitEvents.push({ priority, count });
            },
          );
          const model: QueueModel = {
            limit,
            units: [],
            interactiveWaitEvents,
            nextId: 0,
          };

          await fc.asyncModelRun(
            () => ({ model, real: { queue, interactiveWaitEvents } }),
            cmds,
          );

          // Drain all remaining held units and verify every still-waiting unit gets admitted (no leaked slot or deadlock).
          let safety = 0;
          while (
            model.units.some(
              (u) =>
                u.state === "active" ||
                u.state === "suspended" ||
                u.state === "resuming" ||
                u.state === "waiting",
            ) &&
            safety < 40
          ) {
            safety += 1;
            for (const u of model.units) {
              if (
                u.state === "active" ||
                u.state === "suspended" ||
                u.state === "resuming"
              ) {
                u.lease!.release({ outcome: "completed" });
                u.state = "released";
              }
            }
            await flushMicrotasks();
          }

          expect(
            model.units.every(
              (u) => u.state === "released" || u.state === "aborted",
            ),
          ).toBe(true);

          // Queue must cleanly accept a brand new unit after full drain.
          const fresh = await queue.acquire(
            ENDPOINT,
            { priority: runPriorities.chat, kind: "chat", key: "drain-check" },
            new AbortController().signal,
          );
          fresh.release({ outcome: "completed" });
        },
      ),
      { numRuns: 40 },
    );
  });

  it("endpointConcurrency passes cloud/proxy endpoints through and bounds protected local Pi concurrency accurately", () => {
    const passthrough = { initial: 0, max: 0, passthrough: true };
    fc.assert(
      fc.property(
        fc.constantFrom<"codex" | "claude" | "pi">("codex", "claude", "pi"),
        fc.array(
          fc.record({
            id: fc.constantFrom(
              "localmodels-lib-qwen/qwen",
              "localmodels-byok/grok",
              "gpt-5",
            ),
            link: fc.constantFrom<"api" | "subscription">(
              "api",
              "subscription",
            ),
            concurrency: fc.option(fc.integer({ min: -2, max: 16 }), {
              nil: undefined,
            }),
          }),
          { minLength: 0, maxLength: 6 },
        ),
        (runtimeType, models) => {
          const range = endpointConcurrency(
            models,
            undefined,
            undefined,
            undefined,
            runtimeType,
          );
          const allSubscription =
            models.length > 0 && models.every((m) => m.link === "subscription");
          const allByok =
            models.length > 0 &&
            models.every((m) => m.id === "localmodels-byok/grok");
          const localCatalog = models.filter(
            (m) =>
              m.link !== "subscription" && m.id !== "localmodels-byok/grok",
          );
          const hasProtectedLocal =
            runtimeType === "pi" &&
            !allSubscription &&
            !allByok &&
            localCatalog.some(
              (m) =>
                m.id === "localmodels-lib-qwen/qwen" ||
                (m.concurrency !== undefined &&
                  Number.isSafeInteger(m.concurrency) &&
                  m.concurrency >= 1),
            );
          if (!hasProtectedLocal) {
            expect(range).toEqual(passthrough);
            return;
          }
          expect(range.passthrough).toBeUndefined();
          expect(range.initial).toBeGreaterThanOrEqual(1);
          expect(range.max).toBeGreaterThanOrEqual(range.initial);
          const validExplicit = localCatalog
            .map((m) => m.concurrency)
            .filter(
              (c): c is number =>
                c !== undefined && Number.isSafeInteger(c) && c >= 1,
            );
          if (validExplicit.length > 0) {
            const minExplicit = Math.min(...validExplicit);
            expect(range).toEqual({
              initial: minExplicit,
              max: minExplicit,
              pinned: true,
            });
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
