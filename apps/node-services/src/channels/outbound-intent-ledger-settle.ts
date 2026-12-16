import type { JsonLogger } from "@linger/service-kit/node";

import {
  buildOutboundIntentSettlementReport,
  classifyDbCardForOwnConflictSettlement,
  CONFLICT_READBACK_KEY,
  LEDGER_RETRY_DELAY_MS,
  reportStatusDetailedOrFallback,
  syncAuthoritativePostSettlementCardState,
  type IntentLedgerRunnerTarget,
  type PendingOutboundIntentSettlement,
  type RecordPendingOutboundIntentInput,
  type SettlePendingIntentsDeps,
} from "./outbound-intent-ledger-readback.js";
import {
  loadOutboundIntentLedgerFile,
  mutateOutboundIntentLedgerFile,
  type PersistedOutboundIntentEntry,
} from "./outbound-intent-ledger-store.js";
import {
  stripTransientOutboundProgressFields,
  type OutboundEventProgress,
  type OutboundInFlightIntent,
} from "./outbound-progress.js";
import {
  parsePendingCardState,
  parsePendingCardTransition,
} from "./pending-card-codec.js";
import type { InternalIMChannelBinding } from "./teamhub-client.js";

const DEFAULT_SETTLE_ATTEMPT_TIMEOUT_MS = 1_500;
export const FOREIGN_INTENT_WATCH_KEY = "__foreign_intent_watch__";

export interface OwnConflictedIntentLedgerOps {
  readonly isEntryCurrent: (
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ) => boolean;
  readonly clearEntryIfMatches: (
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ) => boolean;
  readonly promoteOwnConflictToPendingWrite: (
    input: RecordPendingOutboundIntentInput,
    expectedEntry?: PendingOutboundIntentSettlement,
  ) => void;
}

/**
 * Serializes an in-memory ledger settlement entry into its credential-free
 * persisted handoff file representation.
 */
export function serializeSettlementToPersistedEntry(
  entry: PendingOutboundIntentSettlement,
): PersistedOutboundIntentEntry {
  if (entry.state === "foreign_intent_watch") {
    return {
      kind: "foreign_watch",
      bindingId: entry.bindingId,
      roomId: entry.roomId,
      roomSeq: entry.roomSeq,
      ...(entry.roomEpoch !== undefined ? { roomEpoch: entry.roomEpoch } : {}),
      ...(entry.foreignIntentId
        ? { observedIntentId: entry.foreignIntentId }
        : {}),
      ...(entry.intentId !== FOREIGN_INTENT_WATCH_KEY
        ? { conflictedIntentId: entry.intentId }
        : {}),
      updatedAt: entry.updatedAt,
    };
  }
  if (entry.state === "needs_readback") {
    return {
      kind: "needs_readback",
      bindingId: entry.bindingId,
      roomId: entry.roomId,
      roomSeq: entry.roomSeq,
      ...(entry.roomEpoch !== undefined ? { roomEpoch: entry.roomEpoch } : {}),
      ...(entry.intentId !== CONFLICT_READBACK_KEY
        ? { conflictedIntentId: entry.intentId }
        : {}),
      ...(entry.ownFallback ? { ownFallback: entry.ownFallback } : {}),
      updatedAt: entry.updatedAt,
    };
  }
  return {
    bindingId: entry.bindingId,
    roomId: entry.roomId,
    ...(entry.roomEpoch !== undefined ? { roomEpoch: entry.roomEpoch } : {}),
    intentId: entry.intentId,
    kind: entry.kind,
    confirmedProgress: entry.confirmedProgress,
    ...(entry.advanceWatermarkSeq !== undefined
      ? { advanceWatermarkSeq: entry.advanceWatermarkSeq }
      : {}),
    ...(entry.clearOutboundProgress ? { clearOutboundProgress: true } : {}),
    ...(entry.closedDecisionId
      ? { closedDecisionId: entry.closedDecisionId }
      : {}),
    ...(entry.clearTransition ? { clearTransition: true } : {}),
    ...(entry.clearStaleQuestionDelivery
      ? { clearStaleQuestionDelivery: true }
      : {}),
    ...(entry.clearActiveCardRef ? { clearActiveCardRef: true } : {}),
    ...(entry.failureReport ? { failureReport: entry.failureReport } : {}),
    updatedAt: entry.updatedAt,
  };
}

/**
 * Returns true when an on-disk entry matches `expected`'s exact identity
 * `(bindingId, roomId, roomEpoch, state/kind, intentId/foreignIntentId)`.
 */
