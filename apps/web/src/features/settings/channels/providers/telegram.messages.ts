import { defineMessages } from "@/i18n/messages";

/** Settings › Channels › Telegram card and reusable 30-second setup wizard copy. */
export const telegramChannelMessages = defineMessages("telegramChannel", {
  name: "Telegram",
  useTelegram: "Use Telegram",
  unconfiguredSubtitle:
    "Chat with Another Me from your own private Telegram bot",
  guideTitle: "30-second setup guide",
  guideDuration: "3 steps",
  guideStep1Title: "Open @BotFather in Telegram",
  guideStep1Description:
    "Start a chat with Telegram's official BotFather to create your private bot.",
  guideStep1Link: "Open @BotFather",
  guideStep2Title: "Create a bot with /newbot",
  guideStep2Description:
    "Send /newbot and follow the two prompts to give your bot a name and username.",
  guideStep3Title: "Paste your Bot Token below",
  guideStep3Description:
    "Copy the token BotFather sends you, test it, and claim ownership with a one-time pairing code.",
  tokenLabel: "Bot Token",
  tokenPlaceholder: "123456789:AAH…",
  tokenPrivacyHint:
    "Encrypted on this computer. Never shown again after saving.",
  showToken: "Show Bot Token",
  hideToken: "Hide Bot Token",
  testConnection: "Test connection",
  testingConnection: "Testing…",
  testSuccess: "Verified bot @{username}",
  testSuccessNoUsername: "Verified bot {label}",
  saveAndGenerateCode: "Save & generate pairing code",
  savingConfig: "Saving…",
  cancelUpdateToken: "Cancel",
  pairingCodeHeading: "One-time owner pairing code",
  pairingCodeInstructions:
    "Send this 6-character code to @{username} in a private Telegram chat to lock ownership to your account.",
  pairingCodeInstructionsGeneric:
    "Send this 6-character code to your Telegram bot in a private chat to lock ownership to your account.",
  openBotInTelegram: "Open @{username} in Telegram",
  copyCode: "Copy code",
  copied: "Copied",
  expiresIn: "Expires in {min}:{sec}",
  codeExpired: "Pairing code expired. Generate a new code to pair.",
  codeActiveHidden:
    "A pairing code is waiting in Telegram. Generate a new code if you need to see it again.",
  codeNeeded:
    "No active pairing code. Generate a new code to pair your Telegram account.",
  codeLocked:
    "Pairing locked after too many wrong attempts. Generate a new code to try again.",
  attemptsRemaining: "{count} attempts left before lock",
  generateNewCode: "Generate new code",
  generatingCode: "Generating…",
  statusWaitingPair: "Waiting to pair",
  statusPairingRequired: "Needs pairing code",
  statusPairingLocked: "Pairing locked",
  statusCodeExpired: "Code expired",
  botAccountLabel: "Connected bot",
  ownerAccountLabel: "Paired owner account",
  copyOwnerId: "Copy ID",
  repairTitle: "Re-pair owner account",
  repairDescription:
    "Disconnect the current Telegram account and generate a new one-time pairing code.",
  repairAction: "Re-pair",
  updateTokenTitle: "Update Bot Token",
  updateTokenDescription:
    "Replace the saved Bot Token if you regenerated it in @BotFather.",
  updateTokenAction: "Change token",
  disconnectTitle: "Disconnect",
  disconnectDescription:
    "Remove this Telegram bot and clear all saved credentials.",
  disconnectAction: "Disconnect",
  disconnecting: "Disconnecting…",
  errorInvalidTokenFormat:
    "That does not look like a Telegram Bot Token. Copy the complete token from @BotFather.",
  errorUnauthorized:
    "Telegram rejected this Bot Token. Check @BotFather for the latest token and update it.",
  errorConflict:
    "Another app is polling this Telegram bot at the same time. Stop the other client so replies stay reliable.",
  errorBotAlreadyBound:
    "This Telegram bot is already connected to another active account. Disconnect or pause it there first.",
  errorRateLimited:
    "Telegram temporarily rate limited this bot. It will resume automatically.",
  errorBotBlocked:
    "Your Telegram account blocked or stopped this bot. Unblock it in Telegram and send a message.",
  errorAirgapBlocked:
    "Air-Gapped Mode is active. Turn off Air-Gapped Mode to connect to Telegram.",
  errorNoAnotherMe:
    "Set up Another Me before chatting with LingerX from Telegram.",
  errorNetwork:
    "Could not reach Telegram. Check your internet connection and try again.",
  errorGeneric:
    "Telegram connection ran into a problem. Test your Bot Token or try again.",
  actionFailed: "Could not update Telegram channel. Try again.",
});
