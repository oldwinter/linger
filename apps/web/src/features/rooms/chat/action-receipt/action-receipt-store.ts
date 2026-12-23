import { useSyncExternalStore } from "react";

const MAX_ACTION_RECEIPTS = 128;
export const MAX_OUTBOUND_TARGETS = 4;

export type ActionReceiptReadKind =
  | "files"
  | "search"
  | "web"
  | "messages"
  | "tools";

export type ActionReceiptWriteKind =
  | "files"
  | "messages"
  | "commands"
  | "images"
  | "delegations";

export type ActionReceiptUntouchedKind =
  | "local_files"
  | "external_messages"
  | "system_commands"
  | "off_device";

export interface ActionReceiptReadItem {
  readonly kind: ActionReceiptReadKind;
  readonly count: number;
  readonly samples: readonly string[];
  readonly sampleCounts?: Readonly<Record<string, number>>;
}

export interface ActionReceiptWriteItem {
  readonly kind: ActionReceiptWriteKind;
  readonly count: number;
  readonly samples: readonly string[];
  readonly sampleCounts?: Readonly<Record<string, number>>;
}

export interface ActionReceiptExternalAppAction {
  readonly appKey: string;
  readonly appName: string;
  readonly count: number;
  readonly samples: readonly string[];
  readonly sampleCounts?: Readonly<Record<string, number>>;
}

/**
 * In-RAM semantic execution receipt attributed to one completed Agent message.
 * Kept only for the active tab session so outbound byte totals survive Network
 * Activity's 15-minute rolling window without persisting to browser disk.
 */
export interface MessageActionReceipt {
  readonly messageId: string;
  readonly roomId: string;
  readonly runId: string;
  readonly totalSteps: number;
  readonly readItems: readonly ActionReceiptReadItem[];
  readonly writeItems: readonly ActionReceiptWriteItem[];
  readonly externalAppActions: readonly ActionReceiptExternalAppAction[];
  readonly untouched: readonly ActionReceiptUntouchedKind[];
  /** Null when monitoring is unavailable or the destination is uncertain. */
  readonly outboundBytes: number | null;
  readonly inboundBytes: number | null;
  readonly outboundEstimated: boolean;
  readonly outboundTargets: readonly string[];
  /** Use a neutral label if a snapshot listed a host without a confirmed send. */
  readonly hasNonSendTarget?: boolean;
  /** An observed route we could not classify, distinct from missing data. */
  readonly unknownDestination?: boolean;
  /** First-hop bytes only. Never add these to confirmed off-device totals. */
  readonly proxy?: { readonly sent: number; readonly estimated: boolean };
}

const receiptsByMessageId = new Map<string, MessageActionReceipt>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function sameStringList(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function sameSampleCounts(
  left: Readonly<Record<string, number>> | undefined,
  right: Readonly<Record<string, number>> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function sameItems<
  T extends {
    readonly count: number;
    readonly samples: readonly string[];
    readonly sampleCounts?: Readonly<Record<string, number>>;
  },
>(
  left: readonly T[],
  right: readonly T[],
  keyOf: (item: T) => string,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      keyOf(a) !== keyOf(b) ||
      a.count !== b.count ||
      !sameStringList(a.samples, b.samples) ||
      !sameSampleCounts(a.sampleCounts, b.sampleCounts)
    ) {
      return false;
    }
  }
  return true;
}

function isSameReceipt(
  existing: MessageActionReceipt | undefined,
  next: MessageActionReceipt,
): boolean {
  if (!existing) return false;
  return (
    existing.messageId === next.messageId &&
    existing.roomId === next.roomId &&
    existing.runId === next.runId &&
    existing.totalSteps === next.totalSteps &&
    existing.outboundBytes === next.outboundBytes &&
    existing.inboundBytes === next.inboundBytes &&
    existing.outboundEstimated === next.outboundEstimated &&
    existing.hasNonSendTarget === next.hasNonSendTarget &&
    existing.unknownDestination === next.unknownDestination &&
    existing.proxy?.sent === next.proxy?.sent &&
    existing.proxy?.estimated === next.proxy?.estimated &&
    sameStringList(existing.untouched, next.untouched) &&
    sameStringList(existing.outboundTargets, next.outboundTargets) &&
    sameItems(existing.readItems, next.readItems, (item) => item.kind) &&
    sameItems(existing.writeItems, next.writeItems, (item) => item.kind) &&
    sameItems(
      existing.externalAppActions,
      next.externalAppActions,
      (item) => item.appKey,
    )
  );
}

function hasNetworkEvidence(receipt: MessageActionReceipt): boolean {
  return (
    receipt.outboundBytes !== null ||
    receipt.inboundBytes !== null ||
    Boolean(receipt.proxy || receipt.unknownDestination)
  );
}

