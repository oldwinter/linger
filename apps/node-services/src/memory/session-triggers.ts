import { safeRegularFileExists } from "./fs-utils.js";
import { createHash, randomUUID } from "node:crypto";
import type postgres from "postgres";
import { loadAnotherMeSubjects } from "./collector.js";
import { createSubjectLane } from "./concurrency.js";
import { memoryDatabase } from "./database.js";
import { localDate, localTimeZone } from "./date.js";
import {
  loadRecordingCandidates,
  recordingSourceVersion,
  syncRecordingTitle,
  type RecordingCandidate,
} from "./recording-collector.js";
import {
  compareSessionlyMessages,
  readSessionlyCheckpoint,
  sourceVersionCoversTranscript,
} from "./sessionly-checkpoint.js";
import {
  recordingTitle,
  SESSION_ID_PATTERN,
  sessionPath,
} from "./session-source.js";
import type { RawSource } from "./search/source-store.js";
import { memoryFilePath } from "./paths.js";
import { filesystemMemoryTaskState } from "./task-state.js";
import type {
  MemoryScheduledTask,
  MemoryTaskExecutionHooks,
} from "./scheduler.js";
import { writeMemoryLog } from "./run-telemetry.js";
import type {
  AnotherMeSubject,
  BoundRecordingSummaryOptions,
} from "./types.js";

export const ROOM_IDLE_MS = 10 * 60_000;
const DISCOVERY_WINDOW_MS = 48 * 3_600_000;
const MAX_QUEUED_TARGETS = 4;
const MAX_INFLIGHT_TARGETS = 16;
/** A version that fails this many runs is skipped until new activity. */
export const MAX_SESSION_TRIGGER_ATTEMPTS = 5;
/** Delay applied when a regeneration is held back waiting for Quick Notes. */
export const QUICK_NOTES_HOLDBACK_DEFER_MS = 60_000;

export interface SessionTriggerTarget {
  tenantId: string;
  memorySubjectKey: string;
  roomId: string;
  date: string;
  recordingId?: string;
  version: string;
  messageId: string;
  messageCreatedAt: string;
  /** Latest activity in the entire Room, not just this business date. */
  lastActivityAt: string;
  /** Explicit Web summary options bound when Memory accepted regeneration. */
  summaryOptions?: BoundRecordingSummaryOptions;
  /** Forces a fresh summary regeneration, bypassing cached summary reuse. */
  forceRegenerate?: boolean;
  /** True while this trigger is parked waiting for Quick Notes to become ready. */
  deferredForQuickNotes?: boolean;
  /** Monotonic PG-clock acceptance timestamp recorded when regeneration was accepted. */
  acceptedAt?: string;
  /** Unique CAS token fencing cross-replica completion, retry, and cleanup writes. */
  runToken?: string;
}

/** Patch options for updating an existing pending recording trigger in place. */
export interface PendingRecordingPatch {
  summaryOptions?: BoundRecordingSummaryOptions;
  forceRegenerate?: boolean;
  deferredForQuickNotes?: boolean;
  preserveSchedule?: boolean;
  nextAttemptAt?: string;
}

/** Input passed to SessionTriggerStore.savePendingAccepted for atomic PG allocation. */
export interface SavePendingAcceptedInput {
  recordingId?: string;
  clockIso?: string;
  pending?: PendingSessionTrigger;
  patchExisting?: {
    summaryOptions?: BoundRecordingSummaryOptions;
    forceRegenerate?: boolean;
    deferredForQuickNotes?: boolean;
    preserveSchedule?: boolean;
    nextAttemptAt: string;
    runToken: string;
  };
}

/** Result of accepting an explicit recording regeneration in Memory. */
export interface AcceptRecordingRegenerationResult {
  outcome: EnqueueRecordingOutcome;
  acceptedAt?: string;
}

const ISO_UTC_MICROS_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/u;

/** Parses an RFC 3339 / ISO-8601 timestamp string into UTC epoch microseconds. */
export function parseIsoTimestampMicros(iso: string): bigint | undefined {
  const match = ISO_UTC_MICROS_PATTERN.exec(iso.trim());
  if (!match) return undefined;
  const [, y, mo, d, h, mi, s, frac = "", tzSign, tzH, tzM] = match;
  const baseMs = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
  );
  if (!Number.isFinite(baseMs)) return undefined;
  const fracMicros = BigInt(frac.padEnd(6, "0").slice(0, 6));
  let offsetUs = 0n;
  if (tzSign && tzH && tzM) {
    const minutes = BigInt(Number(tzH) * 60 + Number(tzM));
    offsetUs = (tzSign === "+" ? -1n : 1n) * minutes * 60_000_000n;
  }
  return BigInt(baseMs) * 1000n + fracMicros + offsetUs;
}

