import type {
  ContextCompactionState,
  ExecutionContextRef,
} from "../../executor/context-ref.js";
import type { AgentLogger } from "../../observability/agent-log.js";
import {
  defineFeature,
  type BoundFeatureContext,
  type FeatureDeclaration,
} from "../contracts.js";
import type { FeatureTimers, TrackBackground } from "../host-ports.js";
import {
  ALL_LOCAL_RUNTIME_TYPES,
  LOCAL_RUNTIME_TRAITS,
} from "../../runner-gateway/local-computer-management.js";
import {
  CONTEXT_COMPACTED_NOTICE,
  renderCompactInstructions,
} from "./prompt.js";

export const CONTEXT_RESTART_FEATURE_ID = "context-restart";

const COMPACTION_PERIOD_MS = 12 * 60 * 60 * 1000;
const THRESHOLD_TIMER = `${CONTEXT_RESTART_FEATURE_ID}.threshold`;
const IDLE_TIMER = `${CONTEXT_RESTART_FEATURE_ID}.idle`;
const COMPACTING_RUNTIMES = new Set<string>(
  ALL_LOCAL_RUNTIME_TYPES.filter(
    (kind) => LOCAL_RUNTIME_TRAITS[kind].supportsIdleCompaction,
  ),
);

export interface ContextRestartFeatureDeps {
  readonly timers: FeatureTimers;
  readonly periodMs?: number;
  readonly disablePeriodic?: boolean;
  /** Resolve the current model from the live Computer catalog, without a network call. */
  readonly readContextWindow?: (runtime: unknown) => number | undefined;
  readonly now?: () => number;
  readonly readSessionRevision?: (
    ref: Readonly<ExecutionContextRef>,
  ) => string | undefined;
  readonly persistState?: (
    ref: Readonly<ExecutionContextRef>,
    state: ContextCompactionState | undefined,
    expectedSessionRevision?: string,
  ) => Promise<void>;
  readonly trackBackground?: TrackBackground;
  readonly logger?: AgentLogger;
}

interface PendingPersist {
  readonly sequence: number;
  readonly generation: number;
  readonly state: ContextCompactionState | undefined;
  readonly expectedSessionRevision: string | undefined;
  readonly retryOnlyOnRevisionAdvance?: boolean;
}

const isSessionConflictPersistError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const { status, code } = error as {
    readonly status?: unknown;
    readonly code?: unknown;
  };
  return status === 409 && code === "AGENT_RUNTIME_CONFLICT";
};

const isNonRetryablePersistError = (error: unknown): boolean =>
  error instanceof Error &&
  "retryable" in error &&
  (error as { readonly retryable?: unknown }).retryable === false;

const hasStrictlyHigherSessionRevision = (
  currentRevision: string | undefined,
  previousRevision: string | undefined,
): boolean => {
  if (
    currentRevision === undefined ||
    currentRevision === "0" ||
    previousRevision === undefined
  ) {
    return false;
  }
  try {
    return BigInt(currentRevision) > BigInt(previousRevision);
  } catch {
    return false;
  }
};

/**
 * Periodic native-context compaction over the Context's durable 12-hour cycle.
 * Compaction runs only when an active native Runtime compacts while idle
 * (`idle_timer` after 12h of no Runs or `idle_suspend` 12h since the cycle
 * started). Cycle counters and any undelivered post-compaction notice (plus
 * the pinned `noticeMessageId`) hydrate from TeamHub Context state across
 * 20-minute idle suspensions and restarts, retry dirty snapshots on `flush()`,
 * and reset when the native Runtime Session is cleared.
 */
