import { replaceEqualDeep } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import type { SandboxPassportSummary } from "@/features/helpers/guardrails-lingerx/sandbox-passport-model";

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
  /** Only the displayed hosts with a confirmed send in this turn. */
  readonly sentTargets: readonly string[];
  /** An observed route we could not classify, distinct from missing data. */
  readonly unknownDestination?: boolean;
  /** First-hop bytes only. Never add these to confirmed off-device totals. */
  readonly proxy?: { readonly sent: number; readonly estimated: boolean };
  /** Read-only OS kernel Sandbox Passport observed on the active Local Computer. */
  readonly sandboxPassport?: SandboxPassportSummary;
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

function hasNetworkEvidence(receipt: MessageActionReceipt): boolean {
  return (
    receipt.outboundBytes !== null ||
    receipt.inboundBytes !== null ||
    Boolean(receipt.proxy || receipt.unknownDestination)
  );
}

/** Merge overlapping observations only within the same completed turn. */
function mergeReceipt(
  existing: MessageActionReceipt | undefined,
  incoming: MessageActionReceipt,
): MessageActionReceipt {
  if (
    !existing ||
    existing.roomId !== incoming.roomId ||
    existing.runId !== incoming.runId ||
    !hasNetworkEvidence(existing)
  ) {
    if (
      existing &&
      existing.roomId === incoming.roomId &&
      existing.runId === incoming.runId &&
      !incoming.sandboxPassport &&
      existing.sandboxPassport
    ) {
      return {
        ...incoming,
        sandboxPassport: existing.sandboxPassport,
      };
    }
    return incoming;
  }

  // Completed-turn snapshots overlap. Keep the largest observed totals
  // independently as older samples fall out, never add polls together.
  const sent = Math.max(
    existing.outboundBytes ?? 0,
    incoming.outboundBytes ?? 0,
  );
  const previousProxy = existing.proxy;
  const nextProxy = incoming.proxy;
  // An empty window cannot erase a measured zero. An incomplete
  // observation with actual traffic cannot establish or restore one.
  const empty = !hasNetworkEvidence(incoming);
  const confirmedZero =
    existing.outboundBytes === 0 && (empty || incoming.outboundBytes === 0);
  const outboundBytes = sent || (confirmedZero ? 0 : null);
  const inboundBytes =
    existing.inboundBytes === null
      ? incoming.inboundBytes
      : Math.max(existing.inboundBytes, incoming.inboundBytes ?? 0);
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
  const outboundTargets = [
    ...new Set([...existing.outboundTargets, ...incoming.outboundTargets]),
  ].slice(0, MAX_OUTBOUND_TARGETS);
  const sentTargets = new Set([
    ...existing.sentTargets,
    ...incoming.sentTargets,
  ]);
  return {
    ...incoming,
    outboundBytes,
    inboundBytes,
    outboundTargets,
    sentTargets: outboundTargets.filter((host) => sentTargets.has(host)),
    outboundEstimated: existing.outboundEstimated || incoming.outboundEstimated,
    unknownDestination:
      existing.unknownDestination || incoming.unknownDestination,
    proxy:
      previousProxy && nextProxy
        ? {
            sent: Math.max(previousProxy.sent, nextProxy.sent),
            estimated: previousProxy.estimated || nextProxy.estimated,
          }
        : (previousProxy ?? nextProxy),
    ...((incoming.sandboxPassport ?? existing.sandboxPassport)
      ? {
          sandboxPassport: incoming.sandboxPassport ?? existing.sandboxPassport,
        }
      : {}),
    untouched,
  };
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
    const next = replaceEqualDeep(existing, mergeReceipt(existing, incoming));
    if (existing === next) continue;
    if (existing) {
      receiptsByMessageId.delete(incoming.messageId);
    }
    receiptsByMessageId.set(incoming.messageId, next);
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
      sentTargets: [],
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
