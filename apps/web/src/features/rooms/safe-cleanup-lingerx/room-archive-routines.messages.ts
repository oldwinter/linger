import { defineMessages } from "@/i18n/messages";

export const roomArchiveRoutinesMessages = defineMessages(
  "roomArchiveRoutinesLingerx",
  {
    untitledRoutine: "Untitled schedule",
    typeOnce: "One-time",
    typeRecurring: "Recurring",
    typeListener: "Event trigger",
    statusActive: "Active",
    statusPaused: "Paused",
    nextRunAt: "Next: {time}",
    scheduledFor: "Scheduled: {time}",
    deleteHeadingEveryday:
      "{count} scheduled tasks in this chat will stop permanently",
    deleteHeadingEverydayOne:
      "1 scheduled task in this chat will stop permanently",
    deleteHeadingEngineering:
      "{count} Automations in this Room will stop permanently",
    deleteHeadingEngineeringOne:
      "1 Automation in this Room will stop permanently",
    deleteHintEveryday:
      "Deleting this chat permanently stops these scheduled tasks and cannot be undone.",
    deleteHintEngineering:
      "Deleting this Room permanently stops these Automations and cannot be undone.",
    archiveHeadingEveryday:
      "{count} active scheduled tasks will pause while archived",
    archiveHeadingEverydayOne:
      "1 active scheduled task will pause while archived",
    archiveHeadingEngineering:
      "{count} active Automations will pause while archived",
    archiveHeadingEngineeringOne:
      "1 active Automation will pause while archived",
    archiveHintEveryday:
      "They will not run while this chat is archived. You can choose which ones to resume when you restore it.",
    archiveHintEngineering:
      "They will not run while this Room is archived. You can choose which ones to resume when you restore it.",
    archiveDialogTitle: "Archive {name}?",
    archiveConfirmAction: "Archive",
    loadingRoutinesEveryday: "Checking scheduled tasks in this chat…",
    loadingRoutinesEngineering: "Checking Automations in this Room…",
    loadFailedEveryday:
      "Could not check scheduled tasks in this chat. Retry before continuing.",
    loadFailedEngineering:
      "Could not check Automations in this Room. Retry before continuing.",
    retryCheck: "Retry",
    showAll: "Show all {count}",
    showFewer: "Show fewer",
    restoreTitleEveryday: "Restore {name}?",
    restoreTitleEngineering: "Restore {name}?",
    restoreDescriptionEveryday:
      "Choose which scheduled tasks paused during archive should resume now.",
    restoreDescriptionEngineering:
      "Choose which Automations paused during archive should resume now.",
    restoreSummarySelected: "{selected} of {total} will resume",
    resumeAll: "Resume all",
    keepAllPaused: "Keep all paused",
    expiredSectionTitle: "Expired while archived",
    expiredSectionHint:
      "These one-time reminders passed their scheduled time and will not run after restore.",
    restoreConfirmAction: "Restore",
    restoreFailed: "Could not restore right now. Please try again.",
  },
);
