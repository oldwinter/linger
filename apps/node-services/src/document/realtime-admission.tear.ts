import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import {
  RealtimeAdmissionController,
  type RealtimeConnectionAdmission,
} from "./realtime-admission.js";

type DocId = "d1" | "d2" | "d3";

type Act =
  | { op: "openDoc"; docId: DocId }
  | { op: "closeDocLease"; leaseId: number }
  | { op: "reserveConn" }
  | { op: "promoteConn"; connId: number; sessionId: "s1" | "s2" }
  | { op: "markEstablished"; connId: number }
  | { op: "releaseConn"; connId: number }
  | { op: "startRecovery"; connId: number }
  | { op: "finishRecovery"; recId: number }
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

interface DocLease {
  readonly id: number;
  readonly docId: DocId;
  readonly handle: { release(): void };
  released: boolean;
}

interface ConnItem {
  readonly id: number;
  readonly admission: RealtimeConnectionAdmission;
  released: boolean;
  promoted?: string;
}

interface RecoveryItem {
  readonly id: number;
  readonly connId: number;
  started: boolean;
  settled: boolean;
  deferred?: Deferred<void>;
}

interface Snap {
  readonly distinctActiveDocs: number;
  readonly liveRecoveries: number;
  readonly maxLiveRecoveries: number;
  readonly maxDistinctActiveDocs: number;
  readonly residentCapacityExceeded: boolean;
  readonly recoveryCapacityExceeded: boolean;
}

const MAX_RESIDENT_DOCS = 2;
const MAX_CONCURRENT_RECOVERIES = 1;

class AdmissionHarness {
  readonly controller = new RealtimeAdmissionController({
    authenticationTimeoutMs: 1_000,
    maxConcurrentRecoveries: MAX_CONCURRENT_RECOVERIES,
    maxConnections: 3,
    maxConnectionsPerSession: 2,
    maxResidentDocuments: MAX_RESIDENT_DOCS,
  });
  nextLeaseId = 1;
  nextConnId = 1;
  nextRecId = 1;
  readonly docLeases: DocLease[] = [];
  readonly conns: ConnItem[] = [];
  readonly recoveries: RecoveryItem[] = [];
  activeRecoveries = 0;
  maxLiveRecoveries = 0;
  maxDistinctActiveDocs = 0;

  constructor(private readonly advanceClock: (ms: number) => void) {}

