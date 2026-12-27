import { defineMessages } from "@/i18n/messages";

/**
 * Localized, actionable user copy for local runtime diagnostics that arrive
 * through generic diagnostic codes (such as empty model catalogs).
 */
export const runtimeDiagnosticsLingerxMessages = defineMessages(
  "runtimeDiagnosticsLingerx",
  {
    emptyCatalogWithApp:
      "{app} hasn't returned any available models yet. Try again shortly or check model settings.",
    proxyUnreachable:
      "The local proxy connection was interrupted. Trying to reconnect — click Retry or restart the app.",
    catalogUpstreamFailedWithApp:
      "Unable to reach the {app} model service right now. Check your network or proxy settings and try again.",
    catalogTimeoutWithApp:
      "Fetching the model list from {app} timed out. Please click Retry shortly.",
    catalogStaleWithApp:
      "Using cached {app} models while model list refresh retries in the background.",
    retryAction: "Retry",
    retryingAction: "Retrying…",
    retryDiagnosticAria: "Retry loading runtime models",
    settingsAction: "Settings",
    openModelSettingsAria: "Open model and runtime settings",
    showDiagnosticDetails: "Details",
    hideDiagnosticDetails: "Hide details",
    showDiagnosticDetailsAria: "Show original diagnostic details",
    hideDiagnosticDetailsAria: "Hide original diagnostic details",
    diagnosticDetailsHeading: "Original diagnostic",
  },
);
