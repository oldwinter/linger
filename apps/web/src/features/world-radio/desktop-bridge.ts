import type { WorldRadioBridgeConfig } from "@/features/teamhub/world-radio-client";

import type {
  WorldRadioDesktopCommand,
  WorldRadioDesktopState,
  WorldRadioPowerEvent,
} from "./types";

interface LingerDesktopWorldRadioBridge {
  getBridge?: () => Promise<WorldRadioBridgeConfig | null>;
  syncState?: (state: WorldRadioDesktopState) => void | Promise<void>;
  notifyBreakRecall?: (payload: {
    readonly title: string;
    readonly body: string;
    readonly reason: string;
    readonly roomId?: string;
  }) => void | Promise<void>;
  onCommand?: (
    callback: (command: WorldRadioDesktopCommand) => void,
  ) => (() => void) | void;
  onPowerEvent?: (
    callback: (event: WorldRadioPowerEvent) => void,
  ) => (() => void) | void;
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
      return { baseUrl: config.baseUrl.trim(), token: config.token };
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
  try {
    void Promise.resolve(api.syncState(state)).catch(() => {});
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
  try {
    void Promise.resolve(api.notifyBreakRecall(payload)).catch(() => {});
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
    const unsubscribe = api.onCommand(callback);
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
