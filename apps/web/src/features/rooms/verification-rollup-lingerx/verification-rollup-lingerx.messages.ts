import { defineMessages } from "@/i18n/messages";

/**
 * Plain-language copy for Multi-Agent Verification Rollup & One-Click
 * Return-to-Source Follow-Up (F13). Keep all labels free of destructive or
 * voice-close trigger verbs since expanding, inspecting evidence, and staging
 * a local follow-up context chip are read-only/local navigation actions.
 */
export const verificationRollupLingerxMessages = defineMessages(
  "verificationRollupLingerx",
  {
    regionAria: "Multi-agent verification rollup",
    title: "Verification rollup",
    itemCount: {
      one: "{count} check",
      other: "{count} checks",
    },
    toggleExpandAria: "Expand verification rollup details",
    toggleCollapseAria: "Collapse verification rollup details",
    consensusCount: "Consensus {count}",
    divergenceCount: "Divergence {count}",
    gapCount: "Gap {count}",
    inProgressCount: "In progress {count}",
    statusVerified: "Verified",
    statusDiverged: "Diverged",
    statusGap: "Gap",
    statusInProgress: "In progress",
    sourceKindSideChat: "Side chat",
    sourceKindDelegatedTask: "Delegated task",
    checkedScopeLabel: "What was checked",
    conclusionLabel: "Conclusion",
    evidenceLabel: "Evidence",
    evidenceSourceMessage: "Source message",
    evidenceExternalLinkAria: "Open external evidence link for {name}",
    emptyConclusionFallback: "No summary recorded yet.",
    returnToSourceAction: "Return to source & follow up",
    returnToSourceAria: "Return to {name} conversation to follow up",
    badgeArchived: "Archived",
    badgeReadOnly: "Read-only",
    badgeOfflineCached: "Offline cache",
    badgeEmptyCache: "Summary only",
    disabledReasonArchived:
      "Archived conversation — read-only cached summary shown.",
    disabledReasonReadOnly:
      "Read-only conversation — follow-up replies are unavailable here.",
    disabledReasonOffline:
      "Offline — showing cached summary until connection returns.",
    disabledReasonEmptyCache:
      "No cached source message available for follow-up yet.",
    readOnlySummaryNote:
      "Showing cached read-only summary from this workspace.",
  },
);
