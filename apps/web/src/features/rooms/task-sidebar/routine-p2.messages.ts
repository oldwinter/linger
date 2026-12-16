import { defineMessages } from "@/i18n/messages";

/**
 * Visual P2 Automation editors (persistent event listener rules, RFC 5545 RRULE
 * recurrence builder, OAuth auto-webhook status, and cross-channel delivery).
 */
export const routineP2Messages = defineMessages("routineP2", {
  // Mode & Recurring selectors
  whenRrule: "Custom repeat (RRULE)",
  waitModeContinuousListener: "Continuous event listener",
  waitModeContinuousListenerHint:
    "Stay active and react every time matching events arrive from your connected apps or webhooks.",
  // Event Listener rule builder
  eventListenerRulesHeading: "Trigger rules",
  eventListenerRulesHint:
    "Runs when any rule matches (OR across rules, AND across filters inside a rule).",
  eventListenerAddRule: "Add rule",
  eventListenerRemoveRule: "Remove rule",
  eventListenerRuleLabel: "Rule {index}",
  eventListenerSourceLabel: "Event source",
  eventListenerEventLabel: "Event",
  eventListenerMoreFilters: "More filters",
  eventListenerFiltersCount: {
    one: "{count} filter",
    other: "{count} filters",
  },
  eventListenerStatusConnected: "Connected",
  eventListenerStatusNotConnected: "Not connected",
  eventListenerStatusAirgapped: "Paused in flight mode",
  eventListenerStatusReady: "Ready",
  eventListenerSourceSlack: "Slack",
  eventListenerSourceLinear: "Linear",
  eventListenerSourceGithub: "GitHub",
  eventListenerSourceWebhook: "Webhook",
  eventListenerSourceGmail: "Gmail",
  eventListenerSourceOutlook: "Outlook",
  eventListenerSourceFeishuMail: "Feishu Mail",
  eventListenerSourceCalendar: "Calendar",
  // Friendly event labels
  eventSlackMessage: "New message",
  eventSlackMention: "Mentioned (@)",
  eventSlackReaction: "Emoji reaction",
  eventLinearAssigned: "Issue assigned",
  eventLinearMentioned: "Mentioned",
  eventLinearIssueCreated: "Issue created",
  eventLinearIssueMoved: "Status changed",
  eventLinearIssueUpdated: "Issue updated",
  eventLinearIssueRemoved: "Issue removed",
  eventLinearCommentCreated: "Comment posted",
  eventLinearCommentUpdated: "Comment updated",
  eventLinearCommentRemoved: "Comment removed",
  eventGithubWorkflowFinished: "Workflow finished",
  eventGithubCiFailed: "CI failed",
  eventGithubCiPassed: "CI passed",
  eventGithubCiFinished: "CI finished",
  eventGithubPrOpened: "PR opened",
  eventGithubPrMerged: "PR merged",
  eventGithubPrClosed: "PR closed",
  eventGithubPrReady: "PR ready for review",
  eventGithubPrPushed: "Commits pushed to PR",
  eventGithubPrConflicted: "PR conflicted",
  eventGithubReview: "PR review submitted",
  eventGithubReviewComment: "PR review comment",
  eventGithubReviewRequested: "Review requested",
  eventGithubComment: "Issue or PR comment",
  eventGithubIssueOpened: "Issue opened",
  eventGithubIssueClosed: "Issue closed",
  eventGithubLabeled: "Label added",
  eventGithubMentioned: "Mentioned (@)",
  eventGithubAssigned: "Assigned",
  eventGithubDeployFinished: "Deployment finished",
  eventGithubSecurityAlert: "Security alert",
  eventWebhookCall: "Webhook received",
  eventMailNewMail: "New email received",
  eventCalendarCreated: "Event created",
  eventCalendarUpdated: "Event updated",
  eventCalendarCancelled: "Event cancelled",
  // Event rule filter labels (novice-friendly, no dev/DB jargon)
  filterSlackReactionMine: "Only reactions on my messages",
  filterGithubOwnPrs:
    "Only my own PRs (allowlist; excludes others unless also listed in From)",
  filterScopeGithub: "Repositories",
  filterScopeGithubPlaceholder: "e.g. org/repo (comma-separated)",
  filterScopeSlack: "Channels",
  filterScopeSlackPlaceholder: "e.g. #ops-alerts, #general",
  filterScopeLinear: "Teams",
  filterScopeLinearPlaceholder: "e.g. ENG, DESIGN",
  filterContainsLabel: "Contains text",
  filterContainsPlaceholder: "Keyword or phrase to match",
  filterContainsMaskedPlaceholder:
    "Saved keyword filter (leave blank to keep, or enter new text)",
  filterContainsClear: "Clear saved keyword",
  filterFromLabel: "From people",
  filterFromPlaceholder: "Handles or emails, comma-separated",
  filterExceptLabel: "Exclude people or bots",
  filterExceptPlaceholder: "e.g. dependabot, bot-user",
  filterSubjectLabel: "Specific thread or item",
  filterSubjectPlaceholder: "Optional PR, issue, or thread",
  filterLabelLabel: "Label",
  filterLabelPlaceholder: "e.g. urgent, bug",
  filterLinearInitiativeLabel: "Linear group or roadmap",
  filterLinearInitiativePlaceholder: "Optional Linear group name",
  filterWebhookLabel: "Webhook source",
  filterWebhookAny: "Any owned webhook",
  filterWebhookConfigured: "Configured webhook (kept)",
  filterWebhookHiddenName: "Hidden-name webhook #{index}",
  filterWebhookManageHint:
    "Manage webhook endpoints in Apps without exposing signing secrets.",
  eventListenerRedactedLockedHint:
    "Some trigger filters are hidden for privacy. You can still edit the name, instruction, or delivery settings without changing rules.",
  eventListenerValidationRequired: "Add at least one event trigger rule.",
  eventListenerValidationMax: "At most 8 trigger rules are supported.",
  eventListenerValidationRedacted:
    "Hidden trigger rules cannot be overwritten from this view.",
  eventListenerValidationInvalid:
    "Check your event trigger rules and filters before saving.",
  // OAuth automatic webhook provisioning status
  webhookProvisionAutoReady:
    "When the event owner saves applicable {providers} rules, LingerX will attempt automatic webhook setup (may fall back to manual setup depending on connection permissions or flight mode).",
  webhookProvisionRenameNoOpHint:
    "Automatic webhook setup is only attempted when the event owner saves rule changes; renaming alone does not reconfigure webhooks.",
  webhookProvisionGithubScopeRequired:
    "Add a GitHub repository (owner/repo) in More filters to attempt automatic webhook setup, or configure a webhook manually.",
  webhookProvisionManualHint:
    "{providers} is not connected yet. Connect it in Apps or configure a manual webhook.",
  webhookProvisionAirgapHint:
    "Flight mode is active. Automatic webhook setup for {providers} is blocked while offline and will not activate automatically after reconnecting. Once online, save a change to applicable event listener rules to retry automatic setup, or configure a webhook manually in Connectors → Inbound Webhooks.",
  webhookProvisionStatusActive: "Auto-connected",
  webhookProvisionStatusReused: "Auto-connected",
  webhookProvisionStatusManualRequired: "Manual setup needed",
  webhookProvisionStatusAirgapBlocked: "Paused in flight mode",
  webhookProvisionStatusForbidden: "Permission denied",
  webhookProvisionStatusFailed: "Setup failed",
  webhookProvisionTitle: "Webhook connection",
  webhookProvisionNoticeHeading: {
    one: "Webhook setup needs attention ({count} target)",
    other: "Webhook setup needs attention ({count} targets)",
  },
  webhookProvisionNoticeDismiss: "Dismiss",
  webhookProvisionToastSummary: "{provider} webhook: {status}",
  webhookProvisionTargetEntry: "{provider} ({target}): {status}",
  webhookProvisionTargetEntryWithHint:
    "{provider} ({target}): {status} — {hint}",
  // Visual RFC 5545 RRULE editor
  rrulePresetsLabel: "Quick presets",
  rrulePresetWeekdays: "Every weekday",
  rrulePresetBiweekly: "Every 2 weeks",
  rrulePresetFirstMonday: "First Monday of month",
  rrulePresetLastDayOfMonth: "Last day of month",
  rrulePresetCustom: "Custom rule",
  rruleFrequencyLabel: "Repeat",
  rruleFreqHourly: "Hourly",
  rruleFreqDaily: "Daily",
  rruleFreqWeekly: "Weekly",
  rruleFreqMonthly: "Monthly",
  rruleFreqYearly: "Yearly",
  rruleIntervalLabel: "Every",
  rruleIntervalUnitHourly: { one: "hour", other: "hours" },
  rruleIntervalUnitDaily: { one: "day", other: "days" },
  rruleIntervalUnitWeekly: { one: "week", other: "weeks" },
  rruleIntervalUnitMonthly: { one: "month", other: "months" },
  rruleIntervalUnitYearly: { one: "year", other: "years" },
  rruleMinuteOfHourLabel: "At minute",
  rruleMonthlyOnDay: "On day of month",
  rruleMonthlyOnNthWeekday: "On weekday position",
  rruleMonthDayLabel: "Day",
  rruleMonthLastDay: "Last day",
  rruleOrdinalFirst: "1st",
  rruleOrdinalSecond: "2nd",
  rruleOrdinalThird: "3rd",
  rruleOrdinalFourth: "4th",
  rruleOrdinalLast: "Last",
  rruleEndsLabel: "Ends",
  rruleEndsNever: "Never",
  rruleEndsAfterCount: "After N runs",
  rruleEndsUntilDate: "On date",
  rruleCountLabel: "Run count",
  rruleUntilDateLabel: "End date",
  rruleUntilDateInvalid:
    "Enter a valid end date (YYYY-MM-DD), or switch Ends to Never.",
  rruleTimeDefaultLabel: "Default time (uses schedule start)",
  rruleTimeSetAction: "Set specific time",
  rruleRawToggle: "View / edit raw RRULE",
  rruleRawLabel: "Raw RRULE expression",
  rruleRawPlaceholder: "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0",
  rruleComplexPreservedHint:
    "This advanced repeat rule is preserved verbatim. Pick a preset or edit the raw expression below to change it.",
  rruleMinIntervalHint:
    "Minimum interval is 10 minutes between runs, matching server policy.",
  rruleInvalid: "Enter a valid RFC 5545 RRULE expression.",
  rruleTooFrequent: "Repeat rule must fire at least 10 minutes apart.",
  rrulePreviewLabel: "Schedule: {summary}",
  // Human-readable RRULE summary patterns
  rruleSummaryHourly: {
    one: "Every hour at :{minute}",
    other: "Every {interval} hours at :{minute}",
  },
  rruleSummaryDaily: {
    one: "Every day · {time}",
    other: "Every {interval} days · {time}",
  },
  rruleSummaryWeekly: {
    one: "Every week on {days} · {time}",
    other: "Every {interval} weeks on {days} · {time}",
  },
  rruleSummaryMonthlyDay: {
    one: "Monthly on day {day} · {time}",
    other: "Every {interval} months on day {day} · {time}",
  },
  rruleSummaryMonthlyLastDay: {
    one: "Last day of every month · {time}",
    other: "Last day of every {interval} months · {time}",
  },
  rruleSummaryMonthlyNth: {
    one: "{ordinal} {weekday} of every month · {time}",
    other: "{ordinal} {weekday} of every {interval} months · {time}",
  },
  rruleSummaryYearlyDay: {
    one: "Every year on day {day} · {time}",
    other: "Every {interval} years on day {day} · {time}",
  },
  rruleSummaryYearlyLastDay: {
    one: "Every year on month end · {time}",
    other: "Every {interval} years on month end · {time}",
  },
  rruleSummaryYearlyNth: {
    one: "Every year on the {ordinal} {weekday} · {time}",
    other: "Every {interval} years on the {ordinal} {weekday} · {time}",
  },
  rruleSummaryWithCount: {
    one: "{base} ({count} run)",
    other: "{base} ({count} runs)",
  },
  rruleSummaryWithUntil: "{base} (until {date})",
  rruleSummaryWithUntilUtc: "{base} (until {date} UTC)",
  // Cross-channel results_to delivery
  externalTargetChannelLabel: "Target external channel",
  externalTargetChannelPlaceholder: "Channel ID, e.g. C0123456 or team:channel",
  externalTargetBoundQuickPick: "Connected channels",
  externalTargetLinearLabel: "Target Linear Issue",
  externalTargetLinearPlaceholder: "e.g. ENG-123 or Linear Issue URL",
  externalTargetChannelInvalid:
    "Enter a valid channel identifier without spaces, slashes, or credentials.",
  externalTargetLinearInvalid:
    "Enter a valid Linear Issue key (such as ENG-123) or Linear Issue URL.",
  externalTargetNormalizedHint: "Normalized target: {target}",
  externalDeliveryPrivacyNotice:
    "Results will be sent to an external channel outside this local chat and require online authorization.",
  externalDeliveryAirgapNotice:
    "Pure-local flight mode is active. External deliveries are blocked while offline and will not be replayed automatically after reconnecting.",
  // Optimistic revision concurrency notices
  routineUpdatedElsewhereBanner:
    "This automation was updated elsewhere while open. Saving may conflict with the newer version; close and reopen to load the latest changes.",
  routineRevisionConflictError:
    "This automation was updated elsewhere before your changes were saved. Close and reopen it to load the latest version.",
});
