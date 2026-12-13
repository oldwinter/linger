import { useSyncExternalStore } from "react";

import type { DeepLinkAirgapConfirmation, DeepLinkAskPrefill } from "./types";

interface DeepLinkStoreState {
  readonly pendingAsk: DeepLinkAskPrefill | null;
  readonly pendingAirgapConfirmation: DeepLinkAirgapConfirmation | null;
}

let state: DeepLinkStoreState = {
  pendingAsk: null,
  pendingAirgapConfirmation: null,
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setPendingDeepLinkAsk(
  prefill: DeepLinkAskPrefill | null,
): void {
  state = { ...state, pendingAsk: prefill };
  if (typeof document !== "undefined") {
    if (prefill) {
      document.documentElement.dataset.lingerDeepLinkAskPending = "1";
    } else {
      delete document.documentElement.dataset.lingerDeepLinkAskPending;
    }
  }
  emit();
  if (prefill && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("linger:deep-link-ask-ready"));
  }
}

export function dismissPendingDeepLinkAsk(id?: string): void {
  if (!state.pendingAsk) return;
  if (id && state.pendingAsk.id !== id) return;
  state = { ...state, pendingAsk: null };
  if (typeof document !== "undefined") {
    delete document.documentElement.dataset.lingerDeepLinkAskPending;
  }
  emit();
}

export function setPendingDeepLinkAirgapConfirmation(
  confirmation: DeepLinkAirgapConfirmation | null,
): void {
  state = { ...state, pendingAirgapConfirmation: confirmation };
  emit();
}

export function dismissPendingDeepLinkAirgapConfirmation(): void {
  if (!state.pendingAirgapConfirmation) return;
  state = { ...state, pendingAirgapConfirmation: null };
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): DeepLinkStoreState {
  return state;
}

export function useDeepLinkStore(): DeepLinkStoreState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
