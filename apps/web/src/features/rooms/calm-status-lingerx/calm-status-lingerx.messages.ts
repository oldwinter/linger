import { defineMessages } from "@/i18n/messages";

import type { CalmStatusTone } from "./calm-status-model";

export const calmStatusLingerxMessages = defineMessages("calmStatusLingerx", {
  statusRunning: "Running",
  statusAttention: "Waiting for your input",
  statusQueued: "Working in background",
  statusOnline: "Online",
  statusIdle: "Idle",
  statusSuccess: "Ready",
  statusError: "Needs attention",
});

export function resolveCalmStatusMessage(tone: CalmStatusTone) {
  switch (tone) {
    case "running":
      return calmStatusLingerxMessages.statusRunning;
    case "attention":
      return calmStatusLingerxMessages.statusAttention;
    case "queued":
      return calmStatusLingerxMessages.statusQueued;
    case "online":
      return calmStatusLingerxMessages.statusOnline;
    case "idle":
      return calmStatusLingerxMessages.statusIdle;
    case "success":
      return calmStatusLingerxMessages.statusSuccess;
    case "error":
      return calmStatusLingerxMessages.statusError;
  }
}