export function matchesPersistedEntryIdentity(
  item: PersistedOutboundIntentEntry,
  expected: PendingOutboundIntentSettlement,
): boolean {
  if (
    item.bindingId !== expected.bindingId ||
    item.roomId !== expected.roomId ||
    item.roomEpoch !== expected.roomEpoch
  ) {
    return false;
  }
  if (expected.state === "foreign_intent_watch") {
    const expectedConflicted =
      expected.intentId === FOREIGN_INTENT_WATCH_KEY
        ? undefined
        : expected.intentId;
    return (
      item.kind === "foreign_watch" &&
      item.observedIntentId === expected.foreignIntentId &&
      item.conflictedIntentId === expectedConflicted
    );
  }
  if (expected.state === "needs_readback") {
    const itemKey =
      item.kind === "needs_readback"
        ? item.conflictedIntentId || CONFLICT_READBACK_KEY
        : undefined;
    return item.kind === "needs_readback" && itemKey === expected.intentId;
  }
  return (
    (item.kind === "zero_post_revoke" || item.kind === "post_2xx_checkpoint") &&
    item.intentId === expected.intentId
  );
}

/**
 * Returns true when `diskEpoch` is strictly newer than `candidateEpoch`
 * (including when disk carries a confirmed epoch while candidate is epoch-less).
 */
export function isDiskEpochStrictlyNewer(
  diskEpoch: number | undefined,
  candidateEpoch: number | undefined,
): boolean {
  if (diskEpoch === undefined) return false;
  if (candidateEpoch === undefined) return true;
  return diskEpoch > candidateEpoch;
}

export function maxPersistedEntryEpoch(
  entries: readonly PersistedOutboundIntentEntry[],
): number | undefined {
  let max: number | undefined;
  for (const item of entries) {
    if (
      item.roomEpoch !== undefined &&
      (max === undefined || item.roomEpoch > max)
    ) {
      max = item.roomEpoch;
    }
  }
  return max;
}

/**
 * Returns true when `item` (already filtered to `expected.bindingId`) conflicts
 * with an expected entry mutation/deletion (for example a concurrent `R2`
 * `foreign_watch`, a different `needs_readback`, or a different room/epoch).
 */
export function isDiskEntryConflictingWithExpected(
  item: PersistedOutboundIntentEntry,
  expected: PendingOutboundIntentSettlement,
): boolean {
  if (matchesPersistedEntryIdentity(item, expected)) {
    return false;
  }
  if (item.kind === "foreign_watch" || item.kind === "needs_readback") {
    return true;
  }
  if (
    item.roomId !== expected.roomId ||
    item.roomEpoch !== expected.roomEpoch
  ) {
    return true;
  }
  return expected.state !== "pending_write";
}

/**
 * Evaluates a binding's on-disk entries against `expected` without mutating
 * disk, distinguishing an exact match from concurrent replacement or removal.
 */
export function inspectBindingDiskEntriesForExpected(
  diskEntries: readonly PersistedOutboundIntentEntry[],
  bindingId: string,
  expected: PendingOutboundIntentSettlement,
): {
  readonly matched: boolean;
  readonly conflicting: readonly PersistedOutboundIntentEntry[];
  readonly forBinding: readonly PersistedOutboundIntentEntry[];
  readonly otherBindings: readonly PersistedOutboundIntentEntry[];
} {
  const forBinding: PersistedOutboundIntentEntry[] = [];
  const otherBindings: PersistedOutboundIntentEntry[] = [];
  const conflicting: PersistedOutboundIntentEntry[] = [];
  let matched = false;
  for (const item of diskEntries) {
    if (item.bindingId !== bindingId) {
      otherBindings.push(item);
      continue;
    }
    forBinding.push(item);
    if (matchesPersistedEntryIdentity(item, expected)) {
      matched = true;
    } else if (isDiskEntryConflictingWithExpected(item, expected)) {
      conflicting.push(item);
    }
  }
  return { matched, conflicting, forBinding, otherBindings };
}

/**
 * Checks whether the on-disk handoff file holds any entry for `bindingId` that
 * differs from `expected` (for example a newer `(R2, epoch2, tok2)` foreign
 * watch written concurrently), returning those entries so callers never erase them.
 */
export function findConflictingDiskEntriesForBinding(
  persistPath: string | undefined,
  bindingId: string,
  expected: PendingOutboundIntentSettlement,
  logger?: JsonLogger,
): PersistedOutboundIntentEntry[] | undefined {
  if (!persistPath) return undefined;
  const onDisk = loadOutboundIntentLedgerFile(persistPath, logger);
  const inspected = inspectBindingDiskEntriesForExpected(
    onDisk,
    bindingId,
    expected,
  );
  return inspected.conflicting.length > 0
    ? [...inspected.forBinding]
    : undefined;
}

