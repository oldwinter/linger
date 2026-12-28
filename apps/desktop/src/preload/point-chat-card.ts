import { contextBridge, ipcRenderer } from "electron";

import regionLabels from "../i18n/locales/point-chat-card.json" with { type: "json" };
import {
  POINT_CHAT_IPC,
  type LingerPointChatCardApi,
  type PointChatCardState,
  type PointChatLocalePayload,
  type PointChatLocalActionResult,
  type PointChatPlatform,
  type PointChatSurface,
} from "../shared/point-chat.js";

// Sandboxed preload for the isolated Point & Chat card window only.
const cardPlatform: PointChatPlatform =
  process.platform === "darwin"
    ? "darwin"
    : process.platform === "win32"
      ? "win32"
      : "linux";
const cardSurface: PointChatSurface =
  cardPlatform === "darwin"
    ? "vibrant"
    : cardPlatform === "win32"
      ? "translucent"
      : "solid";
const cardShadowInset = cardPlatform === "win32" ? 16 : 0;

const api: LingerPointChatCardApi = {
  platform: cardPlatform,
  surface: cardSurface,
  shadowInset: cardShadowInset,
  getState: () =>
    ipcRenderer.invoke(
      POINT_CHAT_IPC.cardGetState,
    ) as Promise<PointChatCardState>,
  onState: (cb) => {
    const onCardState = (_event: unknown, state: PointChatCardState): void =>
      cb(state);
    ipcRenderer.on(POINT_CHAT_IPC.cardState, onCardState);
    return () => ipcRenderer.off(POINT_CHAT_IPC.cardState, onCardState);
  },
  onLanguageChanged: (cb) => {
    const onCardLanguage = (
      _event: unknown,
      payload: PointChatLocalePayload,
    ): void => cb(payload);
    ipcRenderer.on(POINT_CHAT_IPC.cardLanguageChanged, onCardLanguage);
    return () =>
      ipcRenderer.off(POINT_CHAT_IPC.cardLanguageChanged, onCardLanguage);
  },
  selectAgent: (actorId) =>
    ipcRenderer.invoke(
      POINT_CHAT_IPC.cardSelectAgent,
      actorId,
    ) as Promise<void>,
  toggleOption: (patch) =>
    ipcRenderer.invoke(POINT_CHAT_IPC.cardToggleOption, patch) as Promise<void>,
  setPinned: (pinned) =>
    ipcRenderer.invoke(POINT_CHAT_IPC.cardSetPinned, pinned) as Promise<void>,
  setInteractionState: (state) =>
    ipcRenderer.send(POINT_CHAT_IPC.cardSetInteractionState, state),
  onQueryInteractionState: (cb) => {
    const onQuery = (
      _event: unknown,
      payload: { readonly requestId?: string } | undefined,
    ): void => {
      const requestId = payload?.requestId;
      if (!requestId) return;
      ipcRenderer.send(POINT_CHAT_IPC.cardInteractionStateReply, {
        requestId,
        state: cb(),
      });
    };
    ipcRenderer.on(POINT_CHAT_IPC.cardQueryInteractionState, onQuery);
    return () =>
      ipcRenderer.off(POINT_CHAT_IPC.cardQueryInteractionState, onQuery);
  },
  submit: (input) =>
    ipcRenderer.invoke(POINT_CHAT_IPC.cardSubmit, input) as Promise<{
      readonly ok: boolean;
      readonly code?: string;
      readonly error?: string;
    }>,
  runLocalAction: (input) =>
    ipcRenderer.invoke(
      POINT_CHAT_IPC.cardRunLocalAction,
      input,
    ) as Promise<PointChatLocalActionResult>,
  cancelRun: () =>
    ipcRenderer.invoke(POINT_CHAT_IPC.cardCancelRun) as Promise<void>,
  recaptureRegion: () =>
    ipcRenderer.invoke(POINT_CHAT_IPC.cardRecaptureRegion) as Promise<void>,
  discardRecapture: () =>
    ipcRenderer.invoke(POINT_CHAT_IPC.cardDiscardRecapture) as Promise<void>,
  repoint: () =>
    ipcRenderer.invoke(POINT_CHAT_IPC.cardRepoint) as Promise<void>,
  openInMain: () =>
    ipcRenderer.invoke(POINT_CHAT_IPC.cardOpenInMain) as Promise<{
      readonly ok: boolean;
      readonly error?: string;
    }>,
  openSettings: () => ipcRenderer.send(POINT_CHAT_IPC.cardOpenSettings),
  signIn: () => ipcRenderer.send(POINT_CHAT_IPC.cardSignIn),
  openPermission: (kind) =>
    ipcRenderer.invoke(
      POINT_CHAT_IPC.cardOpenPermission,
      kind,
    ) as Promise<void>,
  armDictation: () =>
    ipcRenderer.invoke(POINT_CHAT_IPC.cardArmDictation) as Promise<boolean>,
  openExternalUrl: (url) =>
    ipcRenderer.invoke(
      POINT_CHAT_IPC.cardOpenExternalUrl,
      url,
    ) as Promise<boolean>,
  transcribeWav: (input) =>
    ipcRenderer.invoke(POINT_CHAT_IPC.cardTranscribeWav, input) as Promise<
      | { readonly ok: true; readonly transcript: string }
      | { readonly ok: false; readonly error: string }
    >,
  resize: (size) => ipcRenderer.send(POINT_CHAT_IPC.cardResize, size),
  close: () => ipcRenderer.send(POINT_CHAT_IPC.cardClose),
};

contextBridge.exposeInMainWorld("lingerPointChatCard", {
  ...api,
  regionLabels,
});
