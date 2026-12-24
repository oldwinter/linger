import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import type { MemoryScheduleConfig } from "./config.js";
import {
  MemoryScheduler,
  type MemoryCalendarState,
  type MemoryCalendarStore,
  type MemoryScheduledTask,
  type MemorySchedulerReason,
} from "./scheduler.js";
import type { SubjectLane } from "./concurrency.js";

type Act =
  | { op: "tick"; deltaMinutes: number }
  | { op: "resolveRun"; runId: number }
  | { op: "rejectRun"; runId: number }
  | {
      op: "enqueueRebuild";
      subject: "s1" | "s2";
      restart: boolean;
      dates: string[];
    }
  | { op: "resolvePrepare"; prepId: number }
  | { op: "rejectPrepare"; prepId: number }
  | { op: "retryFailed" };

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

interface PendingRun {
  readonly id: number;
  readonly key: string;
  readonly task: string;
  readonly period: string;
  readonly reason: MemorySchedulerReason;
  readonly subject?: string;
  readonly deferred: Deferred<void>;
  settled: boolean;
}

interface PendingPrepare {
  readonly id: number;
  readonly subject: string;
  readonly deferred: Deferred<void>;
  settled: boolean;
}

interface Snap {
  readonly pendingRuns: number;
  readonly pendingPrepares: number;
  readonly savedPendingCount: number;
  readonly savedFailedCount: number;
  readonly savedCompletedCount: number;
  readonly maxAttemptsObserved: number;
  readonly concurrentSameSubject: boolean;
  readonly supersededReexecuted: boolean;
  readonly pendingHasCompletedDuplicate: boolean;
  readonly rebuildStatusPendingStale: boolean;
  readonly restartedRebuildKeptStaleDate: boolean;
}

const CONFIG: MemoryScheduleConfig = {
  timeZone: "UTC",
  weeklyDay: 1,
  concurrency: 2,
};

class SchedulerHarness {
  readonly scheduler: MemoryScheduler;
  nowMs = Date.UTC(2026, 5, 10, 0, 0, 0);
  savedState: MemoryCalendarState | undefined;
  nextRunId = 1;
  nextPrepId = 1;
  readonly runs: PendingRun[] = [];
  readonly prepares: PendingPrepare[] = [];
  readonly activeBySubject = new Map<string, number>();
  concurrentSameSubject = false;
  supersededReexecuted = false;
  maxAttemptsObserved = 0;
  restartedS1ToJune10 = false;