/**
 * Merges this instance's in-memory snapshot with the latest locked on-disk
 * entries without ever deleting unrelated bindings or downgrading newer-epoch
 * / higher-precedence (`foreign_watch` > `needs_readback` > `pending_write`)
 * entries written by another instance.
 */
export function mergeSnapshotEntriesWithDisk(
  diskEntries: readonly PersistedOutboundIntentEntry[],
  memoryByBinding: ReadonlyMap<
    string,
    ReadonlyMap<string, PendingOutboundIntentSettlement>
  >,
  maxIntentsPerBinding: number,
): PersistedOutboundIntentEntry[] {
  const diskByBinding = new Map<string, PersistedOutboundIntentEntry[]>();
  for (const item of diskEntries) {
    let list = diskByBinding.get(item.bindingId);
    if (!list) {
      list = [];
      diskByBinding.set(item.bindingId, list);
    }
    list.push(item);
  }
  const merged: PersistedOutboundIntentEntry[] = [];
  const visitedBindings = new Set<string>();

  for (const [bindingId, perBinding] of memoryByBinding) {
    visitedBindings.add(bindingId);
    const memList: PersistedOutboundIntentEntry[] = [];
    for (const entry of perBinding.values()) {
      memList.push(serializeSettlementToPersistedEntry(entry));
    }
    const diskList = diskByBinding.get(bindingId);
    if (!diskList || diskList.length === 0) {
      merged.push(...memList);
      continue;
    }
    if (memList.length === 0) {
      merged.push(...diskList);
      continue;
    }
    const diskEpoch = maxPersistedEntryEpoch(diskList);
    const memEpoch = maxPersistedEntryEpoch(memList);
    if (isDiskEpochStrictlyNewer(diskEpoch, memEpoch)) {
      merged.push(...diskList);
      continue;
    }
    if (isDiskEpochStrictlyNewer(memEpoch, diskEpoch)) {
      merged.push(...memList);
      continue;
    }
    const diskWatch = diskList.find((e) => e.kind === "foreign_watch");
    const memWatch = memList.find((e) => e.kind === "foreign_watch");
    if (diskWatch && !memWatch) {
      merged.push(...diskList);
      continue;
    }
    if (diskWatch && memWatch) {
      const preferMem =
        memWatch.roomId === diskWatch.roomId &&
        memWatch.observedIntentId === diskWatch.observedIntentId &&
        memWatch.updatedAt > diskWatch.updatedAt;
      merged.push(...(preferMem ? memList : diskList));
      continue;
    }
    if (memWatch && !diskWatch) {
      const diskDiffRoom = diskList.some((e) => e.roomId !== memWatch.roomId);
      const diskNewer = diskList.some((e) => e.updatedAt >= memWatch.updatedAt);
      merged.push(...(diskDiffRoom && diskNewer ? diskList : memList));
      continue;
    }
    const diskHasReadback = diskList.some((e) => e.kind === "needs_readback");
    const memHasReadback = memList.some((e) => e.kind === "needs_readback");
    if (diskHasReadback && !memHasReadback) {
      merged.push(...diskList);
      continue;
    }
    if (memHasReadback && !diskHasReadback) {
      merged.push(...memList);
      continue;
    }
    const combinedByKey = new Map<string, PersistedOutboundIntentEntry>();
    const keyOf = (item: PersistedOutboundIntentEntry): string =>
      item.kind === "needs_readback"
        ? `rb:${item.conflictedIntentId || CONFLICT_READBACK_KEY}`
        : item.kind === "foreign_watch"
          ? FOREIGN_INTENT_WATCH_KEY
          : `pw:${item.intentId}`;
    for (const item of diskList) {
      combinedByKey.set(keyOf(item), item);
    }
    for (const item of memList) {
      const key = keyOf(item);
      const existing = combinedByKey.get(key);
      if (!existing || item.updatedAt > existing.updatedAt) {
        combinedByKey.set(key, item);
      }
    }
    const combined = [...combinedByKey.values()];
    if (combined.length > maxIntentsPerBinding) {
      merged.push(...combined.slice(combined.length - maxIntentsPerBinding));
    } else {
      merged.push(...combined);
    }
  }

  for (const [bindingId, diskList] of diskByBinding) {
    if (!visitedBindings.has(bindingId)) {
      merged.push(...diskList);
    }
  }
  return merged;
}

export type DiskBindingMutationResult =
  | { readonly status: "committed" }
  | { readonly status: "lock_failed" }
  | {
      readonly status: "conflict";
      readonly diskForBinding: readonly PersistedOutboundIntentEntry[];
    };

