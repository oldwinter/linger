import type { JsonLogger } from "@linger/service-kit/node";

import {
  buildOutboundIntentSettlementReport,
  captureRunnerCardStateSnapshot,
  classifyDbCardForOwnConflictSettlement,
  CONFLICT_READBACK_KEY,
  hasRunnerCardStateDrifted,
  LEDGER_RETRY_DELAY_MS,
  reportStatusDetailedOrFallback,
  resolveUnpersistedSentCardGuard,
  syncAuthoritativePostSettlementCardState,
  type IntentLedgerRunnerTarget,
  type PendingOutboundIntentSettlement,
  type RecordPendingOutboundIntentInput,
  type SettlePendingIntentsDeps,
} from "./outbound-intent-ledger-readback.js";
import {
  buildOutboundIntentEntryFilename,
  buildOwnerIntentEntryFilename,
  deleteOutboundIntentLedgerEntriesForBinding,
  deleteOutboundIntentLedgerEntry,
  deleteOutboundIntentLedgerEntryByFilename,
  loadOutboundIntentLedgerEntries,
  readOutboundIntentLedgerEntryByFilename,
  tryClaimDeadOwnerArmedEntry,
  writeOutboundIntentLedgerEntry,
  type LedgerEntryWriteResult,
  type PersistedNeedsReadbackIntentEntry,
  type PersistedOutboundIntentEntry,
  type PersistedOwnerArmedIntentEntry,
  type PersistedPendingWriteIntentEntry,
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
  ) => boolean | void;
}

/** Returns the owned `intentId` for owner-side persisted entries, else undefined. */
export function ownedIntentIdOfPersistedEntry(
  entry: PersistedOutboundIntentEntry,
): string | undefined {
  switch (entry.kind) {
    case "owner_armed":
    case "zero_post_revoke":
    case "post_2xx_checkpoint":
      return entry.intentId;
    case "needs_readback":
      return entry.conflictedIntentId;
    case "foreign_watch":
      return undefined;
    default: {
      const _exhaustive: never = entry;
      return _exhaustive;
    }
  }
}

/** Returns true when `entry` is an owner-side record (`owner__...`). */
export function isOwnerPersistedEntry(
  entry: PersistedOutboundIntentEntry,
): boolean {
  return ownedIntentIdOfPersistedEntry(entry) !== undefined;
}

function ownerProofKey(
  bindingId: string,
  roomId: string,
  roomEpoch: number | undefined,
  intentId: string,
): string {
  return `${bindingId}\0${roomId}\0${roomEpoch !== undefined ? String(roomEpoch) : "u"}\0${intentId}`;
}

/**
 * Serializes an in-memory ledger settlement entry into its credential-free
 * persisted per-entry representation.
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
 * Returns true when `item` (already filtered to `expected.bindingId`) reflects
 * a strictly newer room epoch that supersedes `expected`. Same-epoch watcher
 * records (`watch__...`) and owner records (`owner__...`) live in isolated
 * files and NEVER conflict with each other.
 */
export function isDiskEntryConflictingWithExpected(
  item: PersistedOutboundIntentEntry,
  expected: PendingOutboundIntentSettlement,
): boolean {
  if (matchesPersistedEntryIdentity(item, expected)) {
    return false;
  }
  if (isDiskEpochStrictlyNewer(item.roomEpoch, expected.roomEpoch)) {
    return true;
  }
  return false;
}

