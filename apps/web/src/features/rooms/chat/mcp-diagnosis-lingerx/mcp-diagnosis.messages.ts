import { defineMessages } from "@/i18n/messages";

export const mcpDiagnosisMessages = defineMessages("mcpDiagnosis", {
  regionLabel: "Extension tool availability",
  summary: {
    one: "{count} extension tool is unavailable ({details})",
    other: "{count} extension tools are unavailable ({details})",
  },
  itemFormat: "{name}: {reason}",
  itemSeparator: "; ",
  reasonStartFailed: "failed to start",
  reasonTimeout: "connection timed out",
  reasonCredentialsMissing: "credentials missing",
  reasonPolicyBlocked: "blocked by policy",
  reasonToolsChanged: "tools changed — approval required",
  retry: "Retry",
  retrying: "Retrying…",
  checkSettings: "Check settings",
  showDetails: "Details",
  hideDetails: "Hide details",
  dismiss: "Dismiss notice",
});
