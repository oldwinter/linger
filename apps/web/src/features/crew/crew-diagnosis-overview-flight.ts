import type { QueryClient } from "@tanstack/react-query";

import {
  crewOverviewQueryKey,
  isIncomingOverviewStale,
  mergeOverviewWithFreshness,
  type DiagnosisFreshnessContext,
} from "./crew-diagnosis-freshness";
import type { SingleFlightOverviewResult } from "./crew-diagnosis-reconcile";
import type { CrewOverview } from "./crew-model";
import type { CrewApiAdapter } from "./crew-transport";

export type OverviewFlightOutcome =
  | { readonly kind: "ok"; readonly overview: CrewOverview }
  | { readonly kind: "error"; readonly error: unknown };

export interface InFlightOverviewRequest {
  readonly adapter: CrewApiAdapter;
  readonly controller: AbortController;
  readonly isCancelReconcile: boolean;
  readonly owner: "poll" | "query" | "reconcile";
  readonly physicalFlightId: number;
  readonly runToken: number;
  readonly seq: number;
  invalidated: boolean;
  waiters: number;
  readonly settled: Promise<OverviewFlightOutcome>;
}

export interface OverviewFlightScopeRecord extends DiagnosisFreshnessContext {
  readonly state: DiagnosisFreshnessContext["state"] & {
    readonly scopeKey: string;
  };
  inFlightOverview: InFlightOverviewRequest | null;
  lastAcceptedOverviewSeq: number;
  nextOverviewReqSeq: number;
  pollEpoch: number;
  runToken: number;
}

const MAX_QUERY_INVALIDATION_RETRIES = 3;
// Monotonic ID assigned once per actual physical HTTP GET /overview request so
// joined callers never double-charge the unified sync retry budget (R8 P2-4).
let nextPhysicalFlightId = 1;

function allocatePhysicalFlightId(): number {
  const id = nextPhysicalFlightId;
  nextPhysicalFlightId += 1;
  return id;
}

// Tracks the underlying unsettled HTTP GET per scope independently of scope
// record deletion (`resetCrewDiagnosisScope`) so A -> B -> A bounces and
// last-waiter aborts never overlap a second concurrent GET on the same scope.
const unresolvedFlightsByScope = new Map<string, InFlightOverviewRequest>();

export function getUnresolvedOverviewFlight(
  scopeKey: string,
): InFlightOverviewRequest | null {
  return unresolvedFlightsByScope.get(scopeKey) ?? null;
}

export function getBlockingOverviewFlight(
  rec: OverviewFlightScopeRecord,
): InFlightOverviewRequest | null {
  return (
    rec.inFlightOverview ??
    unresolvedFlightsByScope.get(rec.state.scopeKey) ??
    null
  );
}

export function invalidateOverviewFlight(
  rec: OverviewFlightScopeRecord,
  options?: { readonly forceCancelReconcile?: boolean },
): void {
  const flight = rec.inFlightOverview;
  if (!flight) return;
  if (flight.isCancelReconcile && !options?.forceCancelReconcile) {
    return;
  }
  flight.invalidated = true;
  rec.inFlightOverview = null;
  flight.controller.abort();
}

export function clearUnresolvedOverviewFlightsForTests(): void {
  unresolvedFlightsByScope.clear();
}

export function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Aborted", "AbortError");
  }
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

export function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbort?.();
      reject(createAbortError());
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", handleAbort);
        resolve(value);
      },
      (reason) => {
        signal.removeEventListener("abort", handleAbort);
        reject(reason);
      },
    );
  });
}

export function startOverviewFlight<TRec extends OverviewFlightScopeRecord>(
  rec: TRec,
  options: {
    readonly adapter: CrewApiAdapter;
    readonly isCancelReconcile: boolean;
    readonly onOrphanSettled: (scopeKey: string) => void;
    readonly owner: "poll" | "query" | "reconcile";
    readonly physicalFlightId?: number;
    readonly tenantId: string;
  },
): InFlightOverviewRequest {
  const scopeKey = rec.state.scopeKey;
  rec.nextOverviewReqSeq += 1;
  const seq = rec.nextOverviewReqSeq;
  const physicalFlightId =
    options.physicalFlightId ?? allocatePhysicalFlightId();
  const controller = new AbortController();
  let resolveSettled!: (outcome: OverviewFlightOutcome) => void;
  const settled = new Promise<OverviewFlightOutcome>((resolve) => {
    resolveSettled = resolve;
  });

  const flight: InFlightOverviewRequest = {
    adapter: options.adapter,
    controller,
    invalidated: false,
    isCancelReconcile: options.isCancelReconcile,
    owner: options.owner,
    physicalFlightId,
    runToken: rec.runToken,
    seq,
    settled,
    waiters: 1,
  };
  rec.inFlightOverview = flight;
  unresolvedFlightsByScope.set(scopeKey, flight);

  void (async () => {
    let outcome: OverviewFlightOutcome;
    try {
      const overview = await options.adapter.getOverview(
        options.tenantId,
        controller.signal,
      );
      outcome = { kind: "ok", overview };
    } catch (error) {
      outcome = { error, kind: "error" };
    }
    if (rec.inFlightOverview === flight) {
      rec.inFlightOverview = null;
    }
    if (unresolvedFlightsByScope.get(scopeKey) === flight) {
      unresolvedFlightsByScope.delete(scopeKey);
    }
    resolveSettled(outcome);
    if (flight.waiters === 0 || flight.invalidated) {
      options.onOrphanSettled(scopeKey);
    }
  })();

  return flight;
}

