import { defineMessages } from "@/i18n/messages";

export const lingerpackV1Messages = defineMessages("lingerpackV1", {
  openButton: "Blueprints",
  dialogTitle: "Verified Playbook Blueprints (.lingerpack.json)",
  tabImport: "Import blueprint",
  tabExport: "Export sanitized blueprint",
  importDropTitle: "Choose or paste a .lingerpack.json file",
  importDropHint:
    "Pure declarative blueprint only. LingerX inspects every field offline before installing.",
  importChooseFile: "Choose .lingerpack.json",
  importPasteLabel: "Or paste blueprint JSON",
  importPastePlaceholder: "Paste a .lingerpack.json blueprint here\u2026",
  auditSafeBadge: "Declarative only \u00b7 0 executable scripts",
  auditDraftOnlyBadge: "Draft-only / templates \u00b7 0 auto-send",
  auditZeroSecretsBadge: "0 secret leaks detected",
  auditRehearsalSeal:
    "Author-reported {passed}/{total} checks \u00b7 run local sample check",
  auditBlockedTitle: "Blueprint blocked by safety check",
  auditSummaryPersona: "Agent persona",
  auditSummaryPromptBytes: "{bytes} B system prompt",
  auditSummaryTemplates: {
    one: "1 custom / fill-in template",
    other: "{count} custom / fill-in templates",
  },
  auditSummarySkills: {
    one: "1 referenced Skill (review before binding)",
    other: "{count} referenced Skills (review before binding)",
  },
  auditSummaryRulesOff: "Inbox _RULES.md template (disabled by default)",
  auditSummaryChecks: {
    one: "1 offline sample check",
    other: "{count} offline sample checks",
  },
  auditViewSampleChecks: "View sample checks",
  auditHideSampleChecks: "Hide sample checks",
  auditSampleChecksNote:
    "Read-only spec inspection \u00b7 not executed locally",
  trustConfirmCheckbox:
    "I reviewed this pure declarative blueprint and want to import its persona and custom / templates.",
  trustConfirmSessionOnlyCheckbox:
    "I reviewed this blueprint and want to load its {count} custom / template(s) into this browser session (does not create a persisted Agent or bind Skills; use teamhub pack import to create the Agent).",
  sessionNoTemplatesNotice:
    "This blueprint contains 0 custom / templates to load in this browser session. You can audit it here or run teamhub pack import to create the persisted Agent.",
  importConfirmAction: "Install blueprint",
  importConfirmSessionOnlyAction: "Load / templates (this session)",
  importSuccessToast:
    "Blueprint installed: {templates} custom / template(s) ready in composer.",
  importSuccessSessionOnlyToast:
    "Loaded {templates} custom / template(s) for this browser session.",
  importFileTooLargeError:
    "File exceeds the {maxKiB} KiB blueprint size limit.",
  importFailedError: "Could not install blueprint. Try again.",
  exportAgentLabel: "Select Agent to export",
  exportNoAgents: "No Agents available to export yet.",
  exportPackNameLabel: "Blueprint title",
  exportAuthorLabel: "Author handle (no email)",
  exportIncludeTemplates: "Include {count} custom / fill-in template(s)",
  exportIncludeRules:
    "Include default Inbox _RULES.md template (disabled on import)",
  exportPreviewAction: "Sanitize & preview",
  exportDownloadAction: "Download .lingerpack.json",
  exportRedactionSummary:
    "Redacted {count} sensitive item(s) across {fields} field(s) \u00b7 0 secret leaks verified.",
  exportCleanSummary: "0 sensitive items found \u00b7 0 secret leaks verified.",
  exportBlockedError:
    "Export blocked because unredacted sensitive data remained after sanitization.",
  closeAction: "Close",
});
