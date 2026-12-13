import { contextBridge, ipcRenderer } from "electron";

import {
  POINT_CHAT_IPC,
  type LingerPointChatOverlayApi,
  type PointChatHoverPayload,
  type PointChatLocalePayload,
  type PointChatOverlayState,
  type PointChatPlatform,
} from "../shared/point-chat.js";

// Sandboxed preload for the isolated Point & Chat overlay window only.
const overlayPlatform: PointChatPlatform =
  process.platform === "darwin"
    ? "darwin"
    : process.platform === "win32"
      ? "win32"
      : "linux";

const api: LingerPointChatOverlayApi = {
  platform: overlayPlatform,
  getState: () =>
    ipcRenderer.invoke(
      POINT_CHAT_IPC.overlayGetState,
    ) as Promise<PointChatOverlayState>,
  onState: (cb) => {
    const onOverlayState = (
      _event: unknown,
      state: PointChatOverlayState,
    ): void => cb(state);
    ipcRenderer.on(POINT_CHAT_IPC.overlayState, onOverlayState);
    return () => ipcRenderer.off(POINT_CHAT_IPC.overlayState, onOverlayState);
  },
  onLanguageChanged: (cb) => {
    const onOverlayLanguage = (
      _event: unknown,
      payload: PointChatLocalePayload,
    ): void => cb(payload);
    ipcRenderer.on(POINT_CHAT_IPC.overlayLanguageChanged, onOverlayLanguage);
    return () =>
      ipcRenderer.off(POINT_CHAT_IPC.overlayLanguageChanged, onOverlayLanguage);
  },
  hoverAt: (input) =>
    ipcRenderer.invoke(
      POINT_CHAT_IPC.overlayHover,
      input,
    ) as Promise<PointChatHoverPayload | null>,
  adjustScope: (input) =>
    ipcRenderer.invoke(
      POINT_CHAT_IPC.overlayScopeDelta,
      input,
    ) as Promise<PointChatHoverPayload | null>,
  commitElement: (input) =>
    ipcRenderer.invoke(POINT_CHAT_IPC.overlayCommitElement, input) as Promise<{
      readonly ok: boolean;
      readonly error?: string;
    }>,
  commitRegion: (input) =>
    ipcRenderer.invoke(POINT_CHAT_IPC.overlayCommitRegion, input) as Promise<{
      readonly ok: boolean;
      readonly error?: string;
    }>,
  openPermission: (kind) =>
    ipcRenderer.invoke(
      POINT_CHAT_IPC.overlayOpenPermission,
      kind,
    ) as Promise<void>,
  cancel: () => ipcRenderer.send(POINT_CHAT_IPC.overlayCancel),
};

contextBridge.exposeInMainWorld("lingerPointChatOverlay", api);
