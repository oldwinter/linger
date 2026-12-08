import { contextBridge, ipcRenderer } from "electron";

import {
  QUICK_NOTE_IPC,
  type LingerQuickNoteApi,
  type QuickNoteLocalePayload,
  type QuickNoteResult,
} from "../shared/quick-note.js";

// Sandboxed preload for the local quick note window only.
const api: LingerQuickNoteApi = {
  platform: process.platform as LingerQuickNoteApi["platform"],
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
};

contextBridge.exposeInMainWorld("lingerQuickNote", api);
