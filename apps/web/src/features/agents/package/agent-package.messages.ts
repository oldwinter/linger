import { defineMessages } from "@/i18n/messages";

/**
 * Agent & workspace migration export/import messages. Front-facing copy stays
 * human and jargon-free; file extensions appear only subtly in file picker
 * hints, saved filenames, and security notes.
 */
export const agentPackageMessages = defineMessages("agentPackage", {
  // Page & navigation
  pageTitle: "Data & Migration",
  pageDescription:
    "Export Agents or your full workspace to share or move to a new computer, or import an existing backup.",
  tabExport: "Export",
  tabImport: "Import",
  exportAgentAction: "Export Agent…",
  singleExportTitle: "Export {name}",
  singleExportSubtitle:
    "Package this Agent's instructions, memory, skills, automations, and MCP declarations with automatic secret scanning.",
  batchMigrationLink: "Batch export or full-machine migration",
  orImportFromFile: "Or import an existing Agent from file…",

  // Export: Agent selection
  selectAgentsHeading: "Agents to export",
  selectAgentsDescription:
    "Pick one Agent to share, or select multiple Agents to create a full migration bundle.",
  selectAllAction: "Select all",
  clearSelectionAction: "Clear",
  selectedCountSummary: "{selected} of {total} selected",
  anotherMeBadge: "Another Me",
  skillsCountBadge: {
    one: "{count} Skill",
    other: "{count} Skills",
  },
  routinesCountBadge: {
    one: "{count} Automation",
    other: "{count} Automations",
  },
  loadingAgents: "Loading Agents…",
  loadAgentsError: "Could not load Agents for export.",
  noExportableAgents: "No Agents are available to export yet.",
  filterAgentsPlaceholder: "Filter Agents by name or model…",
  filteredAgentsSummary: "Showing {visible} of {total}",
  noMatchingExportAgents: "No Agents match your filter.",
  clearAgentFilterAction: "Clear filter",

  // Export: Agent data options
  agentDataHeading: "Agent data",
  agentDataAlwaysNote:
    "Core instructions and custom avatar are always included.",
  includeMemory: "Working memory, summary, and monthly journals",
  includeSkills: "Bound Skill packages and static assets",
  includeSchedules: "Scheduled and event Automations (imported disabled)",
  includeLookAround: "Look Around proactive sweep settings (imported disabled)",
  includeMcp: "MCP server declarations (credentials always stripped)",

  // Export: Workspace personal settings
  workspaceConfigHeading: "Personal & workspace configuration",
  workspaceConfigDescription:
    "Include account-level preferences when moving to a new computer. Passwords, API keys, and OAuth tokens are never exported.",
  includePersonalProfile: "Personal Profile & User Memory (L1)",
  includePersonalProfileHint:
    "Your curated personal background, working style, and user memory sections.",
  includeMyRules: "My Rules",
  includeMyRulesHint: "Active proactive guidelines and saved rule clues.",
  includeAccountSettings: "Account global preferences",
  includeAccountSettingsHint:
    "Account bio, Voice & Read aloud settings, background model routes, Privacy Airlock policy, and local UI preferences (theme, language, interface mode, navigation, notifications, prevent sleep, World Radio favorites & atlas).",

  // Export: Security & packaging
  securityHeading: "Security & packaging",
  packagingModeLabel: "Package format",
  modeShareableTitle: "Shareable package",
  modeShareableDescription:
    "Auditable plaintext archive (.linger-agent.zip) with strict zero-secret scanning.",
  modeEncryptedTitle: "Encrypted personal backup",
  modeEncryptedDescription:
    "Protected with Argon2id + AES-256-GCM (.linger-backup.enc) for moving to your own new computer. Cannot enter 3-turn sandbox trial.",
  passphraseLabel: "Backup passphrase",
  passphrasePlaceholder: "At least 8 characters",
  passphraseConfirmLabel: "Confirm passphrase",
  passphraseConfirmPlaceholder: "Re-enter passphrase",
  passphraseTooShort: "Use a passphrase of at least 8 characters.",
  passphraseMismatch: "Passphrases do not match.",
  sharePreviewToggle:
    "Advanced: share preview card (tagline & starter prompts)",
  taglineLabel: "One-line tagline",
  taglinePlaceholder: "e.g. Sharp PR reviewer focused on race conditions",
  demoPromptsLabel: "Starter trial prompts (up to 3)",
  demoPromptPlaceholder: "Starter question {index}",

  // Export: Actions & outcome
  exportSingleAction: "Export Agent",
  exportBundleAction: "Export Migration Bundle",
  exportEncryptedAction: "Encrypt & Export Backup",
  exportingAction: "Scanning & packaging…",
  exportCancelled: "Save was cancelled.",
  exportSuccessTitle: "Export ready",
  exportSuccessEncryptedBadge: "Encrypted",
  exportSuccessShareableBadge: "Zero-secret scan passed",
  exportSuccessRedactedBadge: {
    one: "{count} secret redacted in copy",
    other: "{count} secrets redacted in copy",
  },
  exportSuccessChecksum: "SHA-256 {prefix}",
  exportSuccessSavedPath: "Saved to {path}",
  showInFinder: "Show in Finder",
  showInExplorer: "Show in Explorer",
  showInFolder: "Show in folder",
  downloadAgain: "Download again",
  revealFailed: "Could not reveal the saved file in your file manager.",

  // Secret scanner 422 alert
  blockedExportTitle: "Export paused: potential secrets detected",
  blockedImportTitle: "Import blocked: potential secrets detected",
  blockedDescription:
    "Review the redacted excerpts below. Raw secret values are never displayed.",
  findingLocation: "{file} · line {line}, col {column} · {rule}",
  findingSeverityCritical: "Critical",
  findingSeverityHigh: "High",
  findingSeverityMedium: "Medium",
  findingSeverityLow: "Low",
  autoRedactAction: "Auto-redact & Export",
  autoRedactingAction: "Redacting & exporting…",
  autoRedactHint:
    "Replaces matched values with [REDACTED] only inside the exported file. Your live Agent is untouched.",

  // Import: Dropzone & auto dry-run
  dropzoneTitle: "Drop an Agent package or personal backup here",
  dropzoneSubtitle:
    "Supports single-Agent archives (.linger-agent.zip), full-machine migration bundles, and encrypted backups (.linger-backup.enc).",
  chooseFileAction: "Choose file",
  changeFileAction: "Choose another file",
  selectedFileLabel: "{filename} · {size}",
  validatingArchive: "Validating archive and mapping target runtime…",
  revalidateAction: "Re-validate",

  // Import: Inline passphrase unlock
  passphrasePromptTitle: "Encrypted backup — enter passphrase to preview",
  passphrasePromptDescription:
    "Decrypts this backup locally in TeamHub to preview its contents before anything is imported.",
  passphraseInvalidError:
    "Incorrect passphrase or corrupted backup file. Check the passphrase and try again.",
  unlockPreviewLabel: "Backup passphrase",
  unlockPreviewPlaceholder: "Enter backup passphrase",
  unlockPreviewAction: "Unlock & Preview",
  unlockingPreviewAction: "Unlocking…",

  // Import: Preview header & badges
  packageKindSingle: "Single Agent",
  packageKindBundle: "Migration bundle",
  schemaVersionBadge: "Schema v{version}",
  encryptedPackageBadge: "Encrypted",
  agentsCountSummary: {
    one: "{count} Agent",
    other: "{count} Agents",
  },

  // Import: Per-Agent cards, conflict policy & runtime mapping
  agentsPreviewHeading: "Agents in this package",
  globalRuntimeHeading: "Target computer & runtime",
  globalRuntimeHint:
    "Automatically mapped from your ready computers. Adjust globally or customize per Agent below.",
  conflictDetectedBadge: "Name conflict",
  conflictExistingHint: "Matches existing Agent “{name}”",
  conflictPolicyLabel: "Conflict policy",
  conflictPolicyRename: "Create renamed copy",
  conflictPolicyOverwrite: "Overwrite existing Agent",
  conflictPolicySkip: "Skip",
  conflictPolicyMergeAnotherMe: "Merge into my Another Me",
  nameOverrideLabel: "Display name",
  nameOverridePlaceholder: "Keep package name",
  runtimeMatchExact: "Exact match",
  runtimeMatchExplicit: "Custom selection",
  runtimeMatchSameHarness: "Same runtime, mapped model",
  runtimeMatchCrossHarness: "Cross-runtime auto-mapped",
  runtimeMatchDefault: "Default available runtime",
  runtimeMatchNeedsSetup: "Local computer needed",
  runtimeSuggestedFrom: "Original: {summary}",
  runtimeMappedTo: "Target: {summary}",
  runtimeTargetComputer: "Computer",
  runtimeTargetWorkspace: "Workspace",
  runtimeTargetHarness: "Runtime",
  runtimeTargetModel: "Model",
  runtimeTargetEffort: "Thinking effort",
  runtimeEffortDefault: "Runtime default",
  runtimeEffortLow: "Low",
  runtimeEffortMedium: "Medium",
  runtimeEffortHigh: "High",
  runtimeUseGlobal: "Use automatic / global mapping",
  customizeRuntimeToggle: "Customize computer & runtime",
  needsSetupTitle: "No ready local computer detected",
  needsSetupBody:
    "Connect and authorize a local computer before importing Agents, or re-check once a computer is online.",
  openComputersSettings: "Open Settings › Computers",
  recheckComputersAction: "Re-check computers",
  agentSummaryMemory: "Memory",
  agentSummaryMemoryJournal: "Memory + {months} mo. journals",
  agentSummaryLookAround: "Look Around",
  agentSummaryMcps: "{count} MCP",
  agentSummaryAvatar: "Custom avatar",

  // Import: Module toggles
  importModulesHeading: "Data to restore",
  importMemoryOption: "Working memory, summary, and journals",
  importSkillsOption: "Skill packages",
  importSchedulesOption: "Automations (always start disabled)",
  importLookAroundOption: "Look Around settings (always start disabled)",
  importMcpOption: "MCP server declarations (secrets stripped)",

  // Import: Workspace configuration preview
  workspacePreviewHeading: "Personal & workspace configuration",
  workspaceMergePolicyLabel: "When this device already has data",
  workspaceMergeSafe: "Safe merge (recommended)",
  workspaceMergeKeepExisting: "Keep existing on this device",
  workspaceMergeReplace: "Replace with backup",
  workspaceItemProfile: "Personal Profile & User Memory (L1)",
  workspaceItemRules: "My Rules ({count})",
  workspaceItemAccountSettings: "Account global settings",
  workspaceBadgeAccountProfile: "Account profile",
  workspaceBadgeVoice: "Voice & Read aloud",
  workspaceBadgeSystemModels: "Background models ({count})",
  workspaceBadgePrivacyRouter: "Privacy Airlock",
  workspaceBadgeClientPrefs: "Local UI preferences",
  workspaceBadgeSharedMcps: "Shared MCPs ({count})",

  // Import: Plan details & actions
  planStrippedHeading: "Stripped for security",
  planWarningsHeading: "Safety notices",
  confirmImportAction: "Confirm Import",
  importingAction: "Importing…",
  importNothingSelected:
    "Select at least one Agent or workspace setting to import.",
  importEmptyPreviewTitle: "No importable data found in this preview",
  importEmptyPreviewBody:
    "This archive did not include a valid Agent manifest or workspace configuration. Choose another package or re-export from the source device.",
  importInvalidAgentsTitle: "Package preview has invalid Agent identifiers",
  importInvalidAgentsBody:
    "One or more Agents in this preview are missing a valid identifier or share a duplicate identifier. Re-export the package from the source device before importing.",

  // Import: Completed summary & Post-import Checklist
  importCompleteTitle: "Import complete",
  importCompleteSubtitle:
    "Imported Agents are ready in your sidebar. High-risk items start disabled until you review them below.",
  importClientPrefsApplied: "Local UI preferences applied to this device.",
  startChattingAction: "Start chatting",
  importAnotherAction: "Import another backup",
  actionCreated: "Created",
  actionMerged: "Merged",
  actionOverwritten: "Updated",
  actionSkipped: "Skipped",
  importedAgentStats:
    "{skills} skills ({reused} reused) · {schedules} automations · {mcps} MCP",
  checklistHeading: "Post-import checklist",
  checklistDescription:
    "Complete these follow-up steps so connectors, credentials, and automations run as expected on this computer.",
  checklistGroupActionRequired: "Action required",
  checklistGroupReview: "Review & enable",
  checklistGroupInfo: "Notes",
  checklistOpenConnectors: "Open Connectors",
  checklistOpenRoutines: "Open Automations",
  checklistOpenChannels: "Open Channels",
  checklistOpenAgent: "Open Agent",
  checklistOpenSettings: "Open Settings",
  checklistOpenModels: "Open Models",

  // Sandbox 3-turn trial
  blindBoxCardEyebrow: "3-turn sandbox trial",
  blindBoxStarterHeading: "Try a starter question",
  trySandboxAction: "Try 3 turns",
  trySandboxHint:
    "Stateless interview before import: zero history saved, zero tools, zero personal data.",
  trialDialogTitle: "Try {name} (sandbox)",
  trialDialogTitleFallback: "Agent sandbox trial",
  trialDialogSubtitle:
    "Chat up to 3 turns in memory before deciding whether to import this Agent.",
  trialTurnCounter: "{used} / {max} turns used",
  trialTurnsRemaining: "{remaining} left",
  trialTurnLimitBadge: "Trial complete ({used} / {max})",
  guaranteeZeroPersistence: "No history saved",
  guaranteeZeroTools: "No tools or MCP",
  guaranteeZeroPersonalData: "No personal data",
  trialEmptyTitle: "Ask a quick interview question",
  trialEmptyBody:
    "Pick a starter prompt below or write your own. This preview runs only against the package SOUL.md with zero workspace access.",
  trialDefaultPrompt1: "Introduce how you work in two sentences.",
  trialDefaultPrompt2: "What questions do you ask before starting a task?",
  trialDefaultPrompt3: "Give a short example of your output style.",
  trialRoleUser: "You",
  trialInputLabel: "Trial message",
  trialInputPlaceholder: "Ask something to test tone and approach…",
  trialInputCompletePlaceholder:
    "All 3 trial turns are used. Import this Agent or reset to start fresh.",
  trialSendAction: "Send",
  trialSendingAction: "Thinking…",
  trialDiscardAction: "Discard & close",
  trialResetAction: "Start over",
  trialHireAction: "Import this Agent",
  trialHireDisabledHint: "Connect a ready local computer to confirm import.",
  trialNothingSavedNote: "Closing discards this transcript immediately.",
  trialCompleteBanner:
    "You have finished all 3 sandbox turns. Import this Agent to keep working together, or close to discard everything.",
  trialErrorTurnLimit:
    "All 3 sandbox turns are used. Start over for a fresh trial or import this Agent.",
  trialErrorTooLarge:
    "This archive exceeds the maximum size for sandbox trial.",
  trialErrorRateLimited:
    "Sandbox preview is busy (at most 2 concurrent trials). Wait a moment and retry.",
  trialErrorUnavailable:
    "Local sandbox preview runtime is not running right now. You can still validate and import the package.",
  trialErrorForbidden:
    "Only the local host owner can run sandbox trial inference.",
  trialErrorGeneric:
    "Could not get a sandbox reply. Your message was kept so you can retry.",

  genericError:
    "Package operation failed. Please check the file and try again.",
});