/**
 * Atomically records a `pending_write` entry into the locked handoff file,
 * refusing to overwrite a `foreign_watch`, newer epoch, or conflicting entry,
 * and preserving all unrelated bindings.
 */
export function applyPendingWriteToDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly intentId: string;
    readonly roomEpoch: number | undefined;
    readonly entry: PendingOutboundIntentSettlement;
    readonly allowReplaceOwnNeedsReadback: boolean;
    readonly expectedEntry?: PendingOutboundIntentSettlement | undefined;
    readonly maxIntentsPerBinding: number;
  },
  logger?: JsonLogger,
): DiskBindingMutationResult {
  const {
    bindingId,
    intentId,
    roomEpoch,
    entry,
    allowReplaceOwnNeedsReadback,
    expectedEntry,
    maxIntentsPerBinding,
  } = params;
  const persisted = serializeSettlementToPersistedEntry(entry);
  const outcome = mutateOutboundIntentLedgerFile(
    persistPath,
    (diskEntries) => {
      const otherBindings = diskEntries.filter(
        (item) => item.bindingId !== bindingId,
      );
      const diskForBinding = diskEntries.filter(
        (item) => item.bindingId === bindingId,
      );
      if (expectedEntry) {
        const inspected = inspectBindingDiskEntriesForExpected(
          diskEntries,
          bindingId,
          expectedEntry,
        );
        if (inspected.conflicting.length > 0 || !inspected.matched) {
          return {
            write: false,
            result: { accepted: false, diskForBinding: inspected.forBinding },
          };
        }
      } else {
        if (diskForBinding.some((item) => item.kind === "foreign_watch")) {
          return {
            write: false,
            result: { accepted: false, diskForBinding },
          };
        }
        if (
          isDiskEpochStrictlyNewer(
            maxPersistedEntryEpoch(diskForBinding),
            roomEpoch,
          )
        ) {
          return {
            write: false,
            result: { accepted: false, diskForBinding },
          };
        }
        if (
          !allowReplaceOwnNeedsReadback &&
          diskForBinding.some(
            (item) =>
              item.kind === "needs_readback" &&
              (item.conflictedIntentId || CONFLICT_READBACK_KEY) === intentId,
          )
        ) {
          return {
            write: false,
            result: { accepted: false, diskForBinding },
          };
        }
      }
      const nextForBinding = diskForBinding.filter((item) => {
        if (
          (item.kind === "zero_post_revoke" ||
            item.kind === "post_2xx_checkpoint") &&
          item.intentId === intentId
        ) {
          return false;
        }
        if (
          allowReplaceOwnNeedsReadback &&
          item.kind === "needs_readback" &&
          (item.conflictedIntentId || CONFLICT_READBACK_KEY) === intentId
        ) {
          return false;
        }
        return true;
      });
      nextForBinding.push(persisted);
      const trimmed =
        nextForBinding.length > maxIntentsPerBinding
          ? nextForBinding.slice(nextForBinding.length - maxIntentsPerBinding)
          : nextForBinding;
      return {
        write: true,
        nextEntries: [...otherBindings, ...trimmed],
        result: { accepted: true, diskForBinding: trimmed },
      };
    },
    logger,
  );
  if (!outcome.locked) return { status: "lock_failed" };
  if (!outcome.result.accepted) {
    return {
      status: "conflict",
      diskForBinding: outcome.result.diskForBinding,
    };
  }
  return { status: "committed" };
}

/**
 * Atomically transitions `bindingId` to `needs_readback` inside the locked
 * handoff file, refusing to downgrade `foreign_watch`, newer epochs, or
 * replaced `expectedEntry`, while preserving all unrelated bindings.
 */
