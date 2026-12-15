import { defineMessages } from "@/i18n/messages";

export const restartRecoverySettingsMessages = defineMessages(
  "restartRecoverySettings",
  {
    sectionTitle: "Restart recovery",
    loadingStatus: "Loading restart recovery settings",
    loadFailed: "Could not load restart recovery settings.",
    retry: "Retry",
    saveFailed: "Could not save restart recovery settings. Try again.",
    adminManagedNotice:
      "Managed by your organization administrator. Only owners, admins, or security admins can modify restart recovery settings.",
    autoResumeLabel: "Auto-resume interrupted work after restart",
    autoResumeCaption:
      "Automatically continues recently interrupted chats and tasks after an update or unexpected restart.",
    freshnessWindowLabel: "Auto-resume freshness window",
    freshnessWindowDescription:
      "Older interrupted work stays paused with a manual Resume button.",
    freshnessOptionMinutes: "{minutes} min",
    freshnessOptionMinutesDefault: "{minutes} min (Default)",
    maxRetriesLabel: "Max automatic retries per interrupted task",
    maxRetriesDescription:
      "Pauses automatic recovery after repeated interruptions to prevent crash loops.",
    countOption: "{count}",
    countOptionDefault: "{count} (Default)",
    maxConcurrentLabel: "Max concurrent post-restart resumes",
    maxConcurrentDescription:
      "Limits how many interrupted tasks resume at once to protect memory.",
    manualQuitLabel: "Behavior after manual quit (Cmd+Q)",
    manualQuitDescription:
      "Controls whether work interrupted by quitting the app resumes automatically.",
    manualQuitOfferButton: "Offer manual Resume button (Default)",
    manualQuitAutoResume: "Auto-resume within freshness window",
  },
);
