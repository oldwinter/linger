import { defineMessages } from "@/i18n/messages";

/**
 * Living Wiki page actions, version evolution diff timeline, and Knowledge
 * Garden export chrome. Kept in a dedicated namespace to stay independent from
 * core Wiki home/refresh strings.
 */
export const wikiLivingMessages = defineMessages("wikiLiving", {
  // Living page action triggers.
  askAboutPage: "Ask about this page",
  askAboutPageShort: "Ask",
  dispatchToAgent: "Dispatch to Agent",
  dispatchToAgentShort: "Dispatch",
  evolutionTimeline: "Version history",
  evolutionTimelineTitle: "Evolution timeline",
  evolutionTimelineDescription:
    "Inspect how this Wiki page changed across retained refreshes.",

  // Ask about this page dialog.
  askDialogTitle: "Ask Another Me about this page",
  askDialogDescription:
    "Your question carries this Wiki page's title, document ID, and summary excerpt.",
  askQuestionLabel: "Question (optional)",
  askQuestionPlaceholder:
    "Ask a follow-up question, or leave blank to draft this page context in chat…",
  askSendAndOpen: "Send & open chat",
  askOpenInChat: "Open in Another Me",
  askDraftInChat: "Draft in composer",
  askAnotherMeUnavailable:
    "Another Me chat is not ready yet. Open Another Me once to initialize your direct conversation.",
  askFailed: "Could not send your question to Another Me.",
  loadingPageContext: "Loading page summary…",
  pageContextUnavailable: "Page summary unavailable; sending title and link.",
  documentIdLabel: "Document ID",

  // Dispatch to specialist Agent dialog.
  dispatchDialogTitle: "Dispatch Wiki page to a specialist Agent",
  dispatchDialogDescription:
    "Choose one of your specialist Agents and give a one-line instruction with this page attached.",
  dispatchAgentLabel: "Specialist Agent",
  dispatchAgentPlaceholder: "Select an Agent",
  dispatchLoadingAgents: "Loading Agents…",
  dispatchNoAgents:
    "No specialist Agents are available yet. Create a General Agent first.",
  dispatchAgentsUnavailable: "Could not load Agents right now.",
  dispatchInstructionLabel: "Instruction",
  dispatchInstructionPlaceholder:
    "e.g. Audit open risks on this page and propose concrete next steps",
  dispatchModeLabel: "Delivery mode",
  dispatchModeDirectChat: "Direct chat",
  dispatchModeDirectChatHint:
    "Opens your Direct Room with this Agent and posts the instruction with page context.",
  dispatchModeIssue: "Work item + Direct chat",
  dispatchModeIssueHint:
    "Creates an assigned Issue with page context and notifies the Agent in Direct chat.",
  dispatchSubmit: "Dispatch",
  dispatching: "Dispatching…",
  dispatchFailed: "Could not dispatch to the selected Agent.",
  dispatchSuccess: "Dispatched to {agent}.",
  dispatchOpenChat: "Open chat",

  // Evolution timeline & diff viewer.
  loadingVersions: "Loading version history…",
  versionsUnavailable: "Version history is unavailable right now.",
  noVersions: "No published versions are recorded for this page yet.",
  singleVersionNotice:
    "This page currently has 1 retained version. Future Wiki refreshes will populate version diffs here.",
  retainedVersionCount: {
    one: "{count} retained version",
    other: "{count} retained versions",
  },
  versionNumber: "v{version}",
  latestBadge: "Latest",
  baseVersionLabel: "Base version",
  targetVersionLabel: "Compare to",
  viewModeInline: "Inline",
  viewModeSplit: "Side by side",
  collapseUnchanged: "Collapse unchanged",
  showAllLines: "Show all lines",
  hiddenUnchangedLines: {
    one: "{count} unchanged line hidden",
    other: "{count} unchanged lines hidden",
  },
  loadingVersionDiff: "Loading version diff…",
  versionContentUnavailable: "Could not load the selected version content.",
  noTextChanges: "No text differences between these two versions.",
  diffStatsAdded: "+{count}",
  diffStatsRemoved: "-{count}",
  changeLogHeading: "Change log",
  noChangeLogEntries: "No change log entries recorded in this version.",
  diffRegionLabel: "Markdown version diff",
  baseColumnHeading: "Base ({version})",
  targetColumnHeading: "Target ({version})",
  selectBaseVersion: "Select base version",
  selectTargetVersion: "Select target version",
  compareWithLatest: "Compare with latest",
  diffTruncatedNotice:
    "Large document diff simplified for responsiveness ({lines} lines).",
});