  constructor() {
    const initialHour = Math.floor(this.nowMs / 3_600_000);
    const initialSaved: MemoryCalendarState = {
      timeZone: CONFIG.timeZone,
      hour: initialHour,
      completed: ["init:rebuild:s1", "index-initial:rebuild:s1"],
      pending: [],
      failed: [
        {
          input: {
            task: "wiki",
            date: "2026-06-09",
            concurrency: 2,
            memorySubjectKey: "s1",
          },
          period: "rebuild:s1:2026-06-09",
          reason: "rebuild",
          dependsOn: "index-initial:rebuild:s1",
          attempts: 6,
          terminalReason: "provider failed",
        },
        {
          input: {
            task: "daily",
            date: "2026-06-09",
            concurrency: 2,
            memorySubjectKey: "s1",
          },
          period: "rebuild:s1:2026-06-09",
          reason: "rebuild",
          dependsOn: "wiki:rebuild:s1:2026-06-09",
          attempts: 0,
          terminalReason: "Dependency exhausted: wiki:rebuild:s1:2026-06-09",
        },
        {
          input: {
            task: "index-final",
            date: "2026-06-09",
            concurrency: 2,
            memorySubjectKey: "s1",
          },
          period: "rebuild:s1",
          reason: "rebuild",
          dependsOn: "daily:rebuild:s1:2026-06-09",
          attempts: 0,
          terminalReason: "Dependency exhausted: daily:rebuild:s1:2026-06-09",
        },
      ],
    };
    this.savedState = structuredClone(initialSaved);
    const store: MemoryCalendarStore = {
      get saved() {
        return initialSaved;
      },
      save: async (state) => {
        this.savedState = structuredClone(state);
        for (const p of state.pending) {
          if ((p.attempts ?? 0) > this.maxAttemptsObserved) {
            this.maxAttemptsObserved = p.attempts ?? 0;
          }
        }
      },
    };

    this.scheduler = new MemoryScheduler(
      CONFIG,
      (
        input: MemoryScheduledTask,
        reason: MemorySchedulerReason,
        _lane: SubjectLane,
        period: string,
      ) => {
        const subject = input.memorySubjectKey;
        if (subject) {
          const cur = (this.activeBySubject.get(subject) ?? 0) + 1;
          this.activeBySubject.set(subject, cur);
          if (cur > 1) this.concurrentSameSubject = true;
        }
        const key = `${input.task}:${reason}:${period}:${subject ?? ""}`;
        const deferred = createDeferred<void>();
        this.runs.push({
          id: this.nextRunId++,
          key,
          task: input.task,
          period,
          reason,
          subject,
          deferred,
          settled: false,
        });
        return deferred.promise.finally(() => {
          if (subject) {
            this.activeBySubject.set(
              subject,
              (this.activeBySubject.get(subject) ?? 1) - 1,
            );
          }
        });
      },
      [],
      store,
    );
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "tick": {
        this.nowMs += a.deltaMinutes * 60_000;
        this.scheduler.runDueTasks(new Date(this.nowMs));
        await this.settle();
        return { op: "tick", detail: new Date(this.nowMs).toISOString() };
      }
      case "resolveRun": {
        const item = this.runs.find((r) => r.id === a.runId && !r.settled);
        if (!item) return { op: "resolveRun", detail: "missing" };
        item.settled = true;
        item.deferred.resolve();
        await this.settle();
        return { op: "resolveRun", detail: item.key };
      }
      case "rejectRun": {
        const item = this.runs.find((r) => r.id === a.runId && !r.settled);
        if (!item) return { op: "rejectRun", detail: "missing" };
        item.settled = true;
        item.deferred.reject(new Error("transient failure"));
        await this.settle();
        return { op: "rejectRun", detail: item.key };
      }
      case "enqueueRebuild": {
        const p = this.scheduler.enqueueRebuild(
          {
            memorySubjectKey: a.subject,
            sessionDates: a.dates,
            restart: a.restart,
          },
          () => {
            const deferred = createDeferred<void>();
            this.prepares.push({
              id: this.nextPrepId++,
              subject: a.subject,
              deferred,
              settled: false,
            });
            return deferred.promise;
          },
          new Date(this.nowMs),
        );
        void p.then(
          (res) => {
            if (
              a.subject === "s1" &&
              a.restart &&
              a.dates.length === 1 &&
              a.dates[0] === "2026-06-10" &&
              res.queued.length > 0
            ) {
              this.restartedS1ToJune10 = true;
            }
          },
          () => undefined,
        );
        await this.settle();
        return { op: "enqueueRebuild", detail: a.subject };
      }
      case "resolvePrepare": {
        const item = this.prepares.find((p) => p.id === a.prepId && !p.settled);
        if (!item) return { op: "resolvePrepare", detail: "missing" };
        item.settled = true;
        item.deferred.resolve();
        await this.settle();
        return { op: "resolvePrepare" };
      }
      case "rejectPrepare": {
        const item = this.prepares.find((p) => p.id === a.prepId && !p.settled);
        if (!item) return { op: "rejectPrepare", detail: "missing" };
        item.settled = true;
        item.deferred.reject(new Error("prepare failed"));
        await this.settle();
        return { op: "rejectPrepare" };
      }
      case "retryFailed": {
        const revived = await this.scheduler.retryFailed();
        await this.settle();
        return { op: "retryFailed", detail: `revived:${revived.length}` };
      }
    }
  }

  observe(): Snap {
    const completedSet = new Set(this.savedState?.completed ?? []);
    const pendingList = this.savedState?.pending ?? [];
    const failedList = this.savedState?.failed ?? [];

    let pendingHasCompletedDuplicate = false;
    for (const p of pendingList) {
      const k =
        p.reason === "rebuild"
          ? `${p.input.task}:rebuild:${p.input.memorySubjectKey}${p.input.task === "wiki" || p.input.task === "daily" || p.input.task === "weekly" ? `:${p.period}` : ""}`
          : `${p.input.task}:${p.reason}:${p.period}`;
      if (completedSet.has(k)) {
        pendingHasCompletedDuplicate = true;
      }
    }

    // Check whether an hourly wiki task has exceeded MAX_CALENDAR_ATTEMPTS (6)
    // while still remaining in pending (e.g. superseded hourly failure left in #pending).
    let maxAttempts = this.maxAttemptsObserved;
    for (const p of pendingList) {
      if ((p.attempts ?? 0) > maxAttempts) maxAttempts = p.attempts ?? 0;
    }

    // Also check if a failed superseded hourly task was left in pending with
    // nextAttemptAt unset while a later hour of the same date is already pending!
    const hourlyPending = pendingList.filter(
      (p) =>
        p.reason === "hourly" &&
        p.input.task === "wiki" &&
        !p.retrySubjects?.length,
    );
    for (const older of hourlyPending) {
      if ((older.attempts ?? 0) > 0 && older.nextAttemptAt === undefined) {
        const hasLater = hourlyPending.some(
          (newer) =>
            newer.input.task === "wiki" &&
            older.input.task === "wiki" &&
            newer.input.date === older.input.date &&
            newer.period > older.period,
        );
        const isInFlight = this.runs.some(
          (r) =>
            !r.settled && r.reason === "hourly" && r.period === older.period,
        );
        if (hasLater && !isInFlight) {
          this.supersededReexecuted = true;
        }
      }
    }

    const s1Status = this.scheduler.rebuildStatus("s1");
    const s2Status = this.scheduler.rebuildStatus("s2");
    const rebuildStatusPendingStale =
      (s1Status.phase === "completed" && s1Status.pending > 0) ||
      (s2Status.phase === "completed" && s2Status.pending > 0);
    const restartedRebuildKeptStaleDate =
      this.restartedS1ToJune10 && s1Status.from === "2026-06-09";

    return {
      pendingRuns: this.runs.filter((r) => !r.settled).length,
      pendingPrepares: this.prepares.filter((p) => !p.settled).length,
      savedPendingCount: pendingList.length,
      savedFailedCount: failedList.length,
      savedCompletedCount: completedSet.size,
      maxAttemptsObserved: maxAttempts,
      concurrentSameSubject: this.concurrentSameSubject,
      supersededReexecuted: this.supersededReexecuted,
      pendingHasCompletedDuplicate,
      rebuildStatusPendingStale,
      restartedRebuildKeptStaleDate,
    };
  }

  close(): void {
    this.scheduler.stop();
    for (const r of this.runs) {
      if (!r.settled) {
        r.settled = true;
        r.deferred.resolve();
      }
    }
    for (const p of this.prepares) {
      if (!p.settled) {
        p.settled = true;
        p.deferred.reject(new Error("closed"));
      }
    }
  }
}

