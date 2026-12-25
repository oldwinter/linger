import { onlineManager } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

function subscribe(notify: () => void) {
  return onlineManager.subscribe(notify);
}

export function cleanupOnline(hostname = window.location.hostname) {
  if (
    ["", "localhost", "127.0.0.1", "::1", "[::1]"].includes(
      hostname.trim().toLowerCase(),
    )
  )
    return true;
  return onlineManager.isOnline() && navigator.onLine !== false;
}

export function useCleanupOnline() {
  return useSyncExternalStore(subscribe, cleanupOnline);
}
