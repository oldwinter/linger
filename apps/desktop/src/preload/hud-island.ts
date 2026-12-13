import { contextBridge, ipcRenderer, webUtils } from "electron";

import {
  HUD_ISLAND_IPC,
  type HudDecisionRequest,
  type HudDecisionResult,
  type HudDropHandoffRequest,
  type HudDropHandoffResult,
  type HudLocalePayload,
  type HudOpenTarget,
  type HudQuickPanelMode,
  type HudSnapshot,
  type HudWorldRadioAction,
  type LingerHudIslandApi,
} from "../shared/hud-island.js";

// Sandboxed preload for the Dynamic Island HUD window only.
const api: LingerHudIslandApi = {
  platform: process.platform as LingerHudIslandApi["platform"],
  getSnapshot: () =>
    ipcRenderer.invoke(HUD_ISLAND_IPC.getSnapshot) as Promise<HudSnapshot>,
  onStateChanged: (callback) => {
    const listener = (_event: unknown, snapshot: HudSnapshot): void =>
      callback(snapshot);
    ipcRenderer.on(HUD_ISLAND_IPC.stateChanged, listener);
    return () => ipcRenderer.off(HUD_ISLAND_IPC.stateChanged, listener);
  },
  onLanguageChanged: (callback) => {
    const listener = (_event: unknown, payload: HudLocalePayload): void =>
      callback(payload);
    ipcRenderer.on(HUD_ISLAND_IPC.languageChanged, listener);
    return () => ipcRenderer.off(HUD_ISLAND_IPC.languageChanged, listener);
  },
  setExpanded: (expanded, height, options) =>
    ipcRenderer.send(HUD_ISLAND_IPC.setExpanded, {
      expanded,
      height,
      ...(options?.collapsedNeedsYouSignature !== undefined
        ? {
            collapsedNeedsYouSignature: options.collapsedNeedsYouSignature,
          }
        : {}),
    }),
  setDropActive: (active) =>
    ipcRenderer.send(HUD_ISLAND_IPC.setDropActive, active),
  focusSelf: () => ipcRenderer.send(HUD_ISLAND_IPC.focusSelf),
  hide: () => ipcRenderer.send(HUD_ISLAND_IPC.hide),
  resetPosition: () => ipcRenderer.send(HUD_ISLAND_IPC.resetPosition),
  openInLinger: (target?: HudOpenTarget) =>
    ipcRenderer.send(HUD_ISLAND_IPC.openInLinger, target),
  openQuickPanel: (mode?: HudQuickPanelMode) =>
    ipcRenderer.send(HUD_ISLAND_IPC.openQuickPanel, mode),
  decide: (request: HudDecisionRequest) =>
    ipcRenderer.invoke(
      HUD_ISLAND_IPC.decide,
      request,
    ) as Promise<HudDecisionResult>,
  handoffFiles: (request: HudDropHandoffRequest) =>
    ipcRenderer.invoke(
      HUD_ISLAND_IPC.handoffFiles,
      request,
    ) as Promise<HudDropHandoffResult>,
  resolveFilePaths: (files) => {
    const paths: string[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      try {
        const resolved = webUtils.getPathForFile(file);
        if (resolved && !seen.has(resolved)) {
          seen.add(resolved);
          paths.push(resolved);
        }
      } catch {
        // Ignore entries that do not resolve to a local file path.
      }
    }
    return paths;
  },
  worldRadioAction: (action: HudWorldRadioAction) =>
    ipcRenderer.send(HUD_ISLAND_IPC.worldRadioAction, action),
};

contextBridge.exposeInMainWorld("lingerHudIsland", api);
