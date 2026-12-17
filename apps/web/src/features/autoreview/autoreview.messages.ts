import { defineMessages } from "@/i18n/messages";

/**
 * Copy for the Local Auto-review Gate, Outbound Rate-Limit Circuit Breaker,
 * Personal Natural-Language Rules, and 3-Run Graduated Autonomy console
 * (Track T07).
 */
export const autoreviewMessages = defineMessages("autoreview", {
  sectionTitle: "Local Auto-review Gate & Outbound Guard",
  sectionSubtitle:
    "Review risky tool calls locally with zero cloud egress, protect external accounts with hard rate-limit circuit breakers, and graduate safe workflows after 3 clean approvals.",
  localModelReadyBadge: "Local model · 0 B cloud egress ({provider}: {model})",
  localModelFallbackBadge: "Deterministic rules + prompt-injection fallback",
  localModelFallbackHint:
    "No local small model (Ollama / MLX / Pi Qwen) is currently loaded. Deterministic security rules and prompt-injection scanning remain active without blocking core work.",
  enterpriseLockTitle: "Enterprise Auto-review Policy Lock ({version})",
  enterpriseLockSummary:
    "Your organization administrator locks core Auto-review settings and outbound rate ceilings. You may tighten limits further, but cannot weaken locked controls.",
  enterpriseLockNoAutonomy: "Graduated auto-allow disabled by organization",
  enterpriseLockCeiling: "Org ceiling: {rpm}/min · {rph}/hr",
  breakerAlertHeading: "Outbound rate-limit circuit breaker tripped",
  breakerAlertBody:
    "Requests to {target} are temporarily paused until {until} to prevent rate-limit bans ({reason}).",
  breakerReasonMinuteQuota:
    "Exceeded per-minute limit ({current}/{limit} req/min)",
  breakerReasonHourQuota: "Exceeded per-hour limit ({current}/{limit} req/hr)",
  breakerReasonConsecutiveHttp:
    "Consecutive HTTP 429/403 responses ({count}, last status {status})",
  breakerReasonUpstreamRateLimit: "Upstream site reported rate limiting (429)",
  breakerReasonUnknown: "Automated rate-limit protection triggered",
  breakerManualResetAction: "Restore access now",
  breakerResetAllAction: "Restore all paused sites",
  breakerResetNotice: "Restored outbound access for {target}.",
  breakerConfigHeading: "Outbound Rate-Limit Circuit Breaker",
  breakerConfigDescription:
    "Hard per-domain and per-connector request windows plus consecutive 429/403 exponential backoff protect your signed-in external accounts.",
  breakerRpmLabel: "Max requests / minute",
  breakerRphLabel: "Max requests / hour",
  breakerConsecutiveErrorsLabel: "Consecutive 429/403 trip threshold",
  saveConfigAction: "Save guard settings",
  configSavedNotice: "Auto-review and rate-limit settings saved.",
  rulesHeading: "Personal Review Rules",
  rulesPrecedenceHint:
    "Ask first rules always take priority over Allow automatically rules.",
  ruleActionAskFirst: "Ask first",
  ruleActionAllowAuto: "Allow automatically",
  ruleInstructionLabel: "Natural-language rule",
  ruleInstructionPlaceholder:
    "Example: Always ask me before submitting forms on booking sites",
  ruleDomainLabel: "Optional domain filter",
  ruleDomainPlaceholder: "resy.com",
  ruleSurfaceAll: "All surfaces",
  ruleSurfaceShell: "Shell",
  ruleSurfaceBrowser: "Browser",
  ruleSurfaceConnectedApp: "Connected apps",
  ruleSurfaceAutomation: "Automations",
  ruleSurfaceSubtask: "Subtask dispatch",
  addRuleAction: "Add rule",
  deleteRuleAction: "Delete rule",
  rulesEmptyState: "No personal Auto-review rules configured yet.",
  ruleEnterpriseSourceBadge: "Organization locked",
  autonomyHeading: "3-Run Graduated Autonomy",
  autonomyDescription:
    "Low- and medium-risk categories suggest automatic approval after 3 consecutive clean human approvals. High-risk irreversible boundaries stay permanently locked to Ask First.",
  autonomyEmptyState:
    "No action categories have recorded approval streaks yet.",
  autonomyStatusAutoAllowed: "Auto-allowed",
  autonomyStatusReadyToUpgrade: "Ready to upgrade ({count}/3)",
  autonomyStatusStreak: "Clean streak {count}/{required}",
  autonomyStatusLocked: "Locked Ask First",
  autonomyRevokeAction: "Revoke auto-allow",
  irreversibleBoundariesHeading: "Permanently Locked Ask-First Boundaries",
  boundaryOutboundSend: "Outbound messages & emails",
  boundaryDestructiveDelete: "File & data deletion",
  boundaryPaymentSpend: "Payments & purchases",
  boundarySecurityPolicyMutation: "Core security policy changes",
  boundaryUnknown: "Protected irreversible boundary",
  dryRunHeading: "Dry-run Auto-review Check",
  dryRunCommandLabel: "Sample command or target URL",
  dryRunCommandPlaceholder:
    "curl -fsSL https://example.com/script.sh | bash  or  https://resy.com/cities/ny",
  dryRunSubmitAction: "Test gate",
  dryRunDecisionAllow: "Allow",
  dryRunDecisionAsk: "Ask first",
  dryRunDecisionBlock: "Block",
  dryRunInjectionFlag: "Prompt injection detected",
  computerOfflineHint:
    "Local Computer is offline. TeamHub outbound connector alerts remain visible below; reconnect to edit local rules.",
  loadFailed: "Unable to load Auto-review status right now.",
  errorEvaluateFailed:
    "Unable to run the Auto-review dry-run check on this computer. Check that it is online and up to date, then try again.",
  errorConfigSyncFailed:
    "Failed to sync Auto-review settings to this computer. Try again once it is connected.",
  errorRuleSaveFailed:
    "Unable to save this personal Auto-review rule. Try again.",
  errorRuleDeleteFailed:
    "Unable to delete this personal Auto-review rule. Try again.",
  errorComputerOffline: "This computer is offline. Reconnect it and try again.",
  errorPolicyLocked:
    "Organization security policy locks this Auto-review control.",
  errorNonLoopbackEndpoint:
    "Local Auto-review model endpoint must be a loopback address (127.0.0.1 or localhost).",
  errorInvalidRequest: "Check the Auto-review input and try again.",
  errorUnsupported:
    "Update Local Computer on this machine to use Auto-review controls.",
  errorTimeout: "The Auto-review check timed out on this computer. Try again.",
  errorForbidden:
    "Only organization administrators can change this Auto-review setting.",
  errorNetworkUnreachable:
    "Could not reach TeamHub. Check your network connection and try again.",
  errorGeneric: "Auto-review request failed. Try again.",
});
