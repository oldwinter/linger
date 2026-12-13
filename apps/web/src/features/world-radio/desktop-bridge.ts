import type { WorldRadioBridgeConfig } from "@/features/teamhub/world-radio-client";

import type {
  WorldRadioDesktopCommand,
  WorldRadioDesktopCommandAction,
  WorldRadioDesktopState,
  WorldRadioPowerEvent,
  WorldRadioRecallReason,
} from "./types";

interface LingerDesktopWorldRadioBridge {
  getBridge?: () => Promise<WorldRadioBridgeConfig | null>;
  syncState?: (state: WorldRadioDesktopState) => void | Promise<void>;
  notifyBreakRecall?: (payload: {
    readonly title: string;
    readonly body: string;
    readonly reason: WorldRadioRecallReason;
    readonly roomId?: string;
  }) => void | Promise<void>;
  onCommand?: (callback: (command: unknown) => void) => (() => void) | void;
  onPowerEvent?: (
    callback: (event: WorldRadioPowerEvent) => void,
  ) => (() => void) | void;
}

const VALID_COMMAND_ACTIONS = new Set<WorldRadioDesktopCommandAction>([
  "toggle",
  "next",
  "mute",
  "open_stage",
  "break_recall",
  "dismiss_recall",
]);

function stripControlChars(value: string, maxLen: number): string {
  let clean = "";
  for (let i = 0; i < value.length && clean.length < maxLen; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      clean += value[i]!;
    }
  }
  return clean;
}

function normalizeRecallReason(raw: string): WorldRadioRecallReason {
  if (raw === "needs_you" || raw === "break_timer_complete") {
    return raw;
  }
  return "agent_completed";
}

function normalizeDesktopCommand(
  raw: unknown,
): WorldRadioDesktopCommand | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawAction =
    typeof obj.action === "string"
      ? obj.action
      : typeof obj.type === "string"
        ? obj.type
        : "";
  if (!VALID_COMMAND_ACTIONS.has(rawAction as WorldRadioDesktopCommandAction)) {
    return null;
  }
  return {
    action: rawAction as WorldRadioDesktopCommandAction,
    ...(typeof obj.breakMinutes === "number" &&
    Number.isFinite(obj.breakMinutes)
      ? { breakMinutes: obj.breakMinutes }
      : {}),
    ...(typeof obj.reason === "string" ? { reason: obj.reason } : {}),
    ...(typeof obj.roomId === "string" ? { roomId: obj.roomId } : {}),
  };
}

function getDesktopWorldRadioApi(): LingerDesktopWorldRadioBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as {
      lingerDesktop?: { worldRadio?: LingerDesktopWorldRadioBridge };
    }
  ).lingerDesktop?.worldRadio;
}

export function hasDesktopWorldRadioBridge(): boolean {
  return typeof getDesktopWorldRadioApi()?.getBridge === "function";
}

export async function getWorldRadioDaemonBridge(): Promise<WorldRadioBridgeConfig | null> {
  const api = getDesktopWorldRadioApi();
  if (typeof api?.getBridge !== "function") return null;
  try {
    const config = await api.getBridge();
    if (
      config &&
      typeof config.baseUrl === "string" &&
      config.baseUrl.trim() &&
      typeof config.token === "string"
    ) {
      return {
        baseUrl: config.baseUrl.trim(),
        token: config.token,
        ...(typeof config.airGapped === "boolean"
          ? { airGapped: config.airGapped }
          : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function syncWorldRadioDesktopState(
  state: WorldRadioDesktopState,
): void {
  const api = getDesktopWorldRadioApi();
  if (typeof api?.syncState !== "function") return;
  const sanitized: WorldRadioDesktopState = {
    labEnabled: state.labEnabled,
    playing: state.playing,
    buffering: state.buffering,
    muted: state.muted,
    sourceMode: state.sourceMode,
    airGapped: state.airGapped,
    stationId: stripControlChars(state.stationId ?? "", 128),
    stationName: stripControlChars(state.stationName ?? "", 160),
    city: stripControlChars(state.city ?? "", 120),
    countryCode: stripControlChars(state.countryCode ?? "", 8),
    localTime: stripControlChars(state.localTime ?? "", 32),
    ...(typeof state.bitrateKbps === "number" &&
    Number.isFinite(state.bitrateKbps) &&
    state.bitrateKbps > 0
      ? {
          bitrateKbps: Math.min(
            2048,
            Math.max(0, Math.round(state.bitrateKbps)),
          ),
        }
      : {}),
    ...(state.icyTitle !== undefined
      ? { icyTitle: stripControlChars(state.icyTitle, 240) }
      : {}),
    ...(state.weatherLabel !== undefined
      ? { weatherLabel: stripControlChars(state.weatherLabel, 80) }
      : {}),
    ...(state.breakMode !== undefined
      ? {
          breakMode: {
            active: state.breakMode.active,
            watchingCount: Math.max(
              0,
              Math.min(999, Math.trunc(state.breakMode.watchingCount)),
            ),
            recalled: state.breakMode.recalled,
            ...(state.breakMode.recallReason !== undefined
              ? {
                  recallReason: stripControlChars(
                    state.breakMode.recallReason,
                    240,
                  ),
                }
              : {}),
          },
        }
      : {}),
  };
  try {
    void Promise.resolve(api.syncState(sanitized)).catch(() => {});
  } catch {
    // Ignore optional Desktop IPC errors in browser/dev contexts.
  }
}

export function notifyDesktopWorldRadioBreakRecall(payload: {
  readonly title: string;
  readonly body: string;
  readonly reason: string;
  readonly roomId?: string;
}): void {
  const api = getDesktopWorldRadioApi();
  if (typeof api?.notifyBreakRecall !== "function") return;
  const cleanTitle =
    stripControlChars(payload.title, 160).trim() || "Your Agent is ready";
  const cleanBody =
    stripControlChars(payload.body, 400).trim() || "Return to workspace";
  const cleanRoomId = payload.roomId
    ? stripControlChars(payload.roomId, 128).trim()
    : "";
  try {
    void Promise.resolve(
      api.notifyBreakRecall({
        title: cleanTitle,
        body: cleanBody,
        reason: normalizeRecallReason(payload.reason),
        ...(cleanRoomId ? { roomId: cleanRoomId } : {}),
      }),
    ).catch(() => {});
  } catch {
    // Ignore optional Desktop IPC errors.
  }
}

export function subscribeDesktopWorldRadioCommands(
  callback: (command: WorldRadioDesktopCommand) => void,
): () => void {
  const api = getDesktopWorldRadioApi();
  if (typeof api?.onCommand !== "function") return () => {};
  try {
    const unsubscribe = api.onCommand((raw) => {
      const normalized = normalizeDesktopCommand(raw);
      if (normalized) callback(normalized);
    });
    return typeof unsubscribe === "function" ? unsubscribe : () => {};
  } catch {
    return () => {};
  }
}

export function subscribeDesktopWorldRadioPowerEvents(
  callback: (event: WorldRadioPowerEvent) => void,
): () => void {
  const api = getDesktopWorldRadioApi();
  if (typeof api?.onPowerEvent !== "function") return () => {};
  try {
    const unsubscribe = api.onPowerEvent(callback);
    return typeof unsubscribe === "function" ? unsubscribe : () => {};
  } catch {
    return () => {};
  }
}
