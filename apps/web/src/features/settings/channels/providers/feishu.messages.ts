import { defineMessages } from "@/i18n/messages";

/** Settings › Channels › Feishu / Lark card and beginner long-connection guide. */
export const feishuChannelMessages = defineMessages("feishuChannel", {
  name: "Feishu / Lark",
  useFeishu: "Use Feishu / Lark",
  unconfiguredSubtitle:
    "Chat with Another Me from a private Feishu or Lark bot",
  guideTitle: "30-second setup guide",
  guideDuration: "4 steps",
  guideStep1Title: "Create an enterprise self-built app",
  guideStep1Description:
    "Open the Feishu or Lark Open Platform, create an enterprise self-built app, and enable the Bot capability.",
  guideStep1Link: "Open Open Platform",
  guideStep2Title: "Copy App ID and App Secret",
  guideStep2Description:
    "Open Credentials & Basic Information and paste the App ID and App Secret below. The secret is encrypted and never shown again.",
  guideStep3Badge: "Key step",
  guideStep3Title: "Enable long connection events",
  guideStep3Description:
    "Under Events & Callbacks, choose Use long connection to receive events. Add im.message.receive_v1 and card.action.trigger, grant the required IM permissions, and publish the app.",
  guideStep4Title: "Test and pair your owner account",
  guideStep4Description:
    "Test the connection, save it, then send the 6-character pairing code to your bot in a private message.",
  regionLabel: "Region",
  regionFeishu: "Feishu China · feishu.cn",
  regionLark: "Lark Global · larksuite.com",
  appIdLabel: "App ID",
  appIdPlaceholder: "cli_…",
  appSecretLabel: "App Secret",
  appSecretPlaceholder: "Paste App Secret",
  tokenPrivacyHint:
    "Encrypted on this computer. Never shown again after saving.",
  showToken: "Show App Secret",
  hideToken: "Hide App Secret",
  testConnection: "Test connection",
  testingConnection: "Testing…",
  testSuccess: "Verified bot {label} on {region}",
  testSuccessNoUsername: "Verified bot {label}",
  saveAndGenerateCode: "Save & generate pairing code",
  savingConfig: "Saving…",
  cancelUpdateToken: "Cancel",
  pairingCodeHeading: "One-time owner pairing code",
  pairingCodeInstructions:
    "Send this 6-character code to your Feishu / Lark bot in a private message to lock ownership to your account.",
  pairingCodeInstructionsGeneric:
    "Send this 6-character code to your Feishu / Lark bot in a private message to lock ownership to your account.",
  openPortalLink: "Open Feishu / Lark Open Platform",
  copyCode: "Copy code",
  copied: "Copied",
  expiresIn: "Expires in {min}:{sec}",
  codeExpired: "Pairing code expired. Generate a new code to pair.",
  codeActiveHidden:
    "A pairing code is waiting in Feishu / Lark. Generate a new code if you need to see it again.",
  codeNeeded: "No active pairing code. Generate a new code to pair.",
  codeLocked:
    "Pairing locked after too many wrong attempts." +
    " Generate a new code to try again.",
  attemptsRemaining: "{count} attempts left before lock",
  generateNewCode: "Generate new code",
  generatingCode: "Generating…",
  statusAirgapPaused: "Paused (Air-Gapped)",
  statusPairingLocked: "Pairing locked",
  statusPairingRequired: "Pairing required",
  statusWaitingPair: "Waiting for pairing",
  statusCodeExpired: "Pairing code expired",
  botAccountLabel: "Connected bot",
  ownerAccountLabel: "Paired owner account",
  copyOwnerId: "Copy ID",
  repairTitle: "Re-pair owner account",
  repairDescription:
    "Disconnect the current Feishu / Lark account and generate a new one-time pairing code.",
  repairAction: "Re-pair",
  updateTokenTitle: "Update app credentials",
  updateTokenDescription:
    "Replace the saved App ID or App Secret if you changed the app in Open Platform.",
  updateTokenAction: "Change credentials",
  disconnectTitle: "Disconnect",
  disconnectDescription:
    "Remove this Feishu / Lark bot and clear all saved credentials.",
  disconnectAction: "Disconnect",
  disconnecting: "Disconnecting…",
  errorInvalidCredentials: "Enter a non-empty App ID and App Secret.",
  errorUnauthorized:
    "Feishu rejected the App ID or App Secret. Check the selected region and copy the latest credentials.",
  errorPermissionDenied:
    "Enable the Bot capability, required IM permissions, long connection event mode, and publish the app.",
  errorLongConnectionDisabled:
    "Long connection event mode is not enabled. Choose Use long connection in Events & Callbacks and publish the app.",
  errorConfiguration:
    "Feishu rejected the long connection. Check the selected region, app status, bot capability, permissions, and long connection mode.",
  errorEndpointInvalid:
    "Feishu returned an invalid long-connection endpoint. Test the selected region and app credentials again.",
  errorRateLimited:
    "Feishu temporarily limited this app. It will resume automatically.",
  errorAirgapBlocked:
    "Air-Gapped Mode is active. Turn it off to connect to Feishu / Lark.",
  errorNoAnotherMe:
    "Set up Another Me before chatting with LingerX from Feishu / Lark.",
  errorNetwork:
    "Could not reach Feishu / Lark. Check your internet connection and selected region.",
  errorGeneric:
    "Feishu / Lark connection ran into a problem. Test the app credentials or try again.",
  actionFailed: "Could not update Feishu / Lark channel. Try again.",
});