function acceptQueryOverview(
  rec: OverviewFlightScopeRecord,
  queryClient: QueryClient,
  queryKey: ReturnType<typeof crewOverviewQueryKey>,
  seq: number,
  overview: CrewOverview,
): CrewOverview {
  const cached = queryClient.getQueryData<CrewOverview>(queryKey);
  if (cached && seq < rec.lastAcceptedOverviewSeq) {
    return cached;
  }
  const merged = mergeOverviewWithFreshness(rec, cached, overview);
  if (merged === overview) {
    rec.lastAcceptedOverviewSeq = Math.max(rec.lastAcceptedOverviewSeq, seq);
  }
  return merged;
}

export async function runQueryOverviewSingleFlight<
  TRec extends OverviewFlightScopeRecord,
>(
  rec: TRec,
  options: {
    readonly accountId: string | undefined;
    readonly adapter: CrewApiAdapter;
    readonly onFlightSettled: (scopeKey: string) => void;
    readonly queryClient: QueryClient;
    readonly signal?: AbortSignal;
    readonly tenantId: string;
  },
): Promise<CrewOverview> {
  const { accountId, adapter, onFlightSettled, queryClient, signal, tenantId } =
    options;
  const scopeKey = rec.state.scopeKey;
  const queryKey = crewOverviewQueryKey(tenantId, accountId);
  let invalidationRetries = 0;

  while (true) {
    if (signal?.aborted) {
      throw createAbortError();
    }

    const existing = rec.inFlightOverview;
    if (existing && (existing.invalidated || existing.adapter !== adapter)) {
      await raceWithAbortSignal(existing.settled, signal);
      continue;
    }
    if (!existing) {
      const unresolved = unresolvedFlightsByScope.get(scopeKey);
      if (unresolved) {
        await raceWithAbortSignal(unresolved.settled, signal);
        continue;
      }
    }

    const flight =
      existing ??
      startOverviewFlight(rec, {
        adapter,
        isCancelReconcile: false,
        onOrphanSettled: onFlightSettled,
        owner: "query",
        tenantId,
      });
    if (existing) {
      flight.waiters += 1;
    }

    let callerAborted = false;
    let outcome: OverviewFlightOutcome;
    try {
      outcome = await raceWithAbortSignal(flight.settled, signal, () => {
        callerAborted = true;
        flight.waiters = Math.max(0, flight.waiters - 1);
        if (flight.waiters === 0 && !flight.isCancelReconcile) {
          // Immediately invalidate and detach from active slot BEFORE aborting
          // so a back-to-back refetchQueries never joins an aborted flight.
          flight.invalidated = true;
          if (rec.inFlightOverview === flight) {
            rec.inFlightOverview = null;
          }
          flight.controller.abort();
        }
      });
    } finally {
      if (!callerAborted) {
        flight.waiters = Math.max(0, flight.waiters - 1);
      }
      if (
        flight.waiters === 0 &&
        rec.inFlightOverview === null &&
        !unresolvedFlightsByScope.has(scopeKey)
      ) {
        onFlightSettled(scopeKey);
      }
    }

    if (signal?.aborted) throw createAbortError();

    if (flight.invalidated) {
      const cached = queryClient.getQueryData<CrewOverview>(queryKey);
      if (
        outcome.kind === "ok" &&
        cached &&
        isIncomingOverviewStale(rec, cached, outcome.overview)
      ) {
        return cached;
      }
      invalidationRetries += 1;
      if (invalidationRetries <= MAX_QUERY_INVALIDATION_RETRIES) {
        continue;
      }
      if (cached) return cached;
      if (outcome.kind === "ok") return outcome.overview;
      throw outcome.error;
    }

    if (outcome.kind === "error") {
      throw outcome.error;
    }
    return acceptQueryOverview(
      rec,
      queryClient,
      queryKey,
      flight.seq,
      outcome.overview,
    );
  }
}

