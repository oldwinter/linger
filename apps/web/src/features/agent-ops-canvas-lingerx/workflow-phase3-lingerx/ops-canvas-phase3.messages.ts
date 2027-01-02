import { defineMessages } from "@/i18n/messages";

export const opsCanvasPhase3Messages = defineMessages(
  "opsCanvasPhase3Lingerx",
  {
    // Wire states & labels
    stateAwaitingReview: "Review gate",
    stateEscalated: "Needs takeover",
    pillReviewAction: "Review & revise",
    pillEscalatedAction: "Take over",
    mobileReviewTag: "Waiting for review",
    mobileEscalatedTag: "Send-back limit reached",

    // Node-level you_review & send_back_limit config
    youReviewToggleEveryday: "Review before handoff (allow send-back)",
    youReviewToggleEngineering:
      "Enable node-level review gate (send-back loop)",
    youReviewHint:
      "Pause after the upstream step finishes so you can approve or send revision feedback.",
    sendBackLimitLabel: "Max send-backs before escalation",
    sendBackLimitHint:
      "After this many revisions (1–5), the loop pauses and hands over directly to you.",
    sendBackLimitLockedNote:
      "Active review runs keep the limit snapshotted when they paused; changes apply to future runs.",
    templateProvenanceBadge: "From template: {templateId}",

    // Approval card: awaiting_review & send-back loop
    reviewCardTitle: "Review before handoff",
    reviewStatusBadge: "Waiting for your review",
    sendBackCountBadge: "Sent back {count} / {limit}",
    sendBackHistoryToggle: "Revision history ({count})",
    sendBackHistoryAttempt: "Revision #{attempt}",
    sendBackToggleAction: "Request revision",
    sendBackHideAction: "Collapse revision form",
    sendBackFeedbackLabel: "Revision feedback for upstream step",
    sendBackFeedbackPlaceholder:
      "Describe what should be updated before sharing downstream…",
    sendBackReasonLabel: "Short reason (optional)",
    sendBackReasonPlaceholder: "e.g. Missing key summary points…",
    sendBackFeedbackEmptyError: "Enter revision feedback before sending back.",
    sendBackFeedbackTooLongError:
      "Revision feedback must be {max} characters or fewer.",
    sendBackLastChanceHint:
      "This is the final send-back allowed. Another send-back will pause the loop and hand it directly to you.",
    sendBackSubmitAction: "Send revision feedback",
    sendBackSubmittingAction: "Sending feedback…",
    sendBackNoticeSuccess:
      "Revision feedback sent upstream ({count}/{limit} used).",
    sendBackZonePausedHint:
      "This zone is paused. Resume the zone before sending new revision feedback.",

    // Approval card: needs_you_escalated circuit breaker
    escalatedCardTitle: "Send-back limit reached",
    escalatedStatusBadge: "Escalated · Needs you",
    escalatedBannerTitle: "Automatic revision loop paused",
    escalatedBannerBody:
      "This handoff reached its send-back limit ({count}/{limit}). Automatic forwarding and further send-backs are paused so you can step in directly.",
    escalatedHistoryTitle: "Previous revision requests ({count})",
    escalatedDismissAction: "End this handoff",
    escalatedDismissingAction: "Closing…",
    escalatedGuidance:
      "After closing, open the upstream conversation to finish or adjust the draft yourself.",

    // Phase 3 stable error codes
    errSendBackLimitReached:
      "Send-back limit reached. The loop paused and escalated to you; close this handoff or step in directly.",
    errRunNotAwaitingReview:
      "This handoff run is no longer waiting for your review. Refresh to see the latest status.",
    errWorkflowInvalid:
      "The workflow template did not pass validation. Review the issues below and try again.",

    // Phase 3 reason codes
    reasonYouReviewRequired:
      "Paused at your review gate so you can approve or send back for revision.",
    reasonSentBackForRevision:
      "Sent back upstream with your revision feedback; waiting for updated review.",
    reasonSendBackLimitReached:
      "Reached the send-back limit and paused for your direct takeover.",
    reasonCircuitBreakerTripped:
      "Circuit breaker tripped after reaching the send-back limit; automatic delivery halted.",

    // HUD & mobile entry button
    hudWorkflowButton: "Workflow template",
    hudWorkflowButtonAria: "Open workflow template export and import",

    // Workflow Drawer shell
    drawerTitle: "Workflow template",
    drawerSubtitle: "Export, check, compare risk, and apply team workflows.",
    drawerCloseAria: "Close workflow template drawer",
    drawerLoadErrorTitle: "Workflow template panel unavailable",
    drawerLoadErrorBody:
      "Something interrupted loading the workflow template panel. Retry or close and continue on the canvas.",
    drawerLoadErrorRetry: "Retry",
    tabExport: "Export template",
    tabImport: "Import & compare",

    // Export tab
    exportRefreshAction: "Export current canvas",
    exportLoading: "Exporting current workflow…",
    exportDownloadAction: "Download .linger-workflow.yaml",
    exportCopyAction: "Copy YAML",
    exportCopiedAction: "Copied",
    exportPreviewShow: "Show YAML preview",
    exportPreviewHide: "Collapse YAML preview",
    exportStatSteps: "{count} steps",
    exportStatHandoffs: "{count} handoffs",
    exportStatReviewGates: "{count} review gates",
    exportStatSize: "{size}",
    exportStatSha: "SHA {hash}",
    exportNoticeDownloaded: "Downloaded {filename}.",
    exportEmptyHint:
      "Export your current canvas layout and handoffs as a reusable template.",

    // Import & Diff tab
    importUploadLabel: "Upload .linger-workflow.yaml",
    importUploadButton: "Choose YAML file",
    importYamlLabel: "Workflow YAML",
    importYamlPlaceholder:
      "Paste a .linger-workflow.yaml template (for example: Weekly Executive Briefing)…",
    importSizeCounter: "{size} / 256 KiB",
    importTooLargeError:
      "Workflow YAML exceeds the 256 KiB limit ({size}). Trim the file and try again.",
    importEmptyError: "Paste or choose a workflow YAML file first.",
    importValidateAction: "Validate & compare risk",
    importValidatingAction: "Checking…",
    importValidationFailedTitle: "Template check failed ({count} issues)",
    importValidationPassedBadge: "Template valid",
    importStepBindingsTitle: "Bind template steps to canvas items (optional)",
    importStepBindingsHint:
      "Choose a visible Room or assistant when a template step is not bound yet.",
    importStepBindingDefaultOption: "Use template hint ({hint})",
    importStepBindingNoneOption: "Keep unbound",
    importStepBindingSelectAria: "Bind step {stepName} to a canvas item",
    bindingKindRoom: "Room",
    bindingKindAgent: "Assistant",
    bindingKindTask: "Task",
    bindingKindSideChat: "Side chat",
    bindingKindItem: "Canvas item",
    importReplaceExistingLabel: "Replace existing auto-handoff wires",
    importReplaceExistingHint:
      "Turns off and replaces current canvas handoffs that are not in this template.",
    importDryRunAction: "Dry-run preview",
    importDryRunRunning: "Previewing…",
    importApplyAction: "Apply to canvas",
    importApplyingAction: "Applying…",
    importDryRunResultNotice:
      "Dry-run preview: would create {created}, update {updated}, and remove {removed} handoff wires.",
    importAppliedNotice:
      "Template applied: created {created}, updated {updated}, removed {removed} handoff wires.",

    // Risk-tiered Diff View
    diffRiskBadgeLow: "Low risk",
    diffRiskBadgeElevated: "Elevated risk",
    diffRiskBadgeBlocked: "Blocked",
    diffLowRiskTitle: "Low risk · Safe update",
    diffLowRiskSubtitle:
      "Only names, descriptions, or instructions changed. Review gates, tools, permissions, and limits stay safe.",
    diffElevatedRiskTitle: "Elevated risk · Confirmation required",
    diffElevatedRiskSubtitle:
      "This template widens permissions, raises safety caps, or removes a review gate. Review every alert below before applying.",
    diffMalformedTitle: "Risk check incomplete · Apply blocked",
    diffMalformedSubtitle:
      "The risk comparison returned incomplete or unrecognized data. Re-run validation before applying this template.",
    diffMalformedBlockedHint:
      "Applying is blocked until a complete risk comparison succeeds.",
    diffSummarySteps: "Steps +{added} / -{removed} / ~{modified}",
    diffSummaryHandoffs: "Handoffs +{added} / -{removed} / ~{modified}",
    diffReasonsHeading: "Risk alerts ({count})",
    diffChangesHeading: "Detailed changes ({count})",
    diffNoChanges: "No structural differences compared to your current canvas.",
    diffElevatedConfirmLabel:
      "I reviewed these elevated risk changes and confirm applying this template to my canvas.",
    diffElevatedGateHint:
      "Check the confirmation box above before applying an elevated-risk template.",

    // Diff high-risk reason explanations (all 8 classes / 11 hard-escalation rules)
    diffReasonReviewGateRemovedTitle: "Review gate removed",
    diffReasonReviewGateRemovedDesc:
      "A step or handoff no longer pauses for your approval and revision review.",
    diffReasonToolAddedTitle: "New tool added",
    diffReasonToolAddedDesc:
      "A step gains a new capability it did not previously have.",
    diffReasonPermissionAddedTitle: "New permission added",
    diffReasonPermissionAddedDesc:
      "A step requests an additional workspace or external permission.",
    diffReasonPrivilegeScopeExpandedTitle: "Privilege level expanded",
    diffReasonPrivilegeScopeExpandedDesc:
      "The template moves from read/draft into workspace write or external actions.",
    diffReasonSendBackLimitRaisedTitle: "Send-back limit raised",
    diffReasonSendBackLimitRaisedDesc:
      "Allows more revision loops before automatically pausing for your takeover.",
    diffReasonMaxHopsRaisedTitle: "Max handoff chain hops raised",
    diffReasonMaxHopsRaisedDesc:
      "Allows longer automatic multi-step chains before the hop cap stops them.",
    diffReasonUnreviewedHandoffAddedTitle: "Unreviewed auto-handoff added",
    diffReasonUnreviewedHandoffAddedDesc:
      "Adds a new automatic handoff without your review pause gate enabled.",
    diffReasonExternalEgressAddedTitle: "External link or webhook added",
    diffReasonExternalEgressAddedDesc:
      "Instructions introduce a new external URL or callback target.",
    diffReasonGenericTitle: "Elevated safety change",
    diffReasonGenericDesc:
      "This update changes a safety guardrail on your workflow.",

    // Diff change descriptions & values
    diffChangeMetadataModified: "Updated template details",
    diffChangeStepAdded: "Added a workflow step",
    diffChangeStepRemoved: "Removed a workflow step",
    diffChangeStepModified: "Updated step settings",
    diffChangeStepFieldModified: "Updated step {field}",
    diffChangeHandoffAdded: "Added a handoff connection",
    diffChangeHandoffRemoved: "Removed a handoff connection",
    diffChangeHandoffModified: "Updated handoff settings",
    diffChangeHandoffFieldModified: "Updated handoff {field}",
    diffChangeGeneric: "Updated workflow configuration",
    diffValueEnabled: "Enabled",
    diffValueDisabled: "Disabled",
    diffTriggerOnComplete: "When completed",
    diffTriggerOnApproval: "After approval",
    diffHandInDocument: "Document",
    diffHandInNote: "Note",
    diffHandInOutcome: "Outcome",
    diffToolReadNotes: "Read notes",
    diffToolReadDocuments: "Read documents",
    diffToolSearchWorkspace: "Search workspace",
    diffToolSearchWiki: "Search Wiki",
    diffToolSummarize: "Summarize",
    diffToolDraftNote: "Draft note",
    diffToolDraftDocument: "Draft document",
    diffToolCreateChecklist: "Create checklist",
    diffToolScheduleReminder: "Schedule reminder",
    diffToolEditDocument: "Edit document",
    diffToolShareDocument: "Share document",
    diffToolSendMessage: "Send message",
    diffToolCreateCalendarEvent: "Create calendar event",
    diffToolPostChannel: "Post to channel",
    diffToolSendEmail: "Send email",
    diffToolExternalWebhook: "External webhook",
    diffToolConnectorWrite: "Write via connector",
    diffToolBrowserAction: "Browser action",
    diffPermReadRoom: "Read Room",
    diffPermReadWiki: "Read Wiki",
    diffPermWriteDraft: "Write draft",
    diffPermPostRoomMessage: "Post Room message",
    diffPermEditSharedDocument: "Edit shared document",
    diffPermManageCalendar: "Manage calendar",
    diffPermSendExternalMessage: "Send external message",
    diffPermInvokeConnector: "Use connector",
    diffPermPublishExternal: "Publish externally",

    // Human-friendly field category labels
    fieldCategorySteps: "Step settings",
    fieldCategoryHandoffs: "Handoff settings",
    fieldCategoryPrompt: "Instructions",
    fieldCategoryTools: "Tools",
    fieldCategoryPermissions: "Permissions",
    fieldCategoryReviewGate: "Review gate",
    fieldCategorySendBackLimit: "Send-back limit",
    fieldCategoryMaxHops: "Max handoff hops",
    fieldCategoryAssignee: "Assignee binding",
    fieldCategoryMetadata: "Template details",
    fieldCategoryYaml: "Workflow file",

    // Validation error plain-language labels
    valIssueForbiddenVocabulary:
      "Uses developer or infrastructure terms not allowed in everyday team templates",
    valIssueReviewGateBypass:
      "Cannot turn off a review gate inherited from an upstream step",
    valIssueWorkflowCycle:
      "Workflow handoffs form a loop; remove the circular link",
    valIssueMaxHopsExceeded:
      "Workflow chain exceeds the 5-hop automatic safety cap",
    valIssuePayloadTooLarge: "Template exceeds the 256 KiB size ceiling",
    valIssueEmptyDocument: "Workflow template is empty",
    valIssueYamlSyntax:
      "Template YAML formatting is invalid; check indentation and syntax",
    valIssueMultipleDocuments:
      "Only a single workflow document is allowed per file",
    valIssueDuplicateKey: "Duplicate field name found in the template",
    valIssueUnknownField: "Template contains an unrecognized field",
    valIssueOutOfRange: "A numeric limit is outside the allowed range",
    valIssueYamlUnsafeFeature:
      "Template uses unsupported YAML anchors, aliases, or nesting",
    valIssueInvalidType: "A template field has an unexpected value type",
    valIssueGeneric: "Template field check failed",
  },
);
