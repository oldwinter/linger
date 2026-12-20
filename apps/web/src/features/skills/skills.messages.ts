import { defineMessages } from "@/i18n/messages";

/** Skills management hub, inline SKILL.md viewer/editor, uploads, and local Computer scanner. */
export const skillsMessages = defineMessages("skills", {
  // Page header & tabs.
  pageTitle: "Skills",
  pageDescription:
    "Create, upload, inspect, and assign Skills across your Agents, or scan inherited Skills on your Local Computers.",
  newSkillButton: "New Skill",
  uploadPackageButton: "Upload Package",
  tabLibrary: "Library",
  tabByAgent: "By Agent",
  tabLocalComputers: "Local Computers",
  tabsLabel: "Skills management sections",

  // Library search & filters.
  searchPlaceholder: "Search Skills by name, description, or ID…",
  searchLabel: "Search Skills",
  libraryFilterLabel: "Filter Library Skills",
  filterAll: "All",
  filterCustom: "Custom",
  filterPlatformLibrary: "Platform library",
  filterBuiltin: "Default built-in",
  scopePersonal: "Personal",
  scopeWorkspace: "Workspace",
  scopePlatform: "Default built-in",
  scopePlatformLibrary: "Platform library",
  availabilityDisabled: "Disabled",
  boundAgentsCount: {
    one: "{count} Agent",
    other: "{count} Agents",
  },
  versionsCount: {
    one: "{count} version",
    other: "{count} versions",
  },
  emptyLibraryTitle: "No Skills in this view",
  emptyLibraryHint:
    "Create a new SKILL.md or upload a Skill package (.zip or SKILL.md) to get started.",
  selectSkillPrompt:
    "Select a Skill to inspect its SKILL.md, files, and Agent bindings.",
  loadingSkills: "Loading Skills…",
  loadSkillsFailed: "Skills could not be loaded.",

  // Skill inspector & content viewer.
  versionLabel: "Version",
  filesCount: {
    one: "{count} file",
    other: "{count} files",
  },
  packageShaLabel: "SHA-256",
  viewModeLabel: "SKILL.md view mode",
  viewModePreview: "Preview",
  viewModeSource: "Source",
  emptyPreviewNotice: "This SKILL.md has no instruction body yet.",
  copySkillMd: "Copy SKILL.md",
  copied: "Copied",
  editSkillMd: "Edit SKILL.md",
  editingSkillMdHint:
    "Saving publishes a new immutable SemVer version and updates the bound Agent atomically.",
  editingBindTargetNotice:
    "Saving publishes a new version and binds it to {agent}.",
  editingSharedSkillForkNotice:
    "Saving creates and binds a private version for you without changing the shared original.",
  editRequiresOwnedAgentHint:
    "Create or own an Agent first to edit and publish new versions.",
  selectEditTargetTitle: "Choose a target Agent",
  selectEditTargetDescription:
    "/{name} is not bound to any Agent yet. Select a target Agent to save and bind the new version.",
  selectEditTargetListLabel: "Target Agent",
  continueToEditButton: "Continue to edit",
  publishNewVersion: "Publish new version",
  publishing: "Publishing…",
  cancelEdit: "Cancel",
  saveSucceeded: "Published v{version}.",
  editFrontmatterMissing:
    "SKILL.md must begin with YAML frontmatter containing name and description.",
  editNameMismatch:
    'Frontmatter name must stay "{expected}" when updating an existing Skill.',
  loadingContent: "Loading SKILL.md…",
  loadContentFailed: "SKILL.md content could not be loaded.",
  packageFilesHeading: "Package files",
  assignedAgentsHeading: "Assigned Agents",
  assignedAgentsHint:
    "Toggle to bind or pause this Skill per Agent. Changes take effect on the Agent's next Run.",
  noOwnedAgents: "You do not have any Agents to assign this Skill to yet.",
  builtinAlwaysEnabledHint:
    "Built-in platform Skills are always active on eligible Agents and cannot be removed.",
  statusEnabled: "Enabled",
  statusDisabled: "Disabled",
  statusNotBound: "Not bound",
  bindAndEnableAgentSwitch: "Enable /{skill} for {agent}",
  disableAgentSwitch: "Disable /{skill} for {agent}",
  removeSkillFromAgentAction: "Remove /{skill} from {agent}",
  unbindFromAgentConfirmTitle: "Remove /{skill} from {agent}?",
  unbindFromAgentConfirmDescription:
    "{agent} will stop using this Skill on its next Run. The Skill remains available in your Library.",
  selectAgentTabsLabel: "Select Agent",
  bindAction: "Bind",
  enableAction: "Enable",
  disableAction: "Disable",
  unbindAction: "Remove",
  updatingBinding: "Saving…",
  bindingActionFailed: "Skill binding could not be updated.",

  // Upload / Create modal.
  dialogCreateTitle: "New Skill",
  dialogUploadTitle: "Upload Skill Package",
  dialogDescription:
    "Publish a SKILL.md or ZIP package and bind it immediately to selected Agents.",
  uploadModeTabsLabel: "How to add a Skill",
  modeWriteTab: "Write SKILL.md",
  modeUploadTab: "Upload File",
  skillNameLabel: "Skill name (slash slug)",
  skillNamePlaceholder: "e.g. pr-review-checklist",
  skillNameHint: "Lowercase letters, numbers, and hyphens only (max 64 chars).",
  skillNameAsciiHint:
    "Slash slugs require lowercase ASCII letters, numbers, and hyphens (e.g. code-review).",
  skillNameInvalid:
    "Use lowercase letters, numbers, and single hyphens (e.g. my-skill).",
  skillDescriptionLabel: "Description",
  skillDescriptionPlaceholder:
    "Explain when and how Agents should apply this Skill…",
  skillDescriptionRequired:
    "Enter a short description explaining when and how Agents should apply this Skill.",
  skillBodyLabel: "Instructions (Markdown)",
  skillBodyPlaceholder: "# Workflow\n\n1. Inspect the relevant files…",
  dropzoneTitle: "Drop a SKILL.md or Skill .zip archive here",
  dropzoneHint: "Or click anywhere in this box to browse from your computer.",
  choosePackageFile: "Choose Skill file",
  selectedFileMeta: "{name} ({size})",
  targetAgentsLabel: "Bind to Agents",
  targetAgentsHint:
    "TeamHub publishes the package to the first selected Agent and binds the same immutable version to the rest.",
  targetAgentRequired: "Select at least one Agent to bind this Skill.",
  createAndBindButton: "Create & Bind",
  uploadAndBindButton: "Upload & Bind",
  uploadSuccess: 'Skill "{name}" published and bound.',
  uploadPartialBindWarning:
    "Published to the primary Agent, but binding to some additional Agents failed: {detail}",

  // Agent Skills manager.
  selectAgentLabel: "Agent",
  filterSkillsLabel: "Filter Skills",
  filterSkillsPlaceholder: "Filter Skills…",
  clearFilter: "Clear filter",
  addSkillMenuButton: "Add",
  addSkillMenuLabel: "Add Skill",
  addFromLibraryMenuItem: "Add from Skill Library",
  addFromLibraryShort: "From Library",
  newSkillMenuItem: "New SKILL.md",
  uploadPackageMenuItem: "Upload Skill package",
  addFromLibraryButton: "Add from Library",
  libraryPickerDescription:
    "Bind an existing Skill from the workspace or platform Library to this Agent.",
  librarySearchPlaceholder: "Search Library Skills…",
  noBindableLibrarySkills:
    "All available Library Skills are already bound to this Agent.",
  noMatchingLibrarySkills: 'No Library Skills match "{query}".',
  noMatchingSkills: 'No Skills match "{query}".',
  customSkillsHeading: "Custom Skills",
  noCustomSkillsBound: "No custom Skills bound yet.",
  platformLibraryMeta: "Platform library · v{version}",
  workspaceLibraryMeta: "Workspace · v{version}",
  enableSkillSwitch: "Enable /{name}",
  disableSkillSwitch: "Disable /{name}",
  skillActionsMenuLabel: "Actions for /{name}",
  inspectSkillAction: "Inspect details",
  configSkillAction: "JSON config",
  removeSkillAction: "Remove from Agent",
  unbindConfirmTitle: "Remove /{name}?",
  unbindConfirmDescription:
    "This Agent will stop using this Skill on its next Run. The Skill remains available in your Library.",
  builtinSkillsHeading: "Included by default",
  builtinSkillsSummary: {
    one: "{count} built-in Skill enabled by default",
    other: "{count} built-in Skills enabled by default",
  },
  builtinCollapsedHint: "Enabled by default (read-only). Click to view all.",
  builtinDomainDocuments: "Documents & media ({count})",
  builtinDomainCollaboration: "Collaboration ({count})",
  builtinDomainPersonal: "Personal ({count})",
  builtinDomainTools: "Tools ({count})",
  builtinDomainOther: "Other ({count})",
  expandSection: "Expand",
  collapseSection: "Collapse",
  builtinModalDescription: "Built-in default Skill · v{version} (read-only)",
  customModalDescription: "Custom bound Skill · v{version}",
  inspectButton: "Inspect",
  hideInspectButton: "Hide",
  configButton: "Config",
  configModalTitle: "Configure /{name}",
  configModalDescription:
    "Edit non-secret JSON configuration passed to this Skill.",
  configEditorLabel: "Non-secret JSON config",
  saveConfigButton: "Save config",
  invalidJsonConfig: "Config must be a valid JSON object.",
  configSaved: "Configuration saved.",
  openFullSkillsHub: "Open Skills Hub",
  skillsHubShortLink: "Skills Hub",
  readOnlyAgentHint: "Only this Agent's creator can modify its Skill bindings.",

  // Local Computer Skills panel.
  localSkillsHeading: "Inherited Local Skills",
  localSkillsShortHeading: "Inherited",
  localReadOnlyBadge: "Read-only",
  localOfflineBadge: "Offline",
  localSummaryReady: {
    one: "{count} read-only Skill inherited from {computer}",
    other: "{count} read-only Skills inherited from {computer}",
  },
  localSummaryEmpty: "No local Skills detected on {computer}",
  localSummaryOffline:
    "{computer} is offline — bring it online to view inherited Skills",
  localSummaryUnavailable: "Could not scan local Skills right now",
  localSkillsSubtitle:
    "Read-only scan of user Skills and plugins already installed on your Local Computer across supported harnesses.",
  localComputerSelectLabel: "Local Computer",
  noComputersConnected:
    "No Local Computers found. Connect a Local Computer in Settings → Computers to scan local Skills.",
  computerOfflineNotice:
    "This Local Computer is offline. Bring it online to scan its installed harness Skills.",
  scanAllRuntimesButton: "Rescan",
  scanningLocalSkills: "Scanning local Skills…",
  localSearchPlaceholder: "Filter local Skills by name, harness, or source…",
  allHarnessesFilter: "All harnesses",
  localSkillsCount: {
    one: "{count} local Skill found",
    other: "{count} local Skills found",
  },
  localSkillsFilteredCount: "Showing {shown} / {total} local Skills",
  noLocalSkillsFound:
    "No local Skills were found for the selected harness directories.",
  scanErrorBadge: "Unavailable",
  localSourceLabel: "Source: {source}",
  localNativeEnabled: "Active",
  localNativeDisabled: "Disabled in host config",
  localNativeOnly: "Inherited natively (read-only)",
  riskScripts: "Contains scripts",
  riskExecutables: "Contains executables",
  showExcerpt: "Preview SKILL.md",
  hideExcerpt: "Hide preview",

  // Chat /skill chip read-only modal.
  modalReadOnlyVersionDescription: "Read-only Skill preview · v{version}",
  modalReadOnlyDescription: "Read-only Skill preview",
  modalUnavailableTitle: "Skill details are not available here",
  modalUnavailableDescription:
    "This Skill may be inherited locally on your computer or no longer published in this workspace. Open the Agent's Skills tab to view installed and local Skills.",
  modalOpenAgentDrawerAction: "Open Agent Skills",
});