/**
 * Evaluates a binding's on-disk entries against `expected` without mutating
 * disk, distinguishing an exact match from strictly newer-epoch supersession.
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

export type DiskBindingWriteResult =
  | { readonly status: "written"; readonly filePath: string }
  | { readonly status: "failed"; readonly error: unknown }
  | {
      readonly status: "conflict";
      readonly diskForBinding: readonly PersistedOutboundIntentEntry[];
    };

export type DiskBindingDeleteResult =
  | { readonly status: "deleted"; readonly filePath: string }
  | { readonly status: "already_absent"; readonly filePath: string }
  | { readonly status: "failed"; readonly error: unknown }
  | {
      readonly status: "conflict";
      readonly diskForBinding: readonly PersistedOutboundIntentEntry[];
    };

function pruneStrictlyOlderEpochFilesForBinding(
  persistPath: string,
  newEpoch: number | undefined,
  diskForBinding: readonly PersistedOutboundIntentEntry[],
  keepFilename: string,
  logger?: JsonLogger,
): void {
  if (newEpoch === undefined) return;
  for (const item of diskForBinding) {
    if (!isDiskEpochStrictlyNewer(newEpoch, item.roomEpoch)) {
      continue;
    }
    const itemFilename = buildOutboundIntentEntryFilename(item);
    if (itemFilename === keepFilename) continue;
    deleteOutboundIntentLedgerEntryByFilename(
      persistPath,
      itemFilename,
      logger,
    );
  }
}

/** Atomically writes an isolated `owner_armed` proof file (`owner__...`). */
export function applyOwnerArmedToDisk(
  persistPath: string,
  entry: PersistedOwnerArmedIntentEntry,
  logger?: JsonLogger,
): LedgerEntryWriteResult {
  return writeOutboundIntentLedgerEntry(persistPath, entry, logger);
}

/**
 * Atomically writes an isolated owner `pending_write` file (`owner__...`),
 * completely unaffected by any observer's `watch__...` file for the same
 * token/epoch, while refusing strictly older-epoch writes.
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
  },
  logger?: JsonLogger,
): DiskBindingWriteResult {
  const {
    bindingId,
    intentId,
    roomEpoch,
    entry,
    allowReplaceOwnNeedsReadback,
    expectedEntry,
  } = params;
  const persisted = serializeSettlementToPersistedEntry(entry);
  const diskForBinding = loadOutboundIntentLedgerEntries(persistPath, {
    bindingIdFilter: bindingId,
    includeLegacy: false,
    logger,
  });

  if (expectedEntry) {
    const inspected = inspectBindingDiskEntriesForExpected(
      diskForBinding,
      bindingId,
      expectedEntry,
    );
    if (
      inspected.conflicting.length > 0 ||
      (!inspected.matched &&
        expectedEntry.diskPersisted !== false &&
        expectedEntry.state !== "foreign_intent_watch")
    ) {
      return {
        status: "conflict",
        diskForBinding: inspected.forBinding,
      };
    }
  } else {
    if (
      isDiskEpochStrictlyNewer(
        maxPersistedEntryEpoch(diskForBinding),
        roomEpoch,
      )
    ) {
      return { status: "conflict", diskForBinding };
    }
    if (
      !allowReplaceOwnNeedsReadback &&
      diskForBinding.some(
        (item) =>
          item.kind === "needs_readback" &&
          item.roomId === entry.roomId &&
          item.roomEpoch === entry.roomEpoch &&
          item.conflictedIntentId === intentId,
      )
    ) {
      return { status: "conflict", diskForBinding };
    }
  }

  const writeRes = writeOutboundIntentLedgerEntry(
    persistPath,
    persisted,
    logger,
  );
  if (writeRes.status === "written") {
    pruneStrictlyOlderEpochFilesForBinding(
      persistPath,
      roomEpoch,
      diskForBinding,
      buildOutboundIntentEntryFilename(persisted),
      logger,
    );
  }
  return writeRes;
}

/**
 * Atomically writes an isolated `needs_readback` file (in `owner__...` when
 * scoped to our own conflicted `intentId`, or `watch__...` when generic),
 * refusing strictly older-epoch writes or replaced `expectedEntry`.
 */
