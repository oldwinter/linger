// Sandboxed preload for the non-focus-stealing Global Dictation preview
// capsule window (`app://global-dictation/`). Exposes only narrow capsule
// state subscription and local UI actions — never `ipcRenderer`.

import { contextBridge, ipcRenderer } from "electron";

import { GLOBAL_DICTATION_CAPSULE_IPC } from "../shared/global-dictation-api.js";
import type { GlobalDictationCapsulePayload } from "../main/global-dictation-lingerx/capsule-window.js";

export interface GlobalDictationCapsuleBridge {
  onState(
    listener: (payload: GlobalDictationCapsulePayload) => void,
  ): () => void;
  toggleExpand(): void;
  cancel(): void;
  copyLast(): void;
}

const bridge: GlobalDictationCapsuleBridge = {
  onState: (listener) => {
    const handler = (
      _event: unknown,
      payload: GlobalDictationCapsulePayload,
    ): void => listener(payload);
    ipcRenderer.on(GLOBAL_DICTATION_CAPSULE_IPC.stateEvent, handler);
    return () => {
      ipcRenderer.off(GLOBAL_DICTATION_CAPSULE_IPC.stateEvent, handler);
    };
  },
  toggleExpand: () => {
    ipcRenderer.send(GLOBAL_DICTATION_CAPSULE_IPC.toggleExpand);
  },
  cancel: () => {
    ipcRenderer.send(GLOBAL_DICTATION_CAPSULE_IPC.cancel);
  },
  copyLast: () => {
    ipcRenderer.send(GLOBAL_DICTATION_CAPSULE_IPC.copyLast);
  },
};

contextBridge.exposeInMainWorld("lingerDictationCapsule", bridge);
