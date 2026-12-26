// Strictly minimal sandboxed preload for the isolated `app://watch-pip/`
// floating Watch PiP window. Exposes snapshot delivery plus the 6 scoped
// Watch PiP actions only (zero general-purpose desktop APIs).
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
import { contextBridge, ipcRenderer } from "electron";

import {
  WATCH_PIP_WINDOW_IPC,
  type LingerWatchPipWindowApi,
  type WatchPipLocalePayload,
  type WatchPipWindowSnapshot,
} from "../shared/watch-pip-api.js";

const api: LingerWatchPipWindowApi = {
  platform: process.platform as LingerWatchPipWindowApi["platform"],
  getSnapshot: () =>
    ipcRenderer.invoke(
      WATCH_PIP_WINDOW_IPC.getSnapshot,
    ) as Promise<WatchPipWindowSnapshot>,
  onStateChanged: (callback) => {
    const listener = (
      _event: unknown,
      snapshot: WatchPipWindowSnapshot,
    ): void => callback(snapshot);
    ipcRenderer.on(WATCH_PIP_WINDOW_IPC.stateChanged, listener);
    return () => ipcRenderer.off(WATCH_PIP_WINDOW_IPC.stateChanged, listener);
  },
  onLanguageChanged: (callback) => {
    const listener = (_event: unknown, payload: WatchPipLocalePayload): void =>
      callback(payload);
    ipcRenderer.on(WATCH_PIP_WINDOW_IPC.languageChanged, listener);
    return () =>
      ipcRenderer.off(WATCH_PIP_WINDOW_IPC.languageChanged, listener);
  },
  focusRoom: (sessionId) =>
    ipcRenderer.send(WATCH_PIP_WINDOW_IPC.focusRoom, { sessionId }),
  takeover: (sessionId) =>
    ipcRenderer.send(WATCH_PIP_WINDOW_IPC.takeover, { sessionId }),
  stop: (sessionId) =>
    ipcRenderer.send(WATCH_PIP_WINDOW_IPC.stop, { sessionId }),
  select: (sessionId) =>
    ipcRenderer.send(WATCH_PIP_WINDOW_IPC.select, { sessionId }),
  dismiss: (sessionId) =>
    ipcRenderer.send(WATCH_PIP_WINDOW_IPC.dismiss, {
      ...(sessionId !== undefined ? { sessionId } : {}),
    }),
  openMenu: () => ipcRenderer.send(WATCH_PIP_WINDOW_IPC.openMenu),
};

contextBridge.exposeInMainWorld("lingerWatchPip", api);