export function applyConflictReadbackToDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly roomEpoch: number | undefined;
    readonly nextEntry: PendingOutboundIntentSettlement;
    readonly expectedEntry?: PendingOutboundIntentSettlement | undefined;
  },
  logger?: JsonLogger,
): DiskBindingWriteResult {
  const { bindingId, roomEpoch, nextEntry, expectedEntry } = params;
  const persisted = serializeSettlementToPersistedEntry(nextEntry);
  const diskForBinding = loadOutboundIntentLedgerEntries(persistPath, {
    bindingIdFilter: bindingId,
    includeLegacy: false,
    logger,
  });

  if (expectedEntry) {
    const inspected = inspectBindingDiskEntriesForExpected(
      diskForBinding,
      bindingId,
      expectedEntry,
    );
    if (
      inspected.conflicting.length > 0 ||
      (!inspected.matched &&
        expectedEntry.diskPersisted !== false &&
        expectedEntry.state !== "foreign_intent_watch")
    ) {
      return {
        status: "conflict",
        diskForBinding: inspected.forBinding,
      };
    }
  } else if (
    isDiskEpochStrictlyNewer(maxPersistedEntryEpoch(diskForBinding), roomEpoch)
  ) {
    return { status: "conflict", diskForBinding };
  }

  const writeRes = writeOutboundIntentLedgerEntry(
    persistPath,
    persisted,
    logger,
  );
  if (writeRes.status === "written") {
    pruneStrictlyOlderEpochFilesForBinding(
      persistPath,
      roomEpoch,
      diskForBinding,
      buildOutboundIntentEntryFilename(persisted),
      logger,
    );
  }
  return writeRes;
}

/**
 * Atomically writes an isolated observer `foreign_watch` file (`watch__...`),
 * refusing to clobber strictly newer epochs or replaced `expectedEntry`, and
 * never modifying or deleting any owner `owner__...` file owned by another
 * writer.
 */
export function applyForeignWatchToDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly roomEpoch: number | undefined;
    readonly watchEntry: PendingOutboundIntentSettlement;
    readonly expectedEntry?: PendingOutboundIntentSettlement | undefined;
    readonly previousWatch?: PendingOutboundIntentSettlement | undefined;
  },
  logger?: JsonLogger,
): DiskBindingWriteResult {
  const { bindingId, roomEpoch, watchEntry, expectedEntry, previousWatch } =
    params;
  const persisted = serializeSettlementToPersistedEntry(watchEntry);
  const diskForBinding = loadOutboundIntentLedgerEntries(persistPath, {
    bindingIdFilter: bindingId,
    includeLegacy: false,
    logger,
  });

  if (expectedEntry) {
    const inspected = inspectBindingDiskEntriesForExpected(
      diskForBinding,
      bindingId,
      expectedEntry,
    );
    if (
      inspected.conflicting.length > 0 ||
      (!inspected.matched &&
        expectedEntry.diskPersisted !== false &&
        expectedEntry.state !== "foreign_intent_watch")
    ) {
      return {
        status: "conflict",
        diskForBinding: inspected.forBinding,
      };
    }
  } else if (
    isDiskEpochStrictlyNewer(maxPersistedEntryEpoch(diskForBinding), roomEpoch)
  ) {
    return { status: "conflict", diskForBinding };
  }

  const writeRes = writeOutboundIntentLedgerEntry(
    persistPath,
    persisted,
    logger,
  );
  if (writeRes.status === "failed") {
    return writeRes;
  }

  const nextFilename = buildOutboundIntentEntryFilename(persisted);
  if (expectedEntry) {
    const expectedFilename = buildOutboundIntentEntryFilename(
      serializeSettlementToPersistedEntry(expectedEntry),
    );
    if (expectedFilename !== nextFilename) {
      deleteOutboundIntentLedgerEntryByFilename(
        persistPath,
        expectedFilename,
        logger,
      );
    }
  }
  if (previousWatch) {
    const prevFilename = buildOutboundIntentEntryFilename(
      serializeSettlementToPersistedEntry(previousWatch),
    );
    if (prevFilename !== nextFilename) {
      deleteOutboundIntentLedgerEntryByFilename(
        persistPath,
        prevFilename,
        logger,
      );
    }
  }
  if (
    persisted.kind === "foreign_watch" &&
    persisted.conflictedIntentId &&
    persisted.conflictedIntentId !== persisted.observedIntentId
  ) {
    for (const item of diskForBinding) {
      if (
        ownedIntentIdOfPersistedEntry(item) !== persisted.conflictedIntentId
      ) {
        continue;
      }
      const conflictedFilename = buildOutboundIntentEntryFilename(item);
      if (conflictedFilename !== nextFilename) {
        deleteOutboundIntentLedgerEntryByFilename(
          persistPath,
          conflictedFilename,
          logger,
        );
      }
    }
  }
  pruneStrictlyOlderEpochFilesForBinding(
    persistPath,
    roomEpoch,
    diskForBinding,
    nextFilename,
    logger,
  );
  return writeRes;
}

