import { defineMessages } from "@/i18n/messages";

export const knowledgeDreamClarityMessages = defineMessages(
  "knowledgeDreamClarity",
  {
    cardAriaLabel: "Nightly memory curation status",
    simpleRunningTitle:
      "Nightly memory curation is active · Latest takeaways are organized and backed up",
    simpleLastSnapshot: "Last backup {time}",
    simpleIdleTitle:
      "Nightly memory curation is standing by · New chats and notes will be organized overnight with automatic backups",
    expertHeading: "Nightly memory curation",
    expertActiveRules: "{count} active rules",
    expertShadowRules: "{count} observing",
    expertCluesCount: "{count} queued clues",
    expertLastSnapshot: "Last nightly snapshot {time} ({assets} files)",
    expertNoSnapshotYet: "No nightly snapshot yet",
    expertSnapshotUnavailable: "Snapshot history unavailable",
    viewSnapshotsLink: "View recovery snapshots",
    manageRulesLink: "Manage rules",
  },
);
