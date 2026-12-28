import { defineMessages } from "@/i18n/messages";

import type { AgentActivityRingKind } from "./activity-ring-classifier";

export const activityRingMessages = defineMessages("activityRingLingerx", {
  thinking: "Thinking\u2026",
  shell: "Running command",
  python: "Running Python script",
});

export function resolveActivityRingMessage(kind: AgentActivityRingKind) {
  switch (kind) {
    case "shell":
      return activityRingMessages.shell;
    case "python":
      return activityRingMessages.python;
    case "thinking":
      return activityRingMessages.thinking;
  }
}
