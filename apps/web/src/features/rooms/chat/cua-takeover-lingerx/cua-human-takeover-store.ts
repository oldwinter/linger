import {
  getOpenKitchenBridge,
  sendOpenKitchenTakeoverInput,
  useOpenKitchenSnapshot,
} from "@/features/open-kitchen/open-kitchen-store";
import type {
  CuaHumanTakeoverListenerHealth,
  CuaHumanTakeoverPreferences,
  CuaHumanTakeoverResumeDelaySeconds,
  CuaHumanTakeoverState,
  OpenKitchenActionResult,
} from "@/features/open-kitchen/open-kitchen-types";

import {
  CUA_HUMAN_TAKEOVER_SESSION_ID,
  DEFAULT_CUA_HUMAN_TAKEOVER_PREFS,
} from "./cua-human-takeover-model";

export interface CuaHumanTakeoverControlOptions {
  readonly pauseId?: string;
  readonly roomId?: string;
  readonly sessionId?: string;
  readonly scope?: "room" | "device";
  readonly reason?: "listener_unavailable";
  readonly faultStopToken?: string;
  readonly monitorGeneration?: number;
}

export function useCuaHumanTakeoverState(): {
  readonly state: CuaHumanTakeoverState | null;
  readonly connectedToDaemon: boolean;
} {
  const { supported, snapshot } = useOpenKitchenSnapshot();
  const connectedToDaemon = Boolean(supported && snapshot?.available);
  return {
    state: connectedToDaemon ? (snapshot?.humanTakeover ?? null) : null,
    connectedToDaemon,
  };
}

export function useCuaHumanTakeoverPrefs(): {
  readonly prefs: CuaHumanTakeoverPreferences;
  readonly hasDesktopBridge: boolean;
  readonly connectedToDaemon: boolean;
  readonly hasDaemonPrefs: boolean;
  readonly hintsConnectionKey: string;
  readonly listenerHealth: CuaHumanTakeoverListenerHealth | undefined;
  readonly listenerDegraded: boolean;
  readonly listenerDegradedReason: string | undefined;
} {
  const { supported, snapshot } = useOpenKitchenSnapshot();
  const bridge = getOpenKitchenBridge();
  const hasDesktopBridge = Boolean(supported && bridge);
  const connectedToDaemon = Boolean(hasDesktopBridge && snapshot?.available);
  const daemonPrefs = connectedToDaemon
    ? snapshot?.humanTakeoverPrefs
    : undefined;
  const ht = connectedToDaemon ? snapshot?.humanTakeover : undefined;
  const listenerHealth =
    ht?.listenerHealth ?? (ht?.listenerDegraded ? "degraded" : undefined);
  const listenerDegraded = Boolean(
    ht?.listenerDegraded ||
    listenerHealth === "degraded" ||
    listenerHealth === "unavailable",
  );
  return {
    prefs: daemonPrefs ?? DEFAULT_CUA_HUMAN_TAKEOVER_PREFS,
    hasDesktopBridge,
    connectedToDaemon,
    hasDaemonPrefs: Boolean(daemonPrefs),
    hintsConnectionKey:
      !bridge || snapshot?.available === false
        ? "offline"
        : (snapshot?.daemonInstanceId ?? "local"),
    listenerHealth,
    listenerDegraded,
    listenerDegradedReason: ht?.listenerDegradedReason,
  };
}

