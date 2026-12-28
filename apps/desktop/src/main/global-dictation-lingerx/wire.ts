// Single Desktop entry point for Global Dictation so `apps/desktop/src/main/index.ts`
// stays minimal and clean.

import path from "node:path";

import { clipboard, globalShortcut } from "electron";

import type { ConfigStore } from "../config.js";
import { headlessDisplay } from "../headless.js";
import type { Logger } from "../log.js";
import type { DesktopPermissionHost } from "../system-permissions.js";
import {
  DefaultGlobalDictationAsrClient,
  discoverLocalAsrSidecarFromDirs,
} from "./asr-client.js";
import { createDefaultAudioCapture } from "./audio-capture.js";
import { ElectronDictationCapsuleView } from "./capsule-host.js";
import {
  GlobalDictationController,
  type GlobalDictationEscapeHook,
} from "./controller.js";
import {
  createDefaultPlatformProbe,
  createDefaultTextInjector,
} from "./platform-probes.js";

export interface WireGlobalDictationOptions {
  readonly here: string;
  readonly config: ConfigStore;
  readonly daemonDirectory: string;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly isMeetingRecordingActive: () => boolean;
  readonly permissions?: DesktopPermissionHost;
  readonly fetchImpl?: typeof fetch;
  readonly log?: Logger;
}

function createElectronEscapeHook(): GlobalDictationEscapeHook {
  let registered = false;
  return {
    register(onEscape: () => void): void {
      if (headlessDisplay()) return;
      if (registered) {
        try {
          globalShortcut.unregister("Escape");
        } catch {
          // Ignore unregister errors.
        }
        registered = false;
      }
      try {
        registered = globalShortcut.register("Escape", onEscape);
      } catch {
        registered = false;
      }
    },
    unregister(): void {
      if (!registered) return;
      registered = false;
      try {
        globalShortcut.unregister("Escape");
      } catch {
        // Ignore unregister errors.
      }
    },
  };
}

export function wireGlobalDictation(
  options: WireGlobalDictationOptions,
): GlobalDictationController {
  const stateDirs = [
    path.join(options.daemonDirectory, "state", "local-models"),
    ...(process.env.LOCALMODELS_STATE_DIR
      ? [process.env.LOCALMODELS_STATE_DIR]
      : []),
  ];

  const asrClient = new DefaultGlobalDictationAsrClient({
    getServerUrl: () => options.config.get().serverUrl,
    getTenantId: () => options.config.get().tenantId,
    getSessionCookie: options.sessionCookie,
    isAirgapEnabled: () => options.config.get().airgap.enabled === true,
    discoverLocalSidecar: () => discoverLocalAsrSidecarFromDirs(stateDirs),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.log ? { log: options.log } : {}),
  });

  const clipboardAdapter = {
    readText: () => clipboard.readText(),
    writeText: (text: string) => clipboard.writeText(text),
    availableFormats: async () => {
      const items = await clipboard.read();
      return items.flatMap((item) => [...item.types]);
    },
  };

  const controllerRef: { current?: GlobalDictationController } = {};
  const initialLanguage = options.config.get().language;
  const capsuleView = new ElectronDictationCapsuleView({
    preloadPath: path.join(
      options.here,
      "../preload/global-dictation-capsule-lingerx.cjs",
    ),
    ...(initialLanguage ? { initialLanguage } : {}),
    ...(options.log ? { log: options.log } : {}),
    callbacks: {
      onToggleExpand: () => {
        const currentController = controllerRef.current;
        if (!currentController) return;
        const current = currentController.getState();
        currentController.setPreviewExpanded(!current.previewExpanded);
      },
      onCancel: () => {
        void controllerRef.current?.cancelSession("user_escape");
      },
      onCopyLast: () => {
        void controllerRef.current?.copyLastDictation();
      },
      onVisibilityChanged: (visible) => {
        controllerRef.current?.handleCapsuleVisibilityChanged(visible);
      },
      onClosed: () => {
        controllerRef.current?.handleCapsuleClosed();
      },
    },
  });

  const controller = new GlobalDictationController({
    platform: process.platform,
    asrClient,
    platformProbe: createDefaultPlatformProbe(process.platform),
    textInjector: createDefaultTextInjector({
      platform: process.platform,
      clipboard: clipboardAdapter,
    }),
    clipboard: clipboardAdapter,
    audioCapture: createDefaultAudioCapture(process.platform),
    capsuleView,
    ...(options.permissions ? { permissions: options.permissions } : {}),
    meetingRecordingMonitor: {
      isMeetingRecordingActive: options.isMeetingRecordingActive,
    },
    escapeHook: createElectronEscapeHook(),
  });
  controllerRef.current = controller;
  return controller;
}
