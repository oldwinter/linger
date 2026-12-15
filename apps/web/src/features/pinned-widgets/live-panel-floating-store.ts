import { useSyncExternalStore } from "react";

export interface FloatingLivePanelTarget {
  readonly tenantId: string;
  readonly widgetId: string;
}

const listeners = new Set<() => void>();
let currentTarget: FloatingLivePanelTarget | null = null;

function notify() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): FloatingLivePanelTarget | null {
  return currentTarget;
}

export function openFloatingLivePanel(tenantId: string, widgetId: string) {
  if (
    currentTarget?.tenantId === tenantId &&
    currentTarget?.widgetId === widgetId
  ) {
    return;
  }
  currentTarget = { tenantId, widgetId };
  notify();
}

export function closeFloatingLivePanel(widgetId?: string) {
  if (!currentTarget) return;
  if (widgetId && currentTarget.widgetId !== widgetId) return;
  currentTarget = null;
  notify();
}

export function useFloatingLivePanel(): FloatingLivePanelTarget | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
