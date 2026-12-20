import { defineMessages } from "@/i18n/messages";

export const dingtalkChannelMessages = defineMessages("dingtalkChannel", {
  name: "DingTalk",
  openPortalLink: "Open DingTalk Open Platform",
  useDingTalk: "Use DingTalk",
  unconfiguredSubtitle:
    "Chat with Another Me from your DingTalk bot in a private DM",
  guideTitle: "30-second Stream setup guide",
  guideDuration: "3 steps",
  guideStep1Title: "Enable DingTalk Stream mode",
  guideStep1Description:
    "Create or open a DingTalk internal app, enable bot messaging and Stream mode, then publish the app.",
  guideStep1Link: "Open DingTalk Open Platform",
  guideStep2Title: "Enter the app credentials",
  guideStep2Description:
    "Copy the Client ID and Client Secret. They are encrypted on this computer and never shown again after saving.",
  guideStep3Title: "Test and pair your owner account",
  guideStep3Description:
    "Test the connection, save it, then send the 6-character pairing code to your bot in a private DingTalk DM.",
  clientIdLabel: "Client ID / AppKey",
  clientIdPlaceholder: "Client ID",
  clientSecretLabel: "Client Secret / AppSecret",
  clientSecretPlaceholder: "Client Secret",
  cardTemplateIdLabel: "Card Template ID (optional)",
  cardTemplateIdPlaceholder: "Leave blank for the default Markdown card",
  tokenPrivacyHint:
    "Encrypted on this computer. Never shown again after saving.",
  showToken: "Show Client Secret",
  hideToken: "Hide Client Secret",
  testConnection: "Test connection",
  testingConnection: "Testing…",
  testSuccess: "Verified DingTalk app {label}",
  saveAndGenerateCode: "Save & generate pairing code",
  savingConfig: "Saving…",
  cancelUpdateToken: "Cancel",
  pairingCodeHeading: "One-time owner pairing code",
  pairingCodeInstructions:
    "Send this 6-character code to your DingTalk bot in a private DM to lock ownership to your account.",
  copyCode: "Copy code",
  copied: "Copied",
  expiresIn: "Expires in {min}:{sec}",
  codeExpired: "Pairing code expired. Generate a new code to pair.",
  codeActiveHidden:
    "A pairing code is waiting in DingTalk. Generate a new code if you need to see it again.",
  codeNeeded: "No active pairing code. Generate a new code to pair.",
  codeLocked:
    "Pairing locked after too many wrong attempts. Generate a new code to try again.",
  attemptsRemaining: "{count} attempts left before lock",
  generateNewCode: "Generate new code",
  generatingCode: "Generating…",
  botAccountLabel: "Connected bot",
  ownerAccountLabel: "Paired owner account",
  copyOwnerId: "Copy ID",
  repairTitle: "Re-pair owner account",
  repairDescription:
    "Disconnect the current DingTalk account and generate a new one-time pairing code.",
  repairAction: "Re-pair",
  updateTokenTitle: "Update DingTalk credentials",
  updateTokenDescription:
    "Replace the Client ID or Client Secret if you changed the DingTalk app.",
  updateTokenAction: "Change credentials",
  disconnectTitle: "Disconnect",
  disconnectDescription:
    "Remove this DingTalk bot and clear all saved credentials.",
  disconnectAction: "Disconnect",
  disconnecting: "Disconnecting…",
  statusAirgapPaused: "Paused (Air-Gapped)",
  errorAirgapBlocked:
    "Air-Gapped Mode is active. Turn it off to connect to DingTalk.",
  errorGeneric:
    "DingTalk connection failed. Check the app settings and try again.",
  errorInvalidCredentials: "DingTalk rejected the Client ID or Client Secret.",
  errorPermissionDenied:
    "Enable DingTalk bot and Stream permissions for this app.",
  errorStreamDisabled: "Enable Stream mode and publish the DingTalk app.",
  errorEndpointInvalid: "DingTalk returned an invalid Stream endpoint.",
  errorNoAnotherMe:
    "Set up Another Me before chatting with LingerX from DingTalk.",
  errorNetwork:
    "Could not reach DingTalk. Check the network or proxy settings.",
  errorRateLimited: "DingTalk is rate limiting requests. Try again shortly.",
  actionFailed: "Could not update DingTalk channel. Try again.",
});