export function applyConflictReadbackToDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly intentId: string;
    readonly roomEpoch: number | undefined;
    readonly nextEntry: PendingOutboundIntentSettlement;
    readonly expectedEntry?: PendingOutboundIntentSettlement | undefined;
  },
  logger?: JsonLogger,
): DiskBindingMutationResult {
  const { bindingId, intentId, roomEpoch, nextEntry, expectedEntry } = params;
  const persisted = serializeSettlementToPersistedEntry(nextEntry);
  const outcome = mutateOutboundIntentLedgerFile(
    persistPath,
    (diskEntries) => {
      const otherBindings = diskEntries.filter(
        (item) => item.bindingId !== bindingId,
      );
      const diskForBinding = diskEntries.filter(
        (item) => item.bindingId === bindingId,
      );
      if (expectedEntry) {
        const inspected = inspectBindingDiskEntriesForExpected(
          diskEntries,
          bindingId,
          expectedEntry,
        );
        if (inspected.conflicting.length > 0 || !inspected.matched) {
          return {
            write: false,
            result: { accepted: false, diskForBinding: inspected.forBinding },
          };
        }
      } else {
        if (diskForBinding.some((item) => item.kind === "foreign_watch")) {
          return {
            write: false,
            result: { accepted: false, diskForBinding },
          };
        }
        if (
          isDiskEpochStrictlyNewer(
            maxPersistedEntryEpoch(diskForBinding),
            roomEpoch,
          )
        ) {
          return {
            write: false,
            result: { accepted: false, diskForBinding },
          };
        }
      }
      const nextForBinding = diskForBinding.filter(
        (item) =>
          item.kind === "needs_readback" &&
          (item.conflictedIntentId || CONFLICT_READBACK_KEY) !== intentId,
      );
      nextForBinding.push(persisted);
      return {
        write: true,
        nextEntries: [...otherBindings, ...nextForBinding],
        result: { accepted: true, diskForBinding: nextForBinding },
      };
    },
    logger,
  );
  if (!outcome.locked) return { status: "lock_failed" };
  if (!outcome.result.accepted) {
    return {
      status: "conflict",
      diskForBinding: outcome.result.diskForBinding,
    };
  }
  return { status: "committed" };
}

/**
 * Atomically transitions `bindingId` to read-only `foreign_watch` inside the
 * locked handoff file, refusing to clobber a newer epoch or concurrently
 * replaced `expectedEntry`, while preserving all unrelated bindings.
 */
export function applyForeignWatchToDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly roomEpoch: number | undefined;
    readonly watchEntry: PendingOutboundIntentSettlement;
    readonly expectedEntry?: PendingOutboundIntentSettlement | undefined;
  },
  logger?: JsonLogger,
): DiskBindingMutationResult {
  const { bindingId, roomEpoch, watchEntry, expectedEntry } = params;
  const persisted = serializeSettlementToPersistedEntry(watchEntry);
  const outcome = mutateOutboundIntentLedgerFile(
    persistPath,
    (diskEntries) => {
      const otherBindings = diskEntries.filter(
        (item) => item.bindingId !== bindingId,
      );
      const diskForBinding = diskEntries.filter(
        (item) => item.bindingId === bindingId,
      );
      if (expectedEntry) {
        const inspected = inspectBindingDiskEntriesForExpected(
          diskEntries,
          bindingId,
          expectedEntry,
        );
        if (inspected.conflicting.length > 0 || !inspected.matched) {
          return {
            write: false,
            result: { accepted: false, diskForBinding: inspected.forBinding },
          };
        }
      } else if (
        isDiskEpochStrictlyNewer(
          maxPersistedEntryEpoch(diskForBinding),
          roomEpoch,
        )
      ) {
        return {
          write: false,
          result: { accepted: false, diskForBinding },
        };
      }
      return {
        write: true,
        nextEntries: [...otherBindings, persisted],
        result: { accepted: true, diskForBinding: [persisted] },
      };
    },
    logger,
  );
  if (!outcome.locked) return { status: "lock_failed" };
  if (!outcome.result.accepted) {
    return {
      status: "conflict",
      diskForBinding: outcome.result.diskForBinding,
    };
  }
  return { status: "committed" };
}

/**
 * Atomically deletes ONLY the exact entry `expected` for `bindingId` inside
 * the locked handoff file, returning `conflict` with the newer disk entries if
 * another instance replaced or superseded `expected` on disk.
 */
export function applyClearExpectedEntryOnDisk(
  persistPath: string,
  bindingId: string,
  expected: PendingOutboundIntentSettlement,
  logger?: JsonLogger,
): DiskBindingMutationResult {
  const outcome = mutateOutboundIntentLedgerFile(
    persistPath,
    (diskEntries) => {
      const inspected = inspectBindingDiskEntriesForExpected(
        diskEntries,
        bindingId,
        expected,
      );
      if (inspected.conflicting.length > 0) {
        return {
          write: false,
          result: { cleared: false, diskForBinding: inspected.forBinding },
        };
      }
      if (!inspected.matched) {
        return {
          write: false,
          result: { cleared: true, diskForBinding: inspected.forBinding },
        };
      }
      const remainingForBinding = inspected.forBinding.filter(
        (item) => !matchesPersistedEntryIdentity(item, expected),
      );
      return {
        write: true,
        nextEntries: [...inspected.otherBindings, ...remainingForBinding],
        result: { cleared: true, diskForBinding: remainingForBinding },
      };
    },
    logger,
  );
  if (!outcome.locked) return { status: "lock_failed" };
  if (!outcome.result.cleared) {
    return {
      status: "conflict",
      diskForBinding: outcome.result.diskForBinding,
    };
  }
  return { status: "committed" };
}

