import { defineMessages } from "@/i18n/messages";

export const automationTargetMessages = defineMessages("automationTargets", {
  action: "{action} {target}",
  contextual: "{name} · {context}",
  numbered: "{name} ({number})",
  creator: "by {name}",
  unnamedHelper: "Unnamed helper",
  pauseSweeps: "Pause Look Around sweeps",
});
