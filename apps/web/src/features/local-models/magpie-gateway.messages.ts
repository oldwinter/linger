import { defineMessages } from "@/i18n/messages";

/**
 * Independent namespace for the orthogonal local Magpie gateway overlay
 * (`extgw-magpie`), isolated from `localModels` and legacy telemetry views.
 */
export const magpieGatewayMessages = defineMessages("magpieGateway", {
  // Section identity and badges.
  sectionLabel: "Local model gateway (Magpie)",
  gatewayName: "Magpie local gateway",
  badgeReady: "Ready",
  badgeActive: "Managed by Magpie",
  badgeOffline: "Offline",
  badgeStopped: "Not running",
  badgeNotInstalled: "Optional",
  badgeWaiting: "Waiting for Magpie",
  badgeSwitching: "Updating",
  badgeAirlock: "Privacy Airlock protected",
  badgeReadOnly: "Read-only",
  badgeDirectOnly: "Direct",
  badgeTakenOver: "Managed",
  badgeAvailable: "Eligible",
  badgePaused: "Not routed",

  // S1: Not installed (BYOK onboarding card).
  notInstalledTitle: "Route multiple subscriptions through Magpie",
  notInstalledDescription:
    "Connect the open-source local Magpie gateway with zero manual endpoints or keys. Your existing CLI sign-ins and local oMLX models stay untouched.",
  installAction: "Install Magpie",
  openReleasesAction: "Open official Releases",
  checkAgainAction: "Check again",
  recheckAction: "Recheck",

  // S2: Waiting for handshake.
  waitingTitle: "Waiting for Magpie to come online",
  waitingDescription:
    "Finish launching Magpie on this computer. LingerX checks automatically while this tab stays visible and stops once Magpie is ready.",
  waitingProgress: "Check {attempt} of {max}",
  waitingTimedOut:
    "Automatic checks paused after 5 minutes. Launch Magpie and select Check again when ready.",
  checkNowAction: "Check now",
  stopWaitingAction: "Stop checking",

  // S3: Stopped / Port mismatch / Timeout.
  stoppedTitle: "Magpie is installed but not running",
  stoppedDescription:
    "Open Magpie on this computer, then check again to discover available chat models.",
  portMismatchTitle: "Magpie was not found on its configured local port",
  portMismatchDescription:
    "Verify that Magpie is running with its local gateway enabled, then check again.",
  timeoutTitle: "Magpie did not respond in time",
  timeoutDescription:
    "The local health check timed out without affecting your existing sign-ins. Try checking again once Magpie finishes starting.",

  // S4: Ready (Aha headline with real model count).
  chatModelCount: {
    one: "{count} chat model",
    other: "{count} chat models",
  },
  routeGroupCount: {
    one: "{count} route group",
    other: "{count} route groups",
  },
  readyTitleModels: {
    one: "Magpie detected · {count} chat model",
    other: "Magpie detected · {count} chat models",
  },
  readyTitleModelsAndGroups: "Magpie detected · {models} (including {groups})",
  readyTitleNoCount: "Magpie detected and ready",
  readyDescription:
    "Switch eligible runtimes to Magpie in one click without changing global CLI configs. Direct-only runtimes and local oMLX remain untouched.",
  takeoverAction: "Take over with Magpie",

  // S5: Taken over / Active overlay.
  localBackendsHeading: "Detected local backends in Magpie",
  localBackendModelContext: "{ctx} context",
  localBackendReasoning: "reasoning",
  takenOverTitleModels: {
    one: "Magpie active · {count} chat model",
    other: "Magpie active · {count} chat models",
  },
  takenOverTitleModelsAndGroups:
    "Magpie active · {models} (including {groups})",
  takenOverTitleNoCount: "Magpie active",
  takenOverSummary:
    "Eligible runtimes route through the local proxy with per-Agent attribution. Local oMLX models remain direct.",
  takenOverJustNow: "Magpie takeover is active for eligible runtimes.",
  undoAction: "Undo",
  restoreAction: "Restore previous setup",
  restoredNotice: "Restored your previous model setup.",
  showDetailsAction: "Show details",
  collapseDetailsAction: "Collapse details",

  // S6: Switching / Pending.
  switchingTakeover: "Enabling Magpie takeover and refreshing idle runtimes…",
  switchingRestore:
    "Restoring previous providers and refreshing idle runtimes…",

  // S7: Offline (Computer offline or Magpie unreachable while enabled).
  computerOfflineTitle: "Computer is offline",
  computerOfflineDescription:
    "Reconnect {computer} to check Magpie status or change gateway routing.",
  gatewayOfflineTitle: "Magpie is currently unreachable",
  gatewayOfflineAirlockDescription:
    "Routing is paused immediately because Privacy Airlock blocks unproxied cloud fallback. Recheck Magpie, use local oMLX, or restore your previous setup.",
  gatewayOfflineDescription:
    "Routing is paused immediately rather than silently switching providers. Recheck Magpie, use local oMLX, or restore your previous setup.",
  switchLocalOmlxAction: "Go to local models",

  // Shared / Read-only & error feedback.
  sharedReadOnlyHint:
    "Only the person who connected this computer can install Magpie or change gateway routing.",
  takeoverFailed:
    "Could not enable Magpie takeover. Try again once Magpie is ready.",
  restoreFailed: "Could not restore the previous setup. Try again.",
  probeFailed: "Could not check Magpie right now. Try again.",

  // Dynamic 8-runtime capability matrix & reasons.
  runtimesHeading: "Runtime routing",
  directRuntimesPreNotice: "Stays direct and unaffected: {runtimes}.",
  reasonGeminiAirlock:
    "Privacy Airlock does not inspect the Gemini protocol yet, so Magpie takeover is skipped by safety policy (Gemini keeps its original direct setup without Airlock redaction).",
  reasonGeminiUnsupported: "Not routed (keeps original direct setup).",
  reasonHermesDirect:
    "Hermes stays connected directly under isolated workspace settings.",
  reasonProprietaryDirect:
    "Uses native provider sign-in and stays connected directly.",
  fallbackPolicyLabel: "Offline policy",
  fallbackFailFast: "Pause requests immediately",
  fallbackLocalOmlx: "Allow local oMLX",
  fallbackDirect: "Allow direct fallback",
  routingPathLabel: "Traffic path",
  routingPathAirlock: "Privacy Airlock → Magpie → Cloud",
  routingPathStandard: "Local proxy → Magpie → Cloud",

  // Per-Agent attribution IDs (desensitized, zero key / zero real port).
  attributionHeading: "Agent attribution IDs",
  attributionHint:
    "Sent as a caller identifier so Magpie can separate usage per Agent without exposing keys.",
  attributionRowLabel: "Attribution ID",
  copyAttributionAction: "Copy",
  copiedAttribution: "Copied",

  // Subscription & BYOK placement helpers.
  subscriptionEntryText:
    "Have multiple CLI subscriptions or API accounts? Route them together via the local Magpie gateway.",
  subscriptionEntryAction: "Set up Magpie",
  manualByokToggle: "Or configure a single endpoint manually",

  // Explicit Install Confirmation Dialog (Sponsor + 3 disclosures).
  installDialogTitle: "Install Magpie local gateway",
  installDialogDescription:
    "LingerX only installs Magpie from official sources after your confirmation. Review the three notices below before continuing.",
  installCommandLabel: "Homebrew cask command (read-only)",
  installReleasesHint:
    "Download the official macOS, Windows, or Linux package from GitHub Releases, then launch Magpie.",
  installRemoteDesktopHint:
    "You are viewing a remote computer. Open official Releases to install Magpie directly on that machine.",
  installDisclosureHeading: "Before installing, confirm that you understand:",
  disclosureTelemetryTitle: "Default anonymous telemetry",
  disclosureTelemetrySummary:
    "Magpie enables anonymous PostHog usage telemetry by default; you can turn it off in Magpie settings.",
  disclosureKeychainTitle: "macOS Keychain subscription discovery",
  disclosureKeychainSummary:
    "Magpie may ask for macOS Keychain access to detect existing local CLI subscription credentials.",
  disclosureAutoUpdateTitle: "Automatic application updates",
  disclosureAutoUpdateSummary:
    "Magpie checks for and downloads new releases automatically.",
  authorizeInstallAction: "Authorize and install",
  confirmOpenReleasesAction: "Confirm and open Releases",
  installingBrewLabel: "Installing Magpie via Homebrew…",
  installCancelledNotice: "Installation was cancelled.",
  installUnsupportedNotice:
    "Homebrew installation is only available on macOS. Open official Releases instead.",
  installFailedFallback:
    "Homebrew could not install Magpie. You can download it from official Releases instead.",
  releasesOpenFailed:
    "Could not open the official Magpie Releases page automatically. Please open it in your browser manually.",
  installInProgressNotice: "A Magpie installation is already running.",

  // Active-run confirmation dialog (honest single option: Apply to new sessions).
  busyDialogTitle: "Agents are currently working",
  busyDialogTakeoverDescription:
    "Running tasks on {computer} will finish on their current setup. Magpie takeover will apply to new sessions once idle runtimes refresh.",
  busyDialogRestoreDescription:
    "Running tasks on {computer} will finish uninterrupted. Restoring your previous setup will apply to new sessions.",
  busyAgentsLabel: "Active Agents: {agents}",
  applyNewSessionsAction: "Apply to new sessions",

  // EditAgentRuntimeDialog model picker groups.
  modelGroupRouteGroups: "Magpie route groups",
  modelGroupMagpieModels: "Magpie models",
  modelGroupLocalOmlx: "Local oMLX (direct)",
  modelGroupOther: "Other models",
});
