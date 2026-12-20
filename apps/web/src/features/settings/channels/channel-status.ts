import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { useT } from "@/i18n/use-translation";

import type { ChannelStatusTone } from "../channel-card";
import { channelsMessages } from "../channels.messages";
import { discordChannelMessages as dm } from "./providers/discord.messages";
import { telegramChannelMessages as tm } from "./providers/telegram.messages";
import { feishuChannelMessages as fm } from "./providers/feishu.messages";
import { slackChannelMessages as sm } from "./providers/slack.messages";
import { dingtalkChannelMessages as dtm } from "./providers/dingtalk.messages";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];

export interface ChannelStatusMeta {
  readonly label?: string;
  readonly pending?: boolean;
  readonly tone: ChannelStatusTone;
}

/** Maps a binding's live runtime + pairing + airgap state to a shared ChannelStatusBadge config. */
export function channelBindingStatusMeta(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
  airgapEnabled = false,
): ChannelStatusMeta {
  if (!binding) return { tone: "neutral" };
  if (!binding.enabled) {
    return { label: t(channelsMessages.statusDisconnected), tone: "neutral" };
  }
  if (airgapEnabled || binding.runtime_error_code === "AIRGAP_BLOCKED") {
    return {
      label: t(
        binding.provider === "feishu"
          ? fm.statusAirgapPaused
          : binding.provider === "slack"
            ? sm.statusAirgapPaused
            : binding.provider === "dingtalk"
              ? dtm.statusAirgapPaused
              : dm.statusAirgapPaused,
      ),
      tone: "warning",
    };
  }
  if (binding.provider !== "wechat" && !binding.remote_user_id) {
    if (binding.runtime_status === "auth_expired") {
      return { label: t(channelsMessages.statusAuthExpired), tone: "danger" };
    }
    if (binding.runtime_status === "error") {
      return { label: t(channelsMessages.statusError), tone: "danger" };
    }
    if (binding.pairing_locked) {
      return {
        label: t(
          binding.provider === "feishu"
            ? fm.statusPairingLocked
            : binding.provider === "slack"
              ? sm.codeLocked
              : binding.provider === "dingtalk"
                ? dtm.codeLocked
                : tm.statusPairingLocked,
        ),
        tone: "danger",
      };
    }
    if (binding.pairing_active) {
      return {
        label: t(
          binding.provider === "feishu"
            ? fm.statusWaitingPair
            : binding.provider === "slack"
              ? sm.codeNeeded
              : binding.provider === "dingtalk"
                ? dtm.codeNeeded
                : tm.statusWaitingPair,
        ),
        pending: true,
        tone: "warning",
      };
    }
    if (binding.pairing_expires_at) {
      return {
        label: t(
          binding.provider === "feishu"
            ? fm.statusCodeExpired
            : binding.provider === "slack"
              ? sm.codeExpired
              : binding.provider === "dingtalk"
                ? dtm.codeExpired
                : tm.statusCodeExpired,
        ),
        tone: "warning",
      };
    }
    return {
      label: t(
        binding.provider === "feishu"
          ? fm.statusPairingRequired
          : binding.provider === "slack"
            ? sm.codeNeeded
            : binding.provider === "dingtalk"
              ? dtm.codeNeeded
              : tm.statusPairingRequired,
      ),
      tone: "warning",
    };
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
  airgapEnabled = false,
): string | undefined {
  if (!binding || !binding.enabled) return undefined;
  if (airgapEnabled) return t(tm.errorAirgapBlocked);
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

/** Maps Discord runtime or test error codes (including 4014 Message Content Intent) to beginner guidance. */
export function discordErrorMessage(
  errorCode: string | undefined,
  t: ReturnType<typeof useT>,
): string {
  switch (errorCode) {
    case "INVALID_TOKEN_FORMAT":
      return t(dm.errorInvalidTokenFormat);
    case "DISCORD_UNAUTHORIZED":
      return t(dm.errorUnauthorized);
    case "DISCORD_FORBIDDEN":
      return t(dm.errorForbidden);
    case "DISCORD_DISALLOWED_INTENTS":
      return t(dm.errorDisallowedIntents);
    case "DISCORD_INVALID_INTENTS":
      return t(dm.errorInvalidIntents);
    case "DISCORD_GATEWAY_FATAL":
      return t(dm.errorGatewayFatal);
    case "CHANNEL_BOT_ALREADY_BOUND":
      return t(dm.errorBotAlreadyBound);
    case "DISCORD_RATE_LIMITED":
      return t(dm.errorRateLimited);
    case "DISCORD_DM_BLOCKED":
      return t(dm.errorDmBlocked);
    case "AIRGAP_BLOCKED":
      return t(dm.errorAirgapBlocked);
    case "NO_ANOTHER_ME":
      return t(dm.errorNoAnotherMe);
    case "DISCORD_NETWORK_ERROR":
      return t(dm.errorNetwork);
    default:
      return t(dm.errorGeneric);
  }
}

/** Returns a human-friendly status hint when a Discord binding is degraded or paused by Air-Gapped Mode. */
export function discordBindingErrorHint(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
  airgapEnabled = false,
): string | undefined {
  if (!binding || !binding.enabled) return undefined;
  if (airgapEnabled) return t(dm.errorAirgapBlocked);
  if (binding.runtime_error_code) {
    return discordErrorMessage(binding.runtime_error_code, t);
  }
  if (
    binding.runtime_status === "error" ||
    binding.runtime_status === "auth_expired" ||
    binding.runtime_status === "conflict"
  ) {
    return t(dm.errorGeneric);
  }
  return undefined;
}

export function feishuErrorMessage(
  errorCode: string | undefined,
  t: ReturnType<typeof useT>,
): string {
  switch (errorCode) {
    case "INVALID_FEISHU_CREDENTIALS":
      return t(fm.errorInvalidCredentials);
    case "FEISHU_UNAUTHORIZED":
      return t(fm.errorUnauthorized);
    case "FEISHU_PERMISSION_DENIED":
      return t(fm.errorPermissionDenied);
    case "FEISHU_LONG_CONNECTION_DISABLED":
      return t(fm.errorLongConnectionDisabled);
    case "FEISHU_CONFIGURATION_ERROR":
      return t(fm.errorConfiguration);
    case "FEISHU_WS_ENDPOINT_INVALID":
      return t(fm.errorEndpointInvalid);
    case "FEISHU_RATE_LIMITED":
      return t(fm.errorRateLimited);
    case "AIRGAP_BLOCKED":
      return t(fm.errorAirgapBlocked);
    case "NO_ANOTHER_ME":
      return t(fm.errorNoAnotherMe);
    case "FEISHU_NETWORK_ERROR":
      return t(fm.errorNetwork);
    default:
      return t(fm.errorGeneric);
  }
}

export function feishuBindingErrorHint(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
  airgapEnabled = false,
): string | undefined {
  if (!binding || !binding.enabled) return undefined;
  if (airgapEnabled) return t(fm.errorAirgapBlocked);
  if (binding.runtime_error_code)
    return feishuErrorMessage(binding.runtime_error_code, t);
  if (
    binding.runtime_status === "error" ||
    binding.runtime_status === "auth_expired"
  )
    return t(fm.errorGeneric);
  return undefined;
}

export function slackErrorMessage(
  errorCode: string | undefined,
  t: ReturnType<typeof useT>,
): string {
  switch (errorCode) {
    case "INVALID_SLACK_CREDENTIALS":
    case "SLACK_INVALID_TOKEN":
    case "SLACK_INVALID_APP_TOKEN":
      return t(sm.errorInvalidCredentials);
    case "SLACK_MISSING_SCOPE":
      return t(sm.errorMissingScope);
    case "SLACK_SOCKET_MODE_DISABLED":
      return t(sm.errorSocketModeDisabled);
    case "SLACK_TOKEN_TYPE_MISMATCH":
      return t(sm.errorTokenTypeMismatch);
    case "AIRGAP_BLOCKED":
      return t(sm.errorAirgapBlocked);
    case "NO_ANOTHER_ME":
      return t(sm.errorNoAnotherMe);
    case "SLACK_NETWORK_ERROR":
      return t(sm.errorNetwork);
    default:
      return t(sm.errorGeneric);
  }
}

export function slackBindingErrorHint(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
  airgapEnabled = false,
): string | undefined {
  if (!binding || !binding.enabled) return undefined;
  if (airgapEnabled) return t(sm.errorAirgapBlocked);
  if (binding.runtime_error_code)
    return slackErrorMessage(binding.runtime_error_code, t);
  if (
    binding.runtime_status === "error" ||
    binding.runtime_status === "auth_expired" ||
    binding.runtime_status === "conflict"
  )
    return t(sm.actionFailed);
  return undefined;
}

export function dingtalkErrorMessage(
  errorCode: string | undefined,
  t: ReturnType<typeof useT>,
): string {
  switch (errorCode) {
    case "INVALID_DINGTALK_CREDENTIALS":
    case "DINGTALK_INVALID_CREDENTIALS":
    case "DINGTALK_UNAUTHORIZED":
      return t(dtm.errorInvalidCredentials);
    case "DINGTALK_PERMISSION_DENIED":
      return t(dtm.errorPermissionDenied);
    case "DINGTALK_STREAM_MODE_DISABLED":
      return t(dtm.errorStreamDisabled);
    case "DINGTALK_STREAM_ENDPOINT_INVALID":
      return t(dtm.errorEndpointInvalid);
    case "DINGTALK_RATE_LIMITED":
      return t(dtm.errorRateLimited);
    case "DINGTALK_NETWORK_ERROR":
      return t(dtm.errorNetwork);
    case "AIRGAP_BLOCKED":
      return t(dtm.errorAirgapBlocked);
    case "NO_ANOTHER_ME":
      return t(dtm.errorNoAnotherMe);
    default:
      return t(dtm.errorGeneric);
  }
}

export function dingtalkBindingErrorHint(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
  airgapEnabled = false,
): string | undefined {
  if (!binding || !binding.enabled) return undefined;
  if (airgapEnabled) return t(dtm.errorAirgapBlocked);
  if (binding.runtime_error_code)
    return dingtalkErrorMessage(binding.runtime_error_code, t);
  if (
    binding.runtime_status === "error" ||
    binding.runtime_status === "auth_expired" ||
    binding.runtime_status === "conflict"
  )
    return t(dtm.errorGeneric);
  return undefined;
}
