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
  dispatchWorkItemIdLine: "Work Item ID: {id}",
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

  // Public Garden sanitized export, allowlist, and immutable snapshots dialog.
  gardenExportAction: "Public Garden",
  gardenExportTitle: "Public Garden",
  gardenExportDescription:
    "Scans for leaked credentials and strips private teamhub:// links, emails, phone numbers, internal IDs, unpublished links, and private contact links before export or snapshot publishing.",
  gardenHomeAction: "Public Garden",
  gardenHomeActionHint:
    "Manage Public Garden publish allowlist and immutable snapshot links",
  gardenSectionPreview: "Page export",
  gardenSectionAllowlist: "Publish allowlist",
  gardenSectionSnapshots: "Public snapshots",
  gardenLinkFormatLabel: "Link format",
  gardenLinkFormatMarkdown: "Markdown (./slug.md)",
  gardenLinkFormatObsidian: "Obsidian ([[slug]])",
  gardenIncludeFrontmatter: "Include public YAML frontmatter",
  gardenAnonymizeContacts: "Anonymize private contact names",
  gardenScanning: "Scanning for secrets and sanitizing private references…",
  gardenScanFailed: "Could not prepare Public Garden export right now.",
  gardenRetryScan: "Re-scan",
  gardenBlockedTitle: "Export blocked: potential secrets detected",
  gardenBlockedSummary:
    "Remove these suspected credentials from your Wiki sources before publishing publicly. Secret values are hidden.",
  gardenBlockedEditPage: "Open Wiki page to edit",
  gardenFindingCount: {
    one: "{count} finding",
    other: "{count} findings",
  },
  gardenSafeBadge: "Secret scan passed",
  gardenRedactionCount: {
    one: "{count} private reference stripped",
    other: "{count} private references stripped",
  },
  gardenNoRedactions: "No private links, emails, or internal IDs detected.",
  gardenTabDiff: "Sanitization diff",
  gardenTabMarkdown: "Public Markdown",
  gardenBeforeLabel: "Original Wiki",
  gardenAfterLabel: "Sanitized public",
  gardenCopySanitized: "Copy sanitized Markdown",
  gardenCopied: "Copied sanitized Markdown",
  gardenCopyFailed: "Copy failed",
  gardenDownloadSanitized: "Download .md",
  gardenConfirmHint:
    "Review the sanitization diff above before copying or downloading for public release.",
  gardenPageNotAllowlistedHint:
    "This page is not yet in the Public Garden allowlist. Approve it in the allowlist tab before publishing a snapshot.",
  gardenPageAllowlistedBadge: "In Public Garden allowlist",
  gardenAllowlistLoading: "Loading Public Garden allowlist…",
  gardenAllowlistLoadFailed:
    "Could not load Public Garden allowlist right now.",
  gardenAllowlistSaveFailed: "Could not update publish approval right now.",
  gardenAllowlistSummary:
    "Pages stay private by default. Only explicitly approved pages or pages with strict YAML frontmatter publish: true can enter a Public Garden export or snapshot.",
  gardenAllowlistCount: "{approved} of {eligible} eligible pages approved",
  gardenAllowlistEligibleHeading: "Eligible Wiki pages",
  gardenAllowlistNoEligible:
    "No eligible Wiki pages are available yet. Pages in topics or projects appear here after your Wiki refreshes.",
  gardenAllowlistFrontmatterBadge: "Frontmatter publish: true",
  gardenAllowlistFrontmatterControlledHint:
    "Controlled by document publish: true. Remove it from the page to unpublish.",
  gardenAllowlistEditPage: "Edit page",
  gardenAllowlistApprovedBadge: "Approved",
  gardenAllowlistPrivateHeading: "Permanently private collections ({count})",
  gardenAllowlistPrivateHint:
    "Contacts, clients, sessions, timeline, daily, and private pages can never be published publicly.",
  gardenAllowlistPrivateLocked: "Locked private",
  gardenAllowlistNextSnapshots: "Publish snapshot",
  gardenSnapshotsLoading: "Loading Public Garden snapshots…",
  gardenSnapshotsLoadFailed:
    "Could not load Public Garden snapshots right now.",
  gardenSnapshotsPreviewHeading: "Pages included in next snapshot ({count})",
  gardenSnapshotsPreviewEmpty:
    "No pages are currently approved. Select pages in the Publish allowlist tab first.",
  gardenSnapshotTitleLabel: "Snapshot title (optional)",
  gardenSnapshotTitlePlaceholder: "e.g. Architecture notes",
  gardenSnapshotDescriptionLabel: "Description (optional)",
  gardenSnapshotDescriptionPlaceholder:
    "Short note shown at the top of the public snapshot",
  gardenSnapshotGuideToggle:
    "Enable read-only snapshot guide (strictly isolated to approved pages)",
  gardenSnapshotPublishAction: "Publish immutable snapshot",
  gardenSnapshotPublishing: "Scanning and freezing snapshot…",
  gardenSnapshotPublishFailed:
    "Could not publish Public Garden snapshot right now.",
  gardenCompanionPublishAction: "Publish hosted to Companion",
  gardenCompanionPublishing: "Publishing to Companion…",
  gardenCompanionPublishFailed:
    "Could not publish hosted Public Garden to Companion right now.",
  gardenCompanionPublishedTitle: "Hosted Public Garden published",
  gardenCompanionPublishedHint:
    "Your sanitized static Public Garden is live on Companion with strict zero-CDN CSP.",
  gardenCompanionOpenLink: "Open hosted Garden",
  gardenCompanionCopyLink: "Copy hosted URL",
  gardenCompanionCopiedLink: "Copied hosted URL",
  gardenCompanionManageLink: "Manage in Settings › Companion",
  gardenSnapshotCreatedTitle: "Snapshot published",
  gardenSnapshotCreatedHint:
    "Copy this link now. Only a one-way hash is stored, so the full link is shown once.",
  gardenSnapshotCopyLink: "Copy share link",
  gardenSnapshotCopiedLink: "Copied share link",
  gardenSnapshotOpenLink: "Open snapshot",
  gardenSnapshotsListHeading: "Published snapshots",
  gardenSnapshotsListEmpty:
    "No Public Garden snapshots have been published yet.",
  gardenSnapshotPageCount: {
    one: "{count} page",
    other: "{count} pages",
  },
  gardenSnapshotGuideBadge: "Read-only guide on",
  gardenSnapshotActiveBadge: "Active",
  gardenSnapshotRevokedBadge: "Revoked",
  gardenSnapshotRevokeAction: "Revoke",
  gardenSnapshotRevokeConfirmHint:
    "Revoking permanently invalidates this link.",
  gardenSnapshotRevokeConfirmAction: "Confirm revoke",
  gardenSnapshotRevoking: "Revoking…",
  gardenSnapshotRevokeFailed: "Could not revoke this snapshot right now.",
  gardenRedactionInternalFrontmatter:
    "Stripped internal LingerX sync frontmatter metadata",
  gardenRedactionTeamhubLinks: "Stripped internal teamhub:// private links",
  gardenRedactionInternalCitations:
    "Stripped internal workspace room and document citation links",
  gardenRedactionUnpublishedLinks:
    "Neutralized links to unpublished or private Wiki pages",
  gardenRedactionPersonalEmails: "Redacted personal email addresses",
  gardenRedactionPhoneNumbers: "Redacted phone numbers",
  gardenRedactionInternalIds:
    "Redacted internal room, actor, document, and work-item IDs",
  gardenRedactionInternalAddresses:
    "Redacted private intranet URLs and internal IP addresses",
  gardenRedactionPrivateContacts: "Anonymized private contact references",
  gardenRedactionPrivateSourceEntries:
    "Removed private conversation and email source bullets",
  gardenSeverityCritical: "Critical",
  gardenSeverityHigh: "High",
  gardenSeverityMedium: "Medium",
  gardenSeverityLow: "Low",
  gardenMaskedChars: "[redacted {count} chars]",
  gardenRuleOpenaiApiKey: "OpenAI API key",
  gardenRuleAnthropicApiKey: "Anthropic API key",
  gardenRuleGithubToken: "GitHub token",
  gardenRuleSlackToken: "Slack token",
  gardenRuleAwsAccessKey: "AWS access key",
  gardenRulePrivateKey: "Private key block",
  gardenRuleLingerCredential: "LingerX credential",
  gardenRuleJwtToken: "JWT token",
  gardenRuleBearerToken: "Bearer token",
  gardenRuleUrlCredentials: "URL credentials",
  gardenRuleUrlSecretParam: "URL secret parameter",
  gardenRuleEnvSecret: "Environment secret assignment",
  gardenRuleHighEntropy: "High-entropy secret",
  gardenRuleEncodedSecret: "Encoded secret",
  gardenRuleContextToken: "LingerX context token",
  gardenRulePlaywrightToken: "Playwright extension token",
  gardenRuleCookieHeader: "HTTP cookie header",
  gardenRuleProxyAuthHeader: "Proxy authorization header",
  gardenRuleInlineSecretBlob: "Inline base64 secret blob",
});