/**
 * Merges newly derived receipts into the bounded volatile store, preserving
 * previously observed network traffic totals once a turn ages out of Network
 * Activity's 15-minute rolling buffer.
 */
export function upsertMessageActionReceipts(
  nextReceipts: readonly MessageActionReceipt[],
): void {
  let changed = false;
  for (const incoming of nextReceipts) {
    if (!incoming.messageId) continue;
    const existing = receiptsByMessageId.get(incoming.messageId);
    let merged = incoming;
    if (
      existing &&
      existing.roomId === incoming.roomId &&
      existing.runId === incoming.runId &&
      hasNetworkEvidence(existing)
    ) {
      // Completed-turn snapshots overlap. Keep the largest observed totals
      // independently as older samples fall out, never add polls together.
      const sent = Math.max(
        existing.outboundBytes ?? 0,
        incoming.outboundBytes ?? 0,
      );
      const previousProxy = existing.proxy;
      const nextProxy = incoming.proxy;
      const unknownDestination =
        existing.unknownDestination || incoming.unknownDestination;
      // An empty window cannot erase a measured zero. An incomplete
      // observation with actual traffic cannot establish or restore one.
      const empty = !hasNetworkEvidence(incoming);
      const confirmedZero =
        existing.outboundBytes === 0 && (empty || incoming.outboundBytes === 0);
      const outboundBytes = sent || (confirmedZero ? 0 : null);
      const inboundBytes =
        existing.inboundBytes === null && incoming.inboundBytes === null
          ? null
          : Math.max(existing.inboundBytes ?? 0, incoming.inboundBytes ?? 0);
      const untouched: ActionReceiptUntouchedKind[] = incoming.untouched.filter(
        (item) => item !== "off_device",
      );
      if (
        outboundBytes === 0 &&
        inboundBytes === 0 &&
        !incoming.externalAppActions.length &&
        existing.untouched.includes("off_device") &&
        (empty || incoming.untouched.includes("off_device"))
      ) {
        untouched.push("off_device");
      }
      merged = {
        ...incoming,
        outboundBytes,
        inboundBytes,
        hasNonSendTarget:
          existing.hasNonSendTarget || incoming.hasNonSendTarget,
        outboundEstimated:
          existing.outboundEstimated || incoming.outboundEstimated,
        outboundTargets: [
          ...new Set([
            ...existing.outboundTargets,
            ...incoming.outboundTargets,
          ]),
        ].slice(0, MAX_OUTBOUND_TARGETS),
        unknownDestination,
        proxy:
          previousProxy && nextProxy
            ? {
                sent: Math.max(previousProxy.sent, nextProxy.sent),
                estimated: previousProxy.estimated || nextProxy.estimated,
              }
            : (previousProxy ?? nextProxy),
        untouched,
      };
    }

    if (isSameReceipt(existing, merged)) continue;
    if (existing) {
      receiptsByMessageId.delete(incoming.messageId);
    }
    receiptsByMessageId.set(incoming.messageId, merged);
    changed = true;
  }

  while (receiptsByMessageId.size > MAX_ACTION_RECEIPTS) {
    const oldestKey = receiptsByMessageId.keys().next().value;
    if (oldestKey === undefined) break;
    receiptsByMessageId.delete(oldestKey);
    changed = true;
  }

  if (changed) notify();
}

/** A manual clear discards all network evidence, including expired totals.
 * Keep the independent action and connector history intact. */
export function clearActionReceiptNetwork(): void {
  for (const [key, receipt] of receiptsByMessageId) {
    receiptsByMessageId.set(key, {
      ...receipt,
      outboundBytes: null,
      inboundBytes: null,
      outboundEstimated: false,
      outboundTargets: [],
      hasNonSendTarget: undefined,
      proxy: undefined,
      unknownDestination: undefined,
      untouched: receipt.untouched.filter((item) => item !== "off_device"),
    });
  }
  if (receiptsByMessageId.size) notify();
}

/** Clears stored receipts (used in tests or room resets). */
export function purgeMessageActionReceipts(roomId?: string): void {
  if (!roomId) {
    if (receiptsByMessageId.size === 0) return;
    receiptsByMessageId.clear();
    notify();
    return;
  }
  let removed = false;
  for (const [key, value] of receiptsByMessageId.entries()) {
    if (value.roomId === roomId) {
      receiptsByMessageId.delete(key);
      removed = true;
    }
  }
  if (removed) notify();
}

export function useMessageActionReceipt(
  messageId: string,
): MessageActionReceipt | undefined {
  return useSyncExternalStore(
    subscribe,
    () => receiptsByMessageId.get(messageId),
    () => undefined,
  );
}
