import { parsePendingCardState } from "../../pending-card-codec.js";
import type { ChannelProviderPlugin } from "../types.js";
import { SlackAdapter } from "./adapter.js";
import {
  SLACK_API_HOST,
  isValidSlackAppToken,
  isValidSlackBotToken,
} from "./protocol.js";
import { testSlackConnection } from "./rest.js";

export { SlackAdapter, type SlackAdapterOptions } from "./adapter.js";
export {
  buildSlackCardBlocks,
  parseSlackCardAction,
  slackCardDecisionTag,
  type SlackPersistedCardRef,
} from "./cards.js";
export {
  extractSlackPairingCode,
  hasUnclosedSlackFence,
  splitSlackPlainText,
  splitSlackText,
} from "./markdown.js";
export {
  SlackSocketClient,
  type SlackSocketClientOptions,
  type SlackWebSocketFactory,
  type SlackWebSocketLike,
} from "./socket-client.js";
export {
  assertSafeSlackApiUrl,
  assertSafeSlackFileUrl,
  assertSafeSlackWsUrl,
  SLACK_API_HOST,
  SLACK_API_ORIGIN,
  SLACK_CAPABILITIES,
  SlackApiError,
  SlackPermanentError,
  isAllowedSlackWsHost,
  isValidSlackAppToken,
  isValidSlackBotToken,
  redactSlackToken,
} from "./protocol.js";
export { fetchSlackSocketUrl, testSlackConnection } from "./rest.js";

function credential(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export const slackChannelPlugin: ChannelProviderPlugin = {
  provider: "slack",
  airgapTargetHost: SLACK_API_HOST,
  createAdapter(binding, deps) {
    const appToken = credential(binding.credentials.app_token);
    const botToken = credential(binding.credentials.bot_token);
    if (!isValidSlackAppToken(appToken) || !isValidSlackBotToken(botToken)) {
      deps.logger.log("warn", "channels.slack_invalid_stored_credentials", {
        binding_id: binding.id,
      });
      return undefined;
    }
    const remoteUserId = credential(binding.config.remote_user_id);
    const botId = credential(binding.config.bot_id);
    const pendingCard = parsePendingCardState(binding.pending_card);
    const cooldownMs = binding.cooldown_until
      ? Date.parse(binding.cooldown_until)
      : 0;
    return new SlackAdapter({
      bindingId: binding.id,
      appToken,
      botToken,
      ...(botId ? { botId } : {}),
      ...(remoteUserId ? { remoteUserId } : {}),
      initialState: binding.adapter_state,
      ...(pendingCard ? { initialPendingCard: pendingCard } : {}),
      ...(Number.isFinite(cooldownMs) && cooldownMs > Date.now()
        ? { initialCooldownUntilMs: cooldownMs }
        : {}),
      logger: deps.logger,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  },
  testConnection(credentials, config, deps) {
    return testSlackConnection(
      credentials,
      config,
      deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {},
    );
  },
};
