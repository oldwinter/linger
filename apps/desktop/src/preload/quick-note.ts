import { contextBridge, ipcRenderer } from "electron";

import placementLabels from "../i18n/locales/quick-panel-display.json" with { type: "json" };
import {
  QUICK_NOTE_IPC,
  type LingerQuickNoteApi,
  type QuickNoteLocalePayload,
  type QuickNoteResult,
  type QuickPanelAskFollowUpInput,
  type QuickPanelAskResult,
  type QuickPanelAskSnapshot,
  type QuickPanelAskStartInput,
  type QuickPanelContext,
  type QuickPanelDispatchResult,
  type QuickPanelDisplayState,
  type QuickPanelMode,
  type QuickPanelPromoteResult,
} from "../shared/quick-note.js";

// Sandboxed preload for the unified local Quick Panel window only.
const surface =
  process.platform === "darwin"
    ? "vibrant"
    : process.platform === "win32"
      ? "translucent"
      : "solid";
const shadowInset = process.platform === "win32" ? 16 : 0;

const api: LingerQuickNoteApi = {
  placementLabels,
  platform: process.platform as LingerQuickNoteApi["platform"],
  surface,
  shadowInset,
  submit: (text) =>
    ipcRenderer.invoke(QUICK_NOTE_IPC.submit, text) as Promise<QuickNoteResult>,
  cancel: () => ipcRenderer.send(QUICK_NOTE_IPC.cancel),
  cancelAutoClose: () => ipcRenderer.send(QUICK_NOTE_IPC.cancelAutoClose),
  setAutoClosePaused: (paused) =>
    ipcRenderer.send(QUICK_NOTE_IPC.setAutoClosePaused, paused),
  onLanguageChanged: (callback) => {
    const listener = (_event: unknown, payload: QuickNoteLocalePayload): void =>
      callback(payload);
    ipcRenderer.on(QUICK_NOTE_IPC.languageChanged, listener);
    return () => ipcRenderer.off(QUICK_NOTE_IPC.languageChanged, listener);
  },
  getContext: () =>
    ipcRenderer.invoke(QUICK_NOTE_IPC.getContext) as Promise<QuickPanelContext>,
  setAskEffort: (effort: string) =>
    ipcRenderer.invoke(QUICK_NOTE_IPC.setAskEffort, effort) as Promise<{
      readonly askReasoningEffort: string;
    }>,
  askStart: (input: QuickPanelAskStartInput) =>
    ipcRenderer.invoke(
      QUICK_NOTE_IPC.askStart,
      input,
    ) as Promise<QuickPanelAskResult>,
  askFollowUp: (input: QuickPanelAskFollowUpInput) =>
    ipcRenderer.invoke(
      QUICK_NOTE_IPC.askFollowUp,
      input,
    ) as Promise<QuickPanelAskResult>,
  askOpenRecent: (sideChatId: string) =>
    ipcRenderer.invoke(
      QUICK_NOTE_IPC.askOpenRecent,
      sideChatId,
    ) as Promise<QuickPanelAskResult>,
  askPromote: (sideChatId: string) =>
    ipcRenderer.invoke(
      QUICK_NOTE_IPC.askPromote,
      sideChatId,
    ) as Promise<QuickPanelPromoteResult>,
  askStopPolling: () => ipcRenderer.send(QUICK_NOTE_IPC.askStopPolling),
  dispatch: (prompt: string) =>
    ipcRenderer.invoke(
      QUICK_NOTE_IPC.dispatch,
      prompt,
    ) as Promise<QuickPanelDispatchResult>,
  openRoom: (roomId: string) =>
    ipcRenderer.send(QUICK_NOTE_IPC.openRoom, roomId),
  startPointChat: () => ipcRenderer.send(QUICK_NOTE_IPC.startPointChat),
  getPlacement: () =>
    ipcRenderer.invoke(
      QUICK_NOTE_IPC.getPlacement,
    ) as Promise<QuickPanelDisplayState>,
  setPlacement: (choice) =>
    ipcRenderer.invoke(QUICK_NOTE_IPC.setPlacement, choice) as Promise<void>,
  onPlacementChanged: (callback) => {
    const listener = (_event: unknown, state: QuickPanelDisplayState): void =>
      callback(state);
    ipcRenderer.on(QUICK_NOTE_IPC.placementChanged, listener);
    return () => ipcRenderer.off(QUICK_NOTE_IPC.placementChanged, listener);
  },
  resize: (height: number) => ipcRenderer.send(QUICK_NOTE_IPC.resize, height),
  onModeChanged: (callback) => {
    const listener = (_event: unknown, mode: QuickPanelMode): void =>
      callback(mode);
    ipcRenderer.on(QUICK_NOTE_IPC.modeChanged, listener);
    return () => ipcRenderer.off(QUICK_NOTE_IPC.modeChanged, listener);
  },
  onAskSnapshot: (callback) => {
    const listener = (_event: unknown, snapshot: QuickPanelAskSnapshot): void =>
      callback(snapshot);
    ipcRenderer.on(QUICK_NOTE_IPC.askSnapshot, listener);
    return () => ipcRenderer.off(QUICK_NOTE_IPC.askSnapshot, listener);
  },
};

contextBridge.exposeInMainWorld("lingerQuickNote", api);