/** Atomically removes a single non-foreign-watch `intentId` entry from disk. */
export function applyClearIntentOnDisk(
  persistPath: string,
  bindingId: string,
  intentId: string,
  logger?: JsonLogger,
): void {
  mutateOutboundIntentLedgerFile(
    persistPath,
    (diskEntries) => {
      const nextEntries = diskEntries.filter((item) => {
        if (item.bindingId !== bindingId) return true;
        if (item.kind === "foreign_watch") return true;
        if (item.kind === "needs_readback") {
          return (
            (item.conflictedIntentId || CONFLICT_READBACK_KEY) !== intentId
          );
        }
        return item.intentId !== intentId;
      });
      if (nextEntries.length === diskEntries.length) {
        return { write: false, result: undefined };
      }
      return { write: true, nextEntries, result: undefined };
    },
    logger,
  );
}

/** Atomically removes all entries for `bindingId` from disk, preserving others. */
export function applyClearBindingOnDisk(
  persistPath: string,
  bindingId: string,
  logger?: JsonLogger,
): void {
  mutateOutboundIntentLedgerFile(
    persistPath,
    (diskEntries) => {
      const nextEntries = diskEntries.filter(
        (item) => item.bindingId !== bindingId,
      );
      if (nextEntries.length === diskEntries.length) {
        return { write: false, result: undefined };
      }
      return { write: true, nextEntries, result: undefined };
    },
    logger,
  );
}

/**
 * Hydrates persisted ledger entries into the in-memory per-binding map while
 * preserving `foreign_watch` dominance and LRU bounds.
 */
