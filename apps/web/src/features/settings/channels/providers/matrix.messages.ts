import { defineMessages } from "@/i18n/messages";

export const matrixChannelMessages = defineMessages("matrixChannel", {
  name: "Matrix",
  useMatrix: "Use Matrix",
  unconfiguredSubtitle: "Chat with Another Me from a private Matrix room",
  guideTitle: "30-second setup guide",
  guideDuration: "3 steps",
  guideStep1Title: "Choose a homeserver",
  guideStep1Description:
    "Use your Matrix homeserver URL and create a dedicated access token for LingerX.",
  guideStep2Title: "Enter the server and token",
  guideStep2Description:
    "The token is encrypted before it is saved. Keep it private and never paste it into a room.",
  guideStep3Title: "Test and pair your owner account",
  guideStep3Description:
    "Test the connection, save it, then send the 6-character pairing code in a private Matrix room.",
  serverUrlLabel: "Homeserver URL",
  serverUrlPlaceholder: "https://matrix.example.com",
  allowPrivateLabel: "Allow private or local self-hosted addresses",
  privateWarning:
    "Only enable this for a server you control on a trusted local network. Cloud metadata addresses remain blocked.",
  tokenLabel: "Access token",
  tokenPlaceholder: "Matrix access token",
  tokenPrivacyHint:
    "Encrypted on this computer. Never shown again after saving.",
  showToken: "Show access token",
  hideToken: "Hide access token",
  testConnection: "Test connection",
  testingConnection: "Testing…",
  testSuccess: "Verified Matrix account {label}",
  saveAndGenerateCode: "Save & generate pairing code",
  savingConfig: "Saving…",
  cancelUpdateToken: "Cancel",
  pairingCodeHeading: "One-time owner pairing code",
  pairingCodeInstructions:
    "Send this 6-character code in a private Matrix DM to lock ownership to your account.",
  copyCode: "Copy code",
  copied: "Copied",
  expiresIn: "Expires in {min}:{sec}",
  codeExpired: "Pairing code expired. Generate a new code to pair.",
  codeActiveHidden:
    "A pairing code is waiting in Matrix. Generate a new code if you need to see it again.",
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
    "Disconnect the current Matrix account and generate a new one-time pairing code.",
  repairAction: "Re-pair",
  updateTokenTitle: "Update Matrix credentials",
  updateTokenDescription:
    "Replace the access token or homeserver URL if you changed servers.",
  updateTokenAction: "Change credentials",
  disconnectTitle: "Disconnect",
  disconnectDescription:
    "Remove this Matrix account and clear saved credentials.",
  disconnectAction: "Disconnect",
  disconnecting: "Disconnecting…",
  statusAirgapPaused: "Paused (Air-Gapped)",
  errorAirgapBlocked:
    "Air-Gapped Mode is active. Turn it off to connect to Matrix.",
  errorGeneric: "Matrix connection failed. Check the URL and token.",
  errorInvalidCredentials:
    "Enter a valid Matrix homeserver URL and access token.",
  errorAuthExpired: "Matrix rejected this access token.",
  errorNetwork: "Could not reach the Matrix homeserver.",
  errorPrivateNetwork:
    "This server address is blocked unless private-network access is enabled.",
  actionFailed: "Could not update Matrix channel. Try again.",
  statusPairingRequired: "Pairing required",
  statusWaitingPair: "Waiting for pairing",
  statusPairingLocked: "Pairing locked",
  statusCodeExpired: "Code expired",
});
