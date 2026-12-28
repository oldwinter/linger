// Sandboxed preload for the non-focus-stealing Global Dictation preview
// capsule window (`app://global-dictation/`). Exposes only narrow capsule
// state subscription and local UI actions — never `ipcRenderer`.

import { contextBridge, ipcRenderer } from "electron";

import type { ResolvedPageMessages } from "../i18n/page.js";
import type { GlobalDictationCapsulePayload } from "../main/global-dictation-lingerx/capsule-window.js";
import { GLOBAL_DICTATION_CAPSULE_IPC } from "../shared/global-dictation-api.js";

export interface GlobalDictationCapsuleBridge {
  onState(
    listener: (payload: GlobalDictationCapsulePayload) => void,
  ): () => void;
  onLanguageChanged(
    listener: (payload: ResolvedPageMessages) => void,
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
  onLanguageChanged: (listener) => {
    const handler = (_event: unknown, payload: ResolvedPageMessages): void =>
      listener(payload);
    ipcRenderer.on(GLOBAL_DICTATION_CAPSULE_IPC.languageChanged, handler);
    return () => {
      ipcRenderer.off(GLOBAL_DICTATION_CAPSULE_IPC.languageChanged, handler);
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
