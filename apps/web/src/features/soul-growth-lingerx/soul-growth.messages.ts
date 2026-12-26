import { defineMessages } from "@/i18n/messages";

export const soulGrowthMessages = defineMessages("soulGrowthLingerx", {
  cardTitle: "Working chemistry (auto-grow)",
  cardDescription:
    "Every few days while chat is quiet, quietly reviews recent conversations and notes up to 15 comfortable habits. Never changes your hard rules or saves private facts.",
  anotherMeBoundaryNote:
    "Assistant chemistry (soft style) is separate from your hard rules: these habits only shape communication style and always defer to your hard rules above.",
  newTraitBadge: "New habit",
  autoGrowLabel: "Auto-grow",
  autoGrowToggleAria: "Toggle automatic working chemistry growth",
  cadenceLabel: "Cadence",
  cadenceSelectAria: "Select reflection cadence",
  cadenceEvery3Days: "Every 3 days",
  cadenceEvery7Days: "Every 7 days",
  cadenceEvery14Days: "Every 14 days",
  cadenceEvery30Days: "Every 30 days",
  reflectNowAction: "Reflect now",
  reflectingNowAction: "Reflecting\u2026",
  emptyState:
    "No habits noted yet. As you chat more, this assistant will quietly note comfortable ways to work together.",
  lockedBadge: "Locked",
  lockTraitAria: "Lock this habit: {trait}",
  unlockTraitAria: "Unlock this habit: {trait}",
  deleteTraitAria: "Delete this habit: {trait}",
  replacedFootnotePrefix: "Replaced earlier habit:",
  replacedToggleAria: "Show or hide replaced habit details",
  restoreReplacedAction: "Restore previous",
  feedbackAdded: "Added 1 new habit.",
  feedbackReplaced: "Updated 1 habit to fit better.",
  feedbackUnchanged:
    "Everything feels steady right now\u2014no adjustment needed.",
  feedbackInsufficientMessages:
    "Only a few direct chats so far\u2014chat a bit more before reflecting.",
  feedbackAirgapNoLocalModel:
    "Air-gapped mode is on and no local model is running. Start a local model to try again.",
  feedbackFailed: "Could not complete reflection right now. Try again shortly.",
  feedbackRestored: "Restored the previous habit.",
  feedbackRestoreUnavailable:
    "Could not restore the previous habit while all 15 slots are locked.",
  feedbackActionFailed: "Could not save this change. Try again.",
  statusLastChecked: "Last checked: {time}",
  statusNeverChecked: "Not checked yet",
  statusCount: "{count} / 15",
  outcomeAdded: "Added 1 habit",
  outcomeReplaced: "Updated 1 habit",
  outcomeUnchanged: "Steady",
  outcomeSkippedAirgap: "Skipped in air-gapped mode",
  outcomeFailed: "Last check paused",
  browserOnlyNotice:
    "Working chemistry is stored privately on this computer in the desktop app. Open the desktop app to view or manage it.",
  loadFailed: "Could not load working chemistry.",
  retryAction: "Try again",
});
