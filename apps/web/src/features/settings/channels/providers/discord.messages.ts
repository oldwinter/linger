import { defineMessages } from "@/i18n/messages";

/** Settings › Channels › Discord card and 30-second beginner setup wizard copy. */
export const discordChannelMessages = defineMessages("discordChannel", {
  name: "Discord",
  useDiscord: "Use Discord",
  unconfiguredSubtitle:
    "Chat with Another Me from your own private Discord bot via DM",
  guideTitle: "30-second setup guide",
  guideDuration: "3 steps",
  guideStep1Title: "Create a bot & copy Bot Token",
  guideStep1Description:
    "Open Discord Developer Portal, click New Application, open Bot in the left sidebar, then click Reset Token to copy your Bot Token.",
  guideStep1Link: "Open Discord Developer Portal",
  guideStep2Badge: "Required",
  guideStep2Title: "Enable Message Content Intent",
  guideStep2Description:
    "On the same Bot page under Privileged Gateway Intents, turn on Message Content Intent and click Save Changes. Without this, the bot cannot read your DM messages.",
  guideStep3Title: "Invite bot to a private server & DM pairing code",
  guideStep3Description:
    "Open OAuth2 › URL Generator, check bot, use the generated link to add the bot to any private server you own so Discord allows DMs, then DM your bot the 6-character pairing code below.",
  tokenLabel: "Bot Token",
  tokenPlaceholder: "MTIzNDU2Nzg5MDEyMzQ1Njc4.GhIjKl…",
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
    "Send this 6-character code to @{username} in a Discord Direct Message to lock ownership to your account.",
  pairingCodeInstructionsGeneric:
    "Send this 6-character code to your Discord bot in a Direct Message to lock ownership to your account.",
  openPortalLink: "Discord Developer Portal",
  copyCode: "Copy code",
  copied: "Copied",
  expiresIn: "Expires in {min}:{sec}",
  codeExpired: "Pairing code expired. Generate a new code to pair.",
  codeActiveHidden:
    "A pairing code is waiting in Discord. Generate a new code if you need to see it again.",
  codeNeeded:
    "No active pairing code. Generate a new code to pair your Discord account.",
  codeLocked:
    "Discord pairing locked after too many wrong attempts. Generate a new code to try again.",
  attemptsRemaining: "{count} attempts left before lock",
  generateNewCode: "Generate new code",
  generatingCode: "Generating…",
  statusAirgapPaused: "Paused (Air-Gapped)",
  botAccountLabel: "Connected bot",
  ownerAccountLabel: "Paired owner account",
  copyOwnerId: "Copy ID",
  repairTitle: "Re-pair owner account",
  repairDescription:
    "Disconnect the current Discord account and generate a new one-time pairing code.",
  repairAction: "Re-pair",
  updateTokenTitle: "Update Bot Token",
  updateTokenDescription:
    "Replace the saved Bot Token if you reset it in Discord Developer Portal.",
  updateTokenAction: "Change token",
  disconnectTitle: "Disconnect",
  disconnectDescription:
    "Remove this Discord bot and clear all saved credentials.",
  disconnectAction: "Disconnect",
  disconnecting: "Disconnecting…",
  errorInvalidTokenFormat:
    "That does not look like a Discord Bot Token. Copy the complete token from Discord Developer Portal › Bot.",
  errorUnauthorized:
    "Discord rejected this Bot Token (401 / 4004). Reset and copy the latest Bot Token in Discord Developer Portal.",
  errorForbidden:
    "Discord denied access for this Bot Token (403). Check your bot configuration in Discord Developer Portal.",
  errorDisallowedIntents:
    "Message Content Intent is disabled (close code 4014). Open Discord Developer Portal › Bot, turn on Message Content Intent, click Save Changes, then toggle Discord off and on.",
  errorInvalidIntents:
    "Discord rejected the bot's gateway intents (close code 4013). Check your bot configuration and try again.",
  errorGatewayFatal:
    "Discord closed the gateway connection with a non-recoverable error. Test your Bot Token and settings in Discord Developer Portal.",
  errorBotAlreadyBound:
    "This Discord bot is already connected to another active account. Disconnect or pause it there first.",
  errorRateLimited:
    "Discord temporarily rate limited this bot. It will resume automatically.",
  errorDmBlocked:
    "Discord could not send a DM to your account. Allow Direct Messages from server members or unblock this bot in Discord.",
  errorAirgapBlocked:
    "Air-Gapped Mode is active. Turn off Air-Gapped Mode to connect to Discord.",
  errorNoAnotherMe:
    "Set up Another Me before chatting with LingerX from Discord.",
  errorNetwork:
    "Could not reach Discord. Check your internet connection or proxy settings and try again.",
  errorGeneric:
    "Discord connection ran into a problem. Test your Bot Token or try again.",
  actionFailed: "Could not update Discord channel. Try again.",
});
