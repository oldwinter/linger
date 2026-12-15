import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { useT } from "@/i18n/use-translation";

import type { ChannelStatusTone } from "../channel-card";
import { channelsMessages } from "../channels.messages";
import { telegramChannelMessages as tm } from "./providers/telegram.messages";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];

export interface ChannelStatusMeta {
  readonly label?: string;
  readonly pending?: boolean;
  readonly tone: ChannelStatusTone;
}

/** Maps a binding's live runtime + pairing state to a shared ChannelStatusBadge config. */
export function channelBindingStatusMeta(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
): ChannelStatusMeta {
  if (!binding) return { tone: "neutral" };
  if (!binding.enabled) {
    return { label: t(channelsMessages.statusDisconnected), tone: "neutral" };
  }
  if (binding.provider !== "wechat" && !binding.remote_user_id) {
    if (binding.pairing_locked) {
      return { label: t(tm.statusPairingLocked), tone: "danger" };
    }
    if (binding.pairing_active) {
      return {
        label: t(tm.statusWaitingPair),
        pending: true,
        tone: "warning",
      };
    }
    if (binding.pairing_expires_at) {
      return { label: t(tm.statusCodeExpired), tone: "warning" };
    }
    return { label: t(tm.statusPairingRequired), tone: "warning" };
  }
  switch (binding.runtime_status) {
    case "connected":
      return { label: t(channelsMessages.statusConnected), tone: "success" };
    case "starting":
      return {
        label: t(channelsMessages.statusStarting),
        pending: true,
        tone: "info",
      };
    case "cooldown":
      return { label: t(channelsMessages.statusCooldown), tone: "warning" };
    case "conflict":
      return { label: t(channelsMessages.statusConflict), tone: "danger" };
    case "auth_expired":
      return { label: t(channelsMessages.statusAuthExpired), tone: "danger" };
    case "disconnected":
      return { label: t(channelsMessages.statusDisconnected), tone: "neutral" };
    case "error":
      return { label: t(channelsMessages.statusError), tone: "danger" };
    default:
      return { tone: "neutral" };
  }
}

/** Maps Telegram runtime or test error codes to plain-language beginner guidance. */
export function telegramErrorMessage(
  errorCode: string | undefined,
  t: ReturnType<typeof useT>,
): string {
  switch (errorCode) {
    case "INVALID_TOKEN_FORMAT":
      return t(tm.errorInvalidTokenFormat);
    case "TELEGRAM_UNAUTHORIZED":
      return t(tm.errorUnauthorized);
    case "TELEGRAM_CONFLICT":
      return t(tm.errorConflict);
    case "CHANNEL_BOT_ALREADY_BOUND":
      return t(tm.errorBotAlreadyBound);
    case "TELEGRAM_RATE_LIMITED":
      return t(tm.errorRateLimited);
    case "TELEGRAM_BOT_BLOCKED":
      return t(tm.errorBotBlocked);
    case "AIRGAP_BLOCKED":
      return t(tm.errorAirgapBlocked);
    case "NO_ANOTHER_ME":
      return t(tm.errorNoAnotherMe);
    case "TELEGRAM_NETWORK_ERROR":
      return t(tm.errorNetwork);
    default:
      return t(tm.errorGeneric);
  }
}

/** Returns a human-friendly status hint when a Telegram binding is degraded. */
export function telegramBindingErrorHint(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
): string | undefined {
  if (!binding || !binding.enabled) return undefined;
  if (binding.runtime_error_code) {
    return telegramErrorMessage(binding.runtime_error_code, t);
  }
  if (
    binding.runtime_status === "error" ||
    binding.runtime_status === "auth_expired" ||
    binding.runtime_status === "conflict"
  ) {
    return t(tm.errorGeneric);
  }
  return undefined;
}
