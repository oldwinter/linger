import { defineMessages } from "@/i18n/messages";

export const teamBotsMessages = defineMessages("teamBots", {
  pageTitle: "Enterprise Team Bots",
  pageDescription:
    "Publish shared specialist assistants with organization instructions, Skills, team docs, and enterprise connectors while keeping every member's 1:1 chat history, personal preference memory, and personal connectors strictly isolated.",
  loading: "Loading Enterprise Team Bots",
  loadError: "Unable to load Enterprise Team Bots.",
  retryAction: "Try again",
  refreshAction: "Refresh",

  directoryHeading: "Shared Team Bots",
  emptyBots: "No Team Bots have been published for your access scope yet.",
  visibilityOrgBadge: "All organization",
  visibilityGroupsBadge: "Groups: {groups}",
  revisionBadge: "Knowledge rev {rev}",
  pendingCountBadge: "{count} pending",
  leakGuardStrictBadge: "Anti-leak: Strict block",
  leakGuardRedactBadge: "Anti-leak: Redact & audit",

  publishHeading: "Publish Specialist Team Bot",
  publishToggleOpen: "Publish Team Bot",
  publishToggleClose: "Cancel",
  slugLabel: "Bot slug",
  slugPlaceholder: "legal-counsel",
  displayNameLabel: "Display name",
  displayNamePlaceholder: "Legal Counsel Team Bot",
  descriptionLabel: "Description",
  descriptionPlaceholder: "Shared NDA and MSA contract review specialist",
  visibilityLabel: "Visibility scope",
  visibilityOrgOption: "Entire organization",
  visibilityGroupsOption: "Selected groups / departments",
  allowedGroupsLabel: "Allowed groups (comma-separated)",
  allowedGroupsPlaceholder: "legal, security",
  instructionsLabel: "Shared role instructions",
  instructionsPlaceholder:
    "Follow the standard enterprise review playbook and cite approved team knowledge…",
  sharedSkillsLabel: "Shared Skill IDs (comma-separated)",
  sharedDocsLabel: "Shared team document IDs (comma-separated)",
  enterpriseConnectorsLabel: "Enterprise connector IDs (comma-separated)",
  leakGuardModeLabel: "Public-channel anti-leak policy",
  leakGuardStrictOption: "Strict block on any private 1:1 overlap",
  leakGuardRedactOption: "Auto-redact matched private spans & audit",
  publishAction: "Publish Team Bot",
  publishedNotice: "Published Team Bot {name}.",

  tabsAria: "Team Bot workspace sections",
  tabPrivate: "Private 1:1",
  tabKnowledge: "Shared Knowledge",
  tabAntiLeak: "Anti-Leak Guard",

  privateIsolationBanner:
    "Strictly private 1:1 layer · Encrypted at rest under your member-scoped key. Invisible to other members, Bot creators, Owners, Admins, and Auditors.",
  auditorPrivateBlocked:
    "Auditors cannot access any member's private 1:1 Team Bot session. Governance metadata, shared knowledge, and zero-plaintext leak audit telemetry remain accessible.",
  privateChatHeading: "Private 1:1 Conversation",
  privateChatEmpty:
    "Start a private 1:1 conversation with this Team Bot. Only you can read this thread.",
  privateMessagePlaceholder: "Message this Team Bot privately…",
  sendPrivateAction: "Send privately",
  senderMemberLabel: "You (Private)",
  senderBotLabel: "Team Bot",

  privateMemoriesHeading: "Personal Preference Memories",
  privateMemoriesEmpty: "No personal preference memories saved yet.",
  memoryKeyLabel: "Preference key",
  memoryKeyPlaceholder: "response_style",
  memoryContentLabel: "Private preference value",
  memoryContentPlaceholder: "Prefer concise bullet summaries before 09:00",
  saveMemoryAction: "Save private memory",
  deleteAction: "Remove",

  privateConnectorsHeading: "Personal Authorized Connectors",
  privateConnectorsEmpty: "No personal connectors bound to this Team Bot yet.",
  connectorIdLabel: "Connector ID",
  connectorIdPlaceholder: "personal_calendar_01",
  connectorLabelInput: "Display label",
  connectorLabelPlaceholder: "My Personal Calendar",
  connectorScopesLabel: "Scopes (comma-separated)",
  saveConnectorAction: "Bind personal connector",

  sharedKnowledgeHeading: "Approved Shared Team Knowledge",
  sharedKnowledgeEmpty:
    "No shared procedures approved yet. Submit reusable workflow experience below for admin review.",
  contributeHeading: "Contribute Reusable Experience",
  contributeHint:
    "Submitted workflows enter pending review and run an automatic privacy precheck before an administrator can promote them to shared team knowledge.",
  contribTitleLabel: "Procedure title",
  contribTitlePlaceholder: "Standard Mutual NDA Checklist",
  contribSummaryLabel: "Short summary",
  contribSummaryPlaceholder: "Key clauses to verify before sign-off",
  contribContentLabel: "Reusable markdown steps",
  contribContentPlaceholder:
    "1. Verify reciprocal obligations.\n2. Confirm survival duration…",
  contribTagsLabel: "Tags (comma-separated)",
  submitContribAction: "Submit for admin approval",
  submittedContribNotice:
    "Submitted for admin review. It will only join shared knowledge once approved.",

  reviewQueueHeading: "Knowledge Contribution Review Queue",
  reviewQueueEmpty: "No knowledge contributions recorded yet.",
  precheckPassedBadge: "Privacy precheck passed",
  precheckWarnBadge: "Privacy warnings flagged",
  statusPending: "Pending approval",
  statusApproved: "Approved",
  statusRejected: "Rejected",
  statusUnknown: "Unknown status",
  approveContribAction: "Approve & promote",
  rejectContribAction: "Reject",

  antiLeakHeading: "Public-Channel Anti-Leak Verifier",
  antiLeakHint:
    "Before a Team Bot speaks in a multi-user Room, LingerX scans the candidate text against every member's encrypted 1:1 context, personal connectors, and enterprise DLP rules without exposing private text or member identity.",
  roomIdLabel: "Target Room ID",
  roomIdPlaceholder: "room_engineering_general",
  candidateBodyLabel: "Candidate public-channel utterance",
  candidateBodyPlaceholder:
    "Enter candidate Team Bot reply to run the anti-leak check…",
  runLeakCheckAction: "Run anti-leak check",
  leakResultAllowed: "Allowed · Safe for public channel",
  leakResultBlocked: "Blocked · Private 1:1 overlap prevented",
  leakResultRedacted: "Redacted · Private spans removed",
  leakAuditActionAllowed: "Allowed",
  leakAuditActionBlocked: "Blocked",
  leakAuditActionRedacted: "Redacted",
  protectedMembersMeta: "Protected members: {count} · Matches: {matches}",
  sanitizedPreviewLabel: "Sanitized output",

  leakAuditHeading: "Zero-Plaintext Anti-Leak Audit Log",
  leakAuditEmpty: "No public-channel leak interventions recorded yet.",
  leakAuditAdminOnly:
    "Anti-leak audit telemetry is restricted to organization administrators and auditors.",
});