/** Formats UTC epoch microseconds into an RFC 3339 microsecond timestamp string. */
export function formatIsoTimestampMicros(epochUs: bigint): string {
  const ms = Number(epochUs / 1000n);
  const subMsMicros = Number(((epochUs % 1000n) + 1000n) % 1000n);
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, -1)}${String(subMsMicros).padStart(3, "0")}Z`;
}

/** Queries PostgreSQL server clock_timestamp() formatted as RFC 3339 UTC microseconds. */
export async function queryPostgresClockIso(
  sql: postgres.Sql,
): Promise<string | undefined> {
  const rows = await sql<{ accepted_at: string }[]>`
    SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS accepted_at
  `;
  return rows[0]?.accepted_at;
}

/** The authorized candidate, including private questions, stays in memory.
 * Only the identifiers and evidence version belong in a durable trigger. */
interface DiscoveredTarget extends SessionTriggerTarget {
  recording?: { subject: AnotherMeSubject; candidate: RecordingCandidate };
}

export interface PendingSessionTrigger {
  target: SessionTriggerTarget;
  attempts: number;
  nextAttemptAt: string;
  started?: boolean;
}

/** When the monitor first ran and how far its source scan has reached. */
export interface SessionTriggerCursor {
  activatedAt: string;
  scannedAt?: string;
}

/** The monitor's durable state, kept in Memory's schema in production. */
export interface SessionTriggerStore {
  loadCursor(): Promise<SessionTriggerCursor | undefined>;
  saveCursor(cursor: SessionTriggerCursor): Promise<void>;
  loadPending(): Promise<PendingSessionTrigger[]>;
  savePending(key: string, pending: PendingSessionTrigger): Promise<void>;
  removePending(key: string): Promise<void>;
  savePendingAccepted?(
    key: string,
    input: SavePendingAcceptedInput,
  ): Promise<{ acceptedAt: string; pending?: PendingSessionTrigger }>;
  savePendingIfRunToken?(
    key: string,
    expectedRunToken: string | undefined,
    pending: PendingSessionTrigger,
  ): Promise<boolean>;
  removePendingIfRunToken?(
    key: string,
    expectedRunToken: string | undefined,
  ): Promise<boolean>;
}

/** Outcome of an explicit recording summary enqueue request. */
export type EnqueueRecordingOutcome = "enqueued" | "running" | "ready";

export class SessionTriggerMonitor {
  readonly #pending = new Map<string, PendingSessionTrigger>();
  readonly #pendingGeneration = new Map<string, number>();
  readonly #running = new Map<
    string,
    { target: SessionTriggerTarget; execution: Promise<void> }
  >();
  readonly #checkFailures = new Map<
    string,
    {
      version: string;
      attempts: number;
      firstFailedAt: number;
      exhausted: boolean;
    }
  >();
  readonly #keyLane = createSubjectLane();
  readonly #lastAcceptedAtUs = new Map<string, bigint>();
  onRecordingTitleChanged?: (source: RawSource) => void;
  #nextGeneration = 0;
  #loaded = false;
  #loading: Promise<void> | undefined;
  #activatedAt: string | undefined;
  #scannedAt: string | undefined;

  constructor(
    readonly dataRoot: string,
    readonly store: SessionTriggerStore,
    readonly run: (
      input: Extract<MemoryScheduledTask, { task: "wiki" }>,
      period: string,
      reason: "idle" | "recording",
      isReady?: () => Promise<boolean>,
      hooks?: MemoryTaskExecutionHooks,
    ) => Promise<void>,
    readonly loadTargets: (
      now: Date,
      activatedAt: string,
    ) => Promise<DiscoveredTarget[]> = loadSessionTriggerTargets,
    readonly clock: () => Date = () => new Date(),
    readonly queryDbClock?: () => Promise<string | undefined>,
  ) {}

  async poll(now: Date): Promise<void> {
    await this.#load(now);
    const sinceMs = sessionTriggerScanSince(
      {
        activatedAt: this.#activatedAt!,
        ...(this.#scannedAt ? { scannedAt: this.#scannedAt } : {}),
      },
      now,
    );
    const since = new Date(sinceMs).toISOString();
    const candidates = await this.loadTargets(now, since);
    let scannedThrough = now.getTime();
    const seenKeys = new Set<string>();
    for (const { recording, ...target } of candidates) {
      validateTarget(target);
      const key = sessionTriggerTargetKey(target);
      seenKeys.add(key);
      await this.#keyLane(key, async () => {
        if (this.#running.has(key)) return;
        const failedCheck = this.#checkFailures.get(key);
        if (
          failedCheck &&
          failedCheck.version === target.version &&
          failedCheck.exhausted
        )
          return;
        const existing = this.#pending.get(key);
        // Preserve an explicit forced/options-bound regeneration queued for this
        // capture: periodic discovery must never delete it due to an older
        // checkpoint sharing the same recordingSourceVersion, nor drop its bound
        // options. If Quick Notes just settled (discovery returned this capture)
        // or transcript/private Q&A changed, promote it due now and carry options.
        if (existing?.target.forceRegenerate && !existing.started) {
          const wasDeferredForQuickNotes = Boolean(
            existing.target.deferredForQuickNotes,
          );
          const needsUpdate =
            existing.target.version !== target.version ||
            wasDeferredForQuickNotes;
          if (needsUpdate) {
            const upgradedTarget: SessionTriggerTarget = {
              ...target,
              ...(existing.target.summaryOptions
                ? { summaryOptions: existing.target.summaryOptions }
                : {}),
              forceRegenerate: true,
              ...(existing.target.acceptedAt
                ? { acceptedAt: existing.target.acceptedAt }
                : {}),
              ...(existing.target.runToken
                ? { runToken: existing.target.runToken }
                : {}),
            };
            const upgraded: PendingSessionTrigger = {
              ...existing,
              target: upgradedTarget,
              nextAttemptAt: wasDeferredForQuickNotes
                ? now.toISOString()
                : existing.nextAttemptAt,
            };
            if (
              await this.#savePendingCAS(
                key,
                existing.target.runToken,
                upgraded,
              )
            ) {
              this.#setPending(key, upgraded);
            } else {
              this.#deletePending(key);
            }
          }
          return;
        }
        // A stale discovery can still report the prior transcript after an
        // explicit enqueue. Equal source timestamps do not order versions.
        if (
          target.recordingId &&
          existing &&
          !existing.started &&
          existing.attempts === 0 &&
          existing.target.version !== target.version &&
          Date.parse(existing.target.messageCreatedAt) >=
            Date.parse(target.messageCreatedAt)
        )
          return;
        let processedVersion: string | undefined;
        try {
          if (recording)
            processedVersion = await this.#processedRecording(
              target,
              recording,
            );
          else if (await isSessionTargetProcessed(this.dataRoot, target))
            processedVersion = target.version;
          this.#checkFailures.delete(key);
        } catch (error) {
          const previous = this.#checkFailures.get(key);
          const sameVersion = previous && previous.version === target.version;
          const attempts = sameVersion ? previous.attempts + 1 : 1;
          const firstFailedAt = sameVersion
            ? previous.firstFailedAt
            : now.getTime();
          const exhausted =
            attempts >= MAX_SESSION_TRIGGER_ATTEMPTS ||
            now.getTime() - firstFailedAt >= DISCOVERY_WINDOW_MS;
          this.#checkFailures.set(key, {
            version: target.version,
            attempts,
            firstFailedAt,
            exhausted,
          });
          if (!exhausted) {
            // Both discovery queries include the lower bound. Revisit the earliest
            // failed check without holding up other targets. A private question can
            // surface a recording older than this scan, so never widen it past since.
            scannedThrough = Math.min(
              scannedThrough,
              Math.max(sinceMs, Date.parse(target.messageCreatedAt)),
            );
          }
          writeMemoryLog(
            "memory.session_trigger_check_failed",
            {
              source: key,
              attempts,
              ...(exhausted ? { watermark_released: true } : {}),
              error,
            },
            "ERROR",
          );
          return;
        }

        if (existing && (existing.attempts > 0 || existing.started)) {
          if (existing.target.version === target.version) return;
          // A crash can leave the checkpoint upgraded but the durable retry
          // on the old title-bearing version. Only carry it over after the
          // checkpoint also matches the current private context.
          if (
            existing.target.version === processedVersion ||
            (recording &&
              processedVersion === target.version &&
              sourceVersionCoversTranscript(
                existing.target.version,
                recording.candidate.documentVersionId,
                recording.candidate.sha256,
              ))
          ) {
            const migrated = {
              ...existing,
              target: {
                ...target,
                ...(existing.target.summaryOptions
                  ? { summaryOptions: existing.target.summaryOptions }
                  : {}),
                ...(existing.target.forceRegenerate
                  ? { forceRegenerate: true }
                  : {}),
                ...(existing.target.runToken
                  ? { runToken: existing.target.runToken }
                  : {}),
                ...(existing.target.acceptedAt
                  ? { acceptedAt: existing.target.acceptedAt }
                  : {}),
              },
            };
            if (
              await this.#savePendingCAS(
                key,
                existing.target.runToken,
                migrated,
              )
            ) {
              this.#setPending(key, migrated);
            } else {
              this.#deletePending(key);
            }
            return;
          }
        }
        if (processedVersion !== undefined) {
          if (existing) {
            await this.#removePendingCAS(key, existing.target.runToken);
            this.#deletePending(key);
          }
          return;
        }
        const pending: PendingSessionTrigger = {
          target,
          attempts: 0,
          nextAttemptAt: new Date(
            target.recordingId
              ? Date.parse(target.lastActivityAt)
              : Date.parse(target.lastActivityAt) + ROOM_IDLE_MS,
          ).toISOString(),
        };
        // Same version and untouched: only a later Room activity moves it.
        if (
          existing?.target.version !== pending.target.version ||
          existing.nextAttemptAt !== pending.nextAttemptAt
        ) {
          if (existing?.target.runToken) {
            const preserved: PendingSessionTrigger = {
              ...pending,
              target: {
                ...pending.target,
                runToken: existing.target.runToken,
                ...(existing.target.acceptedAt
                  ? { acceptedAt: existing.target.acceptedAt }
                  : {}),
              },
            };
            if (
              await this.#savePendingCAS(
                key,
                existing.target.runToken,
                preserved,
              )
            ) {
              this.#setPending(key, preserved);
            } else {
              this.#deletePending(key);
            }
          } else {
            await this.store.savePending(key, pending);
            this.#setPending(key, pending);
          }
        }
      });
    }
    for (const key of this.#checkFailures.keys()) {
      if (!seenKeys.has(key)) this.#checkFailures.delete(key);
    }
    // A committed recording can remain in flight for the whole duration of
    // an older Wiki refresh. Keep its durable claim, but free the collection
    // slot for new work even when all four slots had been occupied.
    let collecting = this.#running.size;
    if (this.#pending.size > MAX_QUEUED_TARGETS) {
      for (const { target } of [...this.#running.values()]) {
        if (
          target.recordingId &&
          !target.forceRegenerate &&
          (await isSessionTargetProcessed(this.dataRoot, target))
        )
          collecting--;
      }
    }
    let capacityFull = false;
    for (const key of [...this.#pending.keys()]) {
      await this.#keyLane(key, async () => {
        const pending = this.#pending.get(key);
        if (!pending) return;
        if (pending.attempts >= MAX_SESSION_TRIGGER_ATTEMPTS) {
          // Skipped: discovery no longer returns this version, so only new
          // activity (a new version) could have reset it.
          if (Date.parse(pending.target.messageCreatedAt) < Date.parse(since)) {
            await this.#removePendingCAS(key, pending.target.runToken);
            this.#deletePending(key);
          }
          return;
        }
        if (
          this.#running.has(key) ||
          Date.parse(pending.nextAttemptAt) > now.getTime()
        )
          return;
        if (
          collecting >= MAX_QUEUED_TARGETS ||
          this.#running.size >= MAX_INFLIGHT_TARGETS
        ) {
          capacityFull = true;
          return;
        }
        // Reserve the last collection slots for summaries. Once those commit,
        // only the durable claims wait for capacity, without live Wiki pollers.
        const stageOnly =
          this.#running.size >= MAX_INFLIGHT_TARGETS - MAX_QUEUED_TARGETS;
        if (
          stageOnly &&
          (!pending.target.recordingId ||
            (pending.started &&
              !pending.target.forceRegenerate &&
              (await isSessionTargetProcessed(this.dataRoot, pending.target))))
        )
          return;
        if (
          this.#pending.get(key) !== pending ||
          this.#running.has(key) ||
          collecting >= MAX_QUEUED_TARGETS ||
          this.#running.size >= MAX_INFLIGHT_TARGETS
        )
          return;
        const expectedGeneration = this.#pendingGeneration.get(key);
        if (expectedGeneration === undefined) return;
        collecting++;
        const execution = this.#execute(
          key,
          pending,
          expectedGeneration,
          stageOnly,
        )
          .catch(() => {
            writeMemoryLog(
              "memory_session_trigger_state_write_failed",
              { source: key },
              "ERROR",
            );
          })
          .finally(() => {
            this.#running.delete(key);
          });
        this.#running.set(key, { target: pending.target, execution });
      });
      if (capacityFull) break;
    }
    this.#scannedAt = new Date(scannedThrough).toISOString();
    await this.store.saveCursor({
      activatedAt: this.#activatedAt!,
      scannedAt: this.#scannedAt,
    });
  }

  async idle(): Promise<void> {
    await Promise.all(
      [...this.#running.values()].map(({ execution }) => execution),
    );
  }

  /**
   * Queues an explicit recording summary run immediately with fresh attempts.
   * Serializes per target key against poll() and #execute(), and runs optional
   * `prepare` only when the key is not currently running so callers never
   * delete a checkpoint produced by an in-flight or just-completed run.
   */
  async enqueueRecording(
    target: SessionTriggerTarget,
    now: Date = this.clock(),
    prepare?: () => Promise<"enqueue" | "ready">,
  ): Promise<EnqueueRecordingOutcome> {
    const { outcome } = await this.#enqueueRecordingInternal(
      target,
      now,
      prepare,
      false,
    );
    return outcome;
  }

  /**
   * Queues or replaces a recording summary trigger and assigns a strictly
   * monotonic PostgreSQL-clock acceptance timestamp inside the per-key lane.
   * Returns `{ outcome: "ready" }` without an `acceptedAt` when `prepare`
   * confirms a non-forced summary is already ready.
   */
  async acceptRecordingRegeneration(
    target: SessionTriggerTarget,
    now: Date = this.clock(),
    checkReady?: () => Promise<"enqueue" | "ready">,
    afterPersisted?: () => Promise<void>,
    options?: { deferredUntil?: Date },
  ): Promise<AcceptRecordingRegenerationResult> {
    return this.#enqueueRecordingInternal(
      target,
      now,
      checkReady,
      true,
      afterPersisted,
      options,
    );
  }

  /**
   * Assigns a strictly monotonic PostgreSQL-clock acceptance timestamp inside
   * the per-key lane for an already-pending or Quick-Notes-held regeneration,
   * optionally updating the queued trigger's bound options in place.
   */
  async touchPendingRecordingRegeneration(
    key: string,
    now: Date = this.clock(),
    patch?: PendingRecordingPatch,
    recordingId?: string,
    fallbackTarget?: SessionTriggerTarget,
  ): Promise<string> {
    await this.#load(now);
    if (fallbackTarget) validateTarget(fallbackTarget);
    return this.#keyLane(key, async () => {
      const clockIso = this.queryDbClock
        ? await this.queryDbClock()
        : undefined;
      const runToken = randomUUID();
      const nextAttemptAt = patch?.nextAttemptAt ?? now.toISOString();
      const fallbackPending: PendingSessionTrigger | undefined = fallbackTarget
        ? {
            target: { ...fallbackTarget, runToken },
            attempts: 0,
            nextAttemptAt,
          }
        : undefined;
      if (this.store.savePendingAccepted) {
        const res = await this.store.savePendingAccepted(key, {
          ...(recordingId ? { recordingId } : {}),
          ...(clockIso ? { clockIso } : {}),
          ...(fallbackPending ? { pending: fallbackPending } : {}),
          ...(patch
            ? {
                patchExisting: {
                  ...(patch.summaryOptions
                    ? { summaryOptions: patch.summaryOptions }
                    : {}),
                  ...(patch.forceRegenerate ? { forceRegenerate: true } : {}),
                  ...(patch.deferredForQuickNotes
                    ? { deferredForQuickNotes: true }
                    : {}),
                  ...(patch.preserveSchedule ? { preserveSchedule: true } : {}),
                  nextAttemptAt,
                  runToken,
                },
              }
            : {}),
        });
        this.#recordAcceptedAt(key, res.acceptedAt);
        if (res.pending) {
          this.#setPending(key, res.pending);
          this.#checkFailures.delete(key);
        }
        return res.acceptedAt;
      }
      const acceptedAt = this.#bumpLocalAcceptedAt(key, now, clockIso);
      const existing = this.#pending.get(key);
      if (patch && existing) {
        const nextAttemptMs = patch.preserveSchedule
          ? Math.max(
              Date.parse(existing.nextAttemptAt),
              Date.parse(nextAttemptAt),
            )
          : Date.parse(nextAttemptAt);
        const nextTarget: SessionTriggerTarget = {
          ...existing.target,
          acceptedAt,
          runToken,
          ...(patch.summaryOptions
            ? { summaryOptions: patch.summaryOptions }
            : {}),
          ...(patch.forceRegenerate ? { forceRegenerate: true } : {}),
          ...(patch.deferredForQuickNotes
            ? { deferredForQuickNotes: true }
            : {}),
        };
        const updated: PendingSessionTrigger = {
          target: nextTarget,
          attempts: 0,
          nextAttemptAt: new Date(nextAttemptMs).toISOString(),
        };
        await this.store.savePending(key, updated);
        this.#setPending(key, updated);
        this.#checkFailures.delete(key);
      } else if (fallbackPending) {
        const stored: PendingSessionTrigger = {
          ...fallbackPending,
          target: { ...fallbackPending.target, acceptedAt },
        };
        await this.store.savePending(key, stored);
        this.#setPending(key, stored);
        this.#checkFailures.delete(key);
      }
      return acceptedAt;
    });
  }

  async #enqueueRecordingInternal(
    target: SessionTriggerTarget,
    now: Date,
    prepare: (() => Promise<"enqueue" | "ready">) | undefined,
    assignAcceptedAt: boolean,
    afterPersisted?: () => Promise<void>,
    options?: { deferredUntil?: Date },
  ): Promise<AcceptRecordingRegenerationResult> {
    await this.#load(now);
    validateTarget(target);
    if (!target.recordingId) {
      throw new TypeError("Recording trigger requires recordingId");
    }
    const key = sessionTriggerTargetKey(target);
    return this.#keyLane(key, async () => {
      const active = this.#running.get(key)?.target;
      const explicitForceOrOptions =
        Boolean(target.forceRegenerate) || target.summaryOptions !== undefined;
      if (active) {
        const queued = this.#pending.get(key)?.target ?? active;
        if (
          !explicitForceOrOptions &&
          (target.version === active.version ||
            target.version === queued.version ||
            Date.parse(target.messageCreatedAt) <
              Date.parse(queued.messageCreatedAt))
        ) {
          if (!assignAcceptedAt) return { outcome: "running" };
          const clockIso = this.queryDbClock
            ? await this.queryDbClock()
            : undefined;
          const acceptedAt = this.store.savePendingAccepted
            ? (
                await this.store.savePendingAccepted(key, {
                  recordingId: target.recordingId,
                  ...(clockIso ? { clockIso } : {}),
                })
              ).acceptedAt
            : this.#bumpLocalAcceptedAt(key, now, clockIso);
          this.#recordAcceptedAt(key, acceptedAt);
          return { outcome: "running", acceptedAt };
        }
        // Persist the replacement without touching the running checkpoint.
        // Its fresh runToken and generation fence completion/retry of the old run.
      } else if (prepare && (await prepare()) === "ready") {
        return { outcome: "ready" };
      }

      const nextAttemptAt = (options?.deferredUntil ?? now).toISOString();
      if (!assignAcceptedAt) {
        const pending: PendingSessionTrigger = {
          target,
          attempts: 0,
          nextAttemptAt,
        };
        await this.store.savePending(key, pending);
        this.#setPending(key, pending);
        this.#checkFailures.delete(key);
        return { outcome: "enqueued" };
      }

      const clockIso = this.queryDbClock
        ? await this.queryDbClock()
        : undefined;
      const runToken = randomUUID();
      const basePending: PendingSessionTrigger = {
        target: { ...target, runToken },
        attempts: 0,
        nextAttemptAt,
      };
      let acceptedAt: string;
      let storedPending: PendingSessionTrigger;
      if (this.store.savePendingAccepted) {
        const saved = await this.store.savePendingAccepted(key, {
          recordingId: target.recordingId,
          ...(clockIso ? { clockIso } : {}),
          pending: basePending,
        });
        acceptedAt = saved.acceptedAt;
        storedPending = saved.pending ?? {
          ...basePending,
          target: { ...basePending.target, acceptedAt },
        };
      } else {
        acceptedAt = this.#bumpLocalAcceptedAt(key, now, clockIso);
        storedPending = {
          ...basePending,
          target: { ...basePending.target, acceptedAt },
        };
        await this.store.savePending(key, storedPending);
      }
      this.#recordAcceptedAt(key, acceptedAt);
      this.#setPending(key, storedPending);
      this.#checkFailures.delete(key);
      if (!active && afterPersisted) {
        await afterPersisted();
      }
      return { outcome: "enqueued", acceptedAt };
    });
  }

  #bumpLocalAcceptedAt(
    key: string,
    now: Date,
    clockIso: string | undefined,
  ): string {
    const candidateUs =
      (clockIso ? parseIsoTimestampMicros(clockIso) : undefined) ??
      BigInt(now.getTime()) * 1000n;
    const prev = this.#lastAcceptedAtUs.get(key);
    const nextUs =
      prev !== undefined && candidateUs <= prev ? prev + 1n : candidateUs;
    this.#lastAcceptedAtUs.set(key, nextUs);
    return formatIsoTimestampMicros(nextUs);
  }

  #recordAcceptedAt(key: string, acceptedAt: string): void {
    const parsed = parseIsoTimestampMicros(acceptedAt);
    if (parsed === undefined) return;
    const prev = this.#lastAcceptedAtUs.get(key);
    if (prev === undefined || parsed > prev) {
      this.#lastAcceptedAtUs.set(key, parsed);
    }
  }

  async #savePendingCAS(
    key: string,
    expectedRunToken: string | undefined,
    pending: PendingSessionTrigger,
  ): Promise<boolean> {
    if (this.store.savePendingIfRunToken) {
      return this.store.savePendingIfRunToken(key, expectedRunToken, pending);
    }
    await this.store.savePending(key, pending);
    return true;
  }

  async #removePendingCAS(
    key: string,
    expectedRunToken: string | undefined,
  ): Promise<boolean> {
    if (this.store.removePendingIfRunToken) {
      return this.store.removePendingIfRunToken(key, expectedRunToken);
    }
    await this.store.removePending(key);
    return true;
  }

  /** Return the matched checkpoint version, including a legacy version on
   * its first title sync, so a pending retry can follow the migration. */
  async #processedRecording(
    target: SessionTriggerTarget,
    recording: NonNullable<DiscoveredTarget["recording"]>,
  ): Promise<string | undefined> {
    const checkpoint = await readSessionlyCheckpoint(this.dataRoot, target);
    if (!checkpoint) return undefined;
    if (checkpoint.recordingTitle === recordingTitle(recording.candidate))
      return checkpoint.sourceVersion === target.version &&
        (await sessionFileExists(this.dataRoot, target))
        ? target.version
        : undefined;

    const synced = await syncRecordingTitle(
      this.dataRoot,
      recording.subject,
      recording.candidate,
      checkpoint,
      { onTitleChanged: this.onRecordingTitleChanged },
    );
    return synced ? checkpoint.sourceVersion : undefined;
  }

  async #execute(
    key: string,
    pending: PendingSessionTrigger,
    expectedGeneration: number,
    stageOnly: boolean,
  ): Promise<void> {
    const target = pending.target;
    const expectedRunToken = target.runToken;
    const resume = Boolean(pending.started || pending.attempts > 0);
    let currentDispatched: PendingSessionTrigger = {
      ...pending,
      started: true,
    };
    let currentGeneration: number | undefined;
    // An hourly CRM success can clear the shared marker, but cannot
    // acknowledge this source's interrupted downstream Daily/Wiki work.
    await this.#keyLane(key, async () => {
      if (
        this.#pending.get(key) !== pending ||
        this.#pendingGeneration.get(key) !== expectedGeneration
      ) {
        return;
      }
      if (
        !(await this.#savePendingCAS(key, expectedRunToken, currentDispatched))
      ) {
        this.#deletePending(key);
        return;
      }
      currentGeneration = this.#setPending(key, currentDispatched);
    });
    if (currentGeneration === undefined) return;
    let deferredForQuickNotes = false;
    const clearForceRegenerate = async () => {
      await this.#keyLane(key, async () => {
        if (
          this.#pending.get(key) !== currentDispatched ||
          this.#pendingGeneration.get(key) !== currentGeneration
        ) {
          return;
        }
        if (
          !currentDispatched.target.forceRegenerate &&
          !currentDispatched.target.deferredForQuickNotes
        ) {
          return;
        }
        const settledTarget: SessionTriggerTarget = {
          ...currentDispatched.target,
        };
        delete settledTarget.forceRegenerate;
        delete settledTarget.deferredForQuickNotes;
        const settled: PendingSessionTrigger = {
          ...currentDispatched,
          target: settledTarget,
        };
        if (await this.#savePendingCAS(key, expectedRunToken, settled)) {
          currentDispatched = settled;
          currentGeneration = this.#setPending(key, settled);
        } else {
          this.#deletePending(key);
        }
      });
    };
    const hooks: MemoryTaskExecutionHooks = {
      onRecordingSummaryStaged: clearForceRegenerate,
      onRecordingDeferredForQuickNotes: () => {
        deferredForQuickNotes = true;
      },
    };
    try {
      await this.run(
        {
          task: "wiki",
          date: target.date,
          concurrency: 1,
          memorySubjectKey: target.memorySubjectKey,
          resumeDownstream: true,
          ...(stageOnly ? { stageOnly: true } : {}),
          roomId: target.roomId,
          ...(target.recordingId ? { recordingId: target.recordingId } : {}),
          ...(target.summaryOptions
            ? { summaryOptions: target.summaryOptions }
            : {}),
          ...(target.forceRegenerate ? { forceRegenerate: true } : {}),
          ...(target.deferredForQuickNotes
            ? { deferredForQuickNotes: true }
            : {}),
        },
        `${key}:${target.version}`,
        target.recordingId ? "recording" : "idle",
        async () => {
          if (
            !resume &&
            !target.forceRegenerate &&
            (await isSessionTargetProcessed(this.dataRoot, target))
          )
            return false;
          if (resume || target.recordingId) return true;
          // The serial writer may have been busy for minutes. Re-read metadata
          // at dequeue time, including activity on a newer business date.
          const now = this.clock();
          const candidates = await this.loadTargets(
            now,
            target.messageCreatedAt,
          );
          const room = candidates.filter(
            (candidate) =>
              !candidate.recordingId &&
              candidate.tenantId === target.tenantId &&
              candidate.memorySubjectKey === target.memorySubjectKey &&
              candidate.roomId === target.roomId,
          );
          return (
            room.length > 0 &&
            room.every(
              (candidate) =>
                Date.parse(candidate.lastActivityAt) + ROOM_IDLE_MS <=
                now.getTime(),
            )
          );
        },
        hooks,
      );
      if (deferredForQuickNotes) {
        const parked: PendingSessionTrigger = {
          target: {
            ...currentDispatched.target,
            deferredForQuickNotes: true,
          },
          attempts: pending.attempts,
          nextAttemptAt: new Date(
            this.clock().getTime() + QUICK_NOTES_HOLDBACK_DEFER_MS,
          ).toISOString(),
        };
        await this.#keyLane(key, async () => {
          if (
            this.#pending.get(key) !== currentDispatched ||
            this.#pendingGeneration.get(key) !== currentGeneration
          ) {
            return;
          }
          if (await this.#savePendingCAS(key, expectedRunToken, parked)) {
            this.#setPending(key, parked);
          } else {
            this.#deletePending(key);
          }
        });
        return;
      }
      if (!stageOnly)
        await this.#remove(
          key,
          currentDispatched,
          currentGeneration,
          expectedRunToken,
        );
      else if (currentDispatched.target.forceRegenerate) {
        await clearForceRegenerate();
      }
    } catch {
      const attempts = pending.attempts + 1;
      const next = {
        ...currentDispatched,
        attempts,
        nextAttemptAt: new Date(
          this.clock().getTime() +
            Math.min(60_000 * 2 ** Math.min(attempts - 1, 6), 3_600_000),
        ).toISOString(),
      };
      let persisted = false;
      await this.#keyLane(key, async () => {
        if (
          this.#pending.get(key) !== currentDispatched ||
          this.#pendingGeneration.get(key) !== currentGeneration
        ) {
          return;
        }
        if (!(await this.#savePendingCAS(key, expectedRunToken, next))) {
          this.#deletePending(key);
          return;
        }
        this.#setPending(key, next);
        persisted = true;
      });
      if (!persisted) return;
      if (attempts >= MAX_SESSION_TRIGGER_ATTEMPTS)
        writeMemoryLog(
          "memory_session_trigger_skipped",
          {
            source: key,
            attempts,
            memorySubjectKey: target.memorySubjectKey,
            roomId: target.roomId,
            date: target.date,
          },
          "ERROR",
        );
      else
        writeMemoryLog("memory_session_trigger_retry", {
          source: key,
          attempts,
          nextAttemptAt: next.nextAttemptAt,
        });
    }
  }

  async #remove(
    key: string,
    expected?: PendingSessionTrigger,
    expectedGeneration?: number,
    expectedRunToken?: string,
  ): Promise<void> {
    await this.#keyLane(key, async () => {
      if (expected !== undefined && this.#pending.get(key) !== expected) return;
      if (
        expectedGeneration !== undefined &&
        this.#pendingGeneration.get(key) !== expectedGeneration
      )
        return;
      await this.#removePendingCAS(key, expectedRunToken);
      this.#deletePending(key);
    });
  }

  #setPending(key: string, pending: PendingSessionTrigger): number {
    const generation = ++this.#nextGeneration;
    this.#pending.set(key, pending);
    this.#pendingGeneration.set(key, generation);
    return generation;
  }

  #deletePending(key: string): void {
    this.#pending.delete(key);
    this.#pendingGeneration.delete(key);
  }
  async #load(now: Date): Promise<void> {
    if (this.#loaded) return;
    if (!this.#loading) {
      this.#loading = (async () => {
        const cursor = await this.store.loadCursor();
        if (cursor) {
          this.#activatedAt = cursor.activatedAt;
          this.#scannedAt = cursor.scannedAt;
        } else {
          this.#activatedAt = now.toISOString();
          await this.store.saveCursor({ activatedAt: this.#activatedAt });
        }
        for (const pending of await this.store.loadPending()) {
          const pendingKey = sessionTriggerTargetKey(pending.target);
          this.#setPending(pendingKey, pending);
          const acceptedUs = pending.target.acceptedAt
            ? parseIsoTimestampMicros(pending.target.acceptedAt)
            : undefined;
          if (acceptedUs !== undefined) {
            const prev = this.#lastAcceptedAtUs.get(pendingKey);
            if (prev === undefined || acceptedUs > prev) {
              this.#lastAcceptedAtUs.set(pendingKey, acceptedUs);
            }
          }
        }
        this.#loaded = true;
      })().finally(() => {
        this.#loading = undefined;
      });
    }
    await this.#loading;
  }
}

function validateTarget(target: SessionTriggerTarget): void {
  if (
    !target ||
    ![
      target.tenantId,
      target.memorySubjectKey,
      target.roomId,
      ...(target.recordingId ? [target.recordingId] : []),
    ].every((value) => SESSION_ID_PATTERN.test(value)) ||
    !target.version ||
    !Number.isFinite(Date.parse(target.lastActivityAt)) ||
    !Number.isFinite(Date.parse(target.messageCreatedAt))
  )
    throw new Error("Invalid Session trigger target");
  sessionPath(target.date, target.roomId, target.recordingId);
}

/** Stable primary key shared by SessionTriggerMonitor and meeting status reads. */
export function sessionTriggerTargetKey(
  target: Pick<
    SessionTriggerTarget,
    "tenantId" | "memorySubjectKey" | "date" | "roomId" | "recordingId"
  >,
): string {
  return createHash("sha256")
    .update(
      `${target.tenantId}:${target.memorySubjectKey}:${sessionPath(target.date, target.roomId, target.recordingId)}`,
    )
    .digest("hex");
}

/** Earliest activity timestamp that SessionTriggerMonitor will still discover. */
export function sessionTriggerScanSince(
  cursor: SessionTriggerCursor,
  now: Date,
): number {
  const activated = Date.parse(cursor.activatedAt);
  const scanned = Date.parse(cursor.scannedAt ?? cursor.activatedAt);
  return Math.max(
    activated,
    Math.min(now.getTime() - DISCOVERY_WINDOW_MS, scanned),
  );
}

export async function isSessionTargetProcessed(
  dataRoot: string,
  target: SessionTriggerTarget,
): Promise<boolean> {
  // A recording has its own persistent trigger until both follow-ups
  // finish. Another capture's day-wide marker must not replay this one.
  if (
    !target.recordingId &&
    (await filesystemMemoryTaskState.hasWikiPending(
      dataRoot,
      target.date,
      target.memorySubjectKey,
    ))
  )
    return false;
  const checkpoint = await readSessionlyCheckpoint(dataRoot, target);
  if (!checkpoint) return false;
  const processed = target.recordingId
    ? checkpoint.sourceVersion === target.version
    : compareSessionlyMessages(
        {
          id: checkpoint.lastMessage.messageId,
          createdAt: checkpoint.lastMessage.createdAt,
        },
        { id: target.messageId, createdAt: target.messageCreatedAt },
      ) >= 0;
  return processed && sessionFileExists(dataRoot, target);
}

async function sessionFileExists(
  dataRoot: string,
  target: SessionTriggerTarget,
): Promise<boolean> {
  return safeRegularFileExists(
    memoryFilePath(
      dataRoot,
      target.memorySubjectKey,
      sessionPath(target.date, target.roomId, target.recordingId),
    ),
    { rootDir: dataRoot },
  );
}

export async function loadSessionTriggerTargets(
  _now: Date,
  since: string,
): Promise<DiscoveredTarget[]> {
  const subjects = await loadAnotherMeSubjects();
  const targets: DiscoveredTarget[] = [];
  for (const subject of subjects) {
    targets.push(...(await loadRoomActivity(subject, since)));
    for (const recording of await loadRecordingCandidates(subject, since)) {
      targets.push({
        recording: { subject, candidate: recording },
        tenantId: subject.tenantId,
        memorySubjectKey: subject.memorySubjectKey,
        roomId: recording.roomId,
        recordingId: recording.captureId,
        date: recording.date,
        version: recordingSourceVersion(recording),
        messageId: recording.documentVersionId,
        messageCreatedAt: recording.readyAt,
        lastActivityAt: recording.readyAt,
      });
    }
  }
  return targets;
}

async function loadRoomActivity(
  subject: AnotherMeSubject,
  since: string,
): Promise<SessionTriggerTarget[]> {
  return queryRoomActivity(memoryDatabase(), subject, since);
}

export async function queryRoomActivity(
  sql: postgres.Sql,
  subject: Pick<
    AnotherMeSubject,
    "tenantId" | "agentManagementId" | "memorySubjectKey"
  >,
  since: string,
): Promise<SessionTriggerTarget[]> {
  const rows = await sql<
    { room_id: string; id: string; created_at: Date; last_activity_at: Date }[]
  >`
      SELECT DISTINCT ON (message.room_id, local_day)
        message.room_id, message.id, message.created_at,
        (message.created_at AT TIME ZONE ${localTimeZone()}::text)::date AS local_day,
        (SELECT max(latest.created_at) FROM memory_source.conversation_messages latest WHERE latest.tenant_id = message.tenant_id AND latest.room_id = message.room_id) AS last_activity_at
      FROM memory_source.conversation_messages message
      JOIN memory_source.subject_rooms room ON room.room_id = message.room_id AND room.tenant_id = message.tenant_id AND room.agent_management_id = ${subject.agentManagementId}
      WHERE message.created_at >= ${since}::timestamptz
      ORDER BY message.room_id, local_day, message.created_at DESC, message.id DESC
    `;
  return rows.map((row) => ({
    tenantId: subject.tenantId,
    memorySubjectKey: subject.memorySubjectKey,
    roomId: row.room_id,
    date: localDate(row.created_at),
    version: `${row.created_at.toISOString()}:${row.id}`,
    messageId: row.id,
    messageCreatedAt: row.created_at.toISOString(),
    lastActivityAt: row.last_activity_at.toISOString(),
  }));
}