/**
 * Unlinks ONLY the exact per-entry file for `expected` without touching any
 * other entry or binding. Returns `failed` on real filesystem errors so
 * callers never mistake failed cleanup for settlement, and returns `conflict`
 * when a strictly newer room epoch exists on disk.
 */
export function applyClearExpectedEntryOnDisk(
  persistPath: string,
  bindingId: string,
  expected: PendingOutboundIntentSettlement,
  logger?: JsonLogger,
): DiskBindingDeleteResult {
  const diskForBinding = loadOutboundIntentLedgerEntries(persistPath, {
    bindingIdFilter: bindingId,
    includeLegacy: false,
    logger,
  });
  const persistedExpected = serializeSettlementToPersistedEntry(expected);
  const delRes = deleteOutboundIntentLedgerEntry(
    persistPath,
    persistedExpected,
    logger,
  );
  if (delRes.status === "failed") {
    return delRes;
  }
  const remaining = diskForBinding.filter(
    (item) => !matchesPersistedEntryIdentity(item, expected),
  );
  if (
    isDiskEpochStrictlyNewer(
      maxPersistedEntryEpoch(remaining),
      expected.roomEpoch,
    )
  ) {
    return { status: "conflict", diskForBinding: remaining };
  }
  return delRes;
}

/**
 * Unlinks matching non-watch owner file(s) for `(bindingId, intentId)`,
 * returning explicit success/failure so callers never drop memory state on I/O
 * failure.
 */
export function applyClearIntentOnDisk(
  persistPath: string,
  bindingId: string,
  intentId: string,
  logger?: JsonLogger,
): { readonly ok: boolean; readonly deletedCount: number } {
  const diskForBinding = loadOutboundIntentLedgerEntries(persistPath, {
    bindingIdFilter: bindingId,
    includeLegacy: false,
    logger,
  });
  let deletedCount = 0;
  let failedCount = 0;
  for (const item of diskForBinding) {
    if (item.kind === "foreign_watch") continue;
    const itemIntentId =
      item.kind === "needs_readback"
        ? item.conflictedIntentId || CONFLICT_READBACK_KEY
        : item.intentId;
    if (itemIntentId !== intentId) continue;
    const res = deleteOutboundIntentLedgerEntry(persistPath, item, logger);
    if (res.status === "deleted") {
      deletedCount += 1;
    } else if (res.status === "failed") {
      failedCount += 1;
    }
  }
  return { ok: failedCount === 0, deletedCount };
}

/** Unlinks all per-entry files belonging to `bindingId`, preserving others. */
export function applyClearBindingOnDisk(
  persistPath: string,
  bindingId: string,
  logger?: JsonLogger,
): { readonly ok: boolean; readonly deletedCount: number } {
  const res = deleteOutboundIntentLedgerEntriesForBinding(
    persistPath,
    bindingId,
    logger,
  );
  return { ok: res.ok, deletedCount: res.deletedCount };
}

/**
 * Hydrates persisted per-entry ledger records into memory.
 *
 * Precedence invariants:
 * 1. Strictly newer confirmed room epochs dominate older epochs for the same
 *    binding.
 * 2. Owner records (`owner_armed`, `zero_post_revoke`, `post_2xx_checkpoint`,
 *    own `needs_readback`) STRICTLY dominate observer `foreign_watch` records
 *    targeting the same `(bindingId, roomId, roomEpoch, intentId)`, ensuring an
 *    observer's watch file NEVER locks out the true owner of `tok2`.
 */
