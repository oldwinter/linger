import { parsePendingCardState } from "../../pending-card-codec.js";
import type { ChannelProviderPlugin } from "../types.js";
import { DingTalkAdapter } from "./adapter.js";
import { DINGTALK_API_HOST } from "./protocol.js";
import { testDingTalkConnection } from "./rest.js";

export { DingTalkAdapter, type DingTalkAdapterOptions } from "./adapter.js";
export * from "./cards.js";
export * from "./markdown.js";
export * from "./protocol.js";
export * from "./stream-client.js";
export * from "./rest.js";

function credential(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export const dingTalkChannelPlugin: ChannelProviderPlugin = {
  provider: "dingtalk",
  airgapTargetHost: DINGTALK_API_HOST,
  createAdapter(binding, deps) {
    const clientId = credential(binding.credentials.client_id);
    const clientSecret = credential(binding.credentials.client_secret);
    if (!clientId || !clientSecret) {
      deps.logger.log("warn", "channels.dingtalk_invalid_stored_credentials", {
        binding_id: binding.id,
      });
      return undefined;
    }
    const remoteUserId = credential(binding.config.remote_user_id);
    const cardTemplateId = credential(binding.config.card_template_id);
    const pendingCard = parsePendingCardState(binding.pending_card);
    const cooldownMs = binding.cooldown_until
      ? Date.parse(binding.cooldown_until)
      : 0;
    return new DingTalkAdapter({
      bindingId: binding.id,
      clientId,
      clientSecret,
      ...(cardTemplateId ? { cardTemplateId } : {}),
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
    return testDingTalkConnection(
      credentials,
      config,
      deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {},
    );
  },
};