export async function updateCuaHumanTakeoverPrefs(patch: {
  readonly enabled?: boolean;
  readonly resumeDelaySeconds?: CuaHumanTakeoverResumeDelaySeconds;
}): Promise<OpenKitchenActionResult> {
  if (patch.enabled === undefined && patch.resumeDelaySeconds === undefined) {
    return {
      ok: false,
      code: "INVALID_PREFS",
      error: "At least one preference field is required",
    };
  }
  if (!getOpenKitchenBridge()) {
    return {
      ok: false,
      code: "UNSUPPORTED",
      error: "Local desktop app bridge is unavailable",
    };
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
  if (!res.ok) {
    return res;
  }
  const readback = res.snapshot?.humanTakeoverPrefs;
  const matchesEnabled =
    patch.enabled === undefined || readback?.enabled === patch.enabled;
  const matchesDelay =
    patch.resumeDelaySeconds === undefined ||
    readback?.resumeDelaySeconds === patch.resumeDelaySeconds;
  if (!readback || !matchesEnabled || !matchesDelay) {
    return {
      ok: false,
      code: "UNCONFIRMED_PREFS_SAVE",
      error: "Local daemon response did not confirm the requested setting",
    };
  }
  return res;
}

function sendControlAction(
  action: "resume_now" | "keep_control" | "stop_control",
  options?: CuaHumanTakeoverControlOptions,
): Promise<OpenKitchenActionResult> {
  const scope = options?.scope ?? (options?.roomId ? "room" : "device");
  // Room- and device-level human-takeover controls ALWAYS route through the
  // reserved takeover handle so an adjacent browser card's sessionId can never
  // narrow room pause/fault targets away from desktop tasks in the same room.
  return sendOpenKitchenTakeoverInput(CUA_HUMAN_TAKEOVER_SESSION_ID, {
    type: "human_takeover_control",
    action,
    ...(options?.pauseId ? { pauseId: options.pauseId } : {}),
    ...(options?.roomId ? { roomId: options.roomId } : {}),
    scope,
    ...(options?.reason ? { reason: options.reason } : {}),
    ...(options?.faultStopToken
      ? { faultStopToken: options.faultStopToken }
      : {}),
    ...(options?.monitorGeneration !== undefined
      ? { monitorGeneration: options.monitorGeneration }
      : {}),
  });
}

export function resumeCuaHumanTakeoverNow(
  options?: CuaHumanTakeoverControlOptions,
): Promise<OpenKitchenActionResult> {
  return sendControlAction("resume_now", options);
}

export function keepCuaHumanControl(
  options?: CuaHumanTakeoverControlOptions,
): Promise<OpenKitchenActionResult> {
  return sendControlAction("keep_control", options);
}

export function stopCuaHumanControl(
  options?: CuaHumanTakeoverControlOptions,
): Promise<OpenKitchenActionResult> {
  return sendControlAction("stop_control", options);
}

export interface CuaTakeoverHintCapsuleActionOptions {
  readonly capsuleId: string;
  readonly roomId?: string;
  readonly agentId?: string;
}

export function rememberCuaTakeoverHint(
  options: CuaTakeoverHintCapsuleActionOptions,
): Promise<OpenKitchenActionResult> {
  const capsuleId =
    typeof options.capsuleId === "string" ? options.capsuleId.trim() : "";
  if (!capsuleId) {
    return Promise.resolve({
      ok: false,
      code: "INVALID_CAPSULE_ID",
      error: "A valid takeover capsule id is required",
    });
  }
  if (!getOpenKitchenBridge()) {
    return Promise.resolve({
      ok: false,
      code: "UNSUPPORTED",
      error: "Local desktop app bridge is unavailable",
    });
  }
  return sendOpenKitchenTakeoverInput(CUA_HUMAN_TAKEOVER_SESSION_ID, {
    type: "human_takeover_hint_action",
    action: "remember",
    capsuleId,
    ...(options.roomId ? { roomId: options.roomId } : {}),
    ...(options.agentId ? { agentId: options.agentId } : {}),
  });
}

export function dismissCuaTakeoverHint(
  options: CuaTakeoverHintCapsuleActionOptions,
): Promise<OpenKitchenActionResult> {
  const capsuleId =
    typeof options.capsuleId === "string" ? options.capsuleId.trim() : "";
  if (!capsuleId) {
    return Promise.resolve({
      ok: false,
      code: "INVALID_CAPSULE_ID",
      error: "A valid takeover capsule id is required",
    });
  }
  if (!getOpenKitchenBridge()) {
    return Promise.resolve({
      ok: false,
      code: "UNSUPPORTED",
      error: "Local desktop app bridge is unavailable",
    });
  }
  return sendOpenKitchenTakeoverInput(CUA_HUMAN_TAKEOVER_SESSION_ID, {
    type: "human_takeover_hint_action",
    action: "dismiss",
    capsuleId,
    ...(options.roomId ? { roomId: options.roomId } : {}),
    ...(options.agentId ? { agentId: options.agentId } : {}),
  });
}

export function listCuaTakeoverHints(
  agentId?: string,
): Promise<OpenKitchenActionResult> {
  if (!getOpenKitchenBridge()) {
    return Promise.resolve({
      ok: false,
      code: "UNSUPPORTED",
      error: "Local desktop app bridge is unavailable",
    });
  }
  return sendOpenKitchenTakeoverInput(CUA_HUMAN_TAKEOVER_SESSION_ID, {
    type: "human_takeover_hint_action",
    action: "list",
    ...(agentId ? { agentId } : {}),
  });
}

export function deleteCuaTakeoverHint(
  hintId: string,
  agentId?: string,
): Promise<OpenKitchenActionResult> {
  const trimmed = typeof hintId === "string" ? hintId.trim() : "";
  if (!trimmed) {
    return Promise.resolve({
      ok: false,
      code: "INVALID_HINT_ID",
      error: "A valid hint id is required",
    });
  }
  if (!getOpenKitchenBridge()) {
    return Promise.resolve({
      ok: false,
      code: "UNSUPPORTED",
      error: "Local desktop app bridge is unavailable",
    });
  }
  return sendOpenKitchenTakeoverInput(CUA_HUMAN_TAKEOVER_SESSION_ID, {
    type: "human_takeover_hint_action",
    action: "delete",
    hintId: trimmed,
    ...(agentId ? { agentId } : {}),
  });
}

export function clearAllCuaTakeoverHints(
  agentId?: string,
): Promise<OpenKitchenActionResult> {
  if (!getOpenKitchenBridge()) {
    return Promise.resolve({
      ok: false,
      code: "UNSUPPORTED",
      error: "Local desktop app bridge is unavailable",
    });
  }
  return sendOpenKitchenTakeoverInput(CUA_HUMAN_TAKEOVER_SESSION_ID, {
    type: "human_takeover_hint_action",
    action: "clear_all",
    ...(agentId ? { agentId } : {}),
  });
}

/** Retained as a no-op test helper now that prefs live strictly in the daemon snapshot. */
export function resetCuaHumanTakeoverStoreForTests(): void {
  // No module-level mutable preference state to reset.
}
