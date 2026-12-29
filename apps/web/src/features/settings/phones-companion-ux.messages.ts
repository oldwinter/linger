import { defineMessages } from "@/i18n/messages";

/** Fork-only copy for the Desktop Mobile Companion settings improvements. */
export const phonesCompanionUxMessages = defineMessages("phonesCompanionUx", {
  relayPairedHint: {
    one: "{count} device is paired through Remote Relay.",
    other: "{count} devices are paired through Remote Relay.",
  },
  openRelay: "View Remote Relay →",
  copyAddress: "Copy Address {url}",
  copiedAddress: "Copied {url}",
  tabWithCount: {
    one: "{label} ({count} paired device)",
    other: "{label} ({count} paired devices)",
  },
  qrUnavailableTitle: "QR code unavailable",
  qrUnavailableHint:
    "This pairing link is too long to display as a QR code. Copy the pairing link below and open it in LingerX on your phone.",
  unknownPlatform: "Unknown platform",
});
