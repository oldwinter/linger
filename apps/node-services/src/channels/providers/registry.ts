import type { ChannelAdapter, ChannelProvider } from "../adapter.js";
import type { InternalIMChannelBinding } from "../teamhub-client.js";
import { discordChannelPlugin } from "./discord/index.js";
import { dingTalkChannelPlugin } from "./dingtalk/index.js";
import { feishuChannelPlugin } from "./feishu/index.js";
import { matrixChannelPlugin } from "./matrix/index.js";
import { slackChannelPlugin } from "./slack/index.js";
import { mattermostChannelPlugin } from "./mattermost/index.js";
import { telegramChannelPlugin } from "./telegram/index.js";
import type {
  ChannelConnectivityTestResult,
  ChannelProviderDeps,
  ChannelProviderPlugin,
} from "./types.js";
import {
  assertSafeWeChatUrl,
  WeChatClawBotAdapter,
  WeChatPairingManager,
} from "./wechat-ilink.js";

export type {
  ChannelConnectivityTestResult,
  ChannelProviderDeps,
  ChannelProviderPlugin,
};

const weChatChannelPlugin: ChannelProviderPlugin = {
  provider: "wechat",
  airgapTargetHost: "ilinkai.weixin.qq.com",
  createAdapter(binding, deps) {
    const botToken =
      typeof binding.credentials.bot_token === "string"
        ? binding.credentials.bot_token.trim()
        : "";
    if (!botToken) return undefined;
    const rawBaseUrl =
      typeof binding.credentials.base_url === "string"
        ? binding.credentials.base_url.trim()
        : undefined;
    let baseUrl: string | undefined;
    if (rawBaseUrl) {
      try {
        baseUrl = assertSafeWeChatUrl(rawBaseUrl);
      } catch (err) {
        deps.logger.log("warn", "channels.wechat_untrusted_stored_base_url", {
          binding_id: binding.id,
          error: String(err),
        });
        return undefined;
      }
    }
    const remoteUserId =
      typeof binding.config.remote_user_id === "string"
        ? binding.config.remote_user_id.trim()
        : undefined;
    const cooldownMs = binding.cooldown_until
      ? Date.parse(binding.cooldown_until)
      : 0;
    return new WeChatClawBotAdapter({
      bindingId: binding.id,
      botToken,
      ...(baseUrl ? { baseUrl } : {}),
      ...(remoteUserId ? { remoteUserId } : {}),
      initialState: binding.adapter_state,
      ...(Number.isFinite(cooldownMs) && cooldownMs > Date.now()
        ? { initialCooldownUntilMs: cooldownMs }
        : {}),
      logger: deps.logger,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  },
  createPairingProvider(deps) {
    return new WeChatPairingManager({
      logger: deps.logger,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  },
};

/** Registry holding all pluggable IM channel providers active in Node Services. */
export class ChannelProviderRegistry {
  readonly #plugins = new Map<ChannelProvider, ChannelProviderPlugin>();

  constructor(plugins: readonly ChannelProviderPlugin[] = []) {
    for (const plugin of plugins) {
      this.register(plugin);
    }
  }

  register(plugin: ChannelProviderPlugin): this {
    this.#plugins.set(plugin.provider, plugin);
    return this;
  }

  get(provider: string): ChannelProviderPlugin | undefined {
    return this.#plugins.get(provider as ChannelProvider);
  }

  has(provider: string): provider is ChannelProvider {
    return this.#plugins.has(provider as ChannelProvider);
  }

  list(): readonly ChannelProviderPlugin[] {
    return [...this.#plugins.values()];
  }

  createAdapter(
    binding: InternalIMChannelBinding,
    deps: ChannelProviderDeps,
  ): ChannelAdapter | undefined {
    return this.#plugins.get(binding.provider)?.createAdapter(binding, deps);
  }
}

/** Creates the default LingerX IM channel provider registry. */
export function createDefaultChannelProviderRegistry(): ChannelProviderRegistry {
  return new ChannelProviderRegistry([
    weChatChannelPlugin,
    telegramChannelPlugin,
    discordChannelPlugin,
    feishuChannelPlugin,
    slackChannelPlugin,
    dingTalkChannelPlugin,

    matrixChannelPlugin,
    mattermostChannelPlugin,
  ]);
}
