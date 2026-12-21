import { useSyncExternalStore } from "react";

import {
  getOpenKitchenBridge,
  sendOpenKitchenTakeoverInput,
  useOpenKitchenSnapshot,
} from "@/features/open-kitchen/open-kitchen-store";
import type {
  CuaHumanTakeoverPreferences,
  CuaHumanTakeoverResumeDelaySeconds,
  CuaHumanTakeoverState,
  OpenKitchenActionResult,
} from "@/features/open-kitchen/open-kitchen-types";

import {
  CUA_HUMAN_TAKEOVER_SESSION_ID,
  DEFAULT_CUA_HUMAN_TAKEOVER_PREFS,
} from "./cua-human-takeover-model";

// In-memory fallback preferences used when running outside the Desktop shell
// or before the Local Daemon publishes its first snapshot. Browser storage is
// intentionally unused so local-daemon disk state remains the single source of
// truth on Desktop.
let fallbackPrefs: CuaHumanTakeoverPreferences =
  DEFAULT_CUA_HUMAN_TAKEOVER_PREFS;
const fallbackListeners = new Set<() => void>();

function notifyFallbackListeners(): void {
  for (const listener of fallbackListeners) {
    listener();
  }
}

function subscribeFallback(listener: () => void): () => void {
  fallbackListeners.add(listener);
  return () => {
    fallbackListeners.delete(listener);
  };
}

function getFallbackPrefs(): CuaHumanTakeoverPreferences {
  return fallbackPrefs;
}

export function useCuaHumanTakeoverState(): CuaHumanTakeoverState | null {
  const { snapshot } = useOpenKitchenSnapshot();
  return snapshot?.humanTakeover ?? null;
}

export function useCuaHumanTakeoverPrefs(): {
  readonly prefs: CuaHumanTakeoverPreferences;
  readonly connectedToDaemon: boolean;
} {
  const { supported, snapshot } = useOpenKitchenSnapshot();
  const localPrefs = useSyncExternalStore(
    subscribeFallback,
    getFallbackPrefs,
    getFallbackPrefs,
  );
  if (snapshot?.humanTakeoverPrefs) {
    return {
      prefs: snapshot.humanTakeoverPrefs,
      connectedToDaemon: Boolean(supported && snapshot.available),
    };
  }
  return {
    prefs: localPrefs,
    connectedToDaemon: Boolean(supported && snapshot?.available),
  };
}

export async function updateCuaHumanTakeoverPrefs(patch: {
  readonly enabled?: boolean;
  readonly resumeDelaySeconds?: CuaHumanTakeoverResumeDelaySeconds;
}): Promise<OpenKitchenActionResult> {
  const previous = fallbackPrefs;
  fallbackPrefs = {
    enabled: patch.enabled ?? previous.enabled,
    resumeDelaySeconds: patch.resumeDelaySeconds ?? previous.resumeDelaySeconds,
  };
  notifyFallbackListeners();

  if (!getOpenKitchenBridge()) {
    return { ok: true };
  }

  const res = await sendOpenKitchenTakeoverInput(
    CUA_HUMAN_TAKEOVER_SESSION_ID,
    {
      type: "human_takeover_prefs",
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.resumeDelaySeconds !== undefined
        ? { resumeDelaySeconds: patch.resumeDelaySeconds }
        : {}),
    },
  );
  if (res.ok && res.snapshot?.humanTakeoverPrefs) {
    fallbackPrefs = res.snapshot.humanTakeoverPrefs;
    notifyFallbackListeners();
  } else if (!res.ok) {
    fallbackPrefs = previous;
    notifyFallbackListeners();
  }
  return res;
}

export function resumeCuaHumanTakeoverNow(): Promise<OpenKitchenActionResult> {
  return sendOpenKitchenTakeoverInput(CUA_HUMAN_TAKEOVER_SESSION_ID, {
    type: "human_takeover_control",
    action: "resume_now",
  });
}

export function keepCuaHumanControl(): Promise<OpenKitchenActionResult> {
  return sendOpenKitchenTakeoverInput(CUA_HUMAN_TAKEOVER_SESSION_ID, {
    type: "human_takeover_control",
    action: "keep_control",
  });
}

export function stopCuaHumanControl(): Promise<OpenKitchenActionResult> {
  return sendOpenKitchenTakeoverInput(CUA_HUMAN_TAKEOVER_SESSION_ID, {
    type: "human_takeover_control",
    action: "stop_control",
  });
}

/** Resets in-memory fallback preferences for isolated unit tests. */
export function resetCuaHumanTakeoverStoreForTests(): void {
  fallbackPrefs = DEFAULT_CUA_HUMAN_TAKEOVER_PREFS;
  notifyFallbackListeners();
}