export const createContextRestartFeature = (
  deps: ContextRestartFeatureDeps,
): FeatureDeclaration => {
  if (!deps.timers) {
    throw new Error("context-restart feature requires timers");
  }
  const periodMs = deps.periodMs ?? COMPACTION_PERIOD_MS;
  const now = deps.now ?? Date.now;
  return defineFeature({
    id: CONTEXT_RESTART_FEATURE_ID,
    match: { contextKinds: ["meta"] },
    context: {
      ports: {
        onContextBound: {},
        onRunTerminal: {},
        configureCompaction: {},
        decideMaintenance: {},
        onMaintenance: {},
        onSessionCleared: {},
        prepareInput: {},
      },
      create: (context) => {
        const runtimeType = (
          context.runtime as
            | { readonly placement?: { readonly runtimeType?: string } }
            | undefined
        )?.placement?.runtimeType;
        const supported = COMPACTING_RUNTIMES.has(runtimeType ?? "");
        const persisted = context.compactionState;
        let thresholdPercent = persisted?.thresholdPercent;
        let thresholdWindow = persisted?.thresholdWindow;
        let postTokens = persisted?.postTokens;
        let thresholdDue = false;
        let retryAt = 0;
        let succeededRuns = persisted?.succeededRuns ?? 0;
        let periodStartedAt: number | undefined = persisted?.periodStartedAtMs;
        let lastRunAt: number | undefined = persisted?.lastRunAtMs;
        // null: the next new input gets the notice; a string: it is pinned to
        // that message id; undefined: no notice is pending.
        let notice: string | null | undefined = persisted?.noticePending
          ? (persisted.noticeMessageId ?? null)
          : undefined;
        let persistedNoticePending = Boolean(persisted?.noticePending);

        let boundContext: BoundFeatureContext | undefined;
        let generation = 0;
        let inFlightWrites = 0;
        let latestQueuedSequence = 0;
        let persistedSequence = 0;
        let configuring = false;
        let dirtyPersist: PendingPersist | null = null;
        let persistChain: Promise<void> = Promise.resolve();

        const currentSnapshot = (): ContextCompactionState | undefined => {
          if (
            succeededRuns === 0 &&
            periodStartedAt === undefined &&
            lastRunAt === undefined &&
            !thresholdPercent &&
            !postTokens &&
            notice === undefined
          ) {
            return undefined;
          }
          return {
            succeededRuns,
            ...(thresholdPercent && thresholdWindow
              ? { thresholdPercent, thresholdWindow }
              : {}),
            ...(postTokens ? { postTokens } : {}),
            ...(periodStartedAt !== undefined
              ? { periodStartedAtMs: periodStartedAt }
              : {}),
            ...(lastRunAt !== undefined ? { lastRunAtMs: lastRunAt } : {}),
            noticePending: notice !== undefined,
            ...(typeof notice === "string" && notice.trim().length > 0
              ? { noticeMessageId: notice }
              : {}),
          };
        };

        const enqueuePersist = (
          state: ContextCompactionState | undefined,
          expectedSessionRevision = deps.readSessionRevision?.(context.ref),
        ): void => {
          if (!supported || !deps.persistState) return;
          const persistState = deps.persistState;
          const targetGeneration = generation;
          const sequence = ++latestQueuedSequence;
          dirtyPersist = {
            sequence,
            generation: targetGeneration,
            state,
            expectedSessionRevision,
          };
          inFlightWrites += 1;
          const next = persistChain.then(async () => {
            try {
              if (targetGeneration !== generation) {
                if (dirtyPersist?.sequence === sequence) dirtyPersist = null;
                return;
              }
              await persistState(context.ref, state, expectedSessionRevision);
              if (targetGeneration === generation) {
                persistedSequence = sequence;
                persistedNoticePending = Boolean(state?.noticePending);
                if (dirtyPersist?.sequence === sequence) dirtyPersist = null;
              }
            } catch (error: unknown) {
              deps.logger?.log("warn", "context_restart.persist_failed", {
                agentId: context.ref.agentId,
                contextKind: context.ref.kind,
                error,
              });
              if (dirtyPersist?.sequence === sequence) {
                if (targetGeneration !== generation) {
                  dirtyPersist = null;
                } else if (isSessionConflictPersistError(error)) {
                  dirtyPersist = {
                    ...dirtyPersist,
                    retryOnlyOnRevisionAdvance: true,
                  };
                } else if (isNonRetryablePersistError(error)) {
                  dirtyPersist = null;
                }
              }
            } finally {
              inFlightWrites -= 1;
            }
          });
          persistChain = next;
          deps.trackBackground?.(
            next,
            context.ref,
            "context_restart.persist_background_failed",
          );
        };

        const flush = async (): Promise<void> => {
          while (inFlightWrites > 0) {
            await persistChain;
          }
          if (dirtyPersist && dirtyPersist.generation === generation) {
            const retry = dirtyPersist;
            const currentRevision = deps.readSessionRevision?.(context.ref);
            if (retry.retryOnlyOnRevisionAdvance) {
              if (
                !hasStrictlyHigherSessionRevision(
                  currentRevision,
                  retry.expectedSessionRevision,
                )
              ) {
                return;
              }
              enqueuePersist(retry.state, currentRevision);
            } else {
              // Keep the captured non-zero session revision if the session has
              // since cleared ("0"), so TeamHub rejects pre-clear resurrection
              // instead of writing under "0".
              const retryRevision =
                currentRevision !== undefined &&
                !(
                  currentRevision === "0" &&
                  retry.expectedSessionRevision !== undefined &&
                  retry.expectedSessionRevision !== "0"
                )
                  ? currentRevision
                  : retry.expectedSessionRevision;
              enqueuePersist(retry.state, retryRevision);
            }
            while (inFlightWrites > 0) {
              await persistChain;
            }
          }
        };

        const compact = (reason: string) => ({
          kind: "compact" as const,
          reason,
          instructions: renderCompactInstructions(),
        });

        return {
          onContextBound: (bound) => {
            boundContext = bound;
            if (
              !deps.disablePeriodic &&
              supported &&
              succeededRuns > 0 &&
              lastRunAt !== undefined
            ) {
              const fireAt = lastRunAt + periodMs;
              if (fireAt > now()) {
                deps.timers.set(bound, IDLE_TIMER, fireAt, {
                  surviveIdleRelease: true,
                });
              }
            }
            return {
              stop: flush,
              flush,
            };
          },
          configureCompaction: async (bound, percent, window) => {
            if (
              !supported ||
              runtimeType === "pi" ||
              !deps.persistState ||
              configuring ||
              ![0, 60, 75, 85].includes(percent) ||
              !Number.isSafeInteger(window) ||
              window < 1
            )
              return false;
            configuring = true;
            const previous = { thresholdPercent, thresholdWindow };
            const target = generation;
            thresholdPercent = percent || undefined;
            thresholdWindow = percent ? window : undefined;
            thresholdDue = false;
            deps.timers.clear(bound, THRESHOLD_TIMER);
            enqueuePersist(currentSnapshot());
            const requestedSequence = latestQueuedSequence;
            await flush();
            configuring = false;
            if (target !== generation || bound.signal.aborted) return false;
            if (persistedSequence < requestedSequence) {
              ({ thresholdPercent, thresholdWindow } = previous);
              enqueuePersist(currentSnapshot());
              return false;
            }
            return true;
          },
          onRunTerminal: (bound, event) => {
            if (!supported) return;
            thresholdDue = false;
            if (event.terminal.type === "succeeded") {
              postTokens = undefined;
              if (
                deps.disablePeriodic &&
                !thresholdPercent &&
                notice === undefined
              )
                return;
              if (thresholdPercent && runtimeType !== "pi") {
                const window = deps.readContextWindow?.(context.runtime);
                if (window && Number.isSafeInteger(window) && window > 0) {
                  thresholdWindow = window;
                }
              }
              const used = event.contextTokens;
              if (
                runtimeType !== "pi" &&
                thresholdPercent &&
                thresholdWindow &&
                used &&
                used <= thresholdWindow &&
                now() >= retryAt &&
                used * 100 >= thresholdWindow * thresholdPercent
              ) {
                // Terminal observers run before the Run releases its slot.
                // Defer to the normal idle admission check on the next turn.
                thresholdDue = true;
                deps.timers.set(bound, THRESHOLD_TIMER, now());
              }
              succeededRuns += 1;
              lastRunAt = now();
              periodStartedAt ??= lastRunAt;
              if (notice !== null) notice = undefined;
              if (!deps.disablePeriodic)
                deps.timers.set(bound, IDLE_TIMER, lastRunAt + periodMs, {
                  surviveIdleRelease: true,
                });
              enqueuePersist(currentSnapshot());
              return;
            }
            // Clear noticePending once a non-succeeded Run consumed it via
            // prepareInput so suspend or restart does not repeat the notice.
            if (typeof notice === "string") {
              notice = undefined;
              if (persistedNoticePending || dirtyPersist !== null) {
                enqueuePersist(currentSnapshot());
              }
            }
          },
          decideMaintenance: (_view, trigger) => {
            if (!supported) return null;
            if (trigger.kind === "manual") {
              retryAt = 0;
              return compact("manual");
            }
            if (now() < retryAt) return null;
            if (succeededRuns === 0) return null;
            if (trigger.kind === "timer" && trigger.name === THRESHOLD_TIMER) {
              if (!thresholdDue) return null;
              thresholdDue = false;
              return { ...compact("threshold"), trigger: "auto" };
            }
            if (deps.disablePeriodic) return null;
            if (trigger.kind === "timer") {
              return trigger.name === IDLE_TIMER &&
                lastRunAt !== undefined &&
                now() - lastRunAt >= periodMs
                ? compact("idle")
                : null;
            }
            return periodStartedAt !== undefined &&
              now() - periodStartedAt >= periodMs
              ? compact("since_last_compaction")
              : null;
          },
          onMaintenance: (bound, event) => {
            if (event.phase !== "finished") return;
            if (event.outcome.status === "failed") {
              retryAt = now() + 5 * 60_000;
              thresholdDue = false;
              deps.timers.clear(bound, THRESHOLD_TIMER);
              return;
            }
            if (event.outcome.status !== "completed") return;
            retryAt = 0;
            succeededRuns = 0;
            thresholdDue = false;
            postTokens = event.outcome.postTokens;
            periodStartedAt = now();
            notice = null;
            deps.timers.clear(bound, IDLE_TIMER);
            enqueuePersist(currentSnapshot());
          },
          onSessionCleared: () => {
            const wasInFlight = inFlightWrites > 0;
            generation += 1;
            retryAt = 0;
            thresholdPercent = undefined;
            thresholdWindow = undefined;
            thresholdDue = false;
            postTokens = undefined;
            succeededRuns = 0;
            periodStartedAt = undefined;
            lastRunAt = undefined;
            notice = undefined;
            persistedNoticePending = false;
            dirtyPersist = null;
            if (boundContext) {
              deps.timers.clear(boundContext, IDLE_TIMER);
              deps.timers.clear(boundContext, THRESHOLD_TIMER);
            }
            if (wasInFlight) {
              enqueuePersist(undefined);
            }
          },
          prepareInput: (_view, message) => {
            if (message.trustedNotification || notice === undefined)
              return null;
            // Pin and persist the recipient message id so crash/restart replay
            // renders identically for this message without leaking to another.
            if (notice === null) {
              notice = message.messageId;
              enqueuePersist(currentSnapshot());
              return { text: CONTEXT_COMPACTED_NOTICE };
            }
            if (notice !== message.messageId) {
              notice = undefined;
              if (persistedNoticePending || dirtyPersist !== null) {
                enqueuePersist(currentSnapshot());
              }
              return null;
            }
            return { text: CONTEXT_COMPACTED_NOTICE };
          },
        };
      },
    },
  });
};