export function hydrateLedgerBindingsFromPersisted(
  byBinding: Map<string, Map<string, PendingOutboundIntentSettlement>>,
  loaded: readonly PersistedOutboundIntentEntry[],
  options: {
    readonly maxIntentsPerBinding: number;
    readonly nextEntrySeq: () => number;
    readonly trimBindingsLru: () => void;
    readonly instanceId?: string | undefined;
    readonly ownerArmedByBinding?: Map<
      string,
      Map<string, PersistedOwnerArmedIntentEntry>
    >;
  },
): void {
  const grouped = new Map<string, PersistedOutboundIntentEntry[]>();
  for (const item of loaded) {
    let list = grouped.get(item.bindingId);
    if (!list) {
      list = [];
      grouped.set(item.bindingId, list);
    }
    list.push(item);
  }

  for (const [bindingId, rawItems] of grouped) {
    const maxEpoch = maxPersistedEntryEpoch(rawItems);
    const items =
      maxEpoch !== undefined
        ? rawItems.filter(
            (item) =>
              item.roomEpoch !== undefined && item.roomEpoch >= maxEpoch,
          )
        : rawItems;
    if (items.length === 0) continue;

    // Collect owned proof keys so THIS instance's owner records (and already-
    // confirmed settlement records) ALWAYS shadow foreign_watch entries for the
    // exact same (bindingId, roomId, roomEpoch, intentId), while NEVER letting
    // another live instance's `owner_armed` drop this observer's foreign_watch.
    const ownedKeys = new Set<string>();
    for (const item of items) {
      if (
        item.kind === "owner_armed" &&
        (!options.instanceId || item.ownerInstanceId !== options.instanceId)
      ) {
        continue;
      }
      const ownedIntentId = ownedIntentIdOfPersistedEntry(item);
      if (ownedIntentId) {
        ownedKeys.add(
          ownerProofKey(
            item.bindingId,
            item.roomId,
            item.roomEpoch,
            ownedIntentId,
          ),
        );
      }
    }

    const activeWatches: PersistedOutboundIntentEntry[] = [];
    const rawOwnerSettlements: PersistedOutboundIntentEntry[] = [];
    for (const item of items) {
      if (item.kind === "owner_armed") {
        // R15-P1-2: NEVER eagerly adopt another instance's `owner_armed` into
        // memory during hydration! Only load our own `owner_armed` records;
        // dead-owner orphans are claimed exclusively on demand via O_CREAT|O_EXCL.
        if (
          options.ownerArmedByBinding &&
          options.instanceId !== undefined &&
          item.ownerInstanceId === options.instanceId
        ) {
          let perArmed = options.ownerArmedByBinding.get(bindingId);
          if (!perArmed) {
            perArmed = new Map();
            options.ownerArmedByBinding.set(bindingId, perArmed);
          }
          perArmed.set(item.intentId, item);
        }
        continue;
      }
      if (item.kind === "foreign_watch") {
        if (
          item.observedIntentId &&
          ownedKeys.has(
            ownerProofKey(
              item.bindingId,
              item.roomId,
              item.roomEpoch,
              item.observedIntentId,
            ),
          )
        ) {
          // Owner record strictly takes precedence over same-token watch!
          continue;
        }
        activeWatches.push(item);
        continue;
      }
      rawOwnerSettlements.push(item);
    }

    const conflictedByWatch = new Set<string>();
    for (const watch of activeWatches) {
      if (watch.kind === "foreign_watch" && watch.conflictedIntentId) {
        conflictedByWatch.add(watch.conflictedIntentId);
      }
    }
    const ownerSettlements = rawOwnerSettlements.filter((item) => {
      const ownedId = ownedIntentIdOfPersistedEntry(item);
      return !ownedId || !conflictedByWatch.has(ownedId);
    });

    if (activeWatches.length === 0 && ownerSettlements.length === 0) {
      continue;
    }

    let perBinding = byBinding.get(bindingId);
    if (!perBinding) {
      perBinding = new Map();
      byBinding.set(bindingId, perBinding);
      options.trimBindingsLru();
    }

    if (activeWatches.length > 0 && ownerSettlements.length === 0) {
      activeWatches.sort((a, b) => {
        const epochDiff = (b.roomEpoch ?? -1) - (a.roomEpoch ?? -1);
        if (epochDiff !== 0) return epochDiff;
        return b.updatedAt - a.updatedAt;
      });
      const chosen = activeWatches[0]!;
      if (chosen.kind === "foreign_watch") {
        perBinding.clear();
        perBinding.set(FOREIGN_INTENT_WATCH_KEY, {
          entrySeq: options.nextEntrySeq(),
          kind: "zero_post_revoke",
          state: "foreign_intent_watch",
          bindingId: chosen.bindingId,
          intentId: chosen.conflictedIntentId || FOREIGN_INTENT_WATCH_KEY,
          ...(chosen.observedIntentId
            ? { foreignIntentId: chosen.observedIntentId }
            : {}),
          roomId: chosen.roomId,
          roomSeq: chosen.roomSeq,
          roomEpoch: chosen.roomEpoch,
          confirmedProgress: {
            roomId: chosen.roomId,
            roomSeq: chosen.roomSeq,
            sentChunks: 0,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          watchPolls: 0,
          updatedAt: chosen.updatedAt,
        });
      }
      continue;
    }

    // Hydrate owner settlements (needs_readback and pending_write).
    for (const item of ownerSettlements) {
      if (item.kind === "needs_readback") {
        const key = item.conflictedIntentId || CONFLICT_READBACK_KEY;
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
      } else if (
        item.kind === "zero_post_revoke" ||
        item.kind === "post_2xx_checkpoint"
      ) {
        const existing = perBinding.get(item.intentId);
        if (existing?.state === "needs_readback") {
          continue;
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
  const preWriteCardSnapshot = captureRunnerCardStateSnapshot(runner);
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
    if (!cleared) {
      deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
      return false;
    }
    if (
      runner.roomId !== preRoomId ||
      runner.outboundRoomEpoch !== preEpoch ||
      runner.roomId !== ownIntent.roomId ||
      (entry.roomEpoch !== undefined &&
        runner.outboundRoomEpoch !== undefined &&
        runner.outboundRoomEpoch !== entry.roomEpoch)
    ) {
      return false;
    }
    const cardStateDrifted = hasRunnerCardStateDrifted(
      runner,
      preWriteCardSnapshot,
    );
    if (settlementInput.clearOutboundProgress) {
      const targetSeq =
        settlementInput.advanceWatermarkSeq ?? ownIntent.roomSeq;
      if (targetSeq > runner.outboundSeq) {
        runner.outboundSeq = targetSeq;
      }
      if (
        !runner.outboundProgress ||
        runner.outboundProgress.roomId !== ownIntent.roomId ||
        runner.outboundProgress.roomSeq <= targetSeq
      ) {
        runner.outboundProgress = undefined;
        runner.armedCardProgressKey = undefined;
      }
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
    if (settlementInput.clearStaleQuestionDelivery && !cardStateDrifted) {
      runner.pendingQuestionDelivery = undefined;
    }
    if (!cardStateDrifted) {
      const clearedDecisionIds = new Set<string>();
      if (fallback?.decisionId) clearedDecisionIds.add(fallback.decisionId);
      if (closedDecisionId) clearedDecisionIds.add(closedDecisionId);
      const unpersistedSentCard = resolveUnpersistedSentCardGuard(
        runner,
        settlementInput,
      );
      await syncAuthoritativePostSettlementCardState(runner, outcome, {
        expectedRoomId: ownIntent.roomId,
        expectedRoomEpoch: preEpoch,
        preRequestSnapshot: preWriteCardSnapshot,
        postSettlementWatermark: runner.outboundSeq,
        isStillValid: () =>
          runner.roomId === preRoomId &&
          runner.outboundRoomEpoch === preEpoch &&
          runner.roomId === ownIntent.roomId,
        attemptedCardClear: Boolean(decisionClosed && !preserveDbCard),
        clearedDecisionIds,
        ...(unpersistedSentCard ? { unpersistedSentCard } : {}),
        preserveFallbackCard: preserveDbCard,
        fallbackBinding: binding,
        teamHub: deps.teamHub,
      });
    }
    return true;
  }
  if (outcome.reason === "not_found") {
    const cleared = ledger.clearEntryIfMatches(bindingId, entry);
    if (!cleared) {
      deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
      return false;
    }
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

export type PersistedSettlementDiskEntry =
  | PersistedPendingWriteIntentEntry
  | PersistedNeedsReadbackIntentEntry;

export type DiskIntentOwnershipResolution =
  | { readonly status: "unowned" }
  | {
      readonly status: "owned_armed";
      readonly rememberArmed: PersistedOwnerArmedIntentEntry;
    }
  | {
      readonly status: "pending_settlement";
      readonly settlementEntry: PersistedSettlementDiskEntry;
    };

function isPersistedSettlementEntry(
  entry: PersistedOutboundIntentEntry,
): entry is PersistedSettlementDiskEntry {
  return (
    entry.kind === "post_2xx_checkpoint" ||
    entry.kind === "zero_post_revoke" ||
    entry.kind === "needs_readback"
  );
}

function readMatchingOwnerEntryFromDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly intentId: string;
    readonly roomId: string;
    readonly roomEpoch: number | undefined;
    readonly logger?: JsonLogger | undefined;
  },
): PersistedOutboundIntentEntry | undefined {
  const exactFilename = buildOwnerIntentEntryFilename(
    params.bindingId,
    params.roomId,
    params.roomEpoch,
    params.intentId,
  );
  const direct = readOutboundIntentLedgerEntryByFilename(
    persistPath,
    exactFilename,
    params.logger,
  );
  if (
    direct &&
    direct.bindingId === params.bindingId &&
    direct.roomId === params.roomId &&
    ownedIntentIdOfPersistedEntry(direct) === params.intentId &&
    (params.roomEpoch === undefined ||
      direct.roomEpoch === undefined ||
      direct.roomEpoch === params.roomEpoch)
  ) {
    return direct;
  }
  if (params.roomEpoch !== undefined) {
    return undefined;
  }
  const candidates = loadOutboundIntentLedgerEntries(persistPath, {
    bindingIdFilter: params.bindingId,
    includeLegacy: false,
    logger: params.logger,
  }).filter(
    (entry) =>
      entry.roomId === params.roomId &&
      ownedIntentIdOfPersistedEntry(entry) === params.intentId,
  );
  if (candidates.length === 0) {
    return undefined;
  }
  candidates.sort((a, b) => {
    const epochDiff = (b.roomEpoch ?? -1) - (a.roomEpoch ?? -1);
    if (epochDiff !== 0) return epochDiff;
    return b.updatedAt - a.updatedAt;
  });
  return candidates[0];
}

/**
 * Deletes an on-disk `owner__...` file ONLY when it is not owned by a
 * different instance (R15-P1-2), returning `false` on refusal or disk error.
 */
export function deleteOwnOwnerIntentFileOnDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly roomId: string;
    readonly roomEpoch: number | undefined;
    readonly intentId: string;
    readonly instanceId: string;
    readonly logger?: JsonLogger | undefined;
  },
): boolean {
  const filename = buildOwnerIntentEntryFilename(
    params.bindingId,
    params.roomId,
    params.roomEpoch,
    params.intentId,
  );
  const onDisk = readOutboundIntentLedgerEntryByFilename(
    persistPath,
    filename,
    params.logger,
  );
  if (
    onDisk?.kind === "owner_armed" &&
    onDisk.ownerInstanceId &&
    onDisk.ownerInstanceId !== params.instanceId
  ) {
    return false;
  }
  const delRes = deleteOutboundIntentLedgerEntryByFilename(
    persistPath,
    filename,
    params.logger,
  );
  return delRes.status !== "failed";
}

/**
 * Pure read-only check of `<persistPath>.d/` for an already-persisted
 * confirmed settlement (`post_2xx_checkpoint`, `zero_post_revoke`, or own
 * `needs_readback`) matching `(bindingId, roomId, roomEpoch, intentId)`.
 * Never claims an `owner_armed` record.
 */
export function readPersistedSettlementOnDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly intentId: string;
    readonly roomId: string;
    readonly roomEpoch: number | undefined;
    readonly logger?: JsonLogger | undefined;
  },
): PersistedSettlementDiskEntry | undefined {
  const onDisk = readMatchingOwnerEntryFromDisk(persistPath, params);
  if (onDisk && isPersistedSettlementEntry(onDisk)) {
    return onDisk;
  }
  return undefined;
}

/**
 * Checks whether `<persistPath>.d/` holds a live confirmed settlement
 * (`post_2xx_checkpoint` / `zero_post_revoke` / `needs_readback`) or local
 * ownership proof (`owner_armed`) for `(bindingId, intentId, roomId, roomEpoch)`,
 * exclusively claiming provably dead local `owner_armed` orphans via atomic
 * temp-file + `fsync` + POSIX `link(2)` claim files.
 */
export function verifyOrClaimOwnedIntentOnDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly intentId: string;
    readonly roomId: string;
    readonly roomEpoch: number | undefined;
    readonly claimer: {
      readonly instanceId: string;
      readonly pid: number;
      readonly host: string;
    };
    readonly isOwnerProvablyDead: (owner: {
      readonly instanceId: string;
      readonly pid: number;
      readonly host: string;
    }) => boolean;
    readonly logger?: JsonLogger | undefined;
  },
): DiskIntentOwnershipResolution {
  const onDisk = readMatchingOwnerEntryFromDisk(persistPath, params);
  if (!onDisk) {
    return { status: "unowned" };
  }
  if (isPersistedSettlementEntry(onDisk)) {
    return { status: "pending_settlement", settlementEntry: onDisk };
  }
  if (onDisk.kind !== "owner_armed") {
    return { status: "unowned" };
  }
  if (onDisk.ownerInstanceId === params.claimer.instanceId) {
    return { status: "owned_armed", rememberArmed: onDisk };
  }
  const claimRes = tryClaimDeadOwnerArmedEntry(
    persistPath,
    onDisk,
    params.claimer,
    params.isOwnerProvablyDead,
    params.logger,
  );
  if (claimRes.status === "claimed") {
    return { status: "owned_armed", rememberArmed: claimRes.entry };
  }
  // Re-read once in case the prior owner upgraded `owner_armed` to
  // `post_2xx_checkpoint` / `zero_post_revoke` concurrently before dying.
  const latest = readMatchingOwnerEntryFromDisk(persistPath, params);
  if (latest && isPersistedSettlementEntry(latest)) {
    return { status: "pending_settlement", settlementEntry: latest };
  }
  return { status: "unowned" };
}

