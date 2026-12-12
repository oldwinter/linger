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
  filterAll: "All",
  filterCustom: "Custom",
  filterBuiltin: "Built-in",
  scopePersonal: "Personal",
  scopeWorkspace: "Workspace",
  scopePlatform: "Built-in",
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
  copySkillMd: "Copy SKILL.md",
  copied: "Copied",
  editSkillMd: "Edit SKILL.md",
  editingSkillMdHint:
    "Saving publishes a new immutable SemVer version and updates the bound Agent atomically.",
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
    "Bind, toggle, or remove this Skill per Agent. Changes take effect on the Agent's next Run.",
  noOwnedAgents: "You do not have any Agents to assign this Skill to yet.",
  builtinAlwaysEnabledHint:
    "Built-in platform Skills are always active on eligible Agents and cannot be removed.",
  statusEnabled: "Enabled",
  statusDisabled: "Disabled",
  statusNotBound: "Not bound",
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
  modeWriteTab: "Write SKILL.md",
  modeUploadTab: "Upload File",
  skillNameLabel: "Skill name (slash slug)",
  skillNamePlaceholder: "e.g. pr-review-checklist",
  skillNameHint: "Lowercase letters, numbers, and hyphens only (max 64 chars).",
  skillNameInvalid:
    "Use lowercase letters, numbers, and single hyphens (e.g. my-skill).",
  skillDescriptionLabel: "Description",
  skillDescriptionPlaceholder:
    "Explain when and how Agents should apply this Skill…",
  skillBodyLabel: "Instructions (Markdown)",
  skillBodyPlaceholder: "# Workflow\n\n1. Inspect the relevant files…",
  dropzoneTitle: "Drop a SKILL.md or Skill .zip archive here",
  dropzoneHint: "Or click to browse from your computer.",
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
  addFromLibraryButton: "Add from Library",
  closeLibraryPicker: "Done",
  noBindableLibrarySkills:
    "All available Library Skills are already bound to this Agent.",
  customSkillsHeading: "Custom Skills",
  noCustomSkillsBound:
    "No custom Skills bound yet. Upload a SKILL.md or add one from the Library.",
  builtinSkillsHeading: "Included by default",
  builtinSkillsSummary: {
    one: "{count} built-in Skill is always enabled for this Agent.",
    other: "{count} built-in Skills are always enabled for this Agent.",
  },
  alwaysOnBadge: "Always on",
  inspectButton: "Inspect",
  hideInspectButton: "Hide",
  configButton: "Config",
  configEditorLabel: "Non-secret JSON config",
  saveConfigButton: "Save config",
  invalidJsonConfig: "Config must be a valid JSON object.",
  configSaved: "Configuration saved.",
  openFullSkillsHub: "Open Skills Hub",
  readOnlyAgentHint: "Only this Agent's creator can modify its Skill bindings.",

  // Local Computer Skills panel.
  localSkillsHeading: "Inherited Local Skills",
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
  noLocalSkillsFound:
    "No local Skills were found for the selected harness directories.",
  scanErrorBadge: "Unavailable",
  localSourceLabel: "Source: {source}",
  localNativeEnabled: "Active",
  localNativeDisabled: "Disabled in host config",
  localImportableReady: "Package-ready",
  localNativeOnly: "Inherited natively",
  riskScripts: "Contains scripts",
  riskExecutables: "Contains executables",
  showExcerpt: "Preview SKILL.md",
  hideExcerpt: "Hide preview",
});
