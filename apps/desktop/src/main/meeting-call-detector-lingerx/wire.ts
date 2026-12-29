// Thin Electron main-process wiring for Meeting Call Auto-Detector
// (Anarlog Wave 2 PR-W2-B3) so `apps/desktop/src/main/index.ts` stays minimal.

import path from "node:path";

import { powerMonitor } from "electron";

import type { ConfigStore } from "../config.js";
import {
  DefaultGlobalDictationAsrClient,
  discoverLocalAsrSidecarFromDirs,
} from "../global-dictation-lingerx/asr-client.js";
import type { Logger } from "../log.js";
import {
  MeetingCallDetectorController,
  type MeetingCallScreenMonitor,
} from "./controller.js";
import { createDefaultMeetingCallProbe } from "./platform-probes.js";

export interface WireMeetingCallDetectorOptions {
  readonly config: ConfigStore;
  readonly daemonDirectory: string;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly isMeetingRecordingActive: () => boolean;
  readonly isGlobalDictationActive: () => boolean;
  readonly fetchImpl?: typeof fetch;
  readonly log?: Logger;
}

function createElectronScreenMonitor(): MeetingCallScreenMonitor {
  return {
    subscribe(listener) {
      const onLock = (): void => listener("lock-screen");
      const onUnlock = (): void => listener("unlock-screen");
      const onSuspend = (): void => listener("suspend");
      const onResume = (): void => listener("resume");
      powerMonitor.on("lock-screen", onLock);
      powerMonitor.on("unlock-screen", onUnlock);
      powerMonitor.on("suspend", onSuspend);
      powerMonitor.on("resume", onResume);
      return () => {
        powerMonitor.off("lock-screen", onLock);
        powerMonitor.off("unlock-screen", onUnlock);
        powerMonitor.off("suspend", onSuspend);
        powerMonitor.off("resume", onResume);
      };
    },
  };
}

export function wireMeetingCallDetector(
  options: WireMeetingCallDetectorOptions,
): MeetingCallDetectorController {
  const stateDirs = [
    path.join(options.daemonDirectory, "state", "local-models"),
    ...(process.env.LOCALMODELS_STATE_DIR
      ? [process.env.LOCALMODELS_STATE_DIR]
      : []),
  ];

  // Reuse the shared local-first ASR route resolver so `transcription_destination`
  // honestly reflects active voice settings, local sidecar readiness, and Air-Gap Mode.
  const asrClient = new DefaultGlobalDictationAsrClient({
    getServerUrl: () => options.config.get().serverUrl,
    getTenantId: () => options.config.get().tenantId,
    getSessionCookie: options.sessionCookie,
    isAirgapEnabled: () => options.config.get().airgap.enabled === true,
    discoverLocalSidecar: () => discoverLocalAsrSidecarFromDirs(stateDirs),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.log ? { log: options.log } : {}),
  });

  return new MeetingCallDetectorController({
    probe: createDefaultMeetingCallProbe({
      platform: process.platform,
      ...(options.log ? { log: options.log } : {}),
    }),
    screenMonitor: createElectronScreenMonitor(),
    recordingMonitor: {
      isMeetingRecordingActive: options.isMeetingRecordingActive,
    },
    dictationMonitor: {
      isGlobalDictationActive: options.isGlobalDictationActive,
    },
    resolveTranscriptionRoute: async (signal) => {
      const route = await asrClient.resolveRoute(signal);
      return {
        destination: route.transcriptionDestination,
        providerLabel: route.providerLabel,
      };
    },
  });
}
