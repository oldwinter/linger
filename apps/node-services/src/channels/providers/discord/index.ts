import { parsePendingCardState } from "../../pending-card-codec.js";
import type { ChannelProviderPlugin } from "../types.js";
import { DiscordBotAdapter } from "./adapter.js";
import { DISCORD_API_HOST, isValidDiscordBotToken } from "./protocol.js";
import { testDiscordConnection } from "./rest.js";

export { DiscordBotAdapter, type DiscordAdapterOptions } from "./adapter.js";
export {
  buildDiscordCardComponents,
  discordCardDecisionTag,
  parseDiscordCustomId,
  type DiscordPendingReplayHint,
  type DiscordPersistedCardRef,
  type ParsedDiscordCustomId,
} from "./cards.js";
export {
  DiscordGatewayClient,
  type DiscordGatewayCallbacks,
  type DiscordGatewayClientOptions,
  type DiscordWebSocketFactory,
  type DiscordWebSocketLike,
} from "./gateway.js";
export { extractDiscordPairingCode, splitDiscordText } from "./markdown.js";
export {
  downloadDiscordInboundAttachments,
  isAllowedDiscordInboundMediaType,
  sanitizeDiscordFilename,
  sendDiscordOutboundMedia,
} from "./media.js";
export {
  assertSafeDiscordApiUrl,
  assertSafeDiscordCdnUrl,
  assertSafeDiscordGatewayUrl,
  buildDiscordApiUrl,
  classifyDiscordFatalClose,
  computeDiscordBackoffMs,
  DISCORD_API_HOST,
  DISCORD_API_ORIGIN,
  DISCORD_CAPABILITIES,
  DISCORD_CDN_HOST,
  DISCORD_ERR_CANNOT_DM_USER,
  DISCORD_FATAL_CLOSE_CODES,
  DISCORD_GATEWAY_HOST,
  DISCORD_GATEWAY_OP,
  DISCORD_HELLO_TIMEOUT_MS,
  DISCORD_INTENT_DIRECT_MESSAGES,
  DISCORD_INTENT_MESSAGE_CONTENT,
  DISCORD_INTERACTION_ACK_DEADLINE_MS,
  DISCORD_INTERACTION_MAX_ACK_DEADLINE_MS,
  DISCORD_MAX_CUSTOM_ID_BYTES,
  DISCORD_MAX_INBOUND_MEDIA_BYTES,
  DISCORD_MAX_OUTBOUND_MEDIA_BYTES,
  DISCORD_MAX_TEXT_CHARS,
  DISCORD_MEDIA_HOST,
  DISCORD_READY_TIMEOUT_MS,
  DISCORD_REQUIRED_INTENTS,
  DiscordAmbiguousDeliveryError,
  DiscordApiError,
  DiscordRequestAbortedError,
  DiscordTransientError,
  discordSnowflakeToTimestampMs,
  extractDiscordBotIdFromToken,
  formatDiscordDisplayName,
  hasDiscordInboundMedia,
  isAllowedDiscordGatewayHost,
  isValidDiscordBotToken,
  redactDiscordToken,
  type DiscordActionRowComponent,
  type DiscordAttachment,
  type DiscordButtonComponent,
  type DiscordGatewayPayload,
  type DiscordInteraction,
  type DiscordMessage,
  type DiscordUser,
} from "./protocol.js";
export { discordRestCall, testDiscordConnection } from "./rest.js";

/** Discord pure-outbound Gateway WebSocket plugin registered in the LingerX IM channel registry. */
export const discordChannelPlugin: ChannelProviderPlugin = {
  provider: "discord",
  airgapTargetHost: DISCORD_API_HOST,
  createAdapter(binding, deps) {
    const botToken =
      typeof binding.credentials.bot_token === "string"
        ? binding.credentials.bot_token.trim()
        : "";
    if (!isValidDiscordBotToken(botToken)) {
      deps.logger.log("warn", "channels.discord_invalid_stored_token", {
        binding_id: binding.id,
      });
      return undefined;
    }
    const remoteUserId =
      typeof binding.config.remote_user_id === "string"
        ? binding.config.remote_user_id.trim()
        : undefined;
    const botId =
      typeof binding.config.bot_id === "string"
        ? binding.config.bot_id.trim()
        : undefined;
    const initialPendingCard = parsePendingCardState(binding.pending_card);
    const cooldownMs = binding.cooldown_until
      ? Date.parse(binding.cooldown_until)
      : 0;
    return new DiscordBotAdapter({
      bindingId: binding.id,
      botToken,
      ...(botId ? { botId } : {}),
      ...(remoteUserId ? { remoteUserId } : {}),
      initialState: binding.adapter_state,
      ...(initialPendingCard ? { initialPendingCard } : {}),
      ...(Number.isFinite(cooldownMs) &&
      (cooldownMs > Date.now() ||
        (binding.runtime_status === "cooldown" && cooldownMs > 0))
        ? { initialCooldownUntilMs: cooldownMs }
        : {}),
      logger: deps.logger,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  },
  testConnection(credentials, _config, deps) {
    return testDiscordConnection(credentials, {
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  },
};