/**
 * Deletes an unmatched `intentId` owner file on disk for `(roomId, roomEpoch)`
 * only when no strictly newer room epoch exists on disk for `bindingId`.
 */
export function clearUnmatchedOwnIntentForRoomEpochOnDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly intentId: string;
    readonly roomId: string;
    readonly roomEpoch: number | undefined;
    readonly instanceId: string;
    readonly logger?: JsonLogger | undefined;
  },
):
  | { readonly status: "done"; readonly ok: boolean }
  | {
      readonly status: "conflict";
      readonly diskForBinding: readonly PersistedOutboundIntentEntry[];
    } {
  const diskForBinding = loadOutboundIntentLedgerEntries(persistPath, {
    bindingIdFilter: params.bindingId,
    includeLegacy: false,
    logger: params.logger,
  });
  if (
    isDiskEpochStrictlyNewer(
      maxPersistedEntryEpoch(diskForBinding),
      params.roomEpoch,
    )
  ) {
    return { status: "conflict", diskForBinding };
  }
  return {
    status: "done",
    ok: deleteOwnOwnerIntentFileOnDisk(persistPath, params),
  };
}

/** Counts unsettled owner entries whose disk write failed and are not yet committed. */
export function countUnpersistedPendingEntries(
  byBinding: ReadonlyMap<
    string,
    ReadonlyMap<string, PendingOutboundIntentSettlement>
  >,
  isEntryUnpersisted: (entry: PendingOutboundIntentSettlement) => boolean,
): number {
  let count = 0;
  for (const perBinding of byBinding.values()) {
    for (const entry of perBinding.values()) {
      if (
        (entry.state === "pending_write" || entry.state === "needs_readback") &&
        isEntryUnpersisted(entry)
      ) {
        count += 1;
      }
    }
  }
  return count;
}
