import { useSyncExternalStore } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

import type { MessageActionReceipt } from "./action-receipt-store";

export type ActionReceiptVisibility = "always" | "egress_only" | "hidden";

export const DEFAULT_ACTION_RECEIPT_VISIBILITY: ActionReceiptVisibility =
  "always";

export const ACTION_RECEIPT_VISIBILITIES: readonly ActionReceiptVisibility[] = [
  "always",
  "egress_only",
  "hidden",
];

export const ACTION_RECEIPT_VISIBILITY_STORAGE_KEY =
  "linger.action-receipt.visibility.v1";

const ACTION_RECEIPT_VISIBILITY_CHANGE_EVENT =
  "linger:action-receipt-visibility-changed";

let fallbackVisibility: ActionReceiptVisibility =
  DEFAULT_ACTION_RECEIPT_VISIBILITY;

export function isActionReceiptVisibility(
  value: unknown,
): value is ActionReceiptVisibility {
  return value === "always" || value === "egress_only" || value === "hidden";
}

export function readActionReceiptVisibility(): ActionReceiptVisibility {
  try {
    const raw = window.localStorage.getItem(
      ACTION_RECEIPT_VISIBILITY_STORAGE_KEY,
    );
    return isActionReceiptVisibility(raw)
      ? raw
      : DEFAULT_ACTION_RECEIPT_VISIBILITY;
  } catch {
    return fallbackVisibility;
  }
}

export function writeActionReceiptVisibility(
  next: ActionReceiptVisibility,
): void {
  if (!isActionReceiptVisibility(next)) return;
  fallbackVisibility = next;
  try {
    if (next === DEFAULT_ACTION_RECEIPT_VISIBILITY) {
      window.localStorage.removeItem(ACTION_RECEIPT_VISIBILITY_STORAGE_KEY);
    } else {
      window.localStorage.setItem(ACTION_RECEIPT_VISIBILITY_STORAGE_KEY, next);
    }
  } catch {
    // Keep going in private sessions or restricted storage contexts.
  }
  notifyPreferenceChange(ACTION_RECEIPT_VISIBILITY_CHANGE_EVENT);
}

export function subscribeActionReceiptVisibility(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(
    ACTION_RECEIPT_VISIBILITY_CHANGE_EVENT,
    listener,
  );
}

export function useActionReceiptVisibility(): ActionReceiptVisibility {
  return useSyncExternalStore(
    subscribeActionReceiptVisibility,
    readActionReceiptVisibility,
    () => DEFAULT_ACTION_RECEIPT_VISIBILITY,
  );
}

/**
 * Returns true when a receipt records real off-device traffic or an executed
 * external connector write (not routine local-only 0 B turns).
 */
export function hasActionReceiptOffDeviceEgress(
  receipt: Pick<MessageActionReceipt, "externalAppActions" | "outboundBytes">,
): boolean {
  return (
    (receipt.outboundBytes !== null && receipt.outboundBytes > 0) ||
    receipt.externalAppActions.length > 0
  );
}

export function shouldShowActionReceipt(
  receipt: Pick<MessageActionReceipt, "externalAppActions" | "outboundBytes">,
  visibility: ActionReceiptVisibility,
): boolean {
  switch (visibility) {
    case "always":
      return true;
    case "egress_only":
      return hasActionReceiptOffDeviceEgress(receipt);
    case "hidden":
      return false;
    default: {
      const _exhaustive: never = visibility;
      return _exhaustive;
    }
  }
}
