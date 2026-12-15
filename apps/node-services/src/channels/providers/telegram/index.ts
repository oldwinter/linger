import { parsePendingCardState } from "../../pending-card-codec.js";
import type { ChannelProviderPlugin } from "../types.js";
import { TelegramBotAdapter, testTelegramConnection } from "./adapter.js";
import { isValidTelegramBotToken, TELEGRAM_API_HOST } from "./protocol.js";

export {
  TelegramBotAdapter,
  testTelegramConnection,
  type TelegramAdapterOptions,
  type TelegramTestResult,
} from "./adapter.js";
export {
  buildTelegramCardReplyMarkup,
  extractTelegramPairingCode,
  parseTelegramCallbackData,
  splitTelegramPlainText,
  splitTelegramText,
  telegramCardDecisionTag,
  type ParsedTelegramCallback,
} from "./formatting.js";
export {
  downloadTelegramInboundAttachments,
  isAllowedTelegramInboundMediaType,
  sanitizeTelegramFilename,
  sendTelegramOutboundMedia,
} from "./media.js";
export {
  assertSafeTelegramUrl,
  buildTelegramFileUrl,
  buildTelegramMethodUrl,
  computeExponentialBackoffMs,
  extractTelegramBotIdFromToken,
  hasTelegramInboundMedia,
  isTransientTelegramError,
  isValidTelegramBotToken,
  redactTelegramToken,
  TELEGRAM_API_HOST,
  TELEGRAM_API_ORIGIN,
  TELEGRAM_CAPABILITIES,
  TELEGRAM_MAX_CALLBACK_DATA_BYTES,
  TELEGRAM_MAX_INBOUND_MEDIA_BYTES,
  TELEGRAM_MAX_TEXT_CHARS,
  TelegramApiError,
  TelegramTransientError,
  type TelegramCallbackQuery,
  type TelegramInlineKeyboardMarkup,
  type TelegramMessage,
  type TelegramUpdate,
  type TelegramUser,
} from "./protocol.js";

/** Telegram Bot API plugin registered in the LingerX multi-provider IM channel registry. */
export const telegramChannelPlugin: ChannelProviderPlugin = {
  provider: "telegram",
  airgapTargetHost: TELEGRAM_API_HOST,
  createAdapter(binding, deps) {
    const botToken =
      typeof binding.credentials.bot_token === "string"
        ? binding.credentials.bot_token.trim()
        : "";
    if (!isValidTelegramBotToken(botToken)) {
      deps.logger.log("warn", "channels.telegram_invalid_stored_token", {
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
    return new TelegramBotAdapter({
      bindingId: binding.id,
      botToken,
      ...(botId ? { botId } : {}),
      ...(remoteUserId ? { remoteUserId } : {}),
      initialState: binding.adapter_state,
      ...(initialPendingCard ? { initialPendingCard } : {}),
      ...(Number.isFinite(cooldownMs) && cooldownMs > Date.now()
        ? { initialCooldownUntilMs: cooldownMs }
        : {}),
      logger: deps.logger,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  },
  testConnection(credentials, _config, deps) {
    return testTelegramConnection(credentials, {
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  },
};
