import { defineMessages } from "@/i18n/messages";

export const slackChannelMessages = defineMessages("slackChannel", {
  name: "Slack",
  useSlack: "Use Slack",
  unconfiguredSubtitle:
    "Chat with Another Me from your own Slack bot in a private DM",
  guideTitle: "30-second setup guide",
  guideDuration: "3 steps",
  guideStep1Title: "Create a Slack app from the manifest",
  guideStep1Description:
    "Create an app from the built-in manifest, then enable Socket Mode when Slack prompts you.",
  guideStep1Link: "Open Slack API",
  guideStep2Title: "Create the two tokens",
  guideStep2Description:
    "Copy the App-Level Token beginning with xapp- and the Bot Token beginning with xoxb-. They are encrypted and never stored in browser state.",
  guideStep3Title: "Test and pair your owner account",
  guideStep3Description:
    "Test the connection, save it, then send the 6-character pairing code to your bot in a private Slack DM.",
  appTokenLabel: "App-Level Token (xapp-…)",
  appTokenPlaceholder: "xapp-…",
  manifestButton: "Copy App Manifest JSON",
  manifestCopied: "Manifest copied",
  botTokenLabel: "Bot Token (xoxb-…)",
  botTokenPlaceholder: "xoxb-…",
  tokenPrivacyHint:
    "Encrypted on this computer. Never shown again after saving.",
  showToken: "Show Bot Token",
  hideToken: "Hide Bot Token",
  testConnection: "Test connection",
  testingConnection: "Testing…",
  testSuccess: "Verified Slack bot {label}",
  testSuccessNoUsername: "Verified Slack bot {label}",
  saveAndGenerateCode: "Save & generate pairing code",
  savingConfig: "Saving…",
  cancelUpdateToken: "Cancel",
  pairingCodeHeading: "One-time owner pairing code",
  pairingCodeInstructions:
    "Send this 6-character code to your Slack bot in a private DM to lock ownership to your account.",
  pairingCodeInstructionsGeneric:
    "Send this 6-character code to your Slack bot in a private DM to lock ownership to your account.",
  openPortalLink: "Open Slack API",
  copyCode: "Copy code",
  copied: "Copied",
  expiresIn: "Expires in {min}:{sec}",
  codeExpired: "Pairing code expired. Generate a new code to pair.",
  codeActiveHidden:
    "A pairing code is waiting in Slack. Generate a new code if you need to see it again.",
  codeNeeded: "No active pairing code. Generate a new code to pair.",
  codeLocked:
    "Pairing locked after too many wrong attempts. Generate a new code to try again.",
  attemptsRemaining: "{count} attempts left before lock",
  generateNewCode: "Generate new code",
  generatingCode: "Generating…",
  statusAirgapPaused: "Paused (Air-Gapped)",
  botAccountLabel: "Connected bot",
  ownerAccountLabel: "Paired owner account",
  copyOwnerId: "Copy ID",
  repairTitle: "Re-pair owner account",
  repairDescription:
    "Disconnect the current Slack account and generate a new one-time pairing code.",
  repairAction: "Re-pair",
  updateTokenTitle: "Update Slack tokens",
  updateTokenDescription:
    "Replace the App-Level Token or Bot Token if you changed the Slack app.",
  updateTokenAction: "Change tokens",
  disconnectTitle: "Disconnect",
  disconnectDescription:
    "Remove this Slack bot and clear all saved credentials.",
  disconnectAction: "Disconnect",
  disconnecting: "Disconnecting…",
  errorAirgapBlocked:
    "Air-Gapped Mode is active. Turn it off to connect to Slack.",
  errorGeneric:
    "Slack connection failed. Check the app settings and try again.",
  errorInvalidCredentials:
    "Slack rejected the token. Use the current App-Level Token and Bot Token.",
  errorMissingScope:
    "Enable connections:write and the required IM, chat, and files scopes in the Slack app.",
  errorNoAnotherMe:
    "Set up Another Me before chatting with LingerX from Slack.",
  errorNetwork: "Could not reach Slack. Check the network or proxy settings.",
  errorRateLimited: "Slack is rate limiting requests. Try again shortly.",
  errorSocketModeDisabled:
    "Enable Socket Mode in the Slack app settings and try again.",
  errorTokenTypeMismatch:
    "Use an App-Level Token for Socket Mode and a Bot Token for Slack API calls.",
  actionFailed: "Could not update Slack channel. Try again.",
});
