import { defineMessages } from "@/i18n/messages";

export const mattermostChannelMessages = defineMessages("mattermostChannel", {
  name: "Mattermost",
  useMattermost: "Use Mattermost",
  unconfiguredSubtitle: "Chat with Another Me from a private Mattermost DM",
  guideTitle: "30-second setup guide",
  guideDuration: "3 steps",
  guideStep1Title: "Choose a Mattermost server",
  guideStep1Description:
    "Use your Mattermost server URL and create a bot access token with private-DM permissions.",
  guideStep2Title: "Enter the server and token",
  guideStep2Description:
    "The token is encrypted before it is saved. It is sent only in authenticated API and WebSocket frames.",
  guideStep3Title: "Test and pair your owner account",
  guideStep3Description:
    "Test the connection, save it, then send the 6-character pairing code in a direct Mattermost message.",
  serverUrlLabel: "Server URL",
  serverUrlPlaceholder: "https://mattermost.example.com",
  allowPrivateLabel: "Allow private or local self-hosted addresses",
  privateWarning:
    "Only enable this for a server you control on a trusted local network. Cloud metadata addresses remain blocked.",
  tokenLabel: "Bot access token",
  tokenPlaceholder: "Mattermost bot token",
  tokenPrivacyHint:
    "Encrypted on this computer. Never shown again after saving.",
  showToken: "Show access token",
  hideToken: "Hide access token",
  testConnection: "Test connection",
  testingConnection: "Testing…",
  testSuccess: "Verified Mattermost account {label}",
  saveAndGenerateCode: "Save & generate pairing code",
  savingConfig: "Saving…",
  cancelUpdateToken: "Cancel",
  pairingCodeHeading: "One-time owner pairing code",
  pairingCodeInstructions:
    "Send this 6-character code in a direct Mattermost message to lock ownership to your account.",
  copyCode: "Copy code",
  copied: "Copied",
  expiresIn: "Expires in {min}:{sec}",
  codeExpired: "Pairing code expired. Generate a new code to pair.",
  codeActiveHidden:
    "A pairing code is waiting in Mattermost. Generate a new code if you need to see it again.",
  codeNeeded: "No active pairing code. Generate a new code to pair.",
  codeLocked:
    "Pairing locked after too many wrong attempts. Generate a new code to try again.",
  attemptsRemaining: "{count} attempts left before lock",
  generateNewCode: "Generate new code",
  generatingCode: "Generating…",
  botAccountLabel: "Connected account",
  ownerAccountLabel: "Paired owner account",
  copyOwnerId: "Copy ID",
  repairTitle: "Re-pair owner account",
  repairDescription:
    "Disconnect the current Mattermost account and generate a new one-time pairing code.",
  repairAction: "Re-pair",
  updateTokenTitle: "Update Mattermost credentials",
  updateTokenDescription:
    "Replace the access token or server URL if you changed servers.",
  updateTokenAction: "Change credentials",
  disconnectTitle: "Disconnect",
  disconnectDescription:
    "Remove this Mattermost account and clear saved credentials.",
  disconnectAction: "Disconnect",
  disconnecting: "Disconnecting…",
  statusAirgapPaused: "Paused (Air-Gapped)",
  errorAirgapBlocked:
    "Air-Gapped Mode is active. Turn it off to connect to Mattermost.",
  errorGeneric: "Mattermost connection failed. Check the URL and token.",
  errorInvalidCredentials:
    "Enter a valid Mattermost server URL and bot access token.",
  errorAuthExpired: "Mattermost rejected this access token.",
  errorNetwork: "Could not reach the Mattermost server.",
  errorPrivateNetwork:
    "This server address is blocked unless private-network access is enabled.",
  actionFailed: "Could not update Mattermost channel. Try again.",
  statusPairingRequired: "Pairing required",
  statusWaitingPair: "Waiting for pairing",
  statusPairingLocked: "Pairing locked",
  statusCodeExpired: "Code expired",
});