  private async settle(): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "openDoc": {
        try {
          const handle = this.controller.reserveResidentDocument(a.docId);
          this.docLeases.push({
            id: this.nextLeaseId++,
            docId: a.docId,
            handle,
            released: false,
          });
          const distinct = new Set(
            this.docLeases.filter((l) => !l.released).map((l) => l.docId),
          ).size;
          if (distinct > this.maxDistinctActiveDocs) {
            this.maxDistinctActiveDocs = distinct;
          }
          return { op: "openDoc", detail: `ok:${a.docId}` };
        } catch (err) {
          return {
            op: "openDoc",
            detail: `err:${err instanceof Error ? err.message : "x"}`,
          };
        }
      }
      case "closeDocLease": {
        const lease = this.docLeases.find(
          (l) => l.id === a.leaseId && !l.released,
        );
        if (!lease) return { op: "closeDocLease", detail: "missing" };
        lease.released = true;
        lease.handle.release();
        return { op: "closeDocLease", detail: `closed:${lease.docId}` };
      }
      case "reserveConn": {
        try {
          const admission = this.controller.reserveConnection();
          const id = this.nextConnId++;
          this.conns.push({ id, admission, released: false });
          return { op: "reserveConn", detail: `c${id}` };
        } catch {
          return { op: "reserveConn", detail: "full" };
        }
      }
      case "promoteConn": {
        const c = this.conns.find(
          (item) => item.id === a.connId && !item.released,
        );
        if (!c) return { op: "promoteConn", detail: "missing" };
        try {
          c.admission.promote(a.sessionId);
          c.promoted = a.sessionId;
          return { op: "promoteConn", detail: "ok" };
        } catch {
          return { op: "promoteConn", detail: "err" };
        }
      }
      case "markEstablished": {
        const c = this.conns.find(
          (item) => item.id === a.connId && !item.released,
        );
        if (!c) return { op: "markEstablished", detail: "missing" };
        try {
          c.admission.markEstablished();
          return { op: "markEstablished", detail: "ok" };
        } catch {
          return { op: "markEstablished", detail: "err" };
        }
      }
      case "releaseConn": {
        const c = this.conns.find(
          (item) => item.id === a.connId && !item.released,
        );
        if (!c) return { op: "releaseConn", detail: "missing" };
        c.released = true;
        c.admission.release();
        await this.settle();
        return { op: "releaseConn" };
      }
      case "startRecovery": {
        const c = this.conns.find((item) => item.id === a.connId);
        if (!c) return { op: "startRecovery", detail: "missing" };
        const rec: RecoveryItem = {
          id: this.nextRecId++,
          connId: c.id,
          started: false,
          settled: false,
        };
        this.recoveries.push(rec);
        void c.admission
          .runRecovery(async () => {
            rec.started = true;
            this.activeRecoveries += 1;
            if (this.activeRecoveries > this.maxLiveRecoveries) {
              this.maxLiveRecoveries = this.activeRecoveries;
            }
            const deferred = createDeferred<void>();
            rec.deferred = deferred;
            try {
              await deferred.promise;
            } finally {
              this.activeRecoveries -= 1;
            }
          })
          .catch(() => undefined)
          .finally(() => {
            rec.settled = true;
          });
        await this.settle();
        return { op: "startRecovery", detail: `r${rec.id}` };
      }
      case "finishRecovery": {
        const rec = this.recoveries.find(
          (r) => r.id === a.recId && r.started && !r.settled && r.deferred,
        );
        if (!rec || !rec.deferred)
          return { op: "finishRecovery", detail: "missing" };
        rec.deferred.resolve();
        await this.settle();
        return { op: "finishRecovery" };
      }
      case "advance": {
        this.advanceClock(a.ms);
        await this.settle();
        return { op: "advance" };
      }
    }
  }

  observe(): Snap {
    const distinctActiveDocs = new Set(
      this.docLeases.filter((l) => !l.released).map((l) => l.docId),
    ).size;
    return {
      distinctActiveDocs,
      liveRecoveries: this.activeRecoveries,
      maxLiveRecoveries: this.maxLiveRecoveries,
      maxDistinctActiveDocs: this.maxDistinctActiveDocs,
      residentCapacityExceeded: this.maxDistinctActiveDocs > MAX_RESIDENT_DOCS,
      recoveryCapacityExceeded:
        this.maxLiveRecoveries > MAX_CONCURRENT_RECOVERIES,
    };
  }

  close(): void {
    for (const r of this.recoveries) {
      if (r.deferred && !r.settled) r.deferred.resolve();
    }
    for (const c of this.conns) {
      if (!c.released) {
        c.released = true;
        c.admission.release();
      }
    }
    for (const l of this.docLeases) {
      if (!l.released) {
        l.released = true;
        l.handle.release();
      }
    }
  }
}

const admissionHost = host<AdmissionHarness, Act, Reply, Snap>({
  clock: "virtual",
  open: (ctx) =>
    new AdmissionHarness((ms) => {
      void ctx.clock!.advanceMs(ms);
    }),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { adm: typeof admissionHost }>({
  id: "realtime-admission",
  maxSteps: 14,
  hosts: { adm: admissionHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.adm;
    const out: Choice<Act>[] = [
      choice({ op: "openDoc", docId: "d1" }, 3),
      choice({ op: "openDoc", docId: "d2" }, 3),
      choice({ op: "openDoc", docId: "d3" }, 3),
      choice({ op: "reserveConn" }, 2),
      choice({ op: "advance", ms: 1_200 }),
    ];
    for (const l of app.docLeases) {
      if (!l.released) {
        out.push(choice({ op: "closeDocLease", leaseId: l.id }, 2));
      }
    }
    for (const c of app.conns) {
      if (!c.released) {
        out.push(choice({ op: "promoteConn", connId: c.id, sessionId: "s1" }));
        out.push(choice({ op: "markEstablished", connId: c.id }));
        out.push(choice({ op: "releaseConn", connId: c.id }));
        out.push(choice({ op: "startRecovery", connId: c.id }, 2));
      }
    }
    for (const r of app.recoveries) {
      if (r.started && !r.settled) {
        out.push(choice({ op: "finishRecovery", recId: r.id }, 3));
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.adm.send(a);
  },
  check(w) {
    const s = w.snapshots.adm;
    assert(
      !s.residentCapacityExceeded,
      "resident-doc-capacity-enforced",
      `distinctActiveDocs reached ${s.maxDistinctActiveDocs} > maxResidentDocuments (${MAX_RESIDENT_DOCS})`,
    );
    assert(
      !s.recoveryCapacityExceeded,
      "recovery-concurrency-enforced",
      `liveRecoveries reached ${s.maxLiveRecoveries} > maxConcurrentRecoveries (${MAX_CONCURRENT_RECOVERIES})`,
    );
    expect(s.liveRecoveries >= 0, "recoveries-non-negative").toEqual(true);
  },
});
