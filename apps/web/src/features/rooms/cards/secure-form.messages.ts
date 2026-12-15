import { defineMessages } from "@/i18n/messages";

export const secureFormMessages = defineMessages("secureForm", {
  cardLabel: "Zero-plaintext secure form",
  trustBanner:
    "These values will be filled directly into {domain}. The assistant cannot see them.",
  trustBannerFallback:
    "Values are filled directly on your computer and never shown to the assistant.",
  trustSubline:
    "Submitted straight from LingerX Desktop to your local browser DOM—never sent to the model, chat history, or cloud.",
  existingVaultHeading: "Or fill from a saved Local Vault entry for {domain}",
  existingVaultUseAction: "Use {title}",
  saveToVaultLabel: "Save securely to Local Vault (skip next time)",
  saveToVaultHintChecked:
    "Encrypted locally with OS Keychain / safeStorage and bound strictly to {domain}.",
  saveToVaultHintUnchecked:
    "One-time fill only — values are wiped from memory immediately after filling.",
  submitAction: "Fill directly into {domain}",
  submittingAction: "Filling locally…",
  declineAction: "Decline",
  desktopRequiredTitle: "Open in LingerX Desktop to fill securely",
  desktopRequiredBody:
    "Direct zero-plaintext local injection is available only in LingerX Desktop so sensitive values never cross the network.",
  filledReceipt: "Filled directly into {domain} (hidden from assistant)",
  filledSavedReceipt:
    "Filled directly into {domain} and saved to Local Vault ({vaultRef})",
  pageChangedReceipt:
    "Browser page changed before fill — asked assistant to retry",
  declinedReceipt: "Declined",
  expiredReceipt: "Expired",
  failedReceipt: "Secure form fill could not complete",
  missingRequired: "Fill in all required fields before submitting.",
  unavailableTitle: "Secure form details unavailable",
  unavailableBody:
    "This request is missing target site or field details. Decline it and ask the assistant to send a new request.",
  showValueAria: "Show value",
  hideValueAria: "Hide value",
});