export async function runReconcileOverviewSingleFlight<
  TRec extends OverviewFlightScopeRecord,
>(
  rec: TRec,
  options: {
    readonly adapter: CrewApiAdapter;
    readonly expectedToken: number;
    readonly invalidateActivePoll: (
      record: TRec,
      opts?: { readonly forceCancelReconcile?: boolean },
    ) => void;
    readonly isCancelReconcile: boolean;
    readonly joinFreshInFlight: boolean;
    readonly onDispatch?: (physicalFlightId: number) => void;
    readonly onFlightSettled: (scopeKey: string) => void;
    readonly shouldContinue?: () => boolean;
    readonly tenantId: string;
    readonly waitForInFlight: boolean;
  },
): Promise<SingleFlightOverviewResult> {
  const {
    adapter,
    expectedToken,
    invalidateActivePoll,
    isCancelReconcile,
    joinFreshInFlight,
    onDispatch,
    onFlightSettled,
    shouldContinue,
    tenantId,
    waitForInFlight,
  } = options;
  const scopeKey = rec.state.scopeKey;

  if (shouldContinue && !shouldContinue()) {
    return { kind: "aborted" };
  }

  if (
    joinFreshInFlight &&
    rec.inFlightOverview !== null &&
    !rec.inFlightOverview.invalidated &&
    rec.inFlightOverview.adapter === adapter &&
    rec.inFlightOverview.runToken === expectedToken
  ) {
    const existing = rec.inFlightOverview;
    onDispatch?.(existing.physicalFlightId);
    existing.waiters += 1;
    const outcome = await existing.settled;
    existing.waiters = Math.max(0, existing.waiters - 1);
    if (rec.runToken !== expectedToken || existing.invalidated) {
      if (existing.waiters === 0) onFlightSettled(scopeKey);
      return {
        kind: "aborted",
        physicalFlightId: existing.physicalFlightId,
      };
    }
    if (outcome.kind === "error") {
      if (existing.waiters === 0) onFlightSettled(scopeKey);
      return {
        error: outcome.error,
        kind: "error",
        physicalFlightId: existing.physicalFlightId,
      };
    }
    rec.lastAcceptedOverviewSeq = Math.max(
      rec.lastAcceptedOverviewSeq,
      existing.seq,
    );
    if (existing.waiters === 0) onFlightSettled(scopeKey);
    return {
      kind: "ok",
      overview: outcome.overview,
      physicalFlightId: existing.physicalFlightId,
    };
  }

  invalidateActivePoll(rec, { forceCancelReconcile: isCancelReconcile });

  if (getBlockingOverviewFlight(rec) !== null) {
    if (waitForInFlight) {
      while (true) {
        const blocking = getBlockingOverviewFlight(rec);
        if (!blocking) break;
        await blocking.settled;
        if (
          rec.runToken !== expectedToken ||
          (shouldContinue && !shouldContinue())
        ) {
          return { kind: "aborted" };
        }
      }
    } else {
      await Promise.resolve();
      if (
        rec.runToken !== expectedToken ||
        (shouldContinue && !shouldContinue())
      ) {
        return { kind: "aborted" };
      }
      if (getBlockingOverviewFlight(rec) !== null) return { kind: "busy" };
    }
  }
  if (rec.runToken !== expectedToken || (shouldContinue && !shouldContinue())) {
    return { kind: "aborted" };
  }

  const physicalFlightId = allocatePhysicalFlightId();
  onDispatch?.(physicalFlightId);
  rec.pollEpoch += 1;
  const myEpoch = rec.pollEpoch;
  const flight = startOverviewFlight(rec, {
    adapter,
    isCancelReconcile,
    onOrphanSettled: onFlightSettled,
    owner: "reconcile",
    physicalFlightId,
    tenantId,
  });

  const outcome = await flight.settled;
  flight.waiters = Math.max(0, flight.waiters - 1);

  let result: SingleFlightOverviewResult;
  if (
    rec.runToken !== expectedToken ||
    (!isCancelReconcile && rec.pollEpoch !== myEpoch) ||
    flight.invalidated ||
    flight.controller.signal.aborted
  ) {
    result = { kind: "aborted", physicalFlightId };
  } else if (outcome.kind === "error") {
    result = { error: outcome.error, kind: "error", physicalFlightId };
  } else {
    rec.lastAcceptedOverviewSeq = Math.max(
      rec.lastAcceptedOverviewSeq,
      flight.seq,
    );
    result = { kind: "ok", overview: outcome.overview, physicalFlightId };
  }

  if (flight.waiters === 0) {
    onFlightSettled(scopeKey);
  }
  return result;
}
