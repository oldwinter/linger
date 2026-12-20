import { parsePendingCardState } from "../../pending-card-codec.js";
import type { ChannelProviderPlugin } from "../types.js";
import { FeishuAdapter } from "./adapter.js";
import {
  normalizeFeishuRegion,
  FEISHU_API_HOSTS,
  isFeishuRegion,
  type FeishuRegion,
} from "./protocol.js";
import { testFeishuConnection } from "./rest.js";

export { FeishuAdapter, type FeishuAdapterOptions } from "./adapter.js";
export {
  buildFeishuInteractiveCard,
  feishuCardDecisionTag,
  parseFeishuCardAction,
} from "./cards.js";
export {
  FeishuFragmentAssembler,
  FeishuPermanentError,
  FeishuWsClient,
  fetchFeishuWsEndpoint,
} from "./ws-client.js";
export {
  extractFeishuPairingCode,
  hasUnclosedFeishuFence,
  splitFeishuPlainText,
  splitFeishuText,
} from "./markdown.js";
export {
  assertSafeFeishuApiUrl,
  assertSafeFeishuWsUrl,
  decodeFeishuFrame,
  encodeFeishuFrame,
  FEISHU_API_HOSTS,
  FEISHU_API_ORIGINS,
  FEISHU_CAPABILITIES,
  type FeishuFrame,
  type FeishuHeader,
  type FeishuRegion,
} from "./protocol.js";
export {
  issueTenantAccessToken,
  testFeishuConnection,
  TenantAccessTokenManager,
} from "./rest.js";

function credential(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export const feishuChannelPlugin: ChannelProviderPlugin = {
  provider: "feishu",
  airgapTargetHost: FEISHU_API_HOSTS.feishu,
  createAdapter(binding, deps) {
    const appId = credential(binding.credentials.app_id);
    const appSecret = credential(binding.credentials.app_secret);
    if (!appId || !appSecret) {
      deps.logger.log("warn", "channels.feishu_invalid_stored_credentials", {
        binding_id: binding.id,
      });
      return undefined;
    }
    const regionValue = binding.config.region;
    const region: FeishuRegion = isFeishuRegion(regionValue)
      ? regionValue
      : normalizeFeishuRegion(regionValue);
    const remoteUserId = credential(binding.config.remote_user_id);
    const cooldownMs = binding.cooldown_until
      ? Date.parse(binding.cooldown_until)
      : 0;
    const pendingCard = parsePendingCardState(binding.pending_card);
    return new FeishuAdapter({
      bindingId: binding.id,
      appId,
      appSecret,
      region,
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
    return testFeishuConnection(
      credentials,
      config,
      deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {},
    );
  },
};