export function hydrateLedgerBindingsFromPersisted(
  byBinding: Map<string, Map<string, PendingOutboundIntentSettlement>>,
  loaded: readonly PersistedOutboundIntentEntry[],
  options: {
    readonly maxIntentsPerBinding: number;
    readonly nextEntrySeq: () => number;
    readonly trimBindingsLru: () => void;
  },
): void {
  for (const item of loaded) {
    let perBinding = byBinding.get(item.bindingId);
    if (!perBinding) {
      perBinding = new Map();
      byBinding.set(item.bindingId, perBinding);
      options.trimBindingsLru();
    }
    switch (item.kind) {
      case "foreign_watch": {
        perBinding.clear();
        perBinding.set(FOREIGN_INTENT_WATCH_KEY, {
          entrySeq: options.nextEntrySeq(),
          kind: "zero_post_revoke",
          state: "foreign_intent_watch",
          bindingId: item.bindingId,
          intentId: item.conflictedIntentId || FOREIGN_INTENT_WATCH_KEY,
          ...(item.observedIntentId
            ? { foreignIntentId: item.observedIntentId }
            : {}),
          roomId: item.roomId,
          roomSeq: item.roomSeq,
          roomEpoch: item.roomEpoch,
          confirmedProgress: {
            roomId: item.roomId,
            roomSeq: item.roomSeq,
            sentChunks: 0,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          watchPolls: 0,
          updatedAt: item.updatedAt,
        });
        break;
      }
      case "needs_readback": {
        if (perBinding.has(FOREIGN_INTENT_WATCH_KEY)) {
          break;
        }
        const key = item.conflictedIntentId || CONFLICT_READBACK_KEY;
        for (const [existingKey, existingItem] of perBinding) {
          if (existingKey !== key && existingItem.state === "pending_write") {
            perBinding.delete(existingKey);
          }
        }
        perBinding.set(key, {
          entrySeq: options.nextEntrySeq(),
          kind: item.ownFallback ? "post_2xx_checkpoint" : "zero_post_revoke",
          state: "needs_readback",
          bindingId: item.bindingId,
          intentId: key,
          roomId: item.roomId,
          roomSeq: item.roomSeq,
          roomEpoch: item.roomEpoch,
          confirmedProgress: item.ownFallback?.confirmedProgress ?? {
            roomId: item.roomId,
            roomSeq: item.roomSeq,
            sentChunks: 0,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          ...(item.ownFallback ? { ownFallback: item.ownFallback } : {}),
          updatedAt: item.updatedAt,
        });
        break;
      }
      case "zero_post_revoke":
      case "post_2xx_checkpoint": {
        if (perBinding.has(FOREIGN_INTENT_WATCH_KEY)) {
          break;
        }
        const existing = perBinding.get(item.intentId);
        if (existing?.state === "needs_readback") {
          break;
        }
        perBinding.set(item.intentId, {
          entrySeq: options.nextEntrySeq(),
          kind: item.kind,
          state: "pending_write",
          bindingId: item.bindingId,
          intentId: item.intentId,
          roomId: item.roomId,
          roomSeq: item.confirmedProgress.roomSeq,
          roomEpoch: item.roomEpoch,
          confirmedProgress: item.confirmedProgress,
          ...(item.advanceWatermarkSeq !== undefined
            ? { advanceWatermarkSeq: item.advanceWatermarkSeq }
            : {}),
          ...(item.clearOutboundProgress
            ? { clearOutboundProgress: true }
            : {}),
          ...(item.closedDecisionId
            ? { closedDecisionId: item.closedDecisionId }
            : {}),
          ...(item.clearTransition ? { clearTransition: true } : {}),
          ...(item.clearStaleQuestionDelivery
            ? { clearStaleQuestionDelivery: true }
            : {}),
          ...(item.clearActiveCardRef ? { clearActiveCardRef: true } : {}),
          ...(item.failureReport ? { failureReport: item.failureReport } : {}),
          updatedAt: item.updatedAt,
        });
        while (perBinding.size > options.maxIntentsPerBinding) {
          const oldest = perBinding.keys().next().value;
          if (oldest === undefined) break;
          perBinding.delete(oldest);
        }
        break;
      }
      default: {
        const _exhaustive: never = item;
        void _exhaustive;
      }
    }
  }
}

/**
 * Settles THIS process's own still-armed `inFlightIntent` (`tok1`) observed on
 * authoritative read-back under exact entry-identity and `(roomId, roomEpoch)`
 * CAS, clearing any superseded old Card A while protecting newer Card C.
 */
export async function settleOwnConflictedIntentFromReadback(
  ledger: OwnConflictedIntentLedgerOps,
  runner: IntentLedgerRunnerTarget,
  entry: PendingOutboundIntentSettlement,
  ownIntent: OutboundInFlightIntent,
  binding: InternalIMChannelBinding,
  deps: SettlePendingIntentsDeps,
): Promise<boolean> {
  const bindingId = runner.bindingId;
  const ownIntentId = ownIntent.intentId?.trim();
  if (!ownIntentId) {
    deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    return false;
  }
  const preRoomId = runner.roomId;
  const preEpoch = runner.outboundRoomEpoch;
  const fallback = entry.ownFallback;
  const baseProgress: OutboundEventProgress =
    stripTransientOutboundProgressFields(
      fallback?.confirmedProgress ?? {
        ...entry.confirmedProgress,
        ...(entry.confirmedProgress.cardSent
          ? { cardPersisted: true, cardStatePatch: undefined }
          : {}),
      },
    );
  const dbCard = parsePendingCardState(binding.pending_card);
  const dbRef =
    binding.adapter_state?.active_card_ref &&
    typeof binding.adapter_state.active_card_ref === "object"
      ? (binding.adapter_state.active_card_ref as Record<string, unknown>)
      : undefined;
  const dbTransition = parsePendingCardTransition(
    binding.adapter_state?.pending_card_transition,
  );
  const dbWatermark =
    !binding.outbound_room_id || binding.outbound_room_id === ownIntent.roomId
      ? binding.outbound_room_seq
      : 0;
  let decisionClosed = false;
  if (fallback?.decisionId) {
    if (deps.teamHub.checkDecisionOpen) {
      const openState = await deps.teamHub.checkDecisionOpen(
        bindingId,
        fallback.decisionId,
      );
      if (
        !ledger.isEntryCurrent(bindingId, entry) ||
        runner.roomId !== preRoomId ||
        runner.outboundRoomEpoch !== preEpoch
      ) {
        return false;
      }
      if (openState === "error") {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return false;
      }
      decisionClosed = openState === "closed";
    } else if (!dbCard || dbCard.decisionId !== fallback.decisionId) {
      decisionClosed = true;
    }
  }
  const clearDecision =
    decisionClosed && fallback?.decisionId
      ? classifyDbCardForOwnConflictSettlement({
          dbCard,
          dbRef,
          dbTransition,
          dbWatermark,
          ownRoomId: ownIntent.roomId,
          ownRoomSeq: ownIntent.roomSeq,
          targetDecisionId: fallback.decisionId,
          supersededDecisionId: fallback.supersededDecisionId,
        })
      : undefined;
  const closedDecisionId = clearDecision?.clearDecisionId;
  const clearActiveCardRef = Boolean(clearDecision?.clearActiveCardRef);
  const preserveDbCard = Boolean(clearDecision?.preserveDbCard);
  const settlementInput: RecordPendingOutboundIntentInput = {
    kind: fallback ? "post_2xx_checkpoint" : entry.kind,
    bindingId,
    intentId: ownIntentId,
    roomId: ownIntent.roomId,
    roomSeq: ownIntent.roomSeq,
    roomEpoch: ownIntent.roomEpoch ?? entry.roomEpoch,
    confirmedProgress: baseProgress,
    ...(fallback?.advanceWatermarkSeq !== undefined
      ? { advanceWatermarkSeq: fallback.advanceWatermarkSeq }
      : {}),
    ...(fallback?.clearOutboundProgress ? { clearOutboundProgress: true } : {}),
    ...(closedDecisionId ? { closedDecisionId } : {}),
    ...(fallback?.clearTransition ? { clearTransition: true } : {}),
    ...(fallback?.clearStaleQuestionDelivery
      ? { clearStaleQuestionDelivery: true }
      : {}),
    ...(clearActiveCardRef ? { clearActiveCardRef: true } : {}),
    ...(entry.failureReport ? { failureReport: entry.failureReport } : {}),
  };
  const report = buildOutboundIntentSettlementReport(settlementInput);
  const outcome = await reportStatusDetailedOrFallback(
    deps.teamHub,
    bindingId,
    report,
    AbortSignal.timeout(DEFAULT_SETTLE_ATTEMPT_TIMEOUT_MS),
  );
  if (!ledger.isEntryCurrent(bindingId, entry)) {
    return false;
  }
  if (outcome.ok) {
    const cleared = ledger.clearEntryIfMatches(bindingId, entry);
    if (
      !cleared ||
      runner.roomId !== preRoomId ||
      runner.outboundRoomEpoch !== preEpoch ||
      runner.roomId !== ownIntent.roomId ||
      (entry.roomEpoch !== undefined &&
        runner.outboundRoomEpoch !== undefined &&
        runner.outboundRoomEpoch !== entry.roomEpoch)
    ) {
      return false;
    }
    if (settlementInput.clearOutboundProgress) {
      const targetSeq =
        settlementInput.advanceWatermarkSeq ?? ownIntent.roomSeq;
      if (targetSeq > runner.outboundSeq) {
        runner.outboundSeq = targetSeq;
      }
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
    } else if (runner.outboundSeq < ownIntent.roomSeq) {
      runner.outboundProgress = settlementInput.confirmedProgress;
    }
    if (
      settlementInput.clearTransition &&
      runner.pendingCardTransition &&
      runner.pendingCardTransition.roomId === ownIntent.roomId &&
      runner.pendingCardTransition.roomSeq <= ownIntent.roomSeq
    ) {
      runner.pendingCardTransition = undefined;
    }
    if (settlementInput.clearStaleQuestionDelivery) {
      runner.pendingQuestionDelivery = undefined;
    }
    const clearedDecisionIds = new Set<string>();
    if (fallback?.decisionId) clearedDecisionIds.add(fallback.decisionId);
    if (closedDecisionId) clearedDecisionIds.add(closedDecisionId);
    await syncAuthoritativePostSettlementCardState(runner, outcome, {
      expectedRoomId: ownIntent.roomId,
      expectedRoomEpoch: preEpoch,
      isStillValid: () =>
        runner.roomId === preRoomId &&
        runner.outboundRoomEpoch === preEpoch &&
        runner.roomId === ownIntent.roomId,
      attemptedCardClear: Boolean(decisionClosed && !preserveDbCard),
      clearedDecisionIds,
      preserveFallbackCard: preserveDbCard,
      fallbackBinding: binding,
      teamHub: deps.teamHub,
    });
    return true;
  }
  if (outcome.reason === "not_found") {
    ledger.clearEntryIfMatches(bindingId, entry);
    if (
      runner.roomId === preRoomId &&
      runner.outboundRoomEpoch === preEpoch &&
      runner.foreignIntentWatch?.roomId === entry.roomId &&
      runner.foreignIntentWatch.roomEpoch === entry.roomEpoch
    ) {
      runner.foreignIntentWatch = undefined;
    }
    deps.reconcileBestEffort?.();
    return false;
  }
  if (outcome.reason === "uncertain") {
    if (
      runner.roomId === preRoomId &&
      runner.outboundRoomEpoch === preEpoch &&
      ledger.isEntryCurrent(bindingId, entry)
    ) {
      ledger.promoteOwnConflictToPendingWrite(settlementInput, entry);
    }
    deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    return false;
  }
  deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
  return false;
}
