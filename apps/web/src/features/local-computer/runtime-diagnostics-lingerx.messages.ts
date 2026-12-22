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
    emptyCatalogGeneric:
      "No available models have been returned yet. Try again shortly or check model settings.",
    showDiagnosticDetails: "Details",
    hideDiagnosticDetails: "Hide details",
    showDiagnosticDetailsAria: "Show original diagnostic details",
    hideDiagnosticDetailsAria: "Hide original diagnostic details",
    diagnosticDetailsHeading: "Original diagnostic",
  },
);
