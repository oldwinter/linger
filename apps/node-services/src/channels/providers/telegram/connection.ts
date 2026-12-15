import { AirgapBlockedError } from "@linger/service-kit/airgap";

import {
  isNodeAirgapBlockingOutbound,
  recordNodeAirgapBlocked,
} from "../../../airgap-runtime.js";
import {
  isValidTelegramBotToken,
  redactTelegramToken,
  TELEGRAM_API_HOST,
  TELEGRAM_API_ORIGIN,
  TelegramApiError,
  telegramApiCall,
  type TelegramUser,
} from "./protocol.js";

export interface TelegramTestResult {
  readonly ok: boolean;
  readonly botId?: string;
  readonly botUsername?: string;
  readonly displayLabel?: string;
  readonly errorCode?: string;
  readonly message?: string;
}

export function formatTelegramDisplayName(
  user: TelegramUser | undefined,
): string {
  if (!user) return "";
  if (user.username?.trim()) return `@${user.username.trim()}`;
  const full = [user.first_name?.trim(), user.last_name?.trim()]
    .filter((p): p is string => Boolean(p))
    .join(" ");
  return full || String(user.id);
}

/** Verifies a Telegram Bot Token by calling getMe without persisting any state. */
export async function testTelegramConnection(
  credentials: Record<string, unknown>,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly baseOriginOverride?: string;
  } = {},
): Promise<TelegramTestResult> {
  const botToken =
    typeof credentials.bot_token === "string"
      ? credentials.bot_token.trim()
      : "";
  if (!isValidTelegramBotToken(botToken)) {
    return {
      ok: false,
      errorCode: "INVALID_TOKEN_FORMAT",
      message:
        "Bot token format looks invalid. Copy the complete token from @BotFather.",
    };
  }
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", "auth", TELEGRAM_API_HOST);
    return {
      ok: false,
      errorCode: "AIRGAP_BLOCKED",
      message:
        "Air-Gapped Mode is active. Turn off Air-Gapped Mode to test Telegram.",
    };
  }
  const baseOrigin = options.baseOriginOverride || TELEGRAM_API_ORIGIN;
  const allowedOrigin = options.baseOriginOverride
    ? new URL(options.baseOriginOverride).origin
    : undefined;

  try {
    const me = await telegramApiCall<TelegramUser>({
      baseOrigin,
      ...(allowedOrigin ? { allowedOrigin } : {}),
      botToken,
      method: "getMe",
      activityKind: "auth",
      fetchImpl: options.fetchImpl ?? fetch,
    });
    const botId =
      typeof me?.id === "number" && Number.isFinite(me.id) ? String(me.id) : "";
    const botUsername = me?.username?.trim() || "";
    const displayLabel =
      me?.first_name?.trim() || (botUsername ? `@${botUsername}` : "Telegram");
    return {
      ok: true,
      ...(botId ? { botId } : {}),
      ...(botUsername ? { botUsername } : {}),
      displayLabel,
    };
  } catch (err) {
    if (err instanceof AirgapBlockedError) {
      return {
        ok: false,
        errorCode: "AIRGAP_BLOCKED",
        message:
          "Air-Gapped Mode is active. Turn off Air-Gapped Mode to test Telegram.",
      };
    }
    if (err instanceof TelegramApiError) {
      if (err.httpStatus === 401 || err.errorCode === 401) {
        return {
          ok: false,
          errorCode: "TELEGRAM_UNAUTHORIZED",
          message:
            "Telegram rejected this bot token. Check @BotFather for the latest token.",
        };
      }
      if (err.httpStatus === 429 || err.errorCode === 429) {
        return {
          ok: false,
          errorCode: "TELEGRAM_RATE_LIMITED",
          message: "Telegram rate limited the check. Wait a moment and retry.",
        };
      }
      return {
        ok: false,
        errorCode: "TELEGRAM_API_ERROR",
        message: redactTelegramToken(err.description, botToken),
      };
    }
    return {
      ok: false,
      errorCode: "TELEGRAM_NETWORK_ERROR",
      message:
        "Could not reach Telegram. Check your internet connection or proxy settings.",
    };
  }
}