const schedHost = host<SchedulerHarness, Act, Reply, Snap>({
  open: () => new SchedulerHarness(),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { sched: typeof schedHost }>({
  id: "memory-scheduler",
  maxSteps: 18,
  hosts: { sched: schedHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.sched;
    const out: Choice<Act>[] = [
      choice({ op: "tick", deltaMinutes: 60 }, 3),
      choice({ op: "tick", deltaMinutes: 1 }, 2),
      choice(
        {
          op: "enqueueRebuild",
          subject: "s1",
          restart: false,
          dates: ["2026-06-09"],
        },
        2,
      ),
      choice({
        op: "enqueueRebuild",
        subject: "s1",
        restart: true,
        dates: ["2026-06-10"],
      }),
      choice({ op: "retryFailed" }, 2),
    ];
    for (const r of app.runs) {
      if (!r.settled) {
        out.push(choice({ op: "resolveRun", runId: r.id }, 2));
        out.push(choice({ op: "rejectRun", runId: r.id }, 3));
      }
    }
    for (const p of app.prepares) {
      if (!p.settled) {
        out.push(choice({ op: "resolvePrepare", prepId: p.id }, 2));
        out.push(choice({ op: "rejectPrepare", prepId: p.id }));
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.sched.send(a);
  },
  check(w) {
    const s = w.snapshots.sched;
    assert(!s.concurrentSameSubject, "subject-lane-serial");
    assert(
      !s.supersededReexecuted,
      "superseded-hourly-removed-from-pending",
      "superseded failed hourly wiki task remained in #pending without nextAttemptAt",
    );
    assert(
      s.maxAttemptsObserved <= 6,
      "attempts-bounded-by-max",
      `maxAttemptsObserved=${s.maxAttemptsObserved} > 6`,
    );
    assert(!s.pendingHasCompletedDuplicate, "pending-disjoint-from-completed");
    assert(!s.rebuildStatusPendingStale, "rebuild-status-consistent");
    assert(
      !s.restartedRebuildKeptStaleDate,
      "restarted-rebuild-drops-old-dates",
      "restarted rebuild for 2026-06-10 retained stale 2026-06-09 rebuild tasks in pending",
    );
    expect(s.savedPendingCount >= 0, "saved-pending-non-negative").toEqual(
      true,
    );
  },
});
